import { D } from "../domain/decimal.js";
import type { Logger } from "../observability/logger.js";
import type { Db } from "../persistence/db.js";
import { lockKey, withTransaction } from "../persistence/db.js";
import type { MarketDataPort, TradingPort } from "../polymarket/port.js";
import type { UpstreamOrder, UpstreamTrade } from "../polymarket/types.js";
import { activeStateFor, getOrderRow, recomputeOrder, transition, upsertFill } from "../services/ledger.js";
import type { OrderRow, OrderState } from "../services/ledger.js";
import type { Notifier } from "../services/notifier.js";
import { PositionsReader, READ_POLICIES } from "../services/positions-reader.js";
import { ConditionLookupCache, enrichPositionMeta } from "../services/positions.js";
import { setHealth } from "./health.js";

type Settlement = "matched" | "mined" | "confirmed" | "retrying" | "failed";

export function settlementFrom(status: string): Settlement {
  // Le SDK v2 normalise les statuts de trade en « TRADE_STATUS_* » (ex. TRADE_STATUS_CONFIRMED) : préfixe retiré, sinon
  // tout règlement resterait « matched » et un échec (TRADE_STATUS_FAILED) ne serait jamais détecté.
  switch (status.toUpperCase().replace(/^TRADE_STATUS_/, "")) {
    case "MINED":
      return "mined";
    case "CONFIRMED":
      return "confirmed";
    case "RETRYING":
      return "retrying";
    case "FAILED":
      return "failed";
    default:
      return "matched"; // MATCHED, MATCHED_NOT_BROADCASTED, inconnu : pas encore réglé
  }
}

const LIVE_STATUSES = new Set(["live", "delayed", "unmatched"]);
/** Règlement d'un fill non confirmé au-delà duquel l'absence devient visible (alerte, état indéterminé). */
const SETTLEMENT_ALERT_AFTER_MS = 60 * 60_000;
/** Délai d'attente des trades d'un ordre accepté « matched » à la soumission. */
const MATCHED_TRADES_GRACE_MS = 10 * 60_000;
const ENDED_STATUSES = new Set(["canceled", "cancelled", "canceled_market_resolved", "invalid", "expired"]);

/**
 * Réconciliation live (REST). Principes :
 *  - un ordre absent de la liste des ordres ouverts n'est JAMAIS considéré annulé : seul fetchOrder fait foi ;
 *  - une réservation n'est libérée que sur un état terminal confirmé par Polymarket ;
 *  - un fill dont le règlement a échoué ne compte pas dans filled_quantity (jamais « filled » sur échec) ;
 *  - un ordre « unknown » est recherché par son hash pré-calculé ; jamais resoumis.
 */
export class Reconciler {
  private readonly conditionCache = new ConditionLookupCache();
  constructor(
    private readonly deps: {
      db: Db;
      trading: TradingPort;
      market: MarketDataPort;
      notifier: Notifier;
      logger: Logger;
      unknownAlertAfterSeconds: number;
      /** Lecteur de positions coordonné (partagé avec l'API et Telegram du même processus). */
      positions?: PositionsReader;
    }
  ) {
    this.positions = deps.positions ?? new PositionsReader({ db: deps.db, market: deps.market, logger: deps.logger });
  }

  private readonly positions: PositionsReader;

  private get accountId() {
    return `live:${this.deps.trading.walletAddress.toLowerCase()}`;
  }

  async run(): Promise<{ orders: number; fills: { inserted: number; updated: number }; errors: number }> {
    const { db, trading } = this.deps;
    await db.query(`INSERT INTO accounts (id, mode, wallet_address) VALUES ($1, 'live', $2) ON CONFLICT DO NOTHING`, [this.accountId, trading.walletAddress]);
    let errors = 0;
    const fills = { inserted: 0, updated: 0 };
    try {
      const r = await this.ingestTrades();
      fills.inserted = r.inserted;
      fills.updated = r.updated;
    } catch (err) {
      errors++;
      this.deps.logger.warn({ err }, "réconciliation : trades indisponibles");
    }
    const { rows } = await db.query<OrderRow>(
      `SELECT * FROM orders WHERE account_id = $1 AND mode = 'live'
         AND (state IN ('unknown','open','partially_filled') OR (state = 'submitting' AND updated_at < now() - interval '60 seconds')
              -- Ordre terminé (souvent exécuté via l'ingestion des trades) encore « pending » : confirmation des quantités.
              OR (state IN ('filled','cancelled','expired') AND reconcile_state IN ('pending', 'indeterminate') AND updated_at > now() - interval '7 days'))
       ORDER BY created_at`,
      [this.accountId]
    );
    for (const o of rows) {
      try {
        await this.reconcileOrder(o);
      } catch (err) {
        errors++;
        this.deps.logger.warn({ err, order_uuid: o.id }, "réconciliation d'ordre en échec");
      }
    }
    await this.alertStaleUnknown();
    await setHealth(db, "reconciler", errors === 0 ? "ok" : "degraded", { orders: rows.length, ...fills, errors });
    return { orders: rows.length, fills, errors };
  }

