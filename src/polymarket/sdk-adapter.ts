import { AsyncLocalStorage } from "node:async_hooks";
import {
  AssetType,
  createPublicClient,
  createSecureClient,
  OrderSide,
  RateLimitError,
  RequestAbortedError,
  RequestRejectedError,
  SigningError,
  TimeoutError,
  TransportError,
  UnexpectedResponseError,
  UserInputError,
  WalletType
} from "@polymarket/client";
import { fetchApiKeys, fetchBalanceAllowance } from "@polymarket/client/actions";
import { DTraderError } from "../domain/errors.js";
import { privateKey } from "@polymarket/client/viem";
import { hashTypedData } from "viem";
import { readSecretFile } from "../config/config.js";
import type { Logger } from "../observability/logger.js";
import { registerSecret } from "../security/redact.js";
import { normalizeMarket, normSide, rec, str, bool, num } from "./normalize.js";
import { assertAllowedTypedData, SignaturePolicyError } from "./signer-policy.js";
import type {
  BalanceAllowance,
  CancelOutcome,
  MarketDataPort,
  OpenOrdersView,
  PostOrderOutcome,
  UpstreamErrorInfo,
  PreparedOrder,
  TradingPort
} from "./port.js";
import { DIAGNOSTIC_HEADERS, UncertainSubmissionError, UpstreamUnavailableError } from "./port.js";
import type { UpstreamDiagnostic } from "./port.js";
import type {
  Clarification,
  GeoblockResult,
  NormalizedMarket,
  OrderBookSnapshot,
  ProtocolVersion,
  PositionListing,
  ResolutionInfo,
  UpstreamOrder,
  UpstreamPosition,
  UpstreamTrade
} from "./types.js";

/**
 * Adaptateur vers le SDK officiel unifié @polymarket/client (version épinglée dans package.json).
 * Toute la traduction SDK -> types DTrader est faite ici ; le reste du code ne dépend pas du SDK.
 */

const READ_TIMEOUT_MS = 10_000;
const POST_TIMEOUT_MS = 15_000;
const GEOBLOCK_URL = "https://polymarket.com/api/geoblock";

type AnyRec = Record<string, unknown>;
// Le SDK expose des types très précis (types « tagués ») ; l'adaptateur manipule des objets génériques.
type LooseClient = Record<string, (...args: unknown[]) => unknown>;

const POSITIONS_PAGE_SIZE = 500;
const ORDERS_MAX_PAGES = 50;
const PARTIAL_PAGES = "pagination interrompue : liste des ordres partielle";
const POSITIONS_MAX_PAGES = 20;

function timeoutFetch(defaultTimeoutMs: number): typeof fetch {
  return async (input, init) => {
    const signals: AbortSignal[] = [AbortSignal.timeout(defaultTimeoutMs)];
    if (init?.signal) signals.push(init.signal);
    return fetch(input, { ...init, signal: AbortSignal.any(signals), redirect: "error" });
  };
}

/** En-têtes de diagnostic d'une réponse en échec (liste blanche) ; le corps n'est jamais lu ici. */
function diagnosticFrom(res: Response): UpstreamDiagnostic {
  const d: UpstreamDiagnostic = { http_status: res.status };
  for (const h of DIAGNOSTIC_HEADERS) {
    const v = res.headers.get(h);
    if (v !== null) d[h] = v.slice(0, 200);
  }
  const len = res.headers.get("content-length");
  if (len !== null && /^\d+$/.test(len)) d.body_bytes = Number(len);
  return d;
}

function isNotFound(err: unknown): boolean {
  return err instanceof RequestRejectedError && err.status === 404;
}

export function wrapRead(err: unknown, what: string): never {
  // UserInputError du SDK : opération refusée AVANT tout appel réseau (paramètre invalide ou fonction réservée à un
  // autre type de compte). Normalisée : jamais présentée comme une panne ni comme une erreur interne.
  if (err instanceof UserInputError) {
    throw new DTraderError("operation_non_supportee", `Lecture Polymarket non prise en charge (${what}) : ${err.message.slice(0, 200)}`, {
      details: { operation: what, sdk_error: "UserInputError" },
      cause: err
    });
  }
  throw new UpstreamUnavailableError(`Lecture Polymarket impossible (${what})`, { cause: err, upstream: classifyUpstreamError(err), operation: what });
}

