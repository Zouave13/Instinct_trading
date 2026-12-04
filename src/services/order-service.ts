import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import { D, isDecimalString, isMultipleOf, takerFeePerShare } from "../domain/decimal.js";
import type { Dec } from "../domain/decimal.js";
import { DTraderError } from "../domain/errors.js";
import type { ErrorCode } from "../domain/errors.js";
import { PAPER_MODEL_VERSION, simulateMarketable, wouldCross } from "../domain/paper-model.js";
import type { Logger } from "../observability/logger.js";
import type { Db, DbClient, Queryable } from "../persistence/db.js";
import { lockKey, withTransaction } from "../persistence/db.js";
import { getSystemState } from "../persistence/system-state.js";
import type { MarketDataPort, PostOrderOutcome, PreparedOrder, TradingPort } from "../polymarket/port.js";
import { UncertainSubmissionError } from "../polymarket/port.js";
import type { NormalizedMarket, OrderBookSnapshot, UpstreamOrder } from "../polymarket/types.js";
import { getActiveRiskConfig } from "../risk/config.js";
import { evaluateRisk } from "../risk/engine.js";
import type { RiskResult } from "../risk/engine.js";
import { registerStrategy } from "./strategies.js";
import type { Principal } from "../security/principals.js";
import { audit } from "../security/principals.js";
import {
  activeStateFor,
  collectExposure,
  dailyLoss,
  getOrderRow,
  isActive,
  isTerminal,
  ledgerPositions,
  addExternalOpenOrders,
  paperCash,
  presentOrder,
  recomputeOrder,
  transition,
  upsertFill
} from "./ledger.js";
import type { OrderRow, PresentedOrder } from "./ledger.js";
import type { LiveGateService } from "./live-gate.js";
import { bookMetrics, resolveDiscovery, upsertAssetMeta, upstream } from "./market-service.js";
import type { Notifier } from "./notifier.js";

export type Actor = { principal: Principal; channel: "api" | "telegram"; requestId: string; label: string };

const idRe = /^[A-Za-z0-9_.:-]+$/;
export const PlaceOrderSchema = z
  .object({
    client_order_id: z.string().regex(/^[A-Za-z0-9_-]{8,64}$/, "8 à 64 caractères [A-Za-z0-9_-]"),
    market_id: z.string().regex(/^\d{1,30}$/),
    asset_id: z.string().regex(/^\d{1,90}$/),
    asset_type: z.enum(["token_id", "position_id"]).optional(),
    discovery_ref: z.string().regex(/^disc_[A-Za-z0-9_-]{24}$/),
    side: z.enum(["buy", "sell"]),
    limit_price: z.string().max(32),
    quantity: z.string().max(40),
    time_in_force: z.enum(["GTC", "GTD"]).default("GTC"),
    expires_at: z.iso.datetime({ offset: true }).optional(),
    post_only: z.boolean().default(false),
    strategy_id: z.string().min(1).max(64).regex(idRe),
    decision_id: z.string().min(1).max(128).regex(idRe),
    // Échéance de la décision d'Instinct : au-delà, l'intention n'est plus exécutée (exclue du hash d'idempotence).
    decision_valid_until: z.iso.datetime({ offset: true }).optional()
  })
  .strict();
export type PlaceOrderInput = z.infer<typeof PlaceOrderSchema>;

export const CancelSchema = z
  .object({
    order_id: z.string().min(1).max(100).optional(),
    client_order_id: z.string().regex(/^[A-Za-z0-9_-]{8,64}$/).optional()
  })
  .strict()
  .refine((v) => (v.order_id === undefined) !== (v.client_order_id === undefined), "Fournir exactement un de order_id ou client_order_id");

export type PlaceResult = { status: 200 | 201 | 202; body: { order: PresentedOrder; idempotent_replay: boolean; warning?: { code: ErrorCode; message: string } } };

/** Hash métier canonique : discovery_ref, asset_type (simple assertion) et decision_valid_until en sont exclus. */
export function canonicalPayloadHash(i: PlaceOrderInput): string {
  const canonical = {
    v: 1,
    market_id: i.market_id,
    asset_id: i.asset_id,
    side: i.side,
    limit_price: new D(i.limit_price).toFixed(),
    quantity: new D(i.quantity).toFixed(),
    time_in_force: i.time_in_force,
    expires_at: i.expires_at ? new Date(i.expires_at).toISOString() : null,
    post_only: i.post_only,
    strategy_id: i.strategy_id,
    decision_id: i.decision_id
  };
  return createHash("sha256").update(JSON.stringify(canonical)).digest("hex");
}

/** Validation de forme (avant toute persistance) : aucun arrondi silencieux. */
export function validateShape(i: PlaceOrderInput): void {
  if (!isDecimalString(i.limit_price)) throw new DTraderError("prix_invalide", "limit_price doit être une chaîne décimale (ex. \"0.42\")");
  if (!isDecimalString(i.quantity)) throw new DTraderError("quantite_invalide", "quantity doit être une chaîne décimale (ex. \"10\")");
  const p = new D(i.limit_price);
  if (p.lte(0) || p.gte(1)) throw new DTraderError("prix_invalide", "limit_price doit être strictement entre 0 et 1");
  if (new D(i.quantity).lte(0)) throw new DTraderError("quantite_invalide", "quantity doit être > 0");
  if (i.time_in_force === "GTD" && !i.expires_at) throw new DTraderError("requete_invalide", "expires_at requis pour GTD");
  if (i.time_in_force === "GTC" && i.expires_at) throw new DTraderError("requete_invalide", "expires_at interdit pour GTC");
}

