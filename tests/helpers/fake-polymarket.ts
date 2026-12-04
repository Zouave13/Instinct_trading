import type { BalanceAllowance, CancelOutcome, MarketDataPort, OpenOrdersView, PostOrderOutcome, PreparedOrder, TradingPort } from "../../src/polymarket/port.js";
import { UncertainSubmissionError, UpstreamUnavailableError } from "../../src/polymarket/port.js";
import type {
  Clarification,
  GeoblockResult,
  NormalizedMarket,
  OrderBookSnapshot,
  ProtocolVersion,
  ResolutionInfo,
  UpstreamOrder,
  UpstreamPosition,
  UpstreamTrade
} from "../../src/polymarket/types.js";

/** FIXTURE de test : données Polymarket simulées (jamais utilisées en production). */
export function fixtureMarket(over: Partial<NormalizedMarket> & { id?: string; yes?: string; no?: string; version?: "v1" | "v2" } = {}): NormalizedMarket {
  const version = over.version ?? "v2";
  const yes = over.yes ?? "1111";
  const no = over.no ?? "2222";
  const outcome = (index: number, id: string, label: string) => ({
    index,
    label,
    asset_id: id,
    asset_type: version === "v2" ? ("position_id" as const) : ("token_id" as const),
    token_id: version === "v1" ? id : null,
    position_id: version === "v2" ? id : null,
    indicative_price: "0.5"
  });
  const { id: _id, yes: _y, no: _n, version: _v, ...rest } = over;
  return {
    market_id: over.id ?? "500",
    slug: "fixture-market",
    url: "https://polymarket.com/market/fixture-market",
    question: "Fixture : l'événement X aura-t-il lieu ?",
    group_item_title: null,
    rules_text: "Règles fixture",
    resolution_source_url: null,
    condition_id: "0x" + "ab".repeat(32),
    question_id: null,
    event_id: "900",
    event_slug: "fixture-event",
    event_title: "Fixture event",
    protocol_version: version,
    neg_risk: false,
    category: null,
    outcomes: [outcome(0, yes, "Yes"), outcome(1, no, "No")],
    status: { active: true, closed: false, archived: false, accepting_orders: true, enable_order_book: true },
    start_date: null,
    end_date: new Date(Date.now() + 30 * 86_400_000).toISOString(),
    closed_time: null,
    resolution: { mechanism: "uma_optimistic_oracle", resolved_by: null, uma_resolution_status: null, v2_resolution_status: null, request_id: null },
    trading: { tick_size: "0.01", min_order_size: "5", seconds_delay: 0, taker_delay_ms: 0, fees_enabled: false, fee_type: null, fee_rate: null, fee_exponent: null, fee_taker_only: true },
    metrics: { volume_total_usd: "1000", volume_24h_usd: "10", volume_1w_usd: "100", liquidity_usd: "500" },
    indicative_prices: { best_bid: "0.49", best_ask: "0.51", last_trade_price: "0.5", spread: "0.02" },
    ...rest
  };
}

export function fixtureBook(assetId: string, bids: [string, string][], asks: [string, string][], ageMs = 0): OrderBookSnapshot {
  return {
    asset_id: assetId,
    condition_id: null,
    bids: bids.map(([price, size]) => ({ price, size })),
    asks: asks.map(([price, size]) => ({ price, size })),
    tick_size: "0.01",
    min_order_size: "5",
    neg_risk: false,
    last_trade_price: "0.5",
    upstream_timestamp_ms: Date.now() - ageMs,
    fetched_at: new Date().toISOString(),
    hash: `h${Math.random().toString(36).slice(2)}`
  };
}

export class FakeMarketData implements MarketDataPort {
  markets = new Map<string, NormalizedMarket>();
  books = new Map<string, OrderBookSnapshot | null>();
  positions: UpstreamPosition[] = [];
  geoblock: GeoblockResult = { blocked: false, country: "NO", region: null, checked_at: new Date().toISOString(), error: null };
  failReads = false;

  addMarket(m: NormalizedMarket) {
    this.markets.set(m.market_id, m);
  }
  private check() {
    if (this.failReads) throw new UpstreamUnavailableError("fake: indisponible");
  }
  async searchMarkets(query: string, opts: { limit: number }) {
    this.check();
    return [...this.markets.values()].filter((m) => (m.question ?? "").toLowerCase().includes(query.toLowerCase()) || query === "*").slice(0, opts.limit);
  }
  async getMarket(id: string) {
    this.check();
    return this.markets.get(id) ?? null;
  }
  async getClarifications(): Promise<Clarification[]> {
    return [];
  }
  async getResolution(): Promise<ResolutionInfo | null> {
    return null;
  }
  async getOrderBook(assetId: string) {
    this.check();
    const b = this.books.get(assetId);
    if (b === undefined) return null;
    return b ? { ...b, upstream_timestamp_ms: b.upstream_timestamp_ms, fetched_at: new Date().toISOString() } : null;
  }
  async getLastTradePrice() {
    return { price: "0.5", side: "buy" as const };
  }
  async getMidpoints(ids: string[]) {
    const out: Record<string, string | null> = {};
    for (const id of ids) {
      const b = this.books.get(id);
      out[id] = b && b.bids[0] && b.asks[0] ? String((Number(b.bids[0].price) + Number(b.asks[0].price)) / 2) : null;
    }
    return out;
  }
  /** false : simule une pagination interrompue (liste incomplète). */
  positionsComplete = true;
  /** Marchés renvoyés par la recherche officielle par condition_id (en plus de `markets`). */
  conditionMarkets: NormalizedMarket[] = [];
  failConditionLookups = false;
  conditionLookups: string[][] = [];
  /** Erreur amont précise à lever sur la lecture des positions (cause classée). */
  positionsError: UpstreamUnavailableError | null = null;
  async getPositions() {
    this.check();
    if (this.positionsError) throw this.positionsError;
    return { positions: this.positions, complete: this.positionsComplete, pages: 1 };
  }
  async getMarketsByConditionIds(ids: string[]) {
    this.conditionLookups.push(ids);
    if (this.failConditionLookups) throw new UpstreamUnavailableError("fake: gamma indisponible");
    const wanted = new Set(ids.map((x) => x.toLowerCase()));
    return [...this.markets.values(), ...this.conditionMarkets].filter((m) => m.condition_id && wanted.has(m.condition_id.toLowerCase()));
  }
  async checkGeoblock() {
    return this.geoblock;
  }
}

