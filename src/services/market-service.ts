import { randomBytes } from "node:crypto";
import { D } from "../domain/decimal.js";
import { DTraderError } from "../domain/errors.js";
import type { Db, Queryable } from "../persistence/db.js";
import type { MarketDataPort } from "../polymarket/port.js";
import { UpstreamUnavailableError } from "../polymarket/port.js";
import type { NormalizedMarket, OrderBookSnapshot } from "../polymarket/types.js";
import { getActiveRiskConfig } from "../risk/config.js";

export type DiscoveryAsset = {
  ref: string;
  market_id: string;
  asset_id: string;
  asset_type: "token_id" | "position_id";
  outcome_index: number;
  outcome_label: string;
  condition_id: string | null;
  event_id: string | null;
  protocol_version: "v1" | "v2";
  neg_risk: boolean | null;
};

export async function upstream<T>(p: Promise<T>): Promise<T> {
  try {
    return await p;
  } catch (err) {
    if (err instanceof UpstreamUnavailableError) throw new DTraderError("upstream_indisponible", "Polymarket indisponible, réessayer plus tard", { cause: err, details: { upstream: err.upstream } });
    throw err;
  }
}

/** Enregistre ce qui a été montré à un principal : base de la provenance obligatoire des ordres. */
export async function recordDiscovery(
  q: Queryable,
  input: { principalId: string; source: "search" | "market_detail" | "telegram"; query: string | null; ttlSeconds: number; markets: NormalizedMarket[] }
): Promise<{ ref: string; expires_at: string }> {
  const ref = `disc_${randomBytes(18).toString("base64url")}`;
  const { rows } = await q.query<{ expires_at: Date }>(
    `INSERT INTO discovery_refs (ref, principal_id, source, query, expires_at)
     VALUES ($1, $2, $3, $4, now() + make_interval(secs => $5)) RETURNING expires_at`,
    [ref, input.principalId, input.source, input.query, input.ttlSeconds]
  );
  for (const m of input.markets) {
    if (!m.protocol_version || !m.market_id) continue;
    for (const o of m.outcomes) {
      if (!o.asset_id || !o.asset_type) continue;
      await q.query(
        `INSERT INTO discovery_assets (ref, market_id, asset_id, asset_type, outcome_index, outcome_label, condition_id, event_id, protocol_version, neg_risk)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT DO NOTHING`,
        [ref, m.market_id, o.asset_id, o.asset_type, o.index, o.label, m.condition_id, m.event_id, m.protocol_version, m.neg_risk]
      );
      await upsertAssetMeta(q, m, o.index);
    }
  }
  return { ref, expires_at: rows[0]!.expires_at.toISOString() };
}

export async function upsertAssetMeta(q: Queryable, m: NormalizedMarket, outcomeIndex: number): Promise<void> {
  const o = m.outcomes[outcomeIndex];
  if (!o?.asset_id || !o.asset_type || !m.protocol_version) return;
  await q.query(
    `INSERT INTO asset_meta (asset_id, asset_type, protocol_version, market_id, condition_id, event_id, outcome_index, outcome_label, question, end_date, neg_risk, updated_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11, now())
     ON CONFLICT (asset_id) DO UPDATE SET asset_type = EXCLUDED.asset_type, protocol_version = EXCLUDED.protocol_version,
       market_id = EXCLUDED.market_id, condition_id = EXCLUDED.condition_id, event_id = COALESCE(EXCLUDED.event_id, asset_meta.event_id),
       outcome_index = EXCLUDED.outcome_index, outcome_label = EXCLUDED.outcome_label, question = EXCLUDED.question,
       end_date = EXCLUDED.end_date, neg_risk = EXCLUDED.neg_risk, updated_at = now()`,
    [o.asset_id, o.asset_type, m.protocol_version, m.market_id, m.condition_id, m.event_id, o.index, o.label, m.question, m.end_date, m.neg_risk]
  );
}

/**
 * Vérifie la provenance : le discovery_ref appartient au principal, n'est pas expiré, et contient
 * exactement le couple (market_id, asset_id). Un ref d'un autre principal est indiscernable d'un ref inconnu.
 */
