import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createSecureClient, RateLimitError, RequestRejectedError, TransportError, UnexpectedResponseError, UserInputError } from "@polymarket/client";
import { privateKey } from "@polymarket/client/viem";
import { privateKeyToAccount } from "viem/accounts";
import { describe, expect, it } from "vitest";
import { DTraderError } from "../../src/domain/errors.js";
import { classifyUpstreamError, restrictedSigner, SdkMarketData, SdkTrading, wrapRead } from "../../src/polymarket/sdk-adapter.js";
import { settlementFrom } from "../../src/workers/reconciler.js";
import { deriveProxyWallet } from "../../src/polymarket/wallet-derivation.js";
import { capturingLogger } from "../helpers/harness.js";

// Clés de TEST publiques (jamais utilisées sur un compte réel). Aucun appel réseau : fetch est simulé.
const OWNER_KEY = ("0x" + "33".repeat(32)) as `0x${string}`;
const OWNER = privateKeyToAccount(OWNER_KEY).address;
const PROXY = deriveProxyWallet(OWNER);
const SESSION_KEY = ("0x" + "11".repeat(32)) as `0x${string}`;
const DEPOSIT_WALLET = "0x" + "22".repeat(20);
const TEST_CLOB_KEY_ID = "00000000-0000-4000-8000-000000000000";
const CONDITION = "0x" + "ab".repeat(32);

function rawOpenOrder(id: string, over: Record<string, unknown> = {}) {
  return {
    asset_id: "1234567890", associate_trades: [], created_at: 1764800000, expiration: 0, id, maker_address: PROXY, market: CONDITION,
    order_type: "GTC", original_size: "20", outcome: "Yes", owner: TEST_CLOB_KEY_ID, price: "0.40", side: "BUY", size_matched: "5", status: "LIVE", ...over
  };
}

type Route = (url: URL) => { status?: number; body: unknown } | undefined;
function offline(calls: string[], route: Route): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    calls.push(`${init?.method ?? "GET"} ${url.pathname}${url.search}`);
    if (url.pathname === "/auth/api-key" || url.pathname === "/auth/derive-api-key") return Response.json({ apiKey: TEST_CLOB_KEY_ID, secret: "c2VjcmV0c2VjcmV0c2VjcmV0", passphrase: "p" });
    if (url.pathname === "/deployed") return Response.json({ deployed: true });
    const r = route(url);
    if (r) return Response.json(r.body, { status: r.status ?? 200 });
    return Response.json({ error: "offline" }, { status: 404 });
  }) as typeof fetch;
}
function keyFile(key: string): string {
  const f = path.join(mkdtempSync(path.join(tmpdir(), "dtr-key-")), "key");
  writeFileSync(f, key, { mode: 0o600 });
  return f;
}