/** Refus d'upstream -> code DTrader (le message upstream est une donnée externe : tronqué). */
function mapUpstreamReject(r: Extract<PostOrderOutcome, { kind: "rejected" }>): { code: ErrorCode; reason: string } {
  const msg = r.message.slice(0, 200);
  if (r.code === "rate_limited") return { code: "rate_limited", reason: msg };
  if (r.code === "restricted") return { code: "restriction_geographique", reason: msg };
  if (r.code === "trading_unavailable" || r.code === "matching_engine_restarting") return { code: "upstream_indisponible", reason: msg };
  // « not enough balance / allowance » (message Polymarket ambigu) -> fonds_insuffisants.
  if (/balance|fund/i.test(msg)) return { code: "fonds_insuffisants", reason: msg };
  if (/allowance/i.test(msg)) return { code: "allowance_insuffisante", reason: msg };
  if (/tick|price/i.test(msg)) return { code: "prix_invalide", reason: msg };
  if (/size|amount|minimum/i.test(msg)) return { code: "quantite_invalide", reason: msg };
  if (/closed|resolved|not accepting/i.test(msg)) return { code: "marche_ferme", reason: msg };
  return { code: "requete_invalide", reason: `Refus Polymarket (${r.code}) : ${msg}` };
}

type Validated = { order: OrderRow; book: OrderBookSnapshot; feePerShare: Dec; market: NormalizedMarket };

export class OrderService {
  constructor(
    private readonly deps: {
      db: Db;
      logger: Logger;
      market: MarketDataPort;
      trading: TradingPort | null;
      notifier: Notifier;
      liveGate: LiveGateService;
      timezone: string;
    }
  ) {}

  private get db() {
    return this.deps.db;
  }

  async accountFor(mode: "paper" | "live"): Promise<string> {
    if (mode === "paper") {
      await this.db.query(`INSERT INTO accounts (id, mode) VALUES ('paper:default', 'paper') ON CONFLICT DO NOTHING`);
      return "paper:default";
    }
    const t = this.deps.trading;
    if (!t) throw new DTraderError("trading_suspendu", "Mode live sans signer configuré");
    const id = `live:${t.walletAddress.toLowerCase()}`;
    await this.db.query(`INSERT INTO accounts (id, mode, wallet_address) VALUES ($1, 'live', $2) ON CONFLICT DO NOTHING`, [id, t.walletAddress]);
    return id;
  }

