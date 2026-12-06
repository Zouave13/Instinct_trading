import { D, isDecimalString } from "../domain/decimal.js";
import type { Dec } from "../domain/decimal.js";
import type { Queryable } from "../persistence/db.js";
import type { UpstreamOrder } from "../polymarket/types.js";
import type { ExposureState } from "../risk/engine.js";
import type { Notifier } from "./notifier.js";
import { carriesMarketRisk, classifyPosition } from "./positions.js";

export const ACTIVE_STATES = ["validated", "submitting", "unknown", "open", "partially_filled"] as const;
export const TERMINAL_STATES = ["filled", "cancelled", "expired", "rejected"] as const;
export type OrderState = "received" | (typeof ACTIVE_STATES)[number] | (typeof TERMINAL_STATES)[number];

export function isActive(s: string): boolean {
  return (ACTIVE_STATES as readonly string[]).includes(s);
}
export function isTerminal(s: string): boolean {
  return (TERMINAL_STATES as readonly string[]).includes(s);
}

export type OrderRow = {
  id: string;
  account_id: string;
  client_order_id: string;
  principal_id: string | null;
  actor: string;
  channel: "api" | "telegram";
  mode: "paper" | "live";
  payload_hash: string;
  discovery_ref: string | null;
  market_id: string;
  condition_id: string | null;
  event_id: string | null;
  asset_id: string;
  asset_type: "token_id" | "position_id" | null;
  protocol_version: "v1" | "v2" | null;
  neg_risk: boolean | null;
  outcome_label: string | null;
  side: "buy" | "sell";
  limit_price: string;
  quantity: string;
  time_in_force: "GTC" | "GTD";
  expires_at: Date | null;
  post_only: boolean;
  strategy_id: string;
  decision_id: string;
  config_version: number | null;
  state: OrderState;
  upstream_status: string | null;
  order_id: string | null;
  precomputed_order_hash: string | null;
  signed_order: Record<string, unknown> | null;
  filled_quantity: string;
  filled_notional: string;
  /** null : frais inconnus (au moins un fill taker sans montant publié). */
  fees_paid: string | null;
  reserved_cash: string;
  reserved_shares: string;
  fee_rate_reserved: string;
  reject_code: string | null;
  reject_reason: string | null;
  cancel_requested_at: Date | null;
  cancel_state: string | null;
  reconcile_state: string;
  /** Motif de l'état de réconciliation (base de la confirmation ou absence non résolue). */
  reconcile_detail: string | null;
  unknown_since: Date | null;
  last_reconciled_at: Date | null;
  validated_at: Date | null;
  submitted_at: Date | null;
  request_id: string | null;
  created_at: Date;
  updated_at: Date;
};

const iso = (d: Date | null) => (d ? d.toISOString() : null);
const canon = (s: string) => new D(s).toFixed();

/** Représentation publique d'un ordre (API, Telegram, événements). */
export function presentOrder(o: OrderRow) {
  const filled = new D(o.filled_quantity);
  const remaining = D.max(new D(o.quantity).minus(filled), 0);
  return {
    order_uuid: o.id,
    client_order_id: o.client_order_id,
    order_id: o.order_id,
    precomputed_order_hash: o.precomputed_order_hash,
    account_id: o.account_id,
    mode: o.mode,
    simulated: o.mode === "paper",
    state: o.state,
    upstream_status: o.upstream_status,
    market_id: o.market_id,
    condition_id: o.condition_id,
    event_id: o.event_id,
    asset_id: o.asset_id,
    asset_type: o.asset_type,
    token_id: o.asset_type === "token_id" ? o.asset_id : null,
    position_id: o.asset_type === "position_id" ? o.asset_id : null,
    protocol_version: o.protocol_version,
    outcome_label: o.outcome_label,
    side: o.side,
    limit_price: canon(o.limit_price),
    quantity: canon(o.quantity),
    filled_quantity: filled.toFixed(),
    remaining_quantity: isActive(o.state) ? remaining.toFixed() : "0",
    average_fill_price: filled.gt(0) ? new D(o.filled_notional).div(filled).toDecimalPlaces(6).toFixed() : null,
    fees_paid: o.fees_paid === null ? null : canon(o.fees_paid),
    fees_status: o.fees_paid === null ? "inconnus" : "connus",
    /** Estimation par le barème du marché (frais taker réservés par part × parts exécutées) : JAMAIS un montant constaté. */
    fees_estimated_from_schedule: o.fees_paid === null ? new D(o.filled_quantity).mul(o.fee_rate_reserved).toDecimalPlaces(6).toFixed() : null,
    time_in_force: o.time_in_force,
    expires_at: iso(o.expires_at),
    post_only: o.post_only,
    strategy_id: o.strategy_id,
    decision_id: o.decision_id,
    config_version: o.config_version,
    reserved_cash: canon(o.reserved_cash),
    reserved_shares: canon(o.reserved_shares),
    reject_code: o.reject_code,
    reject_reason: o.reject_reason,
    cancel_state: o.cancel_state,
    reconcile_state: o.reconcile_state,
    reconcile_detail: o.reconcile_detail ?? null,
    unknown_since: iso(o.unknown_since),
    channel: o.channel,
    created_at: o.created_at.toISOString(),
    updated_at: o.updated_at.toISOString(),
    submitted_at: iso(o.submitted_at)
  };
}
export type PresentedOrder = ReturnType<typeof presentOrder>;