export async function resolveDiscovery(q: Queryable, principalId: string, ref: string, marketId: string, assetId: string): Promise<DiscoveryAsset> {
  const { rows } = await q.query<{ principal_id: string; expired: boolean }>(
    "SELECT principal_id, expires_at <= now() AS expired FROM discovery_refs WHERE ref = $1",
    [ref]
  );
  const r = rows[0];
  if (!r || r.principal_id !== principalId) {
    throw new DTraderError("asset_non_decouvert", "discovery_ref inconnu pour ce principal : rechercher le marché via /v1/markets/search ou /v1/market/{market_id}");
  }
  if (r.expired) throw new DTraderError("discovery_expiree", "discovery_ref expiré : relancer une recherche ou consulter le marché");
  const a = await q.query<DiscoveryAsset>(
    `SELECT ref, market_id, asset_id, asset_type, outcome_index, outcome_label, condition_id, event_id, protocol_version, neg_risk
       FROM discovery_assets WHERE ref = $1 AND market_id = $2 AND asset_id = $3`,
    [ref, marketId, assetId]
  );
  const asset = a.rows[0];
  if (!asset) {
    throw new DTraderError("asset_non_decouvert", "Ce couple (market_id, asset_id) n'a pas été présenté avec ce discovery_ref");
  }
  return asset;
}

export type AssetParam = { assetId: string; via: "asset_id" | "token_id" };

/** Résout les paramètres asset_id / token_id sans jamais confondre token_id et position_id. */
export async function resolveAssetParam(q: Queryable, params: { asset_id?: string | undefined; token_id?: string | undefined }): Promise<AssetParam & { meta: AssetMeta | null }> {
  const { asset_id, token_id } = params;
  if (asset_id === undefined && token_id === undefined) throw new DTraderError("requete_invalide", "asset_id (ou token_id pour un marché v1) requis");
  if (asset_id !== undefined && !/^\d{1,90}$/.test(asset_id)) throw new DTraderError("asset_invalide", "asset_id doit être un entier décimal");
  if (token_id !== undefined && !/^\d{1,90}$/.test(token_id)) throw new DTraderError("token_invalide", "token_id doit être un entier décimal");
  if (asset_id !== undefined && token_id !== undefined && asset_id !== token_id) {
    throw new DTraderError("requete_invalide", "Requête ambiguë : asset_id et token_id différents");
  }
  const id = (asset_id ?? token_id)!;
  const meta = await getAssetMeta(q, id);
  if (token_id !== undefined && meta?.asset_type === "position_id") {
    throw new DTraderError("token_invalide", "Cet identifiant est un position_id (Protocol V2), pas un token_id : utiliser asset_id");
  }
  return { assetId: id, via: asset_id !== undefined ? "asset_id" : "token_id", meta };
}

export type AssetMeta = {
  asset_id: string;
  asset_type: "token_id" | "position_id";
  protocol_version: "v1" | "v2";
  market_id: string;
  condition_id: string | null;
  event_id: string | null;
  outcome_index: number | null;
  outcome_label: string | null;
  question: string | null;
  end_date: string | null;
};

export async function getAssetMeta(q: Queryable, assetId: string): Promise<AssetMeta | null> {
  const { rows } = await q.query<AssetMeta & { end_date: Date | null }>(
    `SELECT asset_id, asset_type, protocol_version, market_id, condition_id, event_id, outcome_index, outcome_label, question, end_date
       FROM asset_meta WHERE asset_id = $1`,
    [assetId]
  );
  const r = rows[0];
  return r ? { ...r, end_date: r.end_date ? new Date(r.end_date).toISOString() : null } : null;
}

export function assetIdFields(meta: { asset_type: "token_id" | "position_id" } | null, assetId: string) {
  return {
    asset_id: assetId,
    asset_type: meta?.asset_type ?? null,
    token_id: meta?.asset_type === "token_id" ? assetId : null,
    position_id: meta?.asset_type === "position_id" ? assetId : null
  };
}

export function bookMetrics(book: OrderBookSnapshot | null, maxAgeSeconds: number, now = Date.now()) {
  if (!book) {
    return { best_bid: null, best_ask: null, spread: null, midpoint: null, as_of: null, stale: true, age_seconds: null };
  }
  const bestBid = book.bids[0]?.price ?? null;
  const bestAsk = book.asks[0]?.price ?? null;
  const spread = bestBid !== null && bestAsk !== null ? new D(bestAsk).minus(bestBid).toFixed() : null;
  const midpoint = bestBid !== null && bestAsk !== null ? new D(bestAsk).plus(bestBid).div(2).toFixed() : null;
  const asOf = book.upstream_timestamp_ms !== null ? new Date(book.upstream_timestamp_ms).toISOString() : null;
  const age = book.upstream_timestamp_ms !== null ? Math.max(0, (now - book.upstream_timestamp_ms) / 1000) : null;
  return {
    best_bid: bestBid,
    best_ask: bestAsk,
    spread,
    midpoint,
    as_of: asOf,
    stale: age === null || age > maxAgeSeconds,
    age_seconds: age === null ? null : Math.round(age * 10) / 10
  };
}