  async placeOrder(actor: Actor, input: PlaceOrderInput): Promise<PlaceResult> {
    validateShape(input);
    const hash = canonicalPayloadHash(input);
    const sys = await getSystemState(this.db);
    if (sys.mode === "read_only") {
      throw new DTraderError("trading_suspendu", "DTrader est en mode read_only : aucun ordre n'est possible");
    }
    const accountId = await this.accountFor(sys.mode);

    // 1) Rejeu idempotent (avant tout contrôle d'état : un ordre existant reste consultable).
    const existing = await this.findByClientId(this.db, accountId, input.client_order_id);
    if (existing) return this.replay(actor, existing, hash);
    // Une décision échue n'est jamais exécutée (refus avant toute persistance ; un rejeu d'un ordre déjà reçu
    // renvoie au contraire son état courant, ci-dessus).
    if (input.decision_valid_until && Date.parse(input.decision_valid_until) <= Date.now()) {
      throw new DTraderError("decision_expiree", `Décision expirée depuis ${new Date(input.decision_valid_until).toISOString()} : ordre non soumis`);
    }
    if (sys.paused) throw new DTraderError("trading_suspendu", `Trading en pause (administrateur)${sys.pausedReason ? ` : ${sys.pausedReason}` : ""}`);
    // Une opération dont l'issue est inconnue ne se contourne pas avec un nouvel identifiant : tant qu'un ordre de la
    // MÊME décision est incertain (soumission en cours ou issue inconnue), aucun nouvel ordre pour cette décision.
    const pendingSame = await this.db.query<{ id: string; client_order_id: string; state: string }>(
      `SELECT id, client_order_id, state FROM orders WHERE account_id = $1 AND decision_id = $2 AND state IN ('submitting','unknown') LIMIT 1`,
      [accountId, input.decision_id]
    );
    if (pendingSame.rows[0]) {
      const p = pendingSame.rows[0];
      throw new DTraderError("etat_incompatible", "Un ordre de cette décision a une issue inconnue ou en cours : attendre sa réconciliation (aucun nouvel identifiant pour la contourner)", {
        retryable: true,
        details: { blocking_order_uuid: p.id, blocking_client_order_id: p.client_order_id, blocking_state: p.state, decision_id: input.decision_id }
      });
    }
    if (sys.agentSuspended) throw new DTraderError("trading_suspendu", `Trading suspendu par l'agent${sys.agentSuspendedReason ? ` : ${sys.agentSuspendedReason}` : ""}`);

    // 2) Persistance de l'intention (état received). Un seul gagnant en cas de requêtes concurrentes.
    const intent = await withTransaction(this.db, async (c) => {
      const ins = await c.query<OrderRow>(
        `INSERT INTO orders (id, account_id, client_order_id, principal_id, actor, channel, mode, payload_hash, request_payload,
                             discovery_ref, market_id, asset_id, side, limit_price, quantity, time_in_force, expires_at, post_only,
                             strategy_id, decision_id, state, request_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,'received',$21)
         ON CONFLICT (account_id, client_order_id) DO NOTHING RETURNING *`,
        [
          randomUUID(), accountId, input.client_order_id, actor.principal.id, actor.label, actor.channel, sys.mode, hash, JSON.stringify(input),
          input.discovery_ref, input.market_id, input.asset_id, input.side, input.limit_price, input.quantity, input.time_in_force,
          input.expires_at ?? null, input.post_only, input.strategy_id, input.decision_id, actor.requestId
        ]
      );
      const row = ins.rows[0];
      if (!row) return { created: false as const, row: (await this.findByClientId(c, accountId, input.client_order_id))! };
      await c.query(`INSERT INTO order_events (order_uuid, from_state, to_state, source, details) VALUES ($1, NULL, 'received', $2, '{}')`, [row.id, actor.channel]);
      await audit(c, { principalId: actor.principal.id, actor: actor.label, action: "order.received", requestId: actor.requestId, details: { order_uuid: row.id, client_order_id: row.client_order_id } });
      if (actor.channel === "api") {
        await this.deps.notifier.telegram(c, `[${sys.mode.toUpperCase()}] Ordre REÇU de ${actor.label} : ${input.side.toUpperCase()} ${input.quantity} @ ${input.limit_price} (marché ${input.market_id}, client_order_id ${input.client_order_id})`, `tg:order:${row.id}:received`, { priority: "ordre", coalescible: true });
      }
      return { created: true as const, row };
    });
    if (!intent.created) return this.replay(actor, intent.row, hash);

    // 3) Validation + réservation atomique sous verrou de compte.
    let validated: Validated;
    try {
      validated = await this.validateAndReserve(actor, intent.row, input, sys.mode);
    } catch (err) {
      await this.rejectIfReceived(intent.row.id, err);
      throw this.withOrderDetails(err, intent.row.id);
    }
    // 4) Soumission (paper : simulation ; live : un seul POST, sans retry).
    return sys.mode === "paper" ? this.submitPaper(validated) : this.submitLive(validated);
  }

  private async findByClientId(q: Queryable, accountId: string, clientOrderId: string): Promise<OrderRow | null> {
    const { rows } = await q.query<OrderRow>("SELECT * FROM orders WHERE account_id = $1 AND client_order_id = $2", [accountId, clientOrderId]);
    return rows[0] ?? null;
  }

  private replay(actor: Actor, row: OrderRow, hash: string): PlaceResult {
    if (row.payload_hash !== hash || (row.principal_id !== null && row.principal_id !== actor.principal.id)) {
      throw new DTraderError("idempotence_conflict", "client_order_id déjà utilisé avec un contenu différent", {
        details: { client_order_id: row.client_order_id, order_uuid: row.id }
      });
    }
    const order = presentOrder(row);
    if (row.state === "rejected") {
      const code = (row.reject_code ?? "requete_invalide") as ErrorCode;
      throw new DTraderError(code, row.reject_reason ?? "Ordre rejeté", { details: { order, idempotent_replay: true } });
    }
    const pending = row.state === "received" || row.state === "validated" || row.state === "submitting" || row.state === "unknown";
    return { status: pending ? 202 : 200, body: { order, idempotent_replay: true } };
  }

  private async rejectIfReceived(uuid: string, err: unknown): Promise<void> {
    const code: ErrorCode = err instanceof DTraderError ? err.code : "erreur_interne";
    const reason = err instanceof DTraderError ? err.message : "Erreur interne pendant la validation";
    await withTransaction(this.db, async (c) => {
      const row = await getOrderRow(c, uuid, true);
      if (row && row.state === "received") {
        await transition(c, this.deps.notifier, row, "rejected", "validation", { reject_code: code, reject_reason: reason.slice(0, 500) }, err instanceof DTraderError && err.details ? { rule: err.details.rule ?? null } : {});
      }
    });
    if (!(err instanceof DTraderError)) this.deps.logger.error({ err }, "erreur inattendue pendant la validation d'ordre");
  }

  private withOrderDetails(err: unknown, uuid: string): unknown {
    if (!(err instanceof DTraderError)) return new DTraderError("erreur_interne", "Erreur interne");
    return new DTraderError(err.code, err.message, { details: { ...(err.details ?? {}), order_uuid: uuid, state: "rejected" } });
  }