const DECIMAL_RE = /^\d+(\.\d+)?$/;
/** Ordre ouvert exploitable pour le risque : identifiant, asset, côté, prix et tailles explicitement publiés. */
export function isReadableOpenOrder(raw: unknown): boolean {
  const o = rec(raw);
  const dec = (v: unknown) => (typeof v === "string" || typeof v === "number") && DECIMAL_RE.test(String(v));
  const side = String(o.side ?? "").toUpperCase();
  return Boolean(str(o.id)) && Boolean(str(o.assetId) ?? str(o.tokenId)) && (side === "BUY" || side === "SELL") && dec(o.price) && dec(o.originalSize) && dec(o.sizeMatched);
}

function orderListLimits(r: { complete: boolean; unreadable: number }): string[] {
  if (r.complete) return [];
  return r.unreadable > 0 ? [`${r.unreadable} ordre(s) ouvert(s) illisible(s) (prix, taille, côté ou asset absent) : engagement inconnu`] : [PARTIAL_PAGES];
}

/** Classe un échec de lecture d'après la chaîne de causes (types du SDK, statut HTTP) ; rien n'est supposé. */
export function classifyUpstreamError(err: unknown): UpstreamErrorInfo {
  const chain: unknown[] = [];
  for (let e: unknown = err, i = 0; e && i < 8; i++) {
    chain.push(e);
    e = (e as { cause?: unknown }).cause;
  }
  const name = (e: unknown) => (e instanceof Error ? e.name : null);
  const base = { http_status: null, retry_after_seconds: null, sdk_error: name(chain[0]) } as const;
  for (const e of chain) {
    if (e instanceof RateLimitError) {
      const r = e.retryAfter === null || e.retryAfter === undefined ? Number.NaN : Number(e.retryAfter);
      return { ...base, kind: "rate_limited", http_status: 429, retry_after_seconds: Number.isFinite(r) && r >= 0 ? r : null, sdk_error: "RateLimitError" };
    }
    if (e instanceof RequestRejectedError) return { ...base, kind: "http_error", http_status: Number.isFinite(e.status) ? e.status : null, sdk_error: "RequestRejectedError" };
  }
  // Un délai dépassé peut être enveloppé dans une erreur de transport : la cause la plus précise l'emporte.
  if (chain.some((e) => e instanceof TimeoutError || name(e) === "TimeoutError")) return { ...base, kind: "timeout", sdk_error: "TimeoutError" };
  for (const e of chain) {
    if (e instanceof UnexpectedResponseError) return { ...base, kind: "unexpected_response", sdk_error: "UnexpectedResponseError" };
    if (e instanceof RequestAbortedError) return { ...base, kind: "aborted", sdk_error: "RequestAbortedError" };
    if (e instanceof TransportError) return { ...base, kind: "transport", sdk_error: "TransportError" };
  }
  return { ...base, kind: "unknown" };
}

async function firstPageItems<T>(paginated: unknown): Promise<T[]> {
  const p = paginated as { firstPage(): Promise<{ items: T[] }> };
  const page = await p.firstPage();
  return Array.isArray(page.items) ? page.items : [];
}

function sortBook(levels: unknown, desc: boolean): { price: string; size: string }[] {
  const arr = Array.isArray(levels) ? levels.map(rec) : [];
  const out = arr
    .map((l) => ({ price: str(l.price), size: str(l.size) }))
    .filter((l): l is { price: string; size: string } => l.price !== null && l.size !== null);
  // Tri numérique exact sur décimaux (même nombre de décimales non garanti -> comparaison via Number suffit
  // pour des prix bornés [0,1] avec au plus 4 décimales).
  out.sort((a, b) => (desc ? Number(b.price) - Number(a.price) : Number(a.price) - Number(b.price)));
  return out;
}

export function normalizeOrderBook(raw: unknown, requestedAssetId: string): OrderBookSnapshot {
  const b = rec(raw);
  const ts = b.timestamp;
  return {
    asset_id: str(b.assetId) ?? requestedAssetId,
    condition_id: str(b.conditionId),
    bids: sortBook(b.bids, true),
    asks: sortBook(b.asks, false),
    tick_size: str(b.tickSize),
    min_order_size: str(b.minOrderSize),
    neg_risk: bool(b.negRisk),
    last_trade_price: str(b.lastTradePrice),
    upstream_timestamp_ms: typeof ts === "number" ? ts : typeof ts === "string" && /^\d+$/.test(ts) ? Number(ts) : null,
    fetched_at: new Date().toISOString(),
    hash: str(b.hash)
  };
}