export async function getOrderRow(q: Queryable, uuid: string, forUpdate = false): Promise<OrderRow | null> {
  const { rows } = await q.query<OrderRow>(`SELECT * FROM orders WHERE id = $1${forUpdate ? " FOR UPDATE" : ""}`, [uuid]);
  return rows[0] ?? null;
}

/**
 * Machine à états des ordres. Les états finaux (filled, cancelled, expired, rejected) n'ont AUCUNE sortie : un
 * événement ancien ou une course entre l'API et la réconciliation ne peut pas faire revenir un ordre terminé.
 * partially_filled -> open : correction lorsqu'un fill est annulé (règlement échoué) alors que l'ordre vit encore.
 */
const NEXT_STATES: Record<OrderState, readonly OrderState[]> = {
  received: ["validated", "rejected"],
  validated: ["submitting", "open", "partially_filled", "filled", "rejected"],
  submitting: ["open", "partially_filled", "filled", "cancelled", "expired", "rejected", "unknown"],
  unknown: ["open", "partially_filled", "filled", "cancelled", "expired", "rejected"],
  open: ["partially_filled", "filled", "cancelled", "expired"],
  partially_filled: ["open", "filled", "cancelled", "expired"],
  filled: [],
  cancelled: [],
  expired: [],
  rejected: []
};

export function canTransition(from: OrderState, to: OrderState): boolean {
  return from === to || NEXT_STATES[from].includes(to);
}

export class IllegalTransitionError extends Error {
  constructor(
    readonly from: OrderState,
    readonly to: OrderState,
    readonly reason: "interdite" | "concurrente"
  ) {
    super(reason === "interdite" ? `Transition interdite ${from} -> ${to}` : `État modifié concurremment (attendu ${from})`);
    this.name = "IllegalTransitionError";
  }
}

/** Transition d'état journalisée + événement order.updated + notification Telegram (même transaction). */
export async function transition(
  q: Queryable,
  notifier: Notifier,
  order: OrderRow,
  to: OrderState,
  source: string,
  patch: Record<string, unknown> = {},
  details: Record<string, unknown> = {}
): Promise<OrderRow> {
  if (!canTransition(order.state, to)) throw new IllegalTransitionError(order.state, to, "interdite");
  const sets: string[] = ["state = $2", "updated_at = now()"];
  const vals: unknown[] = [order.id, to, order.state];
  for (const [k, val] of Object.entries(patch)) {
    if (!/^[a-z_]+$/.test(k)) throw new Error("colonne invalide");
    vals.push(val);
    sets.push(`${k} = $${vals.length}`);
  }
  // Garde de concurrence : l'état en base doit encore être celui lu par l'appelant.
  const { rows } = await q.query<OrderRow>(`UPDATE orders SET ${sets.join(", ")} WHERE id = $1 AND state = $3 RETURNING *`, vals);
  const updated = rows[0];
  if (!updated) throw new IllegalTransitionError(order.state, to, "concurrente");
  if (order.state !== to || Object.keys(details).length > 0) {
    await q.query(`INSERT INTO order_events (order_uuid, from_state, to_state, source, details) VALUES ($1,$2,$3,$4,$5)`, [
      order.id,
      order.state,
      to,
      source,
      JSON.stringify(details)
    ]);
  }
  if (order.state !== to) {
    const p = presentOrder(updated);
    await notifier.emit(q, "order.updated", { order: p, previous_state: order.state }, `order:${order.id}:${to}`);
    // « validated » est une étape interne (réservation) : pas de message Telegram dédié.
    // Priorité : ordre incertain = alerte ; exécutions jamais regroupées ; autres étapes regroupables en rafale.
    if (to !== "validated") {
      await notifier.telegram(q, formatOrderNotification(p, order.state), `tg:order:${order.id}:${to}`, {
        priority: to === "unknown" ? "alerte" : "ordre",
        coalescible: to !== "unknown" && to !== "filled" && to !== "partially_filled"
      });
    }
  }
  return updated;
}