  private async validateAndReserve(actor: Actor, intent: OrderRow, input: PlaceOrderInput, mode: "paper" | "live"): Promise<Validated> {
    const disc = await resolveDiscovery(this.db, actor.principal.id, input.discovery_ref, input.market_id, input.asset_id);
    if (input.asset_type && input.asset_type !== disc.asset_type) {
      throw new DTraderError("asset_invalide", `asset_type incohérent : cet asset est un ${disc.asset_type}`);
    }

    // Revérification fraîche de l'éligibilité du marché et du rattachement marché / outcome / asset.
    const market = await upstream(this.deps.market.getMarket(input.market_id));
    if (!market) throw new DTraderError("marche_introuvable", "Marché introuvable");
    // fetchMarket (SDK 0.21) peut renvoyer events: [] : on retient l'événement connu à la découverte (recherche).
    const eventId = market.event_id ?? disc.event_id ?? null;
    const outcome = market.outcomes[disc.outcome_index];
    if (!outcome || outcome.asset_id !== input.asset_id || outcome.asset_type !== disc.asset_type || market.protocol_version !== disc.protocol_version) {
      throw new DTraderError("asset_invalide", "Le rattachement marché / outcome / asset a changé depuis la découverte : relancer une recherche");
    }
    const s = market.status;
    if (s.closed === true || s.archived === true || s.active === false || s.accepting_orders !== true || s.enable_order_book === false) {
      throw new DTraderError("marche_ferme", "Le marché n'accepte pas d'ordres", { details: { status: s } });
    }
    const secondsToEnd = market.end_date ? Math.floor((Date.parse(market.end_date) - Date.now()) / 1000) : null;

    const book = await upstream(this.deps.market.getOrderBook(input.asset_id));
    if (!book) throw new DTraderError("donnees_perimees", "Aucun carnet d'ordres pour cet asset");
    const tick = book.tick_size ?? market.trading.tick_size;
    const minSize = book.min_order_size ?? market.trading.min_order_size;
    if (!tick || !isDecimalString(tick)) throw new DTraderError("donnees_perimees", "Tick size indisponible");
    const price = new D(input.limit_price);
    const qty = new D(input.quantity);
    const tickD = new D(tick);
    if (!isMultipleOf(price, tickD) || price.lt(tickD) || price.gt(new D(1).minus(tickD))) {
      throw new DTraderError("prix_invalide", `limit_price doit être un multiple de ${tick} compris entre ${tick} et ${new D(1).minus(tickD).toFixed()} (aucun arrondi automatique)`, { details: { tick_size: tick } });
    }
    if (qty.decimalPlaces() > 2) throw new DTraderError("quantite_invalide", "quantity : au plus 2 décimales (aucun arrondi automatique)");
    if (minSize && isDecimalString(minSize) && qty.lt(minSize)) {
      throw new DTraderError("quantite_invalide", `quantity inférieure au minimum du marché (${minSize} parts)`, { details: { min_order_size: minSize } });
    }
    if (input.time_in_force === "GTD" && input.expires_at && Date.parse(input.expires_at) < Date.now() + 90_000) {
      throw new DTraderError("requete_invalide", "expires_at doit être au moins 90 s dans le futur (seuil de sécurité Polymarket d'une minute)");
    }
    if (input.post_only && wouldCross(input.side, price, book)) {
      throw new DTraderError("prix_invalide", "post_only : l'ordre croiserait le carnet");
    }
    let feePerShare = new D(0);
    if (!input.post_only && market.trading.fees_enabled === true) {
      const rate = market.trading.fee_rate;
      const exp = market.trading.fee_exponent;
      if (!rate || !isDecimalString(rate) || new D(rate).gt(1) || exp === null) {
        throw new DTraderError("donnees_perimees", "Barème de frais du marché illisible");
      }
      feePerShare = takerFeePerShare(price, new D(rate), exp);
    }

    // Soldes : réels (live) ou ledger (paper).
    let cash: Dec | null = null;
    let shares: Dec | null = null;
    let walletOpenOrders: UpstreamOrder[] = [];
    if (mode === "live") {
      const t = this.deps.trading!;
      const gate = await this.deps.liveGate.evaluate();
      if (!gate.can_activate) throw new DTraderError("trading_suspendu", "Prérequis du live non satisfaits", { details: { reasons: gate.blocking_reasons } });
      if (input.side === "buy" && !gate.buy_allowed) {
        throw new DTraderError("restriction_geographique", "Achats interdits (juridiction close-only ou compte en close-only)", { details: { warnings: gate.warnings } });
      }
      if (input.side === "buy") {
        const b = await upstream(t.getCollateralBalance());
        cash = new D(b.balanceBase).div(1_000_000);
      } else {
        const b = await upstream(t.getConditionalBalance(input.asset_id, disc.protocol_version));
        shares = new D(b.balanceBase).div(1_000_000);
      }
      // Ordres ouverts du compte (y compris hors DTrader) : lecture obligatoire ET complète, sinon refus (fail-closed)
      // plutôt qu'une exposition ou un engagement de cash sous-estimés. Le périmètre dépend du type de wallet.
      const view = await upstream(t.listOpenOrdersForRisk());
      if (!view.complete) {
        throw new DTraderError("vue_ordres_incomplete", "Ordres ouverts du compte non vérifiables en totalité : soumission refusée (contrôle du risque impossible)", {
          details: { method: view.method, scope: view.scope, api_keys: view.api_keys, limits: view.limits }
        });
      }
      walletOpenOrders = view.orders;
    }

    const cfg = await getActiveRiskConfig(this.db);
    const metrics = bookMetrics(book, cfg.config.technical.max_book_age_seconds);
    const depth = [...book.bids.slice(0, 5), ...book.asks.slice(0, 5)].reduce((acc, l) => acc.plus(new D(l.price).mul(l.size)), new D(0));

    const result = await withTransaction(this.db, async (c): Promise<Validated | { rejected: DTraderError }> => {
      await lockKey(c, `account:${intent.account_id}`);
      const row = await getOrderRow(c, intent.id, true);
      if (!row || row.state !== "received") throw new DTraderError("etat_incompatible", "Intention déjà traitée");
      if (mode === "paper") {
        cash = await paperCash(c, row.account_id);
        const pos = (await ledgerPositions(c, row.account_id)).find((p) => p.asset_id === input.asset_id);
        shares = pos ? D.max(pos.size, 0) : new D(0);
      }
      const exposure = await collectExposure(c, row.account_id);
      if (mode === "live") await addExternalOpenOrders(c, exposure, walletOpenOrders);
      const loss = await dailyLoss(c, row.account_id, this.deps.timezone);
      let risk: RiskResult = evaluateRisk({
        config: cfg.config,
        side: input.side,
        marketId: input.market_id,
        eventId,
        assetId: input.asset_id,
        strategyId: input.strategy_id,
        price,
        quantity: qty,
        feePerShare,
        cashBalance: cash,
        sharesHeld: shares,
        exposure,
        dailyLoss: loss.loss,
        dailyLossDataFresh: loss.fresh,
        book: {
          bestBid: metrics.best_bid ? new D(metrics.best_bid) : null,
          bestAsk: metrics.best_ask ? new D(metrics.best_ask) : null,
          ageSeconds: metrics.age_seconds,
          depthNotional: depth
        },
        secondsToEnd
      });
      // Stratégie : enregistrée pour l'attribution ; en mode dynamique, refus seulement si le registre borné est plein.
      if (risk.ok) risk = (await registerStrategy(c, cfg.config, input.strategy_id, row.principal_id ?? actor.principal.id)) ?? risk;
      if (!risk.ok) {
        // Le rejet et l'événement risk.triggered sont COMMITÉS (pas de rollback), puis l'erreur est levée hors transaction.
        await this.deps.notifier.emit(c, "risk.triggered", { rule: risk.rule, code: risk.code, message: risk.message, details: risk.details ?? {}, order_uuid: row.id, client_order_id: row.client_order_id, config_version: cfg.version }, `risk:${row.id}`);
        await transition(c, this.deps.notifier, row, "rejected", "risk", { reject_code: risk.code, reject_reason: risk.message, config_version: cfg.version }, { rule: risk.rule, ...(risk.details ?? {}) });
        return { rejected: new DTraderError(risk.code, risk.message, { details: { rule: risk.rule, config_version: cfg.version, ...(risk.details ?? {}) } }) };
      }
      await upsertAssetMeta(c, { ...market, event_id: eventId }, disc.outcome_index);
      const updated = await transition(c, this.deps.notifier, row, "validated", "risk", {
        condition_id: market.condition_id,
        event_id: eventId,
        asset_type: disc.asset_type,
        protocol_version: disc.protocol_version,
        neg_risk: market.neg_risk,
        outcome_label: outcome.label,
        config_version: cfg.version,
        fee_rate_reserved: risk.feePerShareReserved,
        reserved_cash: risk.reservedCash,
        reserved_shares: risk.reservedShares,
        validated_at: new Date()
      });
      return { order: updated, book, feePerShare, market };
    });
    if ("rejected" in result) throw result.rejected;
    return result;
  }