export function normalizePosition(raw: unknown): UpstreamPosition | null {
  const p = rec(raw);
  const assetId = str(p.assetId) ?? str(p.tokenId);
  const size = str(p.currentSize) ?? str(p.size);
  if (!assetId || !size) return null;
  return {
    asset_id: assetId,
    condition_id: str(p.conditionId),
    event_id: str(p.eventId),
    size,
    avg_price: str(p.avgPrice),
    current_price: str(p.currentPrice),
    current_value: str(p.currentValue),
    entry_cost: str(p.entryCostUsdc),
    entry_fees: str(p.entryFeesUsdc),
    total_cost: str(p.totalCostUsdc),
    unrealized_pnl: str(p.unrealizedPnl),
    realized_pnl: str(p.realizedPnl),
    total_pnl: str(p.totalPnl),
    total_size: str(p.totalSize),
    status: str(p.status),
    redeemable: bool(p.redeemable),
    mergeable: bool(p.mergeable),
    neg_risk: bool(p.negativeRisk),
    title: str(p.title),
    slug: str(p.slug),
    event_slug: str(p.eventSlug),
    outcome: str(p.outcome),
    outcome_index: num(p.outcomeIndex),
    end_date: str(p.endDate)
  };
}

export function normalizeUpstreamOrder(raw: unknown): UpstreamOrder {
  const o = rec(raw);
  return {
    order_id: str(o.id) ?? "",
    condition_id: str(o.conditionId),
    asset_id: str(o.assetId) ?? str(o.tokenId) ?? "",
    side: normSide(o.side),
    price: str(o.price) ?? "0",
    original_size: str(o.originalSize) ?? "0",
    size_matched: str(o.sizeMatched) ?? "0",
    status: (str(o.status) ?? "unknown").toLowerCase(),
    order_type: str(o.orderType),
    created_at: str(o.createdAt),
    expires_at: str(o.expiresAt),
    signer_address: str(o.signerAddress),
    maker_address: str(o.makerAddress)
  };
}

export function normalizeTrade(raw: unknown): UpstreamTrade {
  const t = rec(raw);
  const makers = Array.isArray(t.makerOrders) ? t.makerOrders.map(rec) : [];
  const traderSide = str(t.traderSide);
  return {
    trade_id: str(t.id) ?? "",
    taker_order_id: str(t.takerOrderId),
    condition_id: str(t.conditionId),
    asset_id: str(t.assetId) ?? str(t.tokenId) ?? "",
    side: normSide(t.side),
    price: str(t.price) ?? "0",
    size: str(t.size) ?? "0",
    status: (str(t.status) ?? "unknown").toUpperCase(),
    fee_rate_bps: str(t.feeRateBps),
    trader_side: traderSide === "TAKER" || traderSide === "MAKER" ? traderSide : null,
    maker_orders: makers.map((m) => ({
      order_id: str(m.orderId) ?? "",
      asset_id: str(m.assetId) ?? str(m.tokenId) ?? "",
      side: normSide(m.side),
      price: str(m.price) ?? "0",
      matched_amount: str(m.matchedAmount) ?? "0",
      fee_rate_bps: str(m.feeRateBps)
    })),
    matched_at: str(t.matchedAt),
    updated_at: str(t.updatedAt),
    tx_hash: str(t.transactionHash)
  };
}

/** Lecture publique (Gamma, CLOB, Data API) via le SDK officiel. */
export class SdkMarketData implements MarketDataPort {
  private readonly client: LooseClient;

  /** Dernière réponse en échec de la Data API (en-têtes de diagnostic en liste blanche, aucun corps). */
  private lastDataApiFailure: UpstreamDiagnostic | null = null;

  constructor(
    private readonly logger: Logger,
    opts: { fetchImpl?: typeof fetch } = {}
  ) {
    const base = opts.fetchImpl ?? timeoutFetch(READ_TIMEOUT_MS);
    const capturing: typeof fetch = async (input, init) => {
      const res = await base(input, init);
      if (res.status >= 400) {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (new URL(url).hostname === "data-api.polymarket.com") this.lastDataApiFailure = diagnosticFrom(res);
      }
      return res;
    };
    this.client = createPublicClient({ fetch: capturing }) as unknown as LooseClient;
  }

  async searchMarkets(query: string, opts: { limit: number; includeClosed: boolean }): Promise<NormalizedMarket[]> {
    let events: AnyRec[];
    try {
      const pag = this.client.search!({
        q: query,
        pageSize: Math.min(Math.max(opts.limit, 1), 20),
        ...(opts.includeClosed ? {} : { eventsStatus: "active" })
      });
      const page = await (pag as { firstPage(): Promise<{ items: { events?: unknown[] } }> }).firstPage();
      events = (page.items.events ?? []).map(rec);
    } catch (err) {
      wrapRead(err, "search");
    }
    const out: NormalizedMarket[] = [];
    for (const ev of events) {
      const markets = Array.isArray(ev.markets) ? ev.markets : [];
      for (const m of markets) {
        const nm = normalizeMarket(m, { id: str(ev.id), slug: str(ev.slug), title: str(ev.title) });
        if (!opts.includeClosed && nm.status.closed === true) continue;
        out.push(nm);
        if (out.length >= opts.limit) return out;
      }
    }
    return out;
  }