  async reconcileOrder(o: OrderRow): Promise<void> {
    const id = o.order_id ?? o.precomputed_order_hash;
    if (!id) return;
    const upstream = await this.deps.trading.getOrder(id);
    await withTransaction(this.deps.db, async (c) => {
      await lockKey(c, `account:${o.account_id}`);
      const cur = (await getOrderRow(c, o.id, true))!;
      if (["filled", "cancelled", "expired"].includes(cur.state) && ["pending", "indeterminate"].includes(cur.reconcile_state)) {
        await this.confirmTerminal(c, cur, upstream);
        return;
      }
      if (!["unknown", "open", "partially_filled", "submitting"].includes(cur.state)) return;
      if (!upstream) {
        if (cur.state === "submitting") {
          await transition(c, this.deps.notifier, cur, "unknown", "reconciler", { unknown_since: new Date(), reconcile_state: "indeterminate" }, { reason: "submitting sans trace côté Polymarket" });
        } else if (cur.state === "unknown") {
          await c.query("UPDATE orders SET reconcile_state = 'indeterminate', last_reconciled_at = now() WHERE id = $1", [cur.id]);
        } else if ((cur.upstream_status ?? "").toLowerCase() === "matched") {
          // Accepté « matched » à la soumission (exécuté à l'arrivée) : Polymarket ne le renvoie pas via fetchOrder
          // (404 constaté en production). Ni exécuté ni annulé sur cette seule base : on attend les trades authentifiés
          // (ingérés en tête de chaque passage) ; réservation conservée ; au-delà du délai, absence rendue visible.
          await this.awaitTradesForMatched(c, cur);
        } else {
          // Ordre connu comme ouvert mais introuvable : divergence, aucune libération de réservation.
          await c.query("UPDATE orders SET reconcile_state = 'divergent', last_reconciled_at = now() WHERE id = $1", [cur.id]);
          await this.alert(c, cur, "divergence", "Ordre ouvert introuvable chez Polymarket : réservation conservée, vérification manuelle requise");
        }
        return;
      }
      await this.applyUpstream(c, cur, upstream);
    });
  }

  private async applyUpstream(c: Parameters<typeof getOrderRow>[0], cur: OrderRow, up: UpstreamOrder): Promise<void> {
    const status = up.status.toLowerCase();
    await c.query("UPDATE orders SET upstream_status = $2, order_id = COALESCE(order_id, $3), last_reconciled_at = now() WHERE id = $1", [cur.id, status, up.order_id]);
    let row = await recomputeOrder(c, cur.id);
    const failed = await c.query<{ n: string }>("SELECT COUNT(*) AS n FROM fills WHERE order_uuid = $1 AND settlement_status = 'failed'", [cur.id]);
    const hasFailed = Number(failed.rows[0]!.n) > 0;
    let target: OrderState;
    let reconcile = "ok";
    if (LIVE_STATUSES.has(status)) {
      target = activeStateFor(row);
      if (target === "filled") target = "partially_filled"; // encore live côté CLOB : attendre la confirmation
    } else if (status === "matched") {
      const upstreamFullyMatched = new D(up.size_matched).gte(up.original_size);
      const mine = activeStateFor(row);
      if (mine === "filled") target = "filled";
      else if (upstreamFullyMatched && hasFailed) {
        target = "cancelled";
        reconcile = "divergent";
      } else {
        target = mine === "open" && new D(up.size_matched).gt(0) ? "partially_filled" : mine;
        reconcile = "pending"; // fills pas encore ingérés
      }
    } else if (ENDED_STATUSES.has(status)) {
      const mine = activeStateFor(row);
      target = mine === "filled" ? "filled" : status === "expired" ? "expired" : "cancelled";
    } else {
      await c.query("UPDATE orders SET reconcile_state = 'divergent' WHERE id = $1", [cur.id]);
      await this.alert(c, row, `statut:${status}`, `Statut Polymarket inconnu (${status.slice(0, 40)}) : aucune action automatique`);
      return;
    }
    if (hasFailed) reconcile = "divergent";
    await c.query("UPDATE orders SET reconcile_state = $2, unknown_since = CASE WHEN $3 THEN NULL ELSE unknown_since END WHERE id = $1", [cur.id, reconcile, target !== "unknown"]);
    if (target !== row.state) {
      row = await transition(c, this.deps.notifier, row, target, "reconciler", {}, { upstream_status: status, size_matched: up.size_matched });
      await recomputeOrder(c, row.id);
    }
    if (reconcile === "divergent" && hasFailed) await this.alert(c, row, "settlement_failed", "Règlement échoué sur au moins un fill : quantité exécutée corrigée, vérification requise");
  }