  private async submitPaper(v: Validated): Promise<PlaceResult> {
    const final = await withTransaction(this.db, async (c) => {
      await lockKey(c, `account:${v.order.account_id}`);
      let row = (await getOrderRow(c, v.order.id, true))!;
      const paperId = `paper:${row.id}`;
      await c.query("UPDATE orders SET order_id = $2, submitted_at = now(), upstream_status = 'simulated' WHERE id = $1", [row.id, paperId]);
      row = (await getOrderRow(c, row.id, true))!;
      const fills = row.post_only ? [] : simulateMarketable(row.side, new D(row.limit_price), new D(row.quantity), v.book);
      let i = 0;
      for (const f of fills) {
        await upsertFill(c, this.deps.notifier, {
          accountId: row.account_id,
          fillId: `paper:${row.id}:sub:${i++}`,
          order: row,
          price: f.price,
          quantity: f.quantity,
          fee: v.feePerShare.mul(f.quantity).toFixed(),
          liquidityRole: f.role,
          settlementStatus: "simulated",
          upstreamStatus: PAPER_MODEL_VERSION,
          txHash: null,
          matchedAt: new Date().toISOString(),
          source: PAPER_MODEL_VERSION
        });
      }
      row = await recomputeOrder(c, row.id);
      const target = activeStateFor(row);
      row = await transition(c, this.deps.notifier, row, target, "paper_engine", {}, { model: PAPER_MODEL_VERSION, book_hash: v.book.hash, simulated_fills: fills.length });
      if (target === "filled") row = await recomputeOrder(c, row.id);
      return row;
    });
    return { status: 201, body: { order: presentOrder(final), idempotent_replay: false } };
  }

