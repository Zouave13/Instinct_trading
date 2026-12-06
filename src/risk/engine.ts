import { D } from "../domain/decimal.js";
import type { Dec } from "../domain/decimal.js";
import type { ErrorCode } from "../domain/errors.js";
import type { RiskConfig } from "./config.js";
import { DISABLED } from "./config.js";

/**
 * Moteur de risque déterministe : fonction pure. Toutes les données (expositions, réservations,
 * solde, carnet) sont collectées par l'appelant SOUS VERROU de compte, ce qui rend la réservation atomique.
 */

export type RiskViolation = { ok: false; code: ErrorCode; rule: string; message: string; details?: Record<string, unknown> };
export type RiskOk = { ok: true; reservedCash: string; reservedShares: string; feePerShareReserved: string; notional: string };
export type RiskResult = RiskOk | RiskViolation;

export type ExposureState = {
  /** Exposition (coût d'acquisition des positions + réservations des achats actifs), par clé. */
  byMarket: Map<string, Dec>;
  byEvent: Map<string, Dec>;
  total: Dec;
  /** Somme des réservations cash des ordres actifs (BUY). */
  reservedCash: Dec;
  /** Parts réservées par les SELL actifs, par asset. */
  reservedSharesByAsset: Map<string, Dec>;
  activeOrders: number;
  ordersLastMinute: number;
  ordersLastDay: number;
  /** Diagnostic des positions détenues : résolues exclues, coût inconnu (borne haute size × 1), sans marché attribué. */
  positions?: { resolvedExcluded: number; costUpperBound: number; unattributed: number };
  /**
   * Compte réel uniquement : dernier instantané des positions détenues (Data API) et complétude de sa liste.
   * Absent en paper (le ledger fait foi).
   */
  positionsSnapshot?: { asOf: string | null; listingComplete: boolean | null };
};

/** Âge maximal de l'instantané des positions quand une limite d'exposition en dépend (3 cycles de 5 min). */
export const POSITIONS_SNAPSHOT_MAX_AGE_SECONDS = 900;

export type RiskInput = {
  config: RiskConfig;
  side: "buy" | "sell";
  marketId: string;
  eventId: string | null;
  assetId: string;
  strategyId: string;
  price: Dec;
  quantity: Dec;
  feePerShare: Dec;
  /** Cash disponible (solde réel en live, ledger en paper), null si inconnu. */
  cashBalance: Dec | null;
  /** Parts détenues sur l'asset (solde conditionnel réel en live, ledger en paper), null si inconnu. */
  sharesHeld: Dec | null;
  exposure: ExposureState;
  /** Perte du jour (positive = perte), null si pas d'instantané exploitable. */
  dailyLoss: Dec | null;
  dailyLossDataFresh: boolean;
  book: {
    bestBid: Dec | null;
    bestAsk: Dec | null;
    ageSeconds: number | null;
    depthNotional: Dec;
  };
  secondsToEnd: number | null;
  /** Horloge injectable (tests) ; défaut : Date.now(). */
  nowMs?: number;
};

function v(code: ErrorCode, rule: string, message: string, details?: Record<string, unknown>): RiskViolation {
  return { ok: false, code, rule, message, ...(details ? { details } : {}) };
}

function groupsFor(config: RiskConfig, marketId: string, eventId: string | null) {
  return config.correlated_groups.filter((g) => g.market_ids.includes(marketId) || (eventId !== null && g.event_ids.includes(eventId)));
}

/** Une limite d'exposition est active : l'achat dépend alors d'un instantané des positions récent et complet. */
export function isExposureLimitActive(config: RiskConfig): boolean {
  const L = config.limits;
  return (
    L.max_market_exposure !== DISABLED ||
    L.max_event_exposure !== DISABLED ||
    L.max_total_exposure !== DISABLED ||
    config.correlated_groups.some((g) => (g.max_exposure ?? L.max_group_exposure) !== DISABLED)
  );
}