  /**
   * Ordre terminé encore « pending » : aucune transition d'état, seulement la confirmation que les quantités exécutées
   * (fills non échoués) correspondent à celles de Polymarket. ok : égalité ; pending : fills pas encore tous ingérés ;
   * divergent : plus de parts chez DTrader que chez Polymarket, ou règlement échoué (alerte).
   */
  private async confirmTerminal(c: Parameters<typeof getOrderRow>[0], cur: OrderRow, up: UpstreamOrder | null): Promise<void> {
    if (!up) {
      await this.confirmByTrades(c, cur);
      return;
    }
    const status = up.status.toLowerCase();
    const agg = (
      await c.query<{ qty: string; failed: string }>(
        `SELECT COALESCE(SUM(quantity) FILTER (WHERE settlement_status <> 'failed'), 0)::text AS qty,
                COUNT(*) FILTER (WHERE settlement_status = 'failed')::text AS failed
           FROM fills WHERE order_uuid = $1`,
        [cur.id]
      )
    ).rows[0]!;
    const ours = new D(agg.qty);
    const theirs = new D(up.size_matched);
    const final = status === "matched" || ENDED_STATUSES.has(status);
    let reconcile: "ok" | "pending" | "divergent" = "pending";
    if (Number(agg.failed) > 0 || ours.gt(theirs)) reconcile = "divergent";
    else if (final && ours.eq(theirs)) reconcile = "ok";
    const detail =
      reconcile === "ok" ? `confirmé par l'ordre Polymarket : ${theirs.toFixed()} part(s) exécutée(s), égal aux fills`
      : reconcile === "pending" ? `en attente : ordre Polymarket ${status}, ${theirs.toFixed()} part(s) exécutée(s) contre ${ours.toFixed()} dans les fills`
      : Number(agg.failed) > 0 ? "règlement échoué sur au moins un fill" : `exécuté selon DTrader ${ours.toFixed()} > Polymarket ${theirs.toFixed()}`;
    await c.query("UPDATE orders SET reconcile_state = $2, upstream_status = $3, reconcile_detail = $4, last_reconciled_at = now() WHERE id = $1", [cur.id, reconcile, status, detail]);
    if (reconcile === "divergent" && ours.gt(theirs)) {
      await this.alert(c, cur, "quantite_divergente", `Exécuté selon DTrader ${ours.toFixed()} > Polymarket ${theirs.toFixed()} : vérification requise`);
    }
  }