describe("Proxy Wallet avec signer propriétaire : ordres ouverts sans la méthode réservée aux Deposit Wallets", () => {
  it("le SDK réel refuse listWalletOpenOrders pour ce compte (erreur constatée en production)", async () => {
    const calls: string[] = [];
    const signer = restrictedSigner(privateKey(OWNER_KEY), { wallet: PROXY, signer: OWNER, signerKind: "owner_eoa" });
    const client = (await createSecureClient({ signer: signer as never, wallet: PROXY, fetch: offline(calls, () => undefined) })) as unknown as {
      listWalletOpenOrders(r: unknown): AsyncIterable<unknown>;
    };
    const iterate = async () => {
      for await (const _ of client.listWalletOpenOrders({})) void _;
    };
    await expect(iterate()).rejects.toThrow(UserInputError);
    await expect(iterate()).rejects.toThrow("Wallet-wide orders require a Deposit Wallet.");
    expect(calls.some((c) => c.includes("wallet-open-orders"))).toBe(false); // refus avant tout appel réseau
  });

  it("lecture compatible (listOpenOrders, toutes les pages) + un seul identifiant API = vue complète", async () => {
    const calls: string[] = [];
    const { logger } = capturingLogger();
    const t = await SdkTrading.create({
      keyFile: keyFile(OWNER_KEY), walletAddress: PROXY, signerKind: "owner_eoa", logger,
      fetchImpl: offline(calls, (u) => {
        if (u.pathname === "/data/orders") {
          return u.searchParams.get("next_cursor") === "page2"
            ? { body: { count: 1, limit: 1, next_cursor: "LTE=", data: [rawOpenOrder("0x" + "02".repeat(32))] } }
            : { body: { count: 1, limit: 1, next_cursor: "page2", data: [rawOpenOrder("0x" + "01".repeat(32))] } };
        }
        if (u.pathname === "/auth/api-keys") return { body: { apiKeys: [TEST_CLOB_KEY_ID] } };
        return undefined;
      })
    });
    expect(t.walletType).toBe("1"); // POLY_PROXY
    const v = await t.listOpenOrdersForRisk();
    expect(v).toMatchObject({ method: "listOpenOrders", scope: "credentials", complete: true, api_keys: 1, limits: [] });
    expect(v.orders.map((o) => o.order_id)).toEqual(["0x" + "01".repeat(32), "0x" + "02".repeat(32)]);
    expect(v.orders[0]).toMatchObject({ side: "buy", price: "0.40", original_size: "20", size_matched: "5", status: "live" });
    expect(calls.some((c) => c.includes("wallet-open-orders"))).toBe(false);
    expect(calls.filter((c) => c.startsWith("GET /data/orders"))).toHaveLength(2);
  });

  it("autres identifiants API sur le compte, ou nombre inconnu : vue PARTIELLE, jamais déclarée complète", async () => {
    for (const keys of [{ body: { apiKeys: [TEST_CLOB_KEY_ID, "11111111-1111-4111-8111-111111111111"] } }, { status: 500, body: { error: "boom" } }]) {
      const { logger } = capturingLogger();
      const t = await SdkTrading.create({
        keyFile: keyFile(OWNER_KEY), walletAddress: PROXY, signerKind: "owner_eoa", logger,
        fetchImpl: offline([], (u) => (u.pathname === "/data/orders" ? { body: { count: 0, limit: 100, next_cursor: "LTE=", data: [] } } : u.pathname === "/auth/api-keys" ? keys : undefined))
      });
      const v = await t.listOpenOrdersForRisk();
      expect(v.complete).toBe(false);
      expect(v.limits.join(" ")).toMatch(keys.status ? /inconnu/ : /2 identifiant\(s\) API/);
    }
  });
});

describe("Deposit Wallet avec session key : méthode wallet-wide (tous les signers)", () => {
  it("listWalletOpenOrders utilisée ; ordres de tous les signers ; pas de listOpenOrders", async () => {
    const calls: string[] = [];
    const { logger } = capturingLogger();
    const t = await SdkTrading.create({
      keyFile: keyFile(SESSION_KEY), walletAddress: DEPOSIT_WALLET, signerKind: "session_key", logger,
      fetchImpl: offline(calls, (u) =>
        u.pathname === "/data/wallet-open-orders"
          ? { body: { next_cursor: "", data: [{ ...rawOpenOrder("0x" + "03".repeat(32), { maker_address: DEPOSIT_WALLET }), signer_address: "0x" + "44".repeat(20) }] } }
          : undefined
      )
    });
    expect(t.walletType).toBe("3"); // DEPOSIT_WALLET
    const v = await t.listOpenOrdersForRisk();
    expect(v).toMatchObject({ method: "listWalletOpenOrders", scope: "wallet", complete: true, api_keys: null });
    expect(v.orders).toHaveLength(1);
    expect(v.orders[0]!.signer_address?.toLowerCase()).toBe("0x" + "44".repeat(20));
    expect(calls.some((c) => c.startsWith("GET /data/orders"))).toBe(false);
  });
});