const STATE_LABELS: Record<string, string> = {
  received: "REÇU",
  validated: "VALIDÉ (réservé, non soumis)",
  submitting: "SOUMISSION EN COURS",
  unknown: "INCERTAIN - réconciliation requise",
  open: "OUVERT",
  partially_filled: "PARTIELLEMENT EXÉCUTÉ",
  filled: "EXÉCUTÉ",
  cancelled: "ANNULÉ",
  expired: "EXPIRÉ",
  rejected: "REJETÉ"
};

export function formatOrderNotification(o: PresentedOrder, previous: string | null): string {
  const tag = o.simulated ? "[PAPER] " : "[LIVE] ";
  const lines = [
    `${tag}Ordre ${STATE_LABELS[o.state] ?? o.state}${previous ? ` (avant : ${previous})` : ""}`,
    `${o.side.toUpperCase()} ${o.quantity} @ ${o.limit_price} - ${o.outcome_label ?? "?"} (marché ${o.market_id})`,
    `Exécuté : ${o.filled_quantity}${o.average_fill_price ? ` @ moy. ${o.average_fill_price}` : ""} | restant : ${o.remaining_quantity}`,
    `Suivi : /track ${o.client_order_id}`
  ];
  if (o.reject_code) lines.push(`Motif : ${o.reject_code}${o.reject_reason ? ` - ${o.reject_reason}` : ""}`);
  if (o.state === "unknown") lines.push("Aucune nouvelle soumission automatique. Voir /orders et le runbook.");
  return lines.join("\n");
}

/**
 * Recalcule les agrégats d'un ordre depuis ses fills (hors règlements échoués) et ses réservations.
 * Réservation d'un ordre actif : BUY -> reliquat × (prix + frais/part réservés) ; SELL -> reliquat en parts.
 * Ordre terminal : réservation nulle.
 */
export async function recomputeOrder(q: Queryable, uuid: string): Promise<OrderRow> {
  const { rows } = await q.query<OrderRow>(
    `WITH agg AS (
       SELECT COALESCE(SUM(quantity), 0) AS qty, COALESCE(SUM(quantity * price), 0) AS notional,
              -- Frais inconnus (fill taker sans montant publié) : NULL, jamais 0 inventé.
              CASE WHEN COUNT(*) FILTER (WHERE fee IS NULL) > 0 THEN NULL ELSE COALESCE(SUM(fee), 0) END AS fees
         FROM fills WHERE order_uuid = $1 AND settlement_status <> 'failed'
     )
     UPDATE orders o SET
       filled_quantity = agg.qty,
       filled_notional = agg.notional,
       fees_paid = agg.fees,
       reserved_cash = CASE WHEN o.state IN ('validated','submitting','unknown','open','partially_filled') AND o.side = 'buy'
                            THEN GREATEST(o.quantity - agg.qty, 0) * (o.limit_price + o.fee_rate_reserved) ELSE 0 END,
       reserved_shares = CASE WHEN o.state IN ('validated','submitting','unknown','open','partially_filled') AND o.side = 'sell'
                            THEN GREATEST(o.quantity - agg.qty, 0) ELSE 0 END,
       updated_at = now()
     FROM agg WHERE o.id = $1 RETURNING o.*`,
    [uuid]
  );
  return rows[0]!;
}