  /**
   * Ordre terminé introuvable via fetchOrder (404). Le 404 seul ne prouve rien (ni exécution, ni annulation, ni absence
   * de fill) : seule preuve admise, les trades AUTHENTIFIÉS du compte rattachés à l'ordre par son identifiant (fills
   * ingérés), réglés « confirmed ». ok seulement si tous les fills sont confirmés et totalisent exactement la quantité
   * d'un ordre « filled » ; sinon en attente, divergent ou indéterminé, avec motif visible et alerte. Aucun état modifié.
   */
  private async confirmByTrades(c: Parameters<typeof getOrderRow>[0], cur: OrderRow): Promise<void> {
    const f = (
      await c.query<{ n: number; confirmed: number; failed: number; confirmed_qty: string; oldest_unsettled: Date | null }>(
        `SELECT COUNT(*)::int AS n,
                COUNT(*) FILTER (WHERE settlement_status = 'confirmed')::int AS confirmed,
                COUNT(*) FILTER (WHERE settlement_status = 'failed')::int AS failed,
                COALESCE(SUM(quantity) FILTER (WHERE settlement_status = 'confirmed'), 0)::text AS confirmed_qty,
                MIN(matched_at) FILTER (WHERE settlement_status NOT IN ('confirmed', 'failed')) AS oldest_unsettled
           FROM fills WHERE order_uuid = $1`,
        [cur.id]
      )
    ).rows[0]!;
    const qty = new D(cur.quantity);
    const confirmedQty = new D(f.confirmed_qty);
    const absent = "ordre introuvable via fetchOrder (404)";
    let reconcile: "ok" | "pending" | "divergent" | "indeterminate";
    let detail: string;
    let alert: { kind: string; message: string } | null = null;
    if (f.failed > 0) {
      reconcile = "divergent";
      detail = `${absent} ; règlement échoué sur ${f.failed} fill(s)`;
    } else if (cur.state === "filled" && f.n > 0 && f.confirmed === f.n) {
      if (confirmedQty.eq(qty)) {
        reconcile = "ok";
        detail = `confirmé par ${f.n} trade(s) authentifié(s) réglé(s) (confirmed) totalisant la quantité de l'ordre (${qty.toFixed()}) ; ${absent}`;
      } else if (confirmedQty.gt(qty)) {
        reconcile = "divergent";
        detail = `${absent} ; trades confirmés ${confirmedQty.toFixed()} > quantité de l'ordre ${qty.toFixed()}`;
        alert = { kind: "trades_excedent", message: `Trades confirmés (${confirmedQty.toFixed()}) supérieurs à la quantité de l'ordre (${qty.toFixed()}) : vérification requise` };
      } else {
        reconcile = "indeterminate";
        detail = `${absent} ; trades confirmés ${confirmedQty.toFixed()} < quantité ${qty.toFixed()} : fill manquant possible`;
        alert = { kind: "fill_manquant", message: `Ordre exécuté introuvable chez Polymarket et trades incomplets (${confirmedQty.toFixed()} / ${qty.toFixed()}) : vérification requise` };
      }
    } else if (cur.state === "filled" && f.n > f.confirmed) {
      const late = f.oldest_unsettled !== null && f.oldest_unsettled.getTime() < Date.now() - SETTLEMENT_ALERT_AFTER_MS;
      reconcile = late ? "indeterminate" : "pending";
      detail = `${absent} ; règlement en cours : ${f.n - f.confirmed} fill(s) non confirmé(s) sur ${f.n}${late ? " depuis plus d'1 h" : ""}`;
      if (late) alert = { kind: "reglement_non_confirme", message: "Règlement non confirmé depuis plus d'1 h pour un ordre introuvable chez Polymarket : vérification requise" };
    } else {
      // Annulé, expiré, ou « filled » sans fill : ni l'annulation ni l'absence d'autres exécutions ne sont prouvables.
      reconcile = "indeterminate";
      detail = `${absent} ; état ${cur.state} avec ${f.n} fill(s) (${confirmedQty.toFixed()} part(s) confirmée(s)) : non prouvable par les trades`;
      alert = { kind: "absence_non_resolue", message: `Ordre ${cur.state} introuvable chez Polymarket et non confirmable par les trades : vérification requise` };
    }
    await c.query("UPDATE orders SET reconcile_state = $2, reconcile_detail = $3, last_reconciled_at = now() WHERE id = $1", [cur.id, reconcile, detail]);
    if (alert) await this.alert(c, cur, alert.kind, alert.message);
  }

  /** Ordre accepté « matched » à la soumission, encore ouvert sans trade visible : attente bornée, puis absence visible. */
  private async awaitTradesForMatched(c: Parameters<typeof getOrderRow>[0], cur: OrderRow): Promise<void> {
    const since = cur.submitted_at ?? cur.updated_at;
    const late = since.getTime() < Date.now() - MATCHED_TRADES_GRACE_MS;
    const detail = late
      ? "accepté « matched » à la soumission, introuvable via fetchOrder (404) et aucun trade authentifié après 10 min : réservation conservée"
      : "accepté « matched » à la soumission ; trades authentifiés pas encore visibles ; réservation conservée";
    await c.query("UPDATE orders SET reconcile_state = $2, reconcile_detail = $3, last_reconciled_at = now() WHERE id = $1", [cur.id, late ? "indeterminate" : "pending", detail]);
    if (late) await this.alert(c, cur, "trades_absents", "Ordre accepté « matched » sans trade authentifié après 10 min (introuvable via fetchOrder) : réservation conservée, vérification requise");
  }