  async getMarket(marketId: string): Promise<NormalizedMarket | null> {
    try {
      const m = await this.client.fetchMarket!({ id: marketId });
      return normalizeMarket(m);
    } catch (err) {
      if (isNotFound(err)) return null;
      wrapRead(err, "market");
    }
  }

  async getClarifications(marketId: string): Promise<Clarification[]> {
    try {
      const items = await firstPageItems<unknown>(this.client.listMarketClarifications!({ marketId }));
      return items.map(rec).map((c) => ({
        id: str(c.id) ?? "",
        content: str(c.content) ?? str(c.text) ?? str(c.clarification) ?? "",
        clear_book: bool(c.clearBook),
        posted_at: str(c.createdAt) ?? str(c.postedAt)
      }));
    } catch (err) {
      if (isNotFound(err)) return [];
      wrapRead(err, "clarifications");
    }
  }

  async getResolution(conditionId: string): Promise<ResolutionInfo | null> {
    try {
      const list = (await this.client.fetchResolutions!({ conditionIds: [conditionId] })) as unknown[];
      const r = rec(list[0]);
      if (!list[0]) return null;
      const payouts = Array.isArray(r.payouts) ? r.payouts.map((x) => str(x) ?? "") : null;
      return {
        condition_id: str(r.conditionId) ?? conditionId,
        status: str(r.status),
        was_disputed: bool(r.wasDisputed),
        last_updated_at: str(r.updatedAt) ?? str(r.lastUpdated),
        payouts
      };
    } catch (err) {
      if (isNotFound(err)) return null;
      wrapRead(err, "resolutions");
    }
  }

  async getOrderBook(assetId: string): Promise<OrderBookSnapshot | null> {
    try {
      const b = await this.client.fetchOrderBook!({ assetId });
      return normalizeOrderBook(b, assetId);
    } catch (err) {
      if (isNotFound(err)) return null;
      wrapRead(err, "book");
    }
  }

  async getLastTradePrice(assetId: string): Promise<{ price: string; side: "buy" | "sell" } | null> {
    try {
      const r = rec(await this.client.fetchLastTradePrice!({ assetId }));
      const price = str(r.price);
      if (!price) return null;
      let side: "buy" | "sell" = "buy";
      try {
        side = normSide(r.side);
      } catch {
        side = "buy";
      }
      return { price, side };
    } catch (err) {
      if (isNotFound(err)) return null;
      wrapRead(err, "last_trade_price");
    }
  }

  async getMidpoints(assetIds: string[]): Promise<Record<string, string | null>> {
    const out: Record<string, string | null> = {};
    if (assetIds.length === 0) return out;
    try {
      // Contrat SDK 0.21 : tableau [{ assetId }] -> Record<assetId, string>.
      const r = rec(await this.client.fetchMidpoints!(assetIds.map((assetId) => ({ assetId }))));
      for (const id of assetIds) {
        const v = r[id];
        out[id] = str(typeof v === "object" ? rec(v).mid : v);
      }
      return out;
    } catch (err) {
      wrapRead(err, "midpoints");
    }
  }

  /**
   * Listing par défaut du Data API v2 (statut de requête OPEN) : toutes les positions DÉTENUES, ouvertes ou résolues
   * non réclamées (gagnantes comme perdues ; constaté sur l'API réelle le 2026-12-04). Aucun filtre de prix.
   * Pages de 500 (max 1000 côté API), au plus 20 pages : au-delà, complete = false (jamais une liste partielle silencieuse).
   * Taille de page : 500 n'est pas nécessaire pour un wallet de 23 positions (toute taille >= 23 tient en une requête),
   * mais elle limite le NOMBRE de requêtes quand le wallet grandit (positions résolues accumulées) ; rien ne relie la
   * taille de page aux 429 observés (même URL en échec puis en succès 20 s plus tard) : inchangée.
   * Aucun réessai du SDK (retries: 0) : les réessais sont coordonnés par PositionsReader (backoff partagé API/worker),
   * jamais multipliés par ceux du SDK.
   */
  async getPositions(wallet: string): Promise<PositionListing> {
    this.lastDataApiFailure = null;
    try {
      const positions: UpstreamPosition[] = [];
      const pag = this.client.listPositions!({ user: wallet, pageSize: POSITIONS_PAGE_SIZE }, { retries: 0 }) as AsyncIterable<{ items: unknown[]; hasMore?: boolean; limitReached?: boolean }>;
      let pages = 0;
      let complete = true;
      for await (const page of pag) {
        for (const item of page.items) {
          const p = normalizePosition(item);
          if (p) positions.push(p);
          else complete = false; // ligne illisible : la liste n'est pas complète
        }
        pages++;
        if (page.limitReached) complete = false;
        if (page.hasMore && pages >= POSITIONS_MAX_PAGES) {
          complete = false;
          this.logger.warn({ pages }, "positions : limite de pagination atteinte, liste incomplète");
          break;
        }
      }
      return { positions, complete, pages };
    } catch (err) {
      try {
        wrapRead(err, "positions");
      } catch (wrapped) {
        if (wrapped instanceof UpstreamUnavailableError) wrapped.diagnostic = this.lastDataApiFailure;
        throw wrapped;
      }
    }
  }