/** État dérivé pour un ordre encore actif après prise en compte des fills. */
export function activeStateFor(o: OrderRow): OrderState {
  const filled = new D(o.filled_quantity);
  if (filled.gte(o.quantity)) return "filled";
  return filled.gt(0) ? "partially_filled" : "open";
}

export type FillInput = {
  accountId: string;
  fillId: string;
  order: OrderRow;
  price: string;
  quantity: string;
  fee: string | null;
  liquidityRole: "maker" | "taker" | null;
  settlementStatus: "matched" | "mined" | "confirmed" | "retrying" | "failed" | "simulated";
  upstreamStatus: string | null;
  txHash: string | null;
  matchedAt: string;
  source: string;
};

/**
 * Insère ou met à jour un fill (dédoublonné par (account, fill_id, order_id)).
 * Retourne "inserted", "updated" (changement de statut de règlement) ou "unchanged" (doublon).
 */
export async function upsertFill(q: Queryable, notifier: Notifier, f: FillInput): Promise<"inserted" | "updated" | "unchanged"> {
  const orderId = f.order.order_id ?? f.order.precomputed_order_hash ?? f.order.id;
  const existing = await q.query<{ settlement_status: string }>(
    "SELECT settlement_status FROM fills WHERE account_id = $1 AND fill_id = $2 AND order_id = $3 FOR UPDATE",
    [f.accountId, f.fillId, orderId]
  );
  const prev = existing.rows[0];
  let outcome: "inserted" | "updated" | "unchanged";
  if (!prev) {
    await q.query(
      `INSERT INTO fills (account_id, fill_id, order_id, order_uuid, market_id, condition_id, asset_id, side, price, quantity, fee, fee_currency,
                          liquidity_role, settlement_status, upstream_status, tx_hash, matched_at, source)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18)`,
      [
        f.accountId, f.fillId, orderId, f.order.id, f.order.market_id, f.order.condition_id, f.order.asset_id, f.order.side,
        f.price, f.quantity, f.fee, f.fee === null ? null : "pUSD", f.liquidityRole, f.settlementStatus, f.upstreamStatus, f.txHash, f.matchedAt, f.source
      ]
    );
    outcome = "inserted";
  } else if (prev.settlement_status !== f.settlementStatus) {
    // Un règlement confirmé ou échoué est définitif : on n'y revient pas.
    if (prev.settlement_status === "confirmed" || prev.settlement_status === "failed") return "unchanged";
    await q.query(
      `UPDATE fills SET settlement_status = $4, upstream_status = $5, tx_hash = COALESCE($6, tx_hash), updated_at = now()
        WHERE account_id = $1 AND fill_id = $2 AND order_id = $3`,
      [f.accountId, f.fillId, orderId, f.settlementStatus, f.upstreamStatus, f.txHash]
    );
    outcome = "updated";
  } else {
    return "unchanged";
  }
  await notifier.emit(
    q,
    "fill.updated",
    {
      fill: {
        fill_id: f.fillId,
        order_uuid: f.order.id,
        order_id: orderId,
        client_order_id: f.order.client_order_id,
        market_id: f.order.market_id,
        asset_id: f.order.asset_id,
        side: f.order.side,
        price: canon(f.price),
        quantity: canon(f.quantity),
        fee: f.fee,
        liquidity_role: f.liquidityRole,
        settlement_status: f.settlementStatus,
        simulated: f.settlementStatus === "simulated"
      }
    },
    `fill:${f.accountId}:${f.fillId}:${orderId}:${f.settlementStatus}`
  );
  return outcome;
}

/** Cash du ledger paper : apports - achats (montant + frais) + ventes (montant - frais). */
export async function paperCash(q: Queryable, accountId: string): Promise<Dec> {
  const { rows } = await q.query<{ cash: string }>(
    `SELECT (SELECT COALESCE(SUM(amount), 0) FROM paper_cash_movements WHERE account_id = $1)
          - (SELECT COALESCE(SUM(quantity * price + COALESCE(fee, 0)), 0) FROM fills WHERE account_id = $1 AND side = 'buy' AND settlement_status <> 'failed')
          + (SELECT COALESCE(SUM(quantity * price - COALESCE(fee, 0)), 0) FROM fills WHERE account_id = $1 AND side = 'sell' AND settlement_status <> 'failed')
          AS cash`,
    [accountId]
  );
  return new D(rows[0]!.cash);
}