  private async submitLive(v: Validated): Promise<PlaceResult> {
    const t = this.deps.trading!;
    let prepared: PreparedOrder;
    try {
      prepared = await t.prepareLimitOrder({
        assetId: v.order.asset_id,
        side: v.order.side,
        price: new D(v.order.limit_price).toFixed(),
        size: new D(v.order.quantity).toFixed(),
        expirationEpochSeconds: v.order.expires_at ? Math.floor(v.order.expires_at.getTime() / 1000) : null,
        postOnly: v.order.post_only
      });
    } catch (err) {
      // Rien n'a été envoyé : rejet sûr et libération de la réservation.
      this.deps.logger.error({ err, order_uuid: v.order.id }, "préparation/signature de l'ordre impossible");
      const row = await this.finalizeReject(v.order.id, "upstream_indisponible", "Préparation ou signature de l'ordre impossible (aucun envoi)");
      throw new DTraderError("upstream_indisponible", "Préparation de l'ordre impossible ; aucun ordre envoyé", { details: { order: presentOrder(row) } });
    }

    // Persistance AVANT l'appel externe : ordre signé + hash pré-calculé + état submitting.
    const submitting = await withTransaction(this.db, async (c) => {
      const row = (await getOrderRow(c, v.order.id, true))!;
      if (row.state !== "validated") throw new DTraderError("etat_incompatible", "Ordre déjà en cours de traitement");
      return transition(c, this.deps.notifier, row, "submitting", "live_executor", {
        signed_order: JSON.stringify(prepared.signedOrder),
        precomputed_order_hash: prepared.orderHash,
        submitted_at: new Date()
      });
    });

    let outcome: PostOrderOutcome;
    try {
      outcome = await t.postOrder(prepared);
    } catch (err) {
      if (!(err instanceof UncertainSubmissionError)) this.deps.logger.error({ err }, "erreur inattendue de soumission");
      const row = await withTransaction(this.db, async (c) => {
        const r = (await getOrderRow(c, submitting.id, true))!;
        // La réconciliation a déjà établi l'état réel : ne pas le remplacer par « unknown ».
        if (r.state !== "submitting") return r;
        const u = await transition(c, this.deps.notifier, r, "unknown", "live_executor", { unknown_since: new Date(), reconcile_state: "pending" }, { reason: "soumission_indeterminee" });
        await this.deps.notifier.emit(c, "system.degraded", { component: "order_submission", reason: "soumission_indeterminee", order_uuid: r.id }, `degraded:submit:${r.id}`);
        return u;
      });
      return {
        status: 202,
        body: {
          order: presentOrder(row),
          idempotent_replay: false,
          warning: { code: "soumission_indeterminee", message: "Issue de la soumission inconnue : réconciliation en cours, aucune resoumission automatique" }
        }
      };
    }

    if (outcome.kind === "rejected") {
      const mapped = mapUpstreamReject(outcome);
      const row = await this.finalizeReject(submitting.id, mapped.code, mapped.reason);
      throw new DTraderError(mapped.code, mapped.reason, { details: { order: presentOrder(row) } });
    }

    const final = await withTransaction(this.db, async (c) => {
      const r = (await getOrderRow(c, submitting.id, true))!;
      const matches = outcome.orderId.toLowerCase() === prepared.orderHash.toLowerCase();
      if (r.state !== "submitting" && r.state !== "unknown") {
        // Déjà avancé par la réconciliation (ex. exécuté) : seul l'identifiant manquant est complété.
        await c.query("UPDATE orders SET order_id = COALESCE(order_id, $2) WHERE id = $1", [r.id, outcome.orderId]);
        return (await getOrderRow(c, r.id))!;
      }
      const u = await transition(c, this.deps.notifier, r, "open", "live_executor", {
        order_id: outcome.orderId,
        upstream_status: outcome.status,
        reconcile_state: matches && outcome.status === "live" ? "ok" : "pending"
      }, { upstream_status: outcome.status, trade_ids: outcome.tradeIds, hash_matches: matches });
      if (!matches) {
        await this.deps.notifier.emit(c, "system.degraded", { component: "order_hash", reason: "hash pré-calculé différent de l'orderId Polymarket", order_uuid: r.id }, `degraded:hash:${r.id}`);
      }
      return u;
    });
    return { status: 201, body: { order: presentOrder(final), idempotent_replay: false } };
  }

  private async finalizeReject(uuid: string, code: ErrorCode, reason: string): Promise<OrderRow> {
    return withTransaction(this.db, async (c) => {
      const r = (await getOrderRow(c, uuid, true))!;
      if (r.state !== "validated" && r.state !== "submitting") {
        // Refus reçu alors que l'état a déjà évolué (réconciliation) : contradiction signalée, rien n'est écrasé.
        await c.query("UPDATE orders SET reconcile_state = 'divergent' WHERE id = $1", [r.id]);
        await this.deps.notifier.emit(c, "system.degraded", { component: "order_submission", reason: "refus_apres_evolution", order_uuid: r.id, state: r.state }, `degraded:reject:${r.id}`);
        return r;
      }
      const u = await transition(c, this.deps.notifier, r, "rejected", "live_executor", { reject_code: code, reject_reason: reason.slice(0, 500) });
      return recomputeOrder(c, u.id);
    });
  }