  /** Ingestion des trades (dédoublonnés) pour les ordres DTrader, côté taker et côté maker. */
  async ingestTrades(): Promise<{ inserted: number; updated: number }> {
    const { db, trading } = this.deps;
    // Fenêtre relue : 6 h avant le fill le plus récent ET au moins depuis le plus ancien fill dont le règlement n'est pas
    // définitif (matched, mined, retrying), pour suivre chaque exécution jusqu'à « confirmed » ou « failed » ; 14 j au plus.
    const since = await db.query<{ t: Date | null }>(
      `SELECT GREATEST(
                LEAST(MAX(matched_at) - interval '6 hours',
                      COALESCE(MIN(matched_at) FILTER (WHERE settlement_status IN ('matched', 'mined', 'retrying')) - interval '10 minutes', MAX(matched_at) - interval '6 hours')),
                now() - interval '14 days') AS t
         FROM fills WHERE account_id = $1`,
      [this.accountId]
    );
    const sinceEpoch = since.rows[0]!.t ? Math.floor(since.rows[0]!.t.getTime() / 1000) : null;
    const trades = await trading.listAccountTrades(sinceEpoch);
    const { rows: ours } = await db.query<{ id: string; key: string }>(
      `SELECT id, lower(COALESCE(order_id, precomputed_order_hash)) AS key FROM orders
        WHERE account_id = $1 AND COALESCE(order_id, precomputed_order_hash) IS NOT NULL`,
      [this.accountId]
    );
    const byKey = new Map(ours.map((r) => [r.key, r.id]));
    const touched = new Set<string>();
    const settlementFailed = new Set<string>();
    let inserted = 0;
    let updated = 0;
    for (const t of trades) {
      for (const leg of this.legsFor(t, byKey)) {
        const res = await withTransaction(db, async (c) => {
          // Ordre de verrouillage constant : verrou de compte PUIS ligne d'ordre (évite les interblocages).
          await lockKey(c, `account:${this.accountId}`);
          const order = (await getOrderRow(c, leg.orderUuid, true))!;
          return upsertFill(c, this.deps.notifier, {
            accountId: this.accountId,
            fillId: t.trade_id,
            order,
            price: leg.price,
            quantity: leg.quantity,
            fee: leg.role === "maker" ? "0" : null,
            liquidityRole: leg.role,
            settlementStatus: settlementFrom(t.status),
            upstreamStatus: t.status,
            txHash: t.tx_hash,
            matchedAt: t.matched_at ?? new Date().toISOString(),
            source: "clob_rest"
          });
        });
        if (res === "inserted") inserted++;
        if (res === "updated") updated++;
        if (res !== "unchanged") touched.add(leg.orderUuid);
        if (res !== "unchanged" && settlementFrom(t.status) === "failed") {
          settlementFailed.add(leg.orderUuid);
          await withTransaction(db, async (c) => {
            const order = (await getOrderRow(c, leg.orderUuid))!;
            await this.alert(c, order, `fill_failed:${t.trade_id}`, `Règlement ÉCHOUÉ pour le trade ${t.trade_id} : non comptabilisé comme exécution`);
          });
        }
      }
    }
    for (const uuid of touched) {
      await withTransaction(db, async (c) => {
        await lockKey(c, `account:${this.accountId}`);
        await getOrderRow(c, uuid, true);
        let row = await recomputeOrder(c, uuid);
        // Règlement échoué (même après « filled ») : exécution retirée par recomputeOrder, ordre marqué divergent
        // (l'alerte est déjà envoyée) ; l'état terminal n'est pas réécrit sans vérification.
        if (settlementFailed.has(uuid)) await c.query("UPDATE orders SET reconcile_state = 'divergent' WHERE id = $1", [uuid]);
        if (["open", "partially_filled"].includes(row.state)) {
          const target = activeStateFor(row);
          // « filled » seulement si toutes les parts sont exécutées avec un règlement non échoué.
          if (target !== row.state) {
            row = await transition(c, this.deps.notifier, row, target, "reconciler_trades");
            await recomputeOrder(c, row.id);
          }
        }
      });
    }
    return { inserted, updated };
  }

  private legsFor(t: UpstreamTrade, byKey: Map<string, string>) {
    const legs: { orderUuid: string; price: string; quantity: string; role: "maker" | "taker" }[] = [];
    if (t.taker_order_id) {
      const uuid = byKey.get(t.taker_order_id.toLowerCase());
      if (uuid) legs.push({ orderUuid: uuid, price: t.price, quantity: t.size, role: "taker" });
    }
    for (const m of t.maker_orders) {
      const uuid = byKey.get(m.order_id.toLowerCase());
      if (uuid) legs.push({ orderUuid: uuid, price: m.price, quantity: m.matched_amount, role: "maker" });
    }
    return legs;
  }