  async getMarketsByConditionIds(conditionIds: string[]): Promise<NormalizedMarket[]> {
    const ids = [...new Set(conditionIds.filter((c) => /^0x[0-9a-fA-F]{64}$/.test(c)))];
    const out: NormalizedMarket[] = [];
    try {
      for (let i = 0; i < ids.length; i += 20) {
        const items = await firstPageItems<unknown>(this.client.listMarkets!({ conditionIds: ids.slice(i, i + 20), closed: "any", pageSize: 100 }));
        for (const m of items) out.push(normalizeMarket(m));
      }
      return out;
    } catch (err) {
      wrapRead(err, "markets by condition_id");
    }
  }

  async checkGeoblock(): Promise<GeoblockResult> {
    const checked_at = new Date().toISOString();
    try {
      const res = await fetch(GEOBLOCK_URL, { signal: AbortSignal.timeout(READ_TIMEOUT_MS), redirect: "error" });
      if (!res.ok) return { blocked: null, country: null, region: null, checked_at, error: `HTTP ${res.status}` };
      const body = rec(await res.json());
      // L'adresse IP renvoyée par l'endpoint n'est volontairement pas conservée.
      return { blocked: bool(body.blocked), country: str(body.country), region: str(body.region), checked_at, error: null };
    } catch (err) {
      return { blocked: null, country: null, region: null, checked_at, error: err instanceof Error ? err.name : "erreur" };
    }
  }
}

type CapturedPayload = { domain: AnyRec; types: AnyRec; primaryType: string; message: AnyRec };

/**
 * Calcule le hash EIP-712 de l'ordre (= identifiant d'ordre Polymarket) depuis la charge utile signée.
 * Pour un Deposit Wallet (POLY_1271), le SDK enveloppe l'ordre dans TypedDataSign (ERC-7739) :
 * l'ordre est alors dans message.contents et le domaine est celui de l'exchange.
 */
export function orderHashFromPayload(p: CapturedPayload): string | null {
  const types = rec(p.types);
  const orderType = types.Order;
  if (!Array.isArray(orderType)) return null;
  let message: AnyRec;
  if (p.primaryType === "Order") message = p.message;
  else if (p.primaryType === "TypedDataSign") message = rec(p.message.contents);
  else return null;
  const domain = rec(p.domain);
  // Les types viem sont paramétrés par la définition statique ; ici la définition vient de la charge utile signée.
  const params = { domain, types: { Order: orderType }, primaryType: "Order", message } as unknown as Parameters<typeof hashTypedData>[0];
  return hashTypedData(params);
}

/**
 * Accès authentifié (live). Construit avec une clé de signer lue depuis un fichier protégé.
 * Aucune méthode de retrait, transfert, bridge ou signature arbitraire n'est exposée.
 */
/**
 * Signer remis au SDK : liste blanche (signer-policy.ts) = authentification CLOB et ordres du wallet configuré.
 * signMessage et sendTransaction sont toujours refusés (transactions sans gas d'un Proxy Wallet, transferts, retraits).
 */
export function restrictedSigner(
  inner: ReturnType<typeof privateKey>,
  policy: { wallet: string; signer: string; signerKind: "session_key" | "owner_eoa" },
  capture?: AsyncLocalStorage<{ payloads: CapturedPayload[] }>
) {
  return {
    getAddress: () => inner.getAddress(),
    signTypedData: async (payload: Parameters<typeof inner.signTypedData>[0]) => {
      assertAllowedTypedData(payload as unknown as Parameters<typeof assertAllowedTypedData>[0], policy);
      const store = capture?.getStore();
      if (store) store.payloads.push(payload as unknown as CapturedPayload);
      return inner.signTypedData(payload);
    },
    signMessage: async (_m?: unknown): Promise<never> => {
      throw new SignaturePolicyError("signMessage non autorisé (transactions sans gas, transferts, retraits)");
    },
    sendTransaction: async (_t?: unknown): Promise<never> => {
      throw new Error("DTrader refuse toute transaction on-chain");
    }
  };
}