export class MarketService {
  constructor(
    private readonly db: Db,
    private readonly market: MarketDataPort,
    private readonly discoveryTtlSeconds: number
  ) {}

  async search(principalId: string, query: string, limit: number, includeClosed: boolean) {
    const markets = await upstream(this.market.searchMarkets(query, { limit, includeClosed }));
    const disc = await recordDiscovery(this.db, { principalId, source: "search", query, ttlSeconds: this.discoveryTtlSeconds, markets });
    return {
      query,
      discovery_ref: disc.ref,
      discovery_expires_at: disc.expires_at,
      source: "polymarket_gamma",
      as_of: new Date().toISOString(),
      external_text_untrusted: true,
      markets: markets.map(presentMarket)
    };
  }

  async getMarket(principalId: string, marketId: string) {
    if (!/^\d{1,30}$/.test(marketId)) throw new DTraderError("requete_invalide", "market_id doit être un identifiant numérique Gamma");
    const fetched = await upstream(this.market.getMarket(marketId));
    if (!fetched) throw new DTraderError("marche_introuvable", "Marché introuvable", { details: { market_id: marketId } });
    // fetchMarket peut omettre l'événement (events: []) : on reprend celui déjà connu (découverte par recherche).
    let m = fetched;
    if (m.event_id === null) {
      const known = await this.db.query<{ event_id: string }>(
        `SELECT event_id FROM asset_meta WHERE market_id = $1 AND event_id IS NOT NULL
         UNION SELECT event_id FROM discovery_assets WHERE market_id = $1 AND event_id IS NOT NULL LIMIT 1`,
        [marketId]
      );
      if (known.rows[0]) m = { ...m, event_id: known.rows[0].event_id };
    }
    const clarifications = await upstream(this.market.getClarifications(marketId)).catch(() => null);
    const disc = await recordDiscovery(this.db, { principalId, source: "market_detail", query: null, ttlSeconds: this.discoveryTtlSeconds, markets: [m] });
    return {
      discovery_ref: disc.ref,
      discovery_expires_at: disc.expires_at,
      source: "polymarket_gamma",
      as_of: new Date().toISOString(),
      external_text_untrusted: true,
      market: presentMarket(m),
      clarifications
    };
  }

  async getBook(params: { asset_id?: string; token_id?: string }, depth: number) {
    const a = await resolveAssetParam(this.db, params);
    const cfg = await getActiveRiskConfig(this.db);
    const book = await upstream(this.market.getOrderBook(a.assetId));
    const metrics = bookMetrics(book, cfg.config.technical.max_book_age_seconds);
    return {
      ...assetIdFields(a.meta, a.assetId),
      market_id: a.meta?.market_id ?? null,
      book_exists: book !== null,
      bids: book ? book.bids.slice(0, depth) : [],
      asks: book ? book.asks.slice(0, depth) : [],
      tick_size: book?.tick_size ?? null,
      min_order_size: book?.min_order_size ?? null,
      neg_risk: book?.neg_risk ?? null,
      hash: book?.hash ?? null,
      ...metrics,
      fetched_at: book?.fetched_at ?? new Date().toISOString(),
      source: "polymarket_clob"
    };
  }

  async getPrice(params: { asset_id?: string; token_id?: string }) {
    const a = await resolveAssetParam(this.db, params);
    const cfg = await getActiveRiskConfig(this.db);
    const [book, last] = await Promise.all([
      upstream(this.market.getOrderBook(a.assetId)),
      upstream(this.market.getLastTradePrice(a.assetId)).catch(() => null)
    ]);
    const metrics = bookMetrics(book, cfg.config.technical.max_book_age_seconds);
    return {
      ...assetIdFields(a.meta, a.assetId),
      market_id: a.meta?.market_id ?? null,
      book_exists: book !== null,
      ...metrics,
      last_trade_price: last?.price ?? null,
      last_trade_side: last?.side ?? null,
      fetched_at: book?.fetched_at ?? new Date().toISOString(),
      source: "polymarket_clob",
      note: "Prix sur l'échelle 0-1 (probabilité implicite). Le midpoint n'est pas un prix exécutable."
    };
  }
}

export function presentMarket(m: NormalizedMarket) {
  return {
    ...m,
    tradable_identifiers_available: m.protocol_version !== null && m.outcomes.every((o) => o.asset_id !== null)
  };
}