export type LedgerPosition = { asset_id: string; market_id: string | null; event_id: string | null; size: Dec; cost_basis: Dec; avg_price: Dec | null };

/** Positions issues du ledger (fills non échoués), coût moyen pondéré. */
export async function ledgerPositions(q: Queryable, accountId: string): Promise<LedgerPosition[]> {
  const { rows } = await q.query<{ asset_id: string; market_id: string | null; event_id: string | null; buy_qty: string; buy_cost: string; sell_qty: string }>(
    `SELECT f.asset_id, MAX(o.market_id) AS market_id, MAX(o.event_id) AS event_id,
            COALESCE(SUM(CASE WHEN f.side = 'buy' THEN f.quantity END), 0) AS buy_qty,
            COALESCE(SUM(CASE WHEN f.side = 'buy' THEN f.quantity * f.price + COALESCE(f.fee, 0) END), 0) AS buy_cost,
            COALESCE(SUM(CASE WHEN f.side = 'sell' THEN f.quantity END), 0) AS sell_qty
       FROM fills f LEFT JOIN orders o ON o.id = f.order_uuid
      WHERE f.account_id = $1 AND f.settlement_status <> 'failed'
      GROUP BY f.asset_id`,
    [accountId]
  );
  return rows
    .map((r) => {
      const buyQty = new D(r.buy_qty);
      const size = buyQty.minus(r.sell_qty);
      const avg = buyQty.gt(0) ? new D(r.buy_cost).div(buyQty) : null;
      return { asset_id: r.asset_id, market_id: r.market_id, event_id: r.event_id, size, avg_price: avg, cost_basis: avg ? D.max(size, 0).mul(avg) : new D(0) };
    })
    .filter((p) => !p.size.eq(0));
}

/** Collecte de l'état d'exposition d'un compte (à appeler sous verrou de compte). */
/**
 * Ordres ouverts du wallet NON passés par DTrader (site Polymarket, autre outil) : ajoutés à l'exposition et
 * aux engagements pour ne pas sous-estimer le risque. BUY : reliquat × prix en cash engagé et en exposition
 * (marché/événement si l'asset est connu) ; SELL : parts engagées. Retourne le nombre d'ordres externes pris en compte.
 */
/** Ordres ouverts du wallet qui ne sont PAS des ordres DTrader (reconnus par order_id ou hash pré-calculé). */
export async function externalOpenOrders(q: Queryable, upstreamOpen: UpstreamOrder[]): Promise<UpstreamOrder[]> {
  const ids = upstreamOpen.map((o) => o.order_id).filter((x) => x.length > 0);
  if (ids.length === 0) return [];
  const lowered = ids.map((x) => x.toLowerCase());
  const known = new Set(
    (
      await q.query<{ k: string }>(
        `SELECT lower(order_id) AS k FROM orders WHERE lower(order_id) = ANY($1)
         UNION SELECT lower(precomputed_order_hash) FROM orders WHERE lower(precomputed_order_hash) = ANY($1)`,
        [lowered]
      )
    ).rows.map((r) => r.k)
  );
  return upstreamOpen.filter((o) => o.order_id && !known.has(o.order_id.toLowerCase()));
}

/** Cash engagé par des BUY ouverts hors DTrader (reliquat × prix), en décimal exact. */
export function externalBuyCommitment(external: UpstreamOrder[]): Dec {
  let total = new D(0);
  for (const o of external) {
    if (o.side !== "buy" || !isDecimalString(o.original_size) || !isDecimalString(o.size_matched) || !isDecimalString(o.price)) continue;
    total = total.plus(D.max(new D(o.original_size).minus(o.size_matched), 0).mul(o.price));
  }
  return total;
}

