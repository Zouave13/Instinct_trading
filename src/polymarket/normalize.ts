import type { NormalizedMarket, NormalizedOutcome, ProtocolVersion, ResolutionMechanism } from "./types.js";

/** Accès défensif aux objets du SDK (les champs optionnels sont fréquents). */
export type Rec = Record<string, unknown>;

export function rec(v: unknown): Rec {
  return v !== null && typeof v === "object" ? (v as Rec) : {};
}
export function str(v: unknown): string | null {
  if (typeof v === "string") return v.length > 0 ? v : null;
  if (typeof v === "number" && Number.isFinite(v)) return String(v);
  if (typeof v === "bigint") return v.toString();
  return null;
}
export function bool(v: unknown): boolean | null {
  return typeof v === "boolean" ? v : null;
}
export function num(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

/**
 * Adresses officielles des contrats de résolution (docs.polymarket.com/resources/contracts.md,
 * consultée le 2026-12-03). Un marché résolu par une adresse inconnue est classé « unknown ».
 */
const RESOLVERS: Record<string, ResolutionMechanism> = {
  "0x157ce2d672854c848c9b79c49a8cc6cc89176a49": "uma_optimistic_oracle", // UmaCtfAdapter v3.1.0
  "0x6a9d222616c90fca5754cd1333cfd9b7fb6a4f74": "uma_optimistic_oracle", // UmaCtfAdapter v2.0.0 / « UMA Adapter »
  "0xcb1822859cef82cd2eb4e6276c7916e692995130": "uma_optimistic_oracle", // UmaCtfAdapter v1.0.0
  "0x000012e0009c84078c4924fba808a41b9f67527f": "uma_optimistic_oracle", // OOReporterModule (V2)
  "0xc12ec12e0000326890ca5560def5eb5c22b16814": "chainlink", // ChainlinkReporterModule (V2)
  "0x8ef9d6d668798b1f363b305d916f30739d2b0419": "eoa_reporter" // EOAReporterModule (V2)
};

export function resolutionMechanism(resolvedBy: string | null): ResolutionMechanism {
  if (!resolvedBy) return "unknown";
  return RESOLVERS[resolvedBy.toLowerCase()] ?? "unknown";
}

function isDecimalId(v: string | null): v is string {
  return v !== null && /^\d{1,90}$/.test(v);
}

/**
 * Sélection de l'identifiant de trading selon la version du protocole (docs « Protocol V2 API Migration ») :
 * v2 -> positionId ; v1 -> tokenId, même si les deux champs sont présents.
 * Un position_id n'est JAMAIS présenté comme token_id.
 */
export function selectOutcome(index: number, raw: Rec, version: ProtocolVersion | null): NormalizedOutcome {
  const label = str(raw.label) ?? (index === 0 ? "Yes" : "No");
  const tokenRaw = str(raw.tokenId);
  const positionRaw = str(raw.positionId);
  if (version === "v2") {
    const pid = isDecimalId(positionRaw) ? positionRaw : null;
    return {
      index,
      label,
      asset_id: pid,
      asset_type: pid ? "position_id" : null,
      token_id: null,
      position_id: pid,
      indicative_price: str(raw.price)
    };
  }
  if (version === "v1") {
    const tid = isDecimalId(tokenRaw) ? tokenRaw : null;
    return {
      index,
      label,
      asset_id: tid,
      asset_type: tid ? "token_id" : null,
      token_id: tid,
      position_id: null,
      indicative_price: str(raw.price)
    };
  }
  // Version absente ou non supportée : aucun identifiant de trading (refus explicite plus loin).
  return { index, label, asset_id: null, asset_type: null, token_id: null, position_id: null, indicative_price: str(raw.price) };
}

export function normalizeMarket(raw: unknown, eventHint?: { id?: string | null; slug?: string | null; title?: string | null }): NormalizedMarket {
  const m = rec(raw);
  const versionRaw = str(m.version);
  const version: ProtocolVersion | null = versionRaw === "v1" || versionRaw === "v2" ? versionRaw : null;
  const outcomes = rec(m.outcomes);
  const state = rec(m.state);
  const trading = rec(m.trading);
  const feeSchedule = rec(trading.feeSchedule);
  const resolution = rec(m.resolution);
  const metrics = rec(m.metrics);
  const prices = rec(m.prices);
  const events = Array.isArray(m.events) ? (m.events as unknown[]).map(rec) : [];
  const ev = events[0] ?? {};
  const slug = str(m.slug);
  const eventSlug = str(ev.slug) ?? eventHint?.slug ?? null;
  const resolvedBy = str(resolution.resolvedBy);
  const closed = bool(state.closed);
  // Gamma publie bestBid=0 / bestAsk=1 sur des marchés sans carnet : ces valeurs ne sont pas des prix.
  const placeholder = str(prices.bestBid) === "0" && str(prices.bestAsk) === "1";
  return {
    market_id: str(m.id) ?? "",
    slug,
    url: eventSlug && slug ? `https://polymarket.com/event/${eventSlug}/${slug}` : slug ? `https://polymarket.com/market/${slug}` : null,
    question: str(m.question),
    group_item_title: str(m.groupItemTitle),
    rules_text: str(m.description),
    resolution_source_url: str(resolution.source),
    condition_id: str(m.conditionId),
    question_id: str(resolution.questionId),
    event_id: str(ev.id) ?? eventHint?.id ?? null,
    event_slug: eventSlug,
    event_title: str(ev.title) ?? eventHint?.title ?? null,
    protocol_version: version,
    neg_risk: bool(state.negRisk),
    category: str(m.category),
    outcomes: [selectOutcome(0, rec(outcomes.yes), version), selectOutcome(1, rec(outcomes.no), version)],
    status: {
      active: bool(state.active),
      closed,
      archived: bool(state.archived),
      accepting_orders: bool(state.acceptingOrders),
      enable_order_book: bool(state.enableOrderBook)
    },
    start_date: str(state.startDate),
    end_date: str(state.endDate),
    closed_time: str(state.closedTime),
    resolution: {
      mechanism: resolutionMechanism(resolvedBy),
      resolved_by: resolvedBy,
      uma_resolution_status: str(resolution.umaResolutionStatus),
      v2_resolution_status: str(resolution.resolutionStatus),
      request_id: str(resolution.requestId)
    },
    trading: {
      tick_size: str(trading.minimumTickSize),
      min_order_size: str(trading.minimumOrderSize),
      seconds_delay: num(trading.secondsDelay),
      taker_delay_ms: num(trading.takerDelayMs),
      fees_enabled: bool(trading.feesEnabled),
      fee_type: str(trading.feeType),
      fee_rate: str(feeSchedule.rate),
      fee_exponent: num(feeSchedule.exponent),
      fee_taker_only: bool(feeSchedule.takerOnly)
    },
    metrics: {
      volume_total_usd: str(metrics.volume),
      volume_24h_usd: str(metrics.volume24hr),
      volume_1w_usd: str(metrics.volume1wk),
      liquidity_usd: str(metrics.liquidity)
    },
    indicative_prices: placeholder || closed === true
      ? { best_bid: null, best_ask: null, last_trade_price: str(prices.lastTradePrice), spread: null }
      : {
          best_bid: str(prices.bestBid),
          best_ask: str(prices.bestAsk),
          last_trade_price: str(prices.lastTradePrice),
          spread: str(prices.spread)
        }
  };
}

export function normSide(v: unknown): "buy" | "sell" {
  const s = String(v).toUpperCase();
  if (s === "BUY" || s === "0") return "buy";
  if (s === "SELL" || s === "1") return "sell";
  throw new Error("Side upstream inconnu");
}