  // ---------------------------------------------------------------- consultation

  async findOrder(idOrHash: string): Promise<OrderRow> {
    let row: OrderRow | undefined;
    if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(idOrHash)) {
      row = (await this.db.query<OrderRow>("SELECT * FROM orders WHERE id = $1", [idOrHash])).rows[0];
    } else if (/^(0x[0-9a-fA-F]{64}|paper:[0-9a-f-]{36})$/.test(idOrHash)) {
      row = (await this.db.query<OrderRow>("SELECT * FROM orders WHERE order_id = $1 OR precomputed_order_hash = $1 LIMIT 1", [idOrHash])).rows[0];
    } else {
      throw new DTraderError("requete_invalide", "Identifiant d'ordre invalide (UUID DTrader, hash Polymarket 0x… ou paper:…)");
    }
    if (!row) throw new DTraderError("ordre_introuvable", "Ordre introuvable");
    return row;
  }

  async findByClientOrderId(clientOrderId: string): Promise<OrderRow> {
    if (!/^[A-Za-z0-9_-]{8,64}$/.test(clientOrderId)) throw new DTraderError("requete_invalide", "client_order_id invalide");
    const sys = await getSystemState(this.db);
    const { rows } = await this.db.query<OrderRow>(
      `SELECT * FROM orders WHERE client_order_id = $1 ORDER BY (mode = $2) DESC, created_at DESC LIMIT 1`,
      [clientOrderId, sys.mode === "live" ? "live" : "paper"]
    );
    if (!rows[0]) throw new DTraderError("ordre_introuvable", "Ordre introuvable");
    return rows[0];
  }

  // ---------------------------------------------------------------- annulation

  async cancel(actor: Actor, input: { order_id?: string | undefined; client_order_id?: string | undefined }) {
    const row = input.order_id ? await this.findOrder(input.order_id) : await this.findByClientOrderId(input.client_order_id!);
    // Un agent (Instinct) n'agit que sur ses propres ordres ; l'utilisateur (Telegram, administrateur) sur tous.
    if (actor.principal.kind === "agent" && row.principal_id !== null && row.principal_id !== actor.principal.id) {
      throw new DTraderError("acces_interdit", "Ordre d'un autre principal : annulation réservée à son auteur ou à l'administrateur");
    }
    await audit(this.db, { principalId: actor.principal.id, actor: actor.label, action: "order.cancel_requested", requestId: actor.requestId, details: { order_uuid: row.id } });
    if (row.state === "cancelled") return { order: presentOrder(row), cancel: "already_cancelled" as const };
    if (isTerminal(row.state)) throw new DTraderError("etat_incompatible", `Ordre dans un état terminal (${row.state})`, { details: { order: presentOrder(row) } });
    if (row.state === "received" || row.state === "validated") {
      throw new DTraderError("etat_incompatible", "Ordre en cours de validation/soumission : réessayer dans quelques secondes", { retryable: true, details: { order: presentOrder(row) } });
    }
    if (row.mode === "paper") {
      const updated = await withTransaction(this.db, async (c) => {
        await lockKey(c, `account:${row.account_id}`);
        const r = (await getOrderRow(c, row.id, true))!;
        if (!isActive(r.state)) return r;
        const u = await transition(c, this.deps.notifier, r, "cancelled", actor.channel, { cancel_state: "confirmed", cancel_requested_at: new Date() });
        return recomputeOrder(c, u.id);
      });
      return { order: presentOrder(updated), cancel: "confirmed" as const };
    }
    return this.cancelLive(actor, row);
  }

  private async cancelLive(actor: Actor, row: OrderRow) {
    const t = this.deps.trading;
    if (!t) throw new DTraderError("trading_suspendu", "Signer live non configuré : annulation impossible depuis DTrader");
    const target = row.order_id ?? row.precomputed_order_hash;
    if (!target) throw new DTraderError("etat_incompatible", "Aucun identifiant Polymarket connu pour cet ordre");
    await this.db.query("UPDATE orders SET cancel_requested_at = now(), cancel_state = 'requested', updated_at = now() WHERE id = $1", [row.id]);
    let res;
    try {
      res = await t.cancelOrder(target);
    } catch (err) {
      await this.db.query("UPDATE orders SET cancel_state = 'uncertain', reconcile_state = 'pending', updated_at = now() WHERE id = $1", [row.id]);
      this.deps.logger.warn({ err, order_uuid: row.id }, "annulation à l'issue incertaine");
      throw new DTraderError("upstream_indisponible", "Annulation à l'issue incertaine : réconciliation en cours", { details: { order_uuid: row.id } });
    }
    const updated = await withTransaction(this.db, async (c) => {
      await lockKey(c, `account:${row.account_id}`);
      const r = (await getOrderRow(c, row.id, true))!;
      if (res.canceled.map((x) => x.toLowerCase()).includes(target.toLowerCase())) {
        if (!isActive(r.state)) return r;
        const u = await transition(c, this.deps.notifier, r, "cancelled", actor.channel, { cancel_state: "confirmed", order_id: r.order_id ?? target });
        return recomputeOrder(c, u.id);
      }
      const reason = res.notCanceled[target] ?? Object.values(res.notCanceled)[0] ?? "non annulé";
      await c.query("UPDATE orders SET cancel_state = 'not_cancelled', reconcile_state = 'pending', updated_at = now() WHERE id = $1", [r.id]);
      await c.query(`INSERT INTO order_events (order_uuid, from_state, to_state, source, details) VALUES ($1,$2,$2,'cancel',$3)`, [r.id, r.state, JSON.stringify({ not_cancelled: reason.slice(0, 200) })]);
      return (await getOrderRow(c, r.id))!;
    });
    return { order: presentOrder(updated), cancel: updated.cancel_state === "confirmed" ? ("confirmed" as const) : ("not_cancelled" as const) };
  }

  /** Annule tous les ordres actifs du compte courant. Ne liquide AUCUNE position. */
  /**
   * Annulation groupée du PÉRIMÈTRE de l'appelant : ordres actifs enregistrés par DTrader pour le mode courant ET créés
   * par ce principal, annulés un par un. Ni les ordres d'un autre principal (Telegram, administrateur), ni ceux passés
   * hors DTrader. Aucune position n'est liquidée.
   */
  async cancelOwn(actor: Actor) {
    const sys = await getSystemState(this.db);
    const accountMode = sys.mode === "live" ? "live" : "paper";
    await audit(this.db, { principalId: actor.principal.id, actor: actor.label, action: "order.cancel_own", requestId: actor.requestId });
    const { rows } = await this.db.query<OrderRow>(
      `SELECT * FROM orders WHERE mode = $1 AND principal_id = $2 AND state IN ('unknown','open','partially_filled','submitting') ORDER BY created_at`,
      [accountMode, actor.principal.id]
    );
    const results: { order_uuid: string; client_order_id: string; result: string; state: string }[] = [];
    for (const r of rows) {
      try {
        const out = await this.cancel(actor, { order_id: r.id });
        results.push({ order_uuid: r.id, client_order_id: r.client_order_id, result: out.cancel, state: out.order.state });
      } catch (err) {
        results.push({ order_uuid: r.id, client_order_id: r.client_order_id, result: err instanceof DTraderError ? err.code : "erreur_interne", state: r.state });
      }
    }
    return { scope: "own_orders", principal: actor.label, mode: accountMode, attempted: rows.length, results };
  }

  async cancelAll(actor: Actor) {
    const sys = await getSystemState(this.db);
    await audit(this.db, { principalId: actor.principal.id, actor: actor.label, action: "order.cancel_all", requestId: actor.requestId });
    const results: { order_uuid: string; result: string }[] = [];
    const accountMode = sys.mode === "live" ? "live" : "paper";
    const { rows } = await this.db.query<OrderRow>(
      `SELECT * FROM orders WHERE mode = $1 AND state IN ('unknown','open','partially_filled','submitting') ORDER BY created_at`,
      [accountMode]
    );
    // Périmètre STRICT : uniquement les ordres actifs enregistrés par DTrader pour le mode courant, annulés un par
    // un par leur identifiant. Aucun « cancel all » Polymarket : avec un signer propriétaire, il annulerait aussi
    // les ordres passés hors DTrader (site, autre outil). Aucune position n'est liquidée.
    for (const r of rows) {
      try {
        const out = await this.cancel(actor, { order_id: r.id });
        results.push({ order_uuid: r.id, result: out.cancel });
      } catch (err) {
        results.push({ order_uuid: r.id, result: err instanceof DTraderError ? err.code : "erreur_interne" });
      }
    }
    return { mode: accountMode, attempted: rows.length, results };
  }

  // ---------------------------------------------------------------- reprise après arrêt

  /**
   * Reprise au démarrage : aucune resoumission. received/validated anciens -> rejected (jamais envoyés) ;
   * submitting ancien -> unknown (peut avoir été reçu par Polymarket) puis réconciliation par hash.
   */
  async recoverInterrupted(olderThanSeconds = 120): Promise<{ rejected: number; unknown: number }> {
    let rejected = 0;
    let unknown = 0;
    const { rows } = await this.db.query<OrderRow>(
      `SELECT * FROM orders WHERE state IN ('received','validated','submitting') AND updated_at < now() - make_interval(secs => $1)`,
      [olderThanSeconds]
    );
    for (const r of rows) {
      await withTransaction(this.db, async (c: DbClient) => {
        await lockKey(c, `account:${r.account_id}`);
        const cur = (await getOrderRow(c, r.id, true))!;
        if (cur.state === "received" || cur.state === "validated") {
          const u = await transition(c, this.deps.notifier, cur, "rejected", "recovery", {
            reject_code: "erreur_interne",
            reject_reason: "Traitement interrompu avant soumission (aucun ordre envoyé)"
          });
          await recomputeOrder(c, u.id);
          rejected++;
        } else if (cur.state === "submitting") {
          await transition(c, this.deps.notifier, cur, "unknown", "recovery", { unknown_since: new Date(), reconcile_state: "pending" }, { reason: "interrompu pendant la soumission" });
          unknown++;
        }
      });
    }
    return { rejected, unknown };
  }
}
