import type {
  Clarification,
  GeoblockResult,
  NormalizedMarket,
  OrderBookSnapshot,
  ProtocolVersion,
  ResolutionInfo,
  UpstreamOrder,
  PositionListing,
  UpstreamTrade
} from "./types.js";

/** Lecture publique (aucun credential). Implémentée par le SDK officiel ou un faux en test. */
export interface MarketDataPort {
  searchMarkets(query: string, opts: { limit: number; includeClosed: boolean }): Promise<NormalizedMarket[]>;
  getMarket(marketId: string): Promise<NormalizedMarket | null>;
  getClarifications(marketId: string): Promise<Clarification[]>;
  getResolution(conditionId: string): Promise<ResolutionInfo | null>;
  /** null si aucun carnet n'existe pour cet asset (404 upstream). */
  getOrderBook(assetId: string): Promise<OrderBookSnapshot | null>;
  getLastTradePrice(assetId: string): Promise<{ price: string; side: "buy" | "sell" } | null>;
  getMidpoints(assetIds: string[]): Promise<Record<string, string | null>>;
  /** Positions DÉTENUES (listing Data API v2 par défaut : ouvertes + résolues non réclamées), toutes pages, bornées. */
  getPositions(wallet: string): Promise<PositionListing>;
  /** Marchés officiels (Gamma) par condition_id, ouverts ou fermés : enrichissement des positions sans métadonnées. */
  getMarketsByConditionIds(conditionIds: string[]): Promise<NormalizedMarket[]>;
  checkGeoblock(): Promise<GeoblockResult>;
}

export type PreparedOrder = {
  /** Ordre signé sérialisable (JSON) : ne contient aucune clé privée. */
  signedOrder: Record<string, unknown>;
  /** Hash EIP-712 calculé localement à partir des données signées (identifiant d'ordre attendu). */
  orderHash: string;
};

export type PostOrderOutcome =
  | {
      kind: "accepted";
      orderId: string;
      status: "live" | "matched" | "delayed" | "unmatched" | string;
      makingAmount: string | null;
      takingAmount: string | null;
      tradeIds: string[];
    }
  | { kind: "rejected"; code: string; message: string; retryAfterSeconds?: number };

/** Soumission dont l'issue est inconnue (timeout, coupure réseau, 5xx ambigu, réponse illisible). */
export class UncertainSubmissionError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "UncertainSubmissionError";
  }
}

/**
 * Classification SANS SECRET de l'échec amont (aucune URL, aucun corps) : type d'erreur du SDK, statut HTTP et
 * délai de reprise quand Polymarket les fournit. « unknown » si rien ne permet de conclure (jamais deviné).
 */
export type UpstreamErrorInfo = {
  kind: "rate_limited" | "http_error" | "timeout" | "transport" | "unexpected_response" | "aborted" | "unknown";
  http_status: number | null;
  retry_after_seconds: number | null;
  sdk_error: string | null;
};

/** En-têtes de diagnostic d'une réponse amont en échec (liste blanche, jamais d'en-tête d'authentification). */
export type UpstreamDiagnostic = Partial<Record<(typeof DIAGNOSTIC_HEADERS)[number], string>> & { http_status?: number; body_bytes?: number };
export const DIAGNOSTIC_HEADERS = ["cf-ray", "cf-cache-status", "x-cache", "x-amz-cf-id", "x-amz-cf-pop", "x-trace-id", "via", "server", "date", "retry-after", "content-type"] as const;

export class UpstreamUnavailableError extends Error {
  readonly upstream: UpstreamErrorInfo | null;
  /** Lecture concernée (ex. « positions », « balance »), pour le diagnostic. */
  readonly operation: string | null;
  /** En-têtes de diagnostic de la réponse en échec (cf-ray, x-cache…), pour un dossier au support. */
  diagnostic: UpstreamDiagnostic | null;
  constructor(message: string, options?: { cause?: unknown; upstream?: UpstreamErrorInfo; operation?: string; diagnostic?: UpstreamDiagnostic | null }) {
    super(message, options);
    this.name = "UpstreamUnavailableError";
    this.upstream = options?.upstream ?? null;
    this.operation = options?.operation ?? null;
    this.diagnostic = options?.diagnostic ?? null;
  }
}

/** Échec amont passager (réessayer plus tard peut réussir) : limite de débit, délai, transport, HTTP 429/5xx. */
export function isTransientUpstream(err: unknown): boolean {
  if (!(err instanceof UpstreamUnavailableError) || !err.upstream) return false;
  const u = err.upstream;
  if (u.kind === "rate_limited" || u.kind === "timeout" || u.kind === "transport") return true;
  return u.kind === "http_error" && u.http_status !== null && (u.http_status === 429 || u.http_status >= 500);
}

export type CancelOutcome = { canceled: string[]; notCanceled: Record<string, string> };

export type BalanceAllowance = {
  /** Montant en unités de base (6 décimales pour pUSD et les positions). */
  balanceBase: string;
  /** Allowances en unités de base, indexées par adresse du spender. */
  allowances: Record<string, string>;
};

export type OpenOrdersView = {
  orders: UpstreamOrder[];
  /** Méthode du SDK utilisée. */
  method: "listWalletOpenOrders" | "listOpenOrders";
  /** wallet : tous les signers du Deposit Wallet ; credentials : ordres passés avec les identifiants API de DTrader. */
  scope: "wallet" | "credentials";
  /** true UNIQUEMENT si tous les ordres ouverts du wallet sont couverts (sinon : vue partielle, jamais présentée comme complète). */
  complete: boolean;
  /** Nombre d'identifiants API du compte (null : non applicable ou lecture impossible). */
  api_keys: number | null;
  /** Limites constatées, en clair. */
  limits: string[];
};

/** Accès authentifié au compte (live uniquement). */
export interface TradingPort {
  readonly walletAddress: string;
  readonly signerAddress: string;
  readonly walletType: string;
  readonly signerKind: "session_key" | "owner_eoa";
  getCollateralBalance(): Promise<BalanceAllowance>;
  getConditionalBalance(assetId: string, version: ProtocolVersion): Promise<BalanceAllowance>;
  /**
   * Ordres ouverts du compte pour le contrôle du risque, avec leur périmètre RÉEL selon le type de wallet constaté :
   * Deposit Wallet -> listWalletOpenOrders (tous les signers) ; EOA, Proxy, Safe -> listOpenOrders (ordres passés
   * avec les identifiants API de DTrader), complet seulement si le compte n'a pas d'autre identifiant API.
   */
  listOpenOrdersForRisk(): Promise<OpenOrdersView>;
  /** null si l'ordre est inconnu (404). Une session key ne voit que ses propres ordres. */
  getOrder(orderId: string): Promise<UpstreamOrder | null>;
  /** Trades associés aux ordres de CE signer (limite documentée des session keys). */
  listAccountTrades(sinceEpochSeconds: number | null): Promise<UpstreamTrade[]>;
  prepareLimitOrder(input: {
    assetId: string;
    side: "buy" | "sell";
    price: string;
    size: string;
    expirationEpochSeconds: number | null;
    postOnly: boolean;
  }): Promise<PreparedOrder>;
  /** Ne réessaie jamais. Lève UncertainSubmissionError si l'issue est inconnue. */
  postOrder(prepared: PreparedOrder): Promise<PostOrderOutcome>;
  cancelOrder(orderId: string): Promise<CancelOutcome>;
  fetchClosedOnlyMode(): Promise<boolean>;
  /** Contrôles d'éligibilité exposés par l'API pour ce compte, si disponibles. */
  describeVisibility(): { orders: string; trades: string; notifications: string };
}