export async function addExternalOpenOrders(q: Queryable, exposure: ExposureState, upstreamOpen: UpstreamOrder[]): Promise<number> {
  // Un ordre DTrader encore « unknown » n'a pas toujours d'order_id confirmé : il est reconnu par son hash
  // pré-calculé (sinon il serait compté deux fois : réservation locale + ordre « externe »).
  const external = await externalOpenOrders(q, upstreamOpen);
  if (external.length === 0) return 0;
  const meta = new Map(
    (await q.query<{ asset_id: string; market_id: string; event_id: string | null }>(
      "SELECT asset_id, market_id, event_id FROM asset_meta WHERE asset_id = ANY($1)",
      [external.map((o) => o.asset_id)]
    )).rows.map((r) => [r.asset_id, r])
  );
  const add = (m: Map<string, Dec>, k: string | null | undefined, x: Dec) => {
    if (k) m.set(k, (m.get(k) ?? new D(0)).plus(x));
  };
  for (const o of external) {
    if (!isDecimalString(o.original_size) || !isDecimalString(o.size_matched) || !isDecimalString(o.price)) continue;
    const remaining = D.max(new D(o.original_size).minus(o.size_matched), 0);
    if (o.side === "buy") {
      const notional = remaining.mul(o.price);
      exposure.total = exposure.total.plus(notional);
      exposure.reservedCash = exposure.reservedCash.plus(notional);
      add(exposure.byMarket, meta.get(o.asset_id)?.market_id, notional);
      add(exposure.byEvent, meta.get(o.asset_id)?.event_id, notional);
    } else {
      add(exposure.reservedSharesByAsset, o.asset_id, remaining);
    }
  }
  return external.length;
}