describe("normalisation des erreurs de lecture", () => {
  it("UserInputError du SDK -> operation_non_supportee (422), jamais erreur interne ni panne", () => {
    let caught: unknown;
    try {
      wrapRead(new UserInputError("Wallet-wide orders require a Deposit Wallet."), "wallet_open_orders");
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(DTraderError);
    expect(caught).toMatchObject({ code: "operation_non_supportee", status: 422, retryable: false });
    expect((caught as Error).message).toContain("Wallet-wide orders require a Deposit Wallet.");
  });
});

describe("ordres ouverts illisibles et classification des échecs amont", () => {
  it("ordres ouverts au prix, à la taille ou au côté illisibles (acceptés tels quels par le schéma du SDK) : jamais comptés pour zéro, vue incomplète", async () => {
    const { logger } = capturingLogger();
    const t = await SdkTrading.create({
      keyFile: keyFile(OWNER_KEY), walletAddress: PROXY, signerKind: "owner_eoa", logger,
      fetchImpl: offline([], (u) => {
        if (u.pathname === "/data/orders") {
          return {
            body: {
              count: 5, limit: 100, next_cursor: "LTE=",
              data: [
                rawOpenOrder("0x" + "05".repeat(32)),
                rawOpenOrder("0x" + "06".repeat(32), { price: "" }),
                rawOpenOrder("0x" + "07".repeat(32), { price: "abc" }),
                rawOpenOrder("0x" + "08".repeat(32), { original_size: "x" }),
                rawOpenOrder("0x" + "09".repeat(32), { side: "HOLD" })
              ]
            }
          };
        }
        if (u.pathname === "/auth/api-keys") return { body: { apiKeys: [TEST_CLOB_KEY_ID] } };
        return undefined;
      })
    });
    const view = await t.listOpenOrdersForRisk();
    expect(view.complete).toBe(false);
    expect(view.orders.map((o) => o.order_id)).toEqual(["0x" + "05".repeat(32)]);
    expect(view.limits).toEqual(["4 ordre(s) ouvert(s) illisible(s) (prix, taille, côté ou asset absent) : engagement inconnu"]);
  });

  it("classification sans secret : limite de débit, HTTP, délai dépassé (même enveloppé), réponse inattendue, inconnu", () => {
    expect(classifyUpstreamError(new RateLimitError("trop", { retryAfter: 3 }))).toMatchObject({ kind: "rate_limited", http_status: 429, retry_after_seconds: 3 });
    // Sans Retry-After (cas constaté sur la Data API) : délai inconnu, jamais « 0 s ».
    expect(classifyUpstreamError(new RateLimitError("trop", { retryAfter: null as never }))).toMatchObject({ kind: "rate_limited", retry_after_seconds: null });
    expect(classifyUpstreamError(new RateLimitError("trop"))).toMatchObject({ kind: "rate_limited", retry_after_seconds: null });
    expect(classifyUpstreamError(new RequestRejectedError("indispo", { status: 503 }))).toMatchObject({ kind: "http_error", http_status: 503 });
    const abort = Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" });
    expect(classifyUpstreamError(new TransportError("fetch failed", { cause: abort }))).toMatchObject({ kind: "timeout" });
    expect(classifyUpstreamError(new TransportError("ECONNRESET"))).toMatchObject({ kind: "transport" });
    expect(classifyUpstreamError(new UnexpectedResponseError("schéma"))).toMatchObject({ kind: "unexpected_response" });
    expect(classifyUpstreamError(new Error("autre"))).toMatchObject({ kind: "unknown", http_status: null });
  });
});

describe("lecture des positions : un seul niveau de réessai (aucun réessai du SDK)", () => {
  it("HTTP 429 sans Retry-After (comme en production) : UNE seule requête, cause classée ; pages de 500", async () => {
    const urls: string[] = [];
    const fetch429 = (async (input: string | URL | Request) => {
      urls.push(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
      // Réponse telle qu'observée en production : corps vide, sans Retry-After, servie par CloudFront derrière Cloudflare.
      return new Response("", {
        status: 429,
        headers: { "cf-ray": "a64bcf238b811125-HEL", "x-cache": "Error from cloudfront", "x-amz-cf-pop": "HEL50-P1", server: "cloudflare", "content-length": "0", "set-cookie": "__cf_bm=secretcookie" }
      });
    }) as typeof fetch;
    const { logger, logs } = capturingLogger();
    const market = new SdkMarketData(logger, { fetchImpl: fetch429 });
    let err: unknown;
    await market.getPositions(PROXY).catch((e: unknown) => (err = e));
    expect(err).toMatchObject({
      operation: "positions",
      upstream: { kind: "rate_limited", http_status: 429, retry_after_seconds: null, sdk_error: "RateLimitError" },
      // En-têtes de diagnostic en liste blanche (pour un dossier au support) ; jamais de cookie.
      diagnostic: { http_status: 429, "cf-ray": "a64bcf238b811125-HEL", "x-cache": "Error from cloudfront", "x-amz-cf-pop": "HEL50-P1", server: "cloudflare", body_bytes: 0 }
    });
    expect(JSON.stringify((err as { diagnostic: unknown }).diagnostic)).not.toContain("secretcookie");
    logger.error({ err, job: "live_snapshot" }, "tâche périodique en échec");
    expect(JSON.parse(logs.at(-1)!).err.diagnostic).toMatchObject({ "cf-ray": "a64bcf238b811125-HEL" });
    expect(logs.at(-1)).not.toContain("secretcookie");
    expect(urls).toHaveLength(1); // le SDK aurait sinon refait 2 essais rapprochés
    expect(new URL(urls[0]!).searchParams.get("limit")).toBe("500");
  });
});

describe("règlement des trades lus par le SDK v2 (statuts TRADE_STATUS_*)", () => {
  function rawTrade(id: string, status: string) {
    return {
      asset_id: "1234567890", bucket_index: 0, fee_rate_bps: "500", id, last_update: "1764800100", maker_address: PROXY, maker_orders: [],
      market: CONDITION, match_time: "1764800000", outcome: "Yes", owner: TEST_CLOB_KEY_ID, price: "0.2", side: "BUY", size: "5", status,
      taker_order_id: "0x" + "0c".repeat(32), trader_side: "TAKER", transaction_hash: "0x" + "ab".repeat(32)
    };
  }

  it("le SDK transforme « CONFIRMED » en « TRADE_STATUS_CONFIRMED » ; DTrader en déduit bien le règlement (défaut de c8ea8a2 : toujours « matched »)", async () => {
    const { logger } = capturingLogger();
    const statuses = ["MATCHED", "MINED", "CONFIRMED", "RETRYING", "FAILED"];
    const t = await SdkTrading.create({
      keyFile: keyFile(OWNER_KEY), walletAddress: PROXY, signerKind: "owner_eoa", logger,
      fetchImpl: offline([], (u) =>
        u.pathname === "/data/trades" ? { body: { count: statuses.length, limit: 100, next_cursor: "LTE=", data: statuses.map((s, i) => rawTrade(`trade-${i}`, s)) } } : undefined
      )
    });
    const trades = await t.listAccountTrades(null);
    expect(trades.map((x) => x.status)).toEqual(["TRADE_STATUS_MATCHED", "TRADE_STATUS_MINED", "TRADE_STATUS_CONFIRMED", "TRADE_STATUS_RETRYING", "TRADE_STATUS_FAILED"]);
    expect(trades.map((x) => settlementFrom(x.status))).toEqual(["matched", "mined", "confirmed", "retrying", "failed"]);
    expect(trades[0]).toMatchObject({ price: "0.2", size: "5", fee_rate_bps: "500", trader_side: "TAKER", tx_hash: "0x" + "ab".repeat(32) });
  });
});