export class SdkTrading implements TradingPort {
  private readonly capture: AsyncLocalStorage<{ payloads: CapturedPayload[] }>;

  private constructor(
    private readonly client: LooseClient,
    readonly walletAddress: string,
    readonly signerAddress: string,
    readonly walletType: string,
    readonly signerKind: "session_key" | "owner_eoa",
    captureStore: AsyncLocalStorage<{ payloads: CapturedPayload[] }>,
    private readonly builderCode: string | undefined
  ) {
    this.capture = captureStore;
  }

  static async create(opts: {
    keyFile: string;
    walletAddress: string;
    signerKind: "session_key" | "owner_eoa";
    builderCode?: string;
    logger: Logger;
    /** Injection réservée aux tests hors ligne (aucun appel réseau). En production : fetch avec délai, sans redirection. */
    fetchImpl?: typeof fetch;
  }): Promise<SdkTrading> {
    // Lecture avec contrôle des permissions (refus si le fichier est lisible par tous).
    const raw = readSecretFile(opts.keyFile, "POLYMARKET_SIGNER_KEY_FILE");
    registerSecret(raw);
    const inner = privateKey(raw);
    const capture = new AsyncLocalStorage<{ payloads: CapturedPayload[] }>();
    const signer = restrictedSigner(inner, { wallet: opts.walletAddress, signer: await inner.getAddress(), signerKind: opts.signerKind }, capture);
    const client = (await createSecureClient({
      signer,
      wallet: opts.walletAddress,
      fetch: opts.fetchImpl ?? timeoutFetch(POST_TIMEOUT_MS)
    })) as unknown as LooseClient & { account?: AnyRec };
    const account = rec((client as AnyRec).account);
    const signerAddress = await inner.getAddress();
    const walletType = str(account.walletType) ?? str(account.type) ?? "unknown";
    // Relation signer/wallet constatée par Polymarket à l'authentification : elle doit correspondre au type déclaré.
    // Une clé propriétaire déclarée « session_key » (ou l'inverse) désactive le live plutôt que de tromper les
    // contrôles et l'affichage des pouvoirs réels de la clé.
    const signerType = str(account.signerType);
    const expected = opts.signerKind === "session_key" ? "SESSION_KEY" : "OWNER";
    if (signerType && signerType !== expected) {
      throw new Error(`Type de signer constaté par Polymarket (${signerType}) différent de POLYMARKET_SIGNER_KIND=${opts.signerKind}`);
    }
    opts.logger.info({ wallet: opts.walletAddress, signer: signerAddress, walletType, signerType: signerType ?? null }, "client Polymarket authentifié");
    return new SdkTrading(client, opts.walletAddress, signerAddress, walletType, opts.signerKind, capture, opts.builderCode);
  }

  async getCollateralBalance(): Promise<BalanceAllowance> {
    try {
      const r = rec(await fetchBalanceAllowance(this.client as never, { assetType: AssetType.COLLATERAL }));
      return toBalanceAllowance(r);
    } catch (err) {
      wrapRead(err, "balance");
    }
  }

  async getConditionalBalance(assetId: string, version: ProtocolVersion): Promise<BalanceAllowance> {
    try {
      const assetType = version === "v2" ? AssetType.CONDITIONAL_V2 : AssetType.CONDITIONAL;
      const r = rec(await fetchBalanceAllowance(this.client as never, { assetType, assetId }));
      return toBalanceAllowance(r);
    } catch (err) {
      wrapRead(err, "conditional_balance");
    }
  }

  /**
   * Le SDK réserve listWalletOpenOrders aux Deposit Wallets (UserInputError « Wallet-wide orders require a Deposit
   * Wallet. » sinon). Pour un EOA, un Proxy ou un Safe, seule listOpenOrders existe : elle couvre les ordres passés
   * avec les identifiants API de ce client. La vue n'est déclarée complète que si fetchApiKeys confirme que le compte
   * n'a qu'un identifiant API, celui de DTrader ; sinon, ou si cette lecture échoue, elle est marquée partielle.
   */
  async listOpenOrdersForRisk(): Promise<OpenOrdersView> {
    if (this.isDepositWallet) {
      const r = await this.collectOrders(() => this.client.listWalletOpenOrders!({}), "wallet_open_orders");
      return { orders: r.orders, method: "listWalletOpenOrders", scope: "wallet", complete: r.complete, api_keys: null, limits: orderListLimits(r) };
    }
    const r = await this.collectOrders(() => this.client.listOpenOrders!({}), "open_orders");
    const limits: string[] = orderListLimits(r);
    let apiKeys: number | null = null;
    try {
      const keys = (await fetchApiKeys(this.client as never)).map(String);
      apiKeys = keys.length;
      const current = this.currentApiKey();
      if (keys.length !== 1 || current === null || keys[0] !== current) {
        limits.push(`${keys.length} identifiant(s) API sur ce compte : les ordres passés avec un autre identifiant (site, autre outil) ne sont pas visibles par DTrader`);
      }
    } catch {
      limits.push("nombre d'identifiants API du compte inconnu (lecture impossible) : des ordres passés avec un autre identifiant peuvent être invisibles");
    }
    return { orders: r.orders, method: "listOpenOrders", scope: "credentials", complete: limits.length === 0, api_keys: apiKeys, limits };
  }