export async function collectExposure(q: Queryable, accountId: string): Promise<ExposureState> {
  const byMarket = new Map<string, Dec>();
  const byEvent = new Map<string, Dec>();
  const reservedSharesByAsset = new Map<string, Dec>();
  let total = new D(0);
  let reservedCash = new D(0);
  const add = (m: Map<string, Dec>, k: string | null, x: Dec) => {
    if (k) m.set(k, (m.get(k) ?? new D(0)).plus(x));
  };

  const active = await q.query<{ side: string; market_id: string; event_id: string | null; asset_id: string; reserved_cash: string; reserved_shares: string }>(
    `SELECT side, market_id, event_id, asset_id, reserved_cash, reserved_shares FROM orders
      WHERE account_id = $1 AND state IN ('validated','submitting','unknown','open','partially_filled')`,
    [accountId]
  );
  for (const o of active.rows) {
    const rc = new D(o.reserved_cash);
    reservedCash = reservedCash.plus(rc);
    add(byMarket, o.market_id, rc);
    add(byEvent, o.event_id, rc);
    total = total.plus(rc);
    if (o.side === "sell") add(reservedSharesByAsset, o.asset_id, new D(o.reserved_shares));
  }

  // Exposition des positions : max(coût ledger, coût publié par l'instantané Data API) par asset.
  const ledger = await ledgerPositions(q, accountId);
  const perAsset = new Map<string, { cost: Dec; market: string | null; event: string | null }>();
  for (const p of ledger) perAsset.set(p.asset_id, { cost: p.cost_basis, market: p.market_id, event: p.event_id });
  // Instantané Data API (toutes les positions détenues). Attribution au marché : asset_meta de l'asset, sinon de tout
  // asset du même condition_id (un ordre exige une découverte, qui enregistre tous les outcomes de son marché : un
  // ordre sur un marché déjà détenu hors DTrader retrouve donc toujours cette position). Événement : asset_meta, sinon
  // l'event_id publié par le Data API.
  const snaps = await q.query<{ asset_id: string; size: string; payload: Record<string, unknown>; market_id: string | null; event_id: string | null }>(
    `SELECT s.asset_id, s.size::text AS size, s.payload,
            COALESCE(m.market_id, mc.market_id) AS market_id,
            COALESCE(m.event_id, NULLIF(s.payload->>'event_id', ''), mc.event_id) AS event_id
       FROM position_snapshots s
       LEFT JOIN asset_meta m ON m.asset_id = s.asset_id
       LEFT JOIN LATERAL (SELECT a.market_id, a.event_id FROM asset_meta a
                           WHERE s.condition_id IS NOT NULL AND lower(a.condition_id) = lower(s.condition_id)
                           ORDER BY a.updated_at DESC LIMIT 1) mc ON true
      WHERE s.account_id = $1`,
    [accountId]
  );
  let resolvedExcluded = 0;
  let costUpperBound = 0;
  let unattributed = 0;
  const num = (v: unknown) => (typeof v === "string" && /^-?\d+(\.\d+)?$/.test(v) ? new D(v) : null);
  for (const s of snaps.rows) {
    const payload = s.payload ?? {};
    const category = classifyPosition({
      status: typeof payload.status === "string" ? payload.status : null,
      current_value: typeof payload.current_value === "string" ? payload.current_value : null
    });
    // Marché résolu : plus aucun risque de marché (gain ou perte figés) ; ouverte ou statut inconnu : comptée.
    if (!carriesMarketRisk(category)) {
      resolvedExcluded++;
      perAsset.delete(s.asset_id);
      continue;
    }
    const known = [num(payload.total_cost), num(payload.entry_cost)].filter((x): x is Dec => x !== null);
    let cost: Dec;
    if (known.length > 0) cost = D.max(D.max(...known), 0);
    else {
      // Coût non publié : borne haute prudente, une part coûte au plus 1 pUSD (jamais 0 par défaut).
      cost = D.max(new D(s.size), 0);
      costUpperBound++;
    }
    if (!s.market_id) unattributed++;
    const cur = perAsset.get(s.asset_id);
    if (!cur) perAsset.set(s.asset_id, { cost, market: s.market_id, event: s.event_id });
    else {
      if (cost.gt(cur.cost)) cur.cost = cost;
      cur.market ??= s.market_id;
      cur.event ??= s.event_id;
    }
  }
  for (const v of perAsset.values()) {
    add(byMarket, v.market, v.cost);
    add(byEvent, v.event, v.cost);
    total = total.plus(v.cost);
  }

  const freq = await q.query<{ minute: string; day: string }>(
    `SELECT COUNT(*) FILTER (WHERE validated_at > now() - interval '1 minute') AS minute,
            COUNT(*) FILTER (WHERE validated_at > now() - interval '24 hours') AS day
       FROM orders WHERE account_id = $1 AND validated_at IS NOT NULL`,
    [accountId]
  );
  // Compte réel : fraîcheur et complétude du dernier instantané des positions (écrit par le worker toutes les 5 min).
  let positionsSnapshot: ExposureState["positionsSnapshot"];
  if (accountId.startsWith("live:")) {
    const ps = await q.query<{ as_of: Date; listing_complete: boolean | null }>(
      `SELECT as_of, COALESCE((details->>'listing_complete')::boolean, complete) AS listing_complete
         FROM portfolio_snapshots WHERE account_id = $1 ORDER BY as_of DESC LIMIT 1`,
      [accountId]
    );
    const r = ps.rows[0];
    positionsSnapshot = { asOf: r ? r.as_of.toISOString() : null, listingComplete: r ? r.listing_complete : null };
  }
  return {
    ...(positionsSnapshot ? { positionsSnapshot } : {}),
    byMarket,
    byEvent,
    total,
    reservedCash,
    reservedSharesByAsset,
    activeOrders: active.rows.length,
    ordersLastMinute: Number(freq.rows[0]!.minute),
    ordersLastDay: Number(freq.rows[0]!.day),
    positions: { resolvedExcluded, costUpperBound, unattributed }
  };
}

/** Perte du jour (fuseau donné) depuis les instantanés de portefeuille. */
export async function dailyLoss(q: Queryable, accountId: string, timezone: string): Promise<{ loss: Dec | null; fresh: boolean }> {
  const { rows } = await q.query<{ first_equity: string | null; last_equity: string | null; last_at: Date | null }>(
    `WITH today AS (
       SELECT equity, as_of FROM portfolio_snapshots
        WHERE account_id = $1 AND complete AND (as_of AT TIME ZONE $2)::date = (now() AT TIME ZONE $2)::date
     )
     SELECT (SELECT equity FROM today ORDER BY as_of ASC LIMIT 1) AS first_equity,
            (SELECT equity FROM today ORDER BY as_of DESC LIMIT 1) AS last_equity,
            (SELECT as_of FROM today ORDER BY as_of DESC LIMIT 1) AS last_at`,
    [accountId, timezone]
  );
  const r = rows[0]!;
  if (r.first_equity === null || r.last_equity === null || r.last_at === null) return { loss: null, fresh: false };
  const fresh = Date.now() - r.last_at.getTime() < 15 * 60 * 1000;
  return { loss: new D(r.first_equity).minus(r.last_equity), fresh };
}
