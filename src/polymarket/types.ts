/**
 * Types normalisés DTrader, indépendants du SDK. Tous les identifiants et montants sont des chaînes.
 * Une valeur indisponible vaut null (jamais un zéro inventé).
 */

export type ProtocolVersion = "v1" | "v2";
export type AssetType = "token_id" | "position_id";

export type NormalizedOutcome = {
  index: number;
  label: string;
  asset_id: string | null;
  asset_type: AssetType | null;
  token_id: string | null;
  position_id: string | null;
  /** Prix indicatif publié par Gamma (non exécutable). */
  indicative_price: string | null;
};

export type ResolutionMechanism =
  | "uma_optimistic_oracle"
  | "chainlink"
  | "eoa_reporter"
  | "unknown";

export type NormalizedMarket = {
  market_id: string;
  slug: string | null;
  url: string | null;
  question: string | null;
  group_item_title: string | null;
  /** Texte officiel (description/règles) tel que publié, sans résumé. */
  rules_text: string | null;
  resolution_source_url: string | null;
  condition_id: string | null;
  question_id: string | null;
  event_id: string | null;
  event_slug: string | null;
  event_title: string | null;
  protocol_version: ProtocolVersion | null;
  neg_risk: boolean | null;
  category: string | null;
  outcomes: NormalizedOutcome[];
  status: {
    active: boolean | null;
    closed: boolean | null;
    archived: boolean | null;
    accepting_orders: boolean | null;
    enable_order_book: boolean | null;
  };
  start_date: string | null;
  end_date: string | null;
  closed_time: string | null;
  resolution: {
    mechanism: ResolutionMechanism;
    resolved_by: string | null;
    /** Statut UMA (marchés CTF / v1) tel que publié par Gamma. */
    uma_resolution_status: string | null;
    /** Statut de résolution Protocol V2 (inactive | active | resolved). */
    v2_resolution_status: string | null;
    request_id: string | null;
  };
  trading: {
    tick_size: string | null;
    min_order_size: string | null;
    seconds_delay: number | null;
    taker_delay_ms: number | null;
    fees_enabled: boolean | null;
    fee_type: string | null;
    fee_rate: string | null;
    fee_exponent: number | null;
    fee_taker_only: boolean | null;
  };
  metrics: {
    volume_total_usd: string | null;
    volume_24h_usd: string | null;
    volume_1w_usd: string | null;
    liquidity_usd: string | null;
  };
  indicative_prices: {
    best_bid: string | null;
    best_ask: string | null;
    last_trade_price: string | null;
    spread: string | null;
  };
};

export type BookLevel = { price: string; size: string };

export type OrderBookSnapshot = {
  asset_id: string;
  condition_id: string | null;
  /** Bids triés par prix décroissant, asks par prix croissant (normalisés par DTrader). */
  bids: BookLevel[];
  asks: BookLevel[];
  tick_size: string | null;
  min_order_size: string | null;
  neg_risk: boolean | null;
  last_trade_price: string | null;
  /** Horodatage publié par le CLOB (ms epoch) ; null si absent. */
  upstream_timestamp_ms: number | null;
  fetched_at: string;
  hash: string | null;
};

export type ResolutionInfo = {
  condition_id: string;
  status: string | null;
  was_disputed: boolean | null;
  last_updated_at: string | null;
  payouts: string[] | null;
};

export type Clarification = {
  id: string;
  content: string;
  clear_book: boolean | null;
  posted_at: string | null;
};

/**
 * Position publiée par le Data API v2 (champs absents = null, jamais inventés).
 * Unités : `size` en PARTS détenues ; `entry_cost`, `entry_fees`, `total_cost`, `current_value` et P&L en DOLLARS (pUSD).
 * `status` : statut de la LIGNE renvoyé par l'API (OPEN, REDEEMABLE, CLOSED) ; toute autre valeur = statut inconnu.
 */
export type UpstreamPosition = {
  asset_id: string;
  condition_id: string | null;
  /** Identifiant d'événement Gamma publié par le Data API (même espace que les événements des marchés). */
  event_id: string | null;
  size: string;
  avg_price: string | null;
  current_price: string | null;
  current_value: string | null;
  /** Coût d'entrée hors frais (entry_cost_usdc). */
  entry_cost: string | null;
  entry_fees: string | null;
  /** Coût total frais compris (total_cost_usdc). */
  total_cost: string | null;
  unrealized_pnl: string | null;
  realized_pnl: string | null;
  total_pnl: string | null;
  /** Parts achetées au total (total_size) ; différent de size en cas de sortie partielle. */
  total_size: string | null;
  status: string | null;
  redeemable: boolean | null;
  mergeable: boolean | null;
  neg_risk: boolean | null;
  title: string | null;
  slug: string | null;
  event_slug: string | null;
  outcome: string | null;
  outcome_index: number | null;
  end_date: string | null;
};

/** Liste complète (bornée) des positions d'un wallet ; complete = false si la pagination a été interrompue. */
export type PositionListing = {
  positions: UpstreamPosition[];
  complete: boolean;
  pages: number;
};

export type UpstreamOrder = {
  order_id: string;
  condition_id: string | null;
  asset_id: string;
  side: "buy" | "sell";
  price: string;
  original_size: string;
  size_matched: string;
  status: string;
  order_type: string | null;
  created_at: string | null;
  expires_at: string | null;
  signer_address: string | null;
  maker_address: string | null;
};

export type UpstreamMakerFill = {
  order_id: string;
  asset_id: string;
  side: "buy" | "sell";
  price: string;
  matched_amount: string;
  fee_rate_bps: string | null;
};

export type UpstreamTrade = {
  trade_id: string;
  taker_order_id: string | null;
  condition_id: string | null;
  asset_id: string;
  side: "buy" | "sell";
  price: string;
  size: string;
  status: string;
  fee_rate_bps: string | null;
  trader_side: "TAKER" | "MAKER" | null;
  maker_orders: UpstreamMakerFill[];
  matched_at: string | null;
  updated_at: string | null;
  tx_hash: string | null;
};

export type GeoblockResult = {
  blocked: boolean | null;
  country: string | null;
  region: string | null;
  checked_at: string;
  error: string | null;
};