  private get isDepositWallet(): boolean {
    return this.walletType === String(WalletType.DEPOSIT_WALLET) || this.walletType === "DEPOSIT_WALLET";
  }

  private currentApiKey(): string | null {
    try {
      const creds = (this.client as unknown as { credentials?: { key?: unknown } }).credentials;
      return typeof creds?.key === "string" ? creds.key : null;
    } catch {
      return null;
    }
  }

  private async collectOrders(list: () => unknown, what: string): Promise<{ orders: UpstreamOrder[]; complete: boolean; unreadable: number }> {
    try {
      const orders: UpstreamOrder[] = [];
      const pag = list() as AsyncIterable<{ items: unknown[]; hasMore?: boolean; limitReached?: boolean }>;
      let pages = 0;
      let complete = true;
      let unreadable = 0;
      for await (const page of pag) {
        for (const o of page.items) {
          // Un ordre dont le prix, les tailles, le côté ou l'asset ne sont pas lisibles n'est JAMAIS compté pour zéro :
          // la vue devient incomplète (soumissions refusées, disponible non garanti).
          if (!isReadableOpenOrder(o)) {
            unreadable++;
            complete = false;
            continue;
          }
          orders.push(normalizeUpstreamOrder(o));
        }
        pages++;
        if (page.limitReached) complete = false;
        if (page.hasMore && pages >= ORDERS_MAX_PAGES) {
          complete = false;
          break;
        }
      }
      return { orders, complete, unreadable };
    } catch (err) {
      wrapRead(err, what);
    }
  }

  async getOrder(orderId: string): Promise<UpstreamOrder | null> {
    try {
      return normalizeUpstreamOrder(await this.client.fetchOrder!({ orderId }));
    } catch (err) {
      if (isNotFound(err)) return null;
      wrapRead(err, "order");
    }
  }

  async listAccountTrades(sinceEpochSeconds: number | null): Promise<UpstreamTrade[]> {
    try {
      const out: UpstreamTrade[] = [];
      const req = sinceEpochSeconds !== null ? { after: String(sinceEpochSeconds) } : {};
      const pag = this.client.listAccountTrades!(req) as AsyncIterable<{ items: unknown[] }>;
      let pages = 0;
      for await (const page of pag) {
        for (const t of page.items) out.push(normalizeTrade(t));
        if (++pages >= 50) break;
      }
      return out;
    } catch (err) {
      wrapRead(err, "trades");
    }
  }

  async prepareLimitOrder(input: {
    assetId: string;
    side: "buy" | "sell";
    price: string;
    size: string;
    expirationEpochSeconds: number | null;
    postOnly: boolean;
  }): Promise<PreparedOrder> {
    const store = { payloads: [] as CapturedPayload[] };
    const signed = await this.capture.run(store, () =>
      this.client.createLimitOrder!({
        assetId: input.assetId,
        side: input.side === "buy" ? OrderSide.BUY : OrderSide.SELL,
        price: input.price,
        size: input.size,
        postOnly: input.postOnly,
        ...(input.expirationEpochSeconds !== null ? { expiration: input.expirationEpochSeconds } : {}),
        ...(this.builderCode ? { builderCode: this.builderCode } : {})
      })
    );
    const orderPayload = store.payloads.find((p) => p.primaryType === "Order" || p.primaryType === "TypedDataSign");
    const orderHash = orderPayload ? orderHashFromPayload(orderPayload) : null;
    if (!orderHash) {
      throw new Error("Hash d'ordre non calculable : soumission refusée (réconciliation impossible)");
    }
    const signedOrder = JSON.parse(JSON.stringify(signed, (_k, v: unknown) => (typeof v === "bigint" ? v.toString() : v))) as AnyRec;
    return { signedOrder, orderHash };
  }