export type PostBehavior = "accept" | "reject" | "timeout_after_accept" | "timeout_before_send";

export class FakeTrading implements TradingPort {
  readonly walletAddress = "0x" + "1".repeat(40);
  readonly signerAddress = "0x" + "2".repeat(40);
  readonly walletType = "deposit_wallet";
  readonly signerKind = "session_key" as const;
  collateralBase = "100000000"; // 100 pUSD
  conditional = new Map<string, string>();
  postCalls = 0;
  behavior: PostBehavior = "accept";
  /** Ordres « reçus » par le faux CLOB, indexés par hash. */
  remote = new Map<string, UpstreamOrder>();
  trades: UpstreamTrade[] = [];
  cancelCalls: string[] = [];
  closedOnly = false;
  private seq = 0;

  async getCollateralBalance(): Promise<BalanceAllowance> {
    return { balanceBase: this.collateralBase, allowances: {} };
  }
  failConditional = false;
  async getConditionalBalance(assetId: string, _v: ProtocolVersion): Promise<BalanceAllowance> {
    if (this.failConditional) throw new UpstreamUnavailableError("fake: solde conditionnel indisponible", { upstream: { kind: "timeout", http_status: null, retry_after_seconds: null, sdk_error: "TimeoutError" } });
    return { balanceBase: this.conditional.get(assetId) ?? "0", allowances: {} };
  }
  /** Ordres ouverts passés HORS DTrader (site Polymarket, autre outil) sur le même wallet. */
  externalOpen: UpstreamOrder[] = [];
  failWalletOrders = false;
  duringPost: ((orderHash: string) => Promise<void>) | null = null;
  /** Vue des ordres ouverts : complète par défaut (Deposit Wallet) ; `openOrdersView` simule un autre périmètre. */
  openOrdersView: Pick<OpenOrdersView, "method" | "scope" | "complete" | "api_keys" | "limits"> = { method: "listWalletOpenOrders", scope: "wallet", complete: true, api_keys: null, limits: [] };
  async listOpenOrdersForRisk(): Promise<OpenOrdersView> {
    if (this.failWalletOrders) throw new UpstreamUnavailableError("wallet orders indisponibles");
    return { ...this.openOrdersView, orders: [...[...this.remote.values()].filter((o) => o.status === "live"), ...this.externalOpen] };
  }
  async getOrder(id: string) {
    return this.remote.get(id) ?? null;
  }
  async listAccountTrades() {
    return this.trades;
  }
  async prepareLimitOrder(input: { assetId: string; side: "buy" | "sell"; price: string; size: string }): Promise<PreparedOrder> {
    const hash = "0x" + (++this.seq).toString(16).padStart(64, "0");
    return { signedOrder: { ...input, salt: String(this.seq) }, orderHash: hash };
  }
  async postOrder(p: PreparedOrder): Promise<PostOrderOutcome> {
    this.postCalls++;
    const s = p.signedOrder as { assetId: string; side: "buy" | "sell"; price: string; size: string };
    const record = () =>
      this.remote.set(p.orderHash, {
        order_id: p.orderHash,
        condition_id: null,
        asset_id: s.assetId,
        side: s.side,
        price: s.price,
        original_size: s.size,
        size_matched: "0",
        status: "live",
        order_type: "GTC",
        created_at: new Date().toISOString(),
        expires_at: null,
        signer_address: this.signerAddress,
        maker_address: this.walletAddress
      });
    if (this.behavior === "timeout_before_send") throw new UncertainSubmissionError("fake timeout (non reçu)");
    if (this.behavior === "timeout_after_accept") {
      record();
      throw new UncertainSubmissionError("fake timeout (reçu)");
    }
    if (this.behavior === "reject") return { kind: "rejected", code: "INVALID_ORDER_NOT_ENOUGH_BALANCE", message: "not enough balance / allowance" };
    record();
    // Permet de simuler une réconciliation qui avance l'ordre PENDANT que la réponse du POST est en route.
    if (this.duringPost) await this.duringPost(p.orderHash);
    return { kind: "accepted", orderId: p.orderHash, status: "live", makingAmount: null, takingAmount: null, tradeIds: [] };
  }
  async cancelOrder(id: string): Promise<CancelOutcome> {
    this.cancelCalls.push(id);
    const o = this.remote.get(id);
    if (!o || o.status !== "live") return { canceled: [], notCanceled: { [id]: "order not found or not live" } };
    o.status = "canceled";
    return { canceled: [id], notCanceled: {} };
  }
  async fetchClosedOnlyMode() {
    return this.closedOnly;
  }
  describeVisibility() {
    return { orders: "fake", trades: "fake", notifications: "fake" };
  }
}
