import { D } from "../domain/decimal.js";
import type { Logger } from "../observability/logger.js";
import type { Db } from "../persistence/db.js";
import { lockKey, withTransaction } from "../persistence/db.js";
import type { MarketDataPort, TradingPort } from "../polymarket/port.js";
import { isTransientUpstream } from "../polymarket/port.js";
import type { PositionListing, UpstreamOrder, UpstreamTrade } from "../polymarket/types.js";
import { activeStateFor, getOrderRow, recomputeOrder, transition, upsertFill } from "../services/ledger.js";
import type { OrderRow, OrderState } from "../services/ledger.js";
import type { Notifier } from "../services/notifier.js";
import { ConditionLookupCache, enrichPositionMeta } from "../services/positions.js";
import { setHealth } from "./health.js";

type Settlement = "matched" | "mined" | "confirmed" | "retrying" | "failed";

export function settlementFrom(status: string): Settlement {
  switch (status.toUpperCase()) {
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
      /** Délais entre essais de lecture des positions pour un échec passager (défaut 5 s puis 15 s). */
      positionsRetryDelaysMs?: number[];
    }
  ) {}

  /**
   * Lecture des positions pour l'instantané : réessais ESPACÉS et bornés, uniquement pour un échec amont passager
   * (limite de débit, délai, transport, HTTP 429/5xx). Chaque échec est journalisé avec sa cause classée ; si tous
   * les essais échouent, l'erreur remonte (santé « error », alerte). Aucune donnée n'est inventée entre-temps.
   */
  private async readPositionsWithRetry(wallet: string): Promise<PositionListing> {
    const delays = this.deps.positionsRetryDelaysMs ?? [5_000, 15_000];
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.deps.market.getPositions(wallet);
      } catch (err) {
        if (attempt >= delays.length || !isTransientUpstream(err)) throw err;
        this.deps.logger.warn({ err, attempt: attempt + 1, retry_in_ms: delays[attempt] }, "instantané : lecture des positions en échec passager, nouvel essai");
        await new Promise((r) => setTimeout(r, delays[attempt]));
      }
    }
  }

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
         AND (state IN ('unknown','open','partially_filled') OR (state = 'submitting' AND updated_at < now() - interval '60 seconds'))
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
      if (!["unknown", "open", "partially_filled", "submitting"].includes(cur.state)) return;
      if (!upstream) {
        if (cur.state === "submitting") {
          await transition(c, this.deps.notifier, cur, "unknown", "reconciler", { unknown_since: new Date(), reconcile_state: "indeterminate" }, { reason: "submitting sans trace côté Polymarket" });
        } else if (cur.state === "unknown") {
          await c.query("UPDATE orders SET reconcile_state = 'indeterminate', last_reconciled_at = now() WHERE id = $1", [cur.id]);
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

  /** Ingestion des trades (dédoublonnés) pour les ordres DTrader, côté taker et côté maker. */
  async ingestTrades(): Promise<{ inserted: number; updated: number }> {
    const { db, trading } = this.deps;
    const since = await db.query<{ t: Date | null }>("SELECT MAX(matched_at) AS t FROM fills WHERE account_id = $1", [this.accountId]);
    const sinceEpoch = since.rows[0]!.t ? Math.floor(since.rows[0]!.t.getTime() / 1000) - 6 * 3600 : null;
    const trades = await trading.listAccountTrades(sinceEpoch);
    const { rows: ours } = await db.query<{ id: string; key: string }>(
      `SELECT id, lower(COALESCE(order_id, precomputed_order_hash)) AS key FROM orders
        WHERE account_id = $1 AND COALESCE(order_id, precomputed_order_hash) IS NOT NULL`,
      [this.accountId]
    );
    const byKey = new Map(ours.map((r) => [r.key, r.id]));
    const touched = new Set<string>();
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
    const listing = await this.readPositionsWithRetry(trading.walletAddress);
    const positions = listing.positions;
    // Identifiants manquants (market_id) complétés depuis Gamma pour attribuer l'exposition par marché ; échec toléré.
    await enrichPositionMeta(db, market, positions, this.conditionCache);
    let value = new D(0);
    // Liste tronquée : instantané marqué incomplet (le seuil de perte journalière ne l'utilise pas).
    let complete = listing.complete;
    await withTransaction(db, async (c) => {
      await c.query("DELETE FROM position_snapshots WHERE account_id = $1", [this.accountId]);
      for (const p of positions) {
        if (!/^-?\d+(\.\d+)?$/.test(p.size)) continue;
        await c.query(`INSERT INTO position_snapshots (account_id, asset_id, condition_id, size, payload, as_of) VALUES ($1,$2,$3,$4,$5, now())`, [
          this.accountId, p.asset_id, p.condition_id, p.size, JSON.stringify(p)
        ]);
        if (p.current_value && /^-?\d+(\.\d+)?$/.test(p.current_value)) value = value.plus(p.current_value);
        else complete = false;
      }
      const cash = new D(bal.balanceBase).div(1_000_000);
      await c.query(
        `INSERT INTO portfolio_snapshots (account_id, as_of, cash, positions_value, equity, complete, details) VALUES ($1, now(), $2, $3, $4, $5, $6)`,
        [this.accountId, cash.toFixed(), value.toFixed(), cash.plus(value).toFixed(), complete, JSON.stringify({ source: "clob+data_api", positions: positions.length, listing_complete: listing.complete })]
      );
    });
  }
}