  private async alertStaleUnknown(): Promise<void> {
    const { rows } = await this.deps.db.query<OrderRow>(
      `SELECT * FROM orders WHERE state = 'unknown' AND unknown_since < now() - make_interval(secs => $1)`,
      [this.deps.unknownAlertAfterSeconds]
    );
    for (const o of rows) {
      await this.alert(this.deps.db, o, "unknown_stale", "Ordre à l'issue inconnue depuis trop longtemps. Trading à surveiller ; aucune resoumission automatique.");
    }
  }

  private async alert(q: Parameters<Notifier["emit"]>[0], o: OrderRow, kind: string, message: string): Promise<void> {
    const key = `alert:${o.id}:${kind}`;
    await this.deps.notifier.emit(q, "system.degraded", { component: "reconciliation", kind, message, order_uuid: o.id, client_order_id: o.client_order_id }, key);
    await this.deps.notifier.telegram(q, `ALERTE réconciliation (${kind}) - ordre ${o.client_order_id} : ${message}`, `tg:${key}`, { priority: "alerte" });
  }

  /** Instantanés de solde et de positions (source : Polymarket), et valorisation du portefeuille. */
  async snapshot(): Promise<void> {
    const { db, trading, market } = this.deps;
    // Même garantie que run() : l'instantané peut s'exécuter le premier au démarrage du worker.
    await db.query(`INSERT INTO accounts (id, mode, wallet_address) VALUES ($1, 'live', $2) ON CONFLICT DO NOTHING`, [this.accountId, trading.walletAddress]);
    const bal = await trading.getCollateralBalance();
    await db.query(`INSERT INTO balance_snapshots (account_id, as_of, collateral_base, allowances, source) VALUES ($1, now(), $2, $3, 'clob_balance_allowance')`, [
      this.accountId,
      bal.balanceBase,
      JSON.stringify(bal.allowances)
    ]);
    // Lecture coordonnée : réutilise une lecture partagée de moins de 30 s ; après un échec passager, reprise à la fin
    // de la pause commune dans ce même cycle (3 requêtes et 150 s d'attente au plus) ; JAMAIS de donnée périmée (en
    // échec : erreur classée, santé en erreur, aucun instantané inventé).
    const read = await this.positions.read(trading.walletAddress, READ_POLICIES.snapshot);
    const listing = read.listing;
    const positions = listing.positions;
    // L'instantané est daté de la LECTURE des positions (pas de son écriture) : la règle de fraîcheur (15 min) du
    // moteur de risque porte ainsi sur l'âge réel des données.
    const asOf = read.fetched_at;
    // Identifiants manquants (market_id) complétés depuis Gamma pour attribuer l'exposition par marché ; échec toléré.
    await enrichPositionMeta(db, market, positions, this.conditionCache);
    let value = new D(0);
    // Liste tronquée : instantané marqué incomplet (le seuil de perte journalière ne l'utilise pas).
    let complete = listing.complete;
    await withTransaction(db, async (c) => {
      await c.query("DELETE FROM position_snapshots WHERE account_id = $1", [this.accountId]);
      for (const p of positions) {
        if (!/^-?\d+(\.\d+)?$/.test(p.size)) continue;
        await c.query(`INSERT INTO position_snapshots (account_id, asset_id, condition_id, size, payload, as_of) VALUES ($1,$2,$3,$4,$5,$6)`, [
          this.accountId, p.asset_id, p.condition_id, p.size, JSON.stringify(p), asOf
        ]);
        if (p.current_value && /^-?\d+(\.\d+)?$/.test(p.current_value)) value = value.plus(p.current_value);
        else complete = false;
      }
      const cash = new D(bal.balanceBase).div(1_000_000);
      await c.query(
        `INSERT INTO portfolio_snapshots (account_id, as_of, cash, positions_value, equity, complete, details) VALUES ($1, $7, $2, $3, $4, $5, $6)`,
        [
          this.accountId, cash.toFixed(), value.toFixed(), cash.plus(value).toFixed(), complete,
          JSON.stringify({ source: "clob+data_api", positions: positions.length, listing_complete: listing.complete, positions_read: { origin: read.origin, fetched_at: read.fetched_at, age_seconds: read.age_seconds }, written_at: new Date().toISOString() }),
          asOf
        ]
      );
    });
  }
}