export function evaluateRisk(i: RiskInput): RiskResult {
  const { config } = i;
  const L = config.limits;
  const T = config.technical;

  // Stratégies : liste fixe, ou dynamique (format validé à l'entrée, registre borné par l'appelant).
  if (config.strategies.mode === "registry" && !config.strategies.allowed.includes(i.strategyId)) {
    return v("limite_depassee", "strategy_not_allowed", "strategy_id non autorisé par la configuration de risque", { strategy_id: i.strategyId });
  }

  // Marchés : tous les marchés éligibles, ou whitelist (vide = aucun marché). Les ventes restent possibles partout
  // (réduction d'une position existante).
  if (i.side === "buy" && config.markets.mode === "whitelist") {
    const wl = config.markets;
    const allowed = wl.market_ids.includes(i.marketId) || (i.eventId !== null && wl.event_ids.includes(i.eventId));
    if (!allowed) return v("marche_non_autorise", "whitelist", "Marché absent de la whitelist", { market_id: i.marketId, event_id: i.eventId });
  }

  // Protection technique : fraîcheur du carnet (toujours active).
  if (i.book.ageSeconds === null || i.book.ageSeconds > T.max_book_age_seconds) {
    return v("donnees_perimees", "book_freshness", "Carnet absent ou trop ancien", { age_seconds: i.book.ageSeconds, max: T.max_book_age_seconds });
  }
  if (L.max_spread !== DISABLED) {
    if (i.book.bestBid === null || i.book.bestAsk === null) {
      return v("limite_depassee", "spread", "Carnet à un seul côté ou vide : spread non mesurable");
    }
    const spread = i.book.bestAsk.minus(i.book.bestBid);
    if (spread.gt(L.max_spread)) return v("limite_depassee", "spread", "Spread supérieur au maximum", { spread: spread.toFixed(), max: L.max_spread });
  }
  if (L.min_depth_notional !== DISABLED && i.book.depthNotional.lt(L.min_depth_notional)) {
    return v("limite_depassee", "depth", "Profondeur insuffisante", { depth_notional: i.book.depthNotional.toFixed(), min: L.min_depth_notional });
  }
  if (L.min_seconds_to_end !== DISABLED && i.secondsToEnd !== null && i.secondsToEnd < L.min_seconds_to_end) {
    return v("limite_depassee", "end_date_proximity", "Date de fin du marché trop proche", { seconds_to_end: i.secondsToEnd, min: L.min_seconds_to_end });
  }

  // Protection technique anti-boucle (toujours active, non financière), puis limites métier de nombre d'ordres.
  if (i.exposure.ordersLastMinute >= T.max_orders_per_minute) {
    return v("rate_limited", "orders_per_minute", "Anti-boucle : trop d'ordres validés dans la dernière minute (protection technique)", { max: T.max_orders_per_minute });
  }
  if (L.max_orders_per_day !== DISABLED && i.exposure.ordersLastDay >= L.max_orders_per_day) {
    return v("limite_depassee", "orders_per_day", "Nombre d'ordres maximal atteint (24 h)", { max: L.max_orders_per_day });
  }
  if (L.max_open_orders !== DISABLED && i.exposure.activeOrders + 1 > L.max_open_orders) {
    return v("limite_depassee", "max_open_orders", "Nombre maximal d'ordres actifs atteint", { active: i.exposure.activeOrders, max: L.max_open_orders });
  }

  const notional = i.price.mul(i.quantity);

  if (i.side === "sell") {
    // Pas de vente à découvert : les parts doivent être détenues ET non réservées par un autre SELL.
    if (i.sharesHeld === null) return v("donnees_perimees", "shares_unknown", "Solde de parts indisponible");
    const reserved = i.exposure.reservedSharesByAsset.get(i.assetId) ?? new D(0);
    const free = i.sharesHeld.minus(reserved);
    if (free.lt(i.quantity)) {
      return v("position_insuffisante", "no_short", "Parts disponibles insuffisantes (vente à découvert interdite)", {
        held: i.sharesHeld.toFixed(),
        reserved_by_open_sells: reserved.toFixed(),
        requested: i.quantity.toFixed()
      });
    }
    // Vente : aucun cash réservé ; le frais taker par part du barème est conservé pour l'estimation des frais (jamais réservé).
    return { ok: true, reservedCash: "0", reservedShares: i.quantity.toFixed(), feePerShareReserved: i.feePerShare.toFixed(), notional: notional.toFixed() };
  }

  // BUY : montant engagé = prix × quantité + frais taker maximum (réservés par prudence).
  const cost = notional.plus(i.feePerShare.mul(i.quantity));
  if (L.max_order_notional !== DISABLED && notional.gt(L.max_order_notional)) {
    return v("limite_depassee", "max_order_notional", "Montant de l'ordre supérieur au maximum", { notional: notional.toFixed(), max: L.max_order_notional });
  }
  // Les limites d'exposition s'appuient sur les positions détenues : si l'une est active, leur instantané doit être
  // récent ET complet (compte réel), sinon la limite est invérifiable et l'achat est refusé (jamais une exposition
  // sous-estimée). Plafonds désactivés : l'achat ne dépend pas des positions (cash réel relu à la soumission).
  const exposureLimitActive = isExposureLimitActive(config);
  const snap = i.exposure.positionsSnapshot;
  if (exposureLimitActive && snap) {
    const ageSeconds = snap.asOf ? ((i.nowMs ?? Date.now()) - Date.parse(snap.asOf)) / 1000 : null;
    if (ageSeconds === null || ageSeconds > POSITIONS_SNAPSHOT_MAX_AGE_SECONDS || snap.listingComplete !== true) {
      return v("donnees_perimees", "positions_snapshot", "Positions détenues non vérifiables (instantané absent, trop ancien ou liste incomplète) : limite d'exposition invérifiable", {
        snapshot_as_of: snap.asOf,
        listing_complete: snap.listingComplete,
        max_age_seconds: POSITIONS_SNAPSHOT_MAX_AGE_SECONDS
      });
    }
  }
  const mkt = (i.exposure.byMarket.get(i.marketId) ?? new D(0)).plus(cost);
  if (L.max_market_exposure !== DISABLED && mkt.gt(L.max_market_exposure)) {
    return v("limite_depassee", "max_market_exposure", "Exposition maximale par marché dépassée", { after: mkt.toFixed(), max: L.max_market_exposure });
  }
  if (i.eventId === null && L.max_event_exposure !== DISABLED) {
    // Fail-closed : sans événement connu, la limite par événement ne peut pas être vérifiée.
    return v("donnees_perimees", "event_unknown", "Événement du marché inconnu : limite par événement invérifiable (relancer une recherche)", { market_id: i.marketId });
  }
  if (i.eventId !== null) {
    const evt = (i.exposure.byEvent.get(i.eventId) ?? new D(0)).plus(cost);
    if (L.max_event_exposure !== DISABLED && evt.gt(L.max_event_exposure)) {
      return v("limite_depassee", "max_event_exposure", "Exposition maximale par événement dépassée", { after: evt.toFixed(), max: L.max_event_exposure });
    }
  }
  for (const g of groupsFor(config, i.marketId, i.eventId)) {
    let cur = new D(0);
    for (const [m, x] of i.exposure.byMarket) if (g.market_ids.includes(m)) cur = cur.plus(x);
    for (const [e, x] of i.exposure.byEvent) if (g.event_ids.includes(e)) cur = cur.plus(x);
    // Un marché peut figurer via son marché ET son événement : la double comptabilisation est conservatrice.
    const after = cur.plus(cost);
    const max = g.max_exposure ?? L.max_group_exposure;
    if (max !== DISABLED && after.gt(max)) {
      return v("limite_depassee", "max_group_exposure", "Exposition maximale du groupe corrélé dépassée", { group: g.id, after: after.toFixed(), max });
    }
  }
  const total = i.exposure.total.plus(cost);
  if (L.max_total_exposure !== DISABLED && total.gt(L.max_total_exposure)) {
    return v("limite_depassee", "max_total_exposure", "Exposition totale maximale dépassée", { after: total.toFixed(), max: L.max_total_exposure });
  }
  if (L.max_daily_loss !== DISABLED) {
    if (!i.dailyLossDataFresh || i.dailyLoss === null) {
      return v("donnees_perimees", "daily_loss_data", "Valorisation du portefeuille indisponible ou ancienne : seuil de perte non vérifiable");
    }
    if (i.dailyLoss.gte(L.max_daily_loss)) {
      return v("limite_depassee", "max_daily_loss", "Seuil de perte journalière atteint", { loss: i.dailyLoss.toFixed(), max: L.max_daily_loss });
    }
  }
  if (i.cashBalance === null) return v("donnees_perimees", "cash_unknown", "Solde de cash indisponible");
  const freeCash = i.cashBalance.minus(i.exposure.reservedCash).minus(cost);
  if (freeCash.lt(L.min_cash_reserve)) {
    return v("fonds_insuffisants", "cash_reserve", "Fonds insuffisants (réserve de cash incluse)", {
      balance: i.cashBalance.toFixed(),
      reserved_by_open_orders: i.exposure.reservedCash.toFixed(),
      order_cost: cost.toFixed(),
      min_cash_reserve: L.min_cash_reserve
    });
  }
  return { ok: true, reservedCash: cost.toFixed(), reservedShares: "0", feePerShareReserved: i.feePerShare.toFixed(), notional: notional.toFixed() };
}