  async postOrder(prepared: PreparedOrder): Promise<PostOrderOutcome> {
    let res: AnyRec;
    try {
      // Aucun retry : un seul appel HTTP. Le SDK ne réessaie pas postOrder (vérifié dans le code distribué).
      res = rec(await this.client.postOrder!(prepared.signedOrder));
    } catch (err) {
      return classifyPostError(err);
    }
    if (res.ok === true) {
      return {
        kind: "accepted",
        orderId: str(res.orderId) ?? "",
        status: str(res.status) ?? "unknown",
        makingAmount: str(res.makingAmount),
        takingAmount: str(res.takingAmount),
        tradeIds: Array.isArray(res.tradeIds) ? res.tradeIds.map((x) => String(x)) : []
      };
    }
    if (res.ok === false) {
      return { kind: "rejected", code: str(res.code) ?? "unknown", message: str(res.message) ?? "ordre rejeté" };
    }
    throw new UncertainSubmissionError("Réponse de soumission illisible");
  }

  async cancelOrder(orderId: string): Promise<CancelOutcome> {
    try {
      const r = rec(await this.client.cancelOrder!({ orderId }));
      return toCancelOutcome(r);
    } catch (err) {
      wrapRead(err, "cancel");
    }
  }

  async fetchClosedOnlyMode(): Promise<boolean> {
    try {
      return Boolean(await this.client.fetchClosedOnlyMode!());
    } catch (err) {
      wrapRead(err, "closed_only");
    }
  }

  describeVisibility(): { orders: string; trades: string; notifications: string } {
    if (this.signerKind === "session_key") {
      return {
        orders: "listWalletOpenOrders : ordres ouverts de tous les signers du Deposit Wallet ; fetchOrder : ordres de cette session key",
        trades: "listAccountTrades : trades des ordres de cette session key uniquement",
        notifications: "notifications de cette session key uniquement"
      };
    }
    return {
      orders: "listOpenOrders : ordres passés avec les identifiants API de DTrader ; complet seulement si le compte n'a pas d'autre identifiant API (fetchApiKeys)",
      trades: "listAccountTrades : trades du signer propriétaire",
      notifications: "signer propriétaire"
    };
  }
}

function toBalanceAllowance(r: AnyRec): BalanceAllowance {
  const allowances: Record<string, string> = {};
  for (const [k, v] of Object.entries(rec(r.allowances))) allowances[k] = typeof v === "bigint" ? v.toString() : String(v);
  const balance = r.balance;
  return { balanceBase: typeof balance === "bigint" ? balance.toString() : String(balance ?? "0"), allowances };
}

function toCancelOutcome(r: AnyRec): CancelOutcome {
  const canceled = Array.isArray(r.canceled) ? r.canceled.map((x) => String(x)) : [];
  const notCanceled: Record<string, string> = {};
  for (const [k, v] of Object.entries(rec(r.notCanceled ?? r.not_canceled))) notCanceled[k] = String(v);
  return { canceled, notCanceled };
}

/**
 * Classification d'un échec de soumission. Règle de sûreté : en cas de doute, l'issue est INCONNUE
 * (jamais « rejeté »), afin de ne jamais libérer la réservation ni resoumettre aveuglément.
 */
export function classifyPostError(err: unknown): PostOrderOutcome {
  // Erreurs levées AVANT l'envoi HTTP : aucun ordre n'a pu atteindre le CLOB.
  if (err instanceof UserInputError) return { kind: "rejected", code: "user_input", message: err.message };
  if (err instanceof SigningError) return { kind: "rejected", code: "signing", message: "Signature impossible" };
  if (err instanceof RateLimitError) {
    return { kind: "rejected", code: "rate_limited", message: "Limite de débit Polymarket", ...(err.retryAfter ? { retryAfterSeconds: err.retryAfter } : {}) };
  }
  if (err instanceof RequestRejectedError) {
    const s = err.status;
    // 4xx explicites et 503 (cancel-only / trading désactivé) et 425 (redémarrage du moteur) : refus certains.
    // 408 (timeout côté passerelle) reste ambigu : traité comme indéterminé.
    if ((s >= 400 && s < 500 && s !== 408) || s === 503) {
      return {
        kind: "rejected",
        code: s === 403 ? "restricted" : s === 425 ? "matching_engine_restarting" : s === 503 ? "trading_unavailable" : `http_${s}`,
        message: err.message,
        ...(err.retryAfter ? { retryAfterSeconds: err.retryAfter } : {})
      };
    }
  }
  // 5xx (hors 503), timeout, coupure réseau, réponse illisible : issue indéterminée.
  throw new UncertainSubmissionError("Issue de la soumission inconnue", { cause: err });
}
