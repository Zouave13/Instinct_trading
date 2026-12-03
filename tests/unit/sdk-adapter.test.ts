import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { RateLimitError, RequestRejectedError, SigningError, TimeoutError, UserInputError } from "@polymarket/client";
import { concat, decodeAbiParameters, keccak256, recoverAddress, size, slice } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { describe, expect, it } from "vitest";
import { normalizeMarket } from "../../src/polymarket/normalize.js";
import { classifyPostError, normalizeOrderBook, normalizeTrade, orderHashFromPayload, SdkTrading } from "../../src/polymarket/sdk-adapter.js";
import { UncertainSubmissionError } from "../../src/polymarket/port.js";
import { capturingLogger } from "../helpers/harness.js";

// Clé de TEST publique (jamais utilisée sur un compte réel). Aucun appel réseau : fetch est simulé.
const TEST_KEY = ("0x" + "11".repeat(32)) as `0x${string}`;
const WALLET = "0x" + "22".repeat(20);
const ASSET = "1234567890";
const CONDITION = "0x" + "ab".repeat(32);

function offlineFetch(calls: string[]): typeof fetch {
  const routes: Record<string, unknown> = {
    "clob.polymarket.com/auth/api-key": { apiKey: "00000000-0000-4000-8000-000000000000", secret: "c2VjcmV0c2VjcmV0c2VjcmV0", passphrase: "p" },
    "relayer-v2.polymarket.com/deployed": { deployed: true },
    [`clob.polymarket.com/markets-by-token/${ASSET}`]: { condition_id: CONDITION },
    [`clob.polymarket.com/clob-markets/${CONDITION}`]: { fd: { r: 0.02, e: 1 }, mts: 0.01, nr: false, t: [{ t: ASSET, o: "Yes" }, { t: "987654321", o: "No" }] }
  };
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    calls.push(`${init?.method ?? "GET"} ${url.host}${url.pathname}`);
    const key = url.host + url.pathname;
    if (key in routes) return new Response(JSON.stringify(routes[key]), { status: 200, headers: { "content-type": "application/json" } });
    return new Response(JSON.stringify({ error: "offline" }), { status: 404, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
}

describe("adaptateur SDK @polymarket/client (hors ligne)", () => {
  it("signe un ordre LIMIT réel via le SDK ; le hash pré-calculé est le digest EIP-712 contenu dans la signature", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "dtr-key-"));
    const keyFile = path.join(dir, "key");
    writeFileSync(keyFile, TEST_KEY, { mode: 0o600 });
    const calls: string[] = [];
    const { logger, logs } = capturingLogger();
    const t = await SdkTrading.create({ keyFile, walletAddress: WALLET, signerKind: "session_key", logger, fetchImpl: offlineFetch(calls) });
    const prepared = await t.prepareLimitOrder({ assetId: ASSET, side: "buy", price: "0.45", size: "10", expirationEpochSeconds: null, postOnly: false });
    const so = prepared.signedOrder as Record<string, string | number>;
    // Montants exacts (aucun arrondi) : 10 parts à 0.45 = 4.5 pUSD (6 décimales).
    expect(so).toMatchObject({ maker: WALLET, tokenId: ASSET, makerAmount: "4500000", takerAmount: "10000000", side: "BUY", signatureType: 3 });
    expect(prepared.orderHash).toMatch(/^0x[0-9a-f]{64}$/);
    // Aucun POST : préparer un ordre ne le soumet pas.
    expect(calls.filter((c) => c.startsWith("POST"))).toEqual([]);

    // Vérification indépendante : signature de session key = abi(address sessionKey, uint256, bytes erc7739),
    // erc7739 = sig(65) || appDomainSeparator(32) || contentsHash(32) || contentsType || uint16(len).
    const [sessionKey, , inner] = decodeAbiParameters([{ type: "address" }, { type: "uint256" }, { type: "bytes" }], so.signature as `0x${string}`);
    expect(sessionKey.toLowerCase()).toBe(privateKeyToAccount(TEST_KEY).address.toLowerCase());
    const appDomainSeparator = slice(inner, 65, 97);
    const contentsHash = slice(inner, 97, 129);
    const typeLen = parseInt(slice(inner, size(inner) - 2), 16);
    const contentsType = Buffer.from(slice(inner, 129, 129 + typeLen).slice(2), "hex").toString("utf8");
    expect(contentsType.startsWith("Order(uint256 salt,address maker,address signer,uint256 tokenId")).toBe(true);
    // Le digest EIP-712 de l'ordre (= orderID attendu côté CLOB) est keccak(0x1901 || domainSeparator || hashStruct(order)).
    expect(prepared.orderHash).toBe(keccak256(concat(["0x1901", appDomainSeparator, contentsHash])));
    // La clé privée n'apparaît jamais dans les journaux.
    expect(logs.join("\n")).not.toContain(TEST_KEY.slice(2));
  });

  it("orderHashFromPayload (signer EOA, primaryType Order) : le signataire se retrouve à partir du hash", async () => {
    const account = privateKeyToAccount(TEST_KEY);
    const payload = {
      domain: { name: "Polymarket CTF Exchange", version: "1", chainId: 137, verifyingContract: "0x4bFb41d5B3570DeFd03C39a9A4D8dE6Bd8B8982E" as const },
      types: {
        Order: [
          { name: "salt", type: "uint256" }, { name: "maker", type: "address" }, { name: "signer", type: "address" }, { name: "taker", type: "address" },
          { name: "tokenId", type: "uint256" }, { name: "makerAmount", type: "uint256" }, { name: "takerAmount", type: "uint256" },
          { name: "expiration", type: "uint256" }, { name: "nonce", type: "uint256" }, { name: "feeRateBps", type: "uint256" },
          { name: "side", type: "uint8" }, { name: "signatureType", type: "uint8" }
        ]
      },
      primaryType: "Order" as const,
      message: { salt: 1n, maker: account.address, signer: account.address, taker: "0x0000000000000000000000000000000000000000", tokenId: 123n, makerAmount: 4500000n, takerAmount: 10000000n, expiration: 0n, nonce: 0n, feeRateBps: 0n, side: 0, signatureType: 0 }
    };
    const signature = await account.signTypedData(payload);
    const hash = orderHashFromPayload(payload as never);
    expect(hash).toMatch(/^0x[0-9a-f]{64}$/);
    expect(await recoverAddress({ hash: hash as `0x${string}`, signature })).toBe(account.address);
    expect(orderHashFromPayload({ ...payload, primaryType: "Autre" } as never)).toBeNull();
  });
});

describe("classification des échecs de soumission (aucune resoumission aveugle)", () => {
  it("erreurs certaines -> rejeté", () => {
    expect(classifyPostError(new UserInputError("prix invalide"))).toMatchObject({ kind: "rejected", code: "user_input" });
    expect(classifyPostError(new SigningError("x"))).toMatchObject({ kind: "rejected", code: "signing" });
    expect(classifyPostError(new RateLimitError("trop", { retryAfter: 3 }))).toMatchObject({ kind: "rejected", code: "rate_limited", retryAfterSeconds: 3 });
    expect(classifyPostError(new RequestRejectedError("refus", { status: 400 }))).toMatchObject({ kind: "rejected", code: "http_400" });
    expect(classifyPostError(new RequestRejectedError("géo", { status: 403 }))).toMatchObject({ kind: "rejected", code: "restricted" });
    expect(classifyPostError(new RequestRejectedError("cancel-only", { status: 503 }))).toMatchObject({ kind: "rejected", code: "trading_unavailable" });
  });
  it("issue ambiguë (timeout, 5xx, 408, réseau) -> UncertainSubmissionError", () => {
    for (const err of [new TimeoutError("délai"), new RequestRejectedError("passerelle", { status: 502 }), new RequestRejectedError("t", { status: 500 }), new RequestRejectedError("t", { status: 408 }), new TypeError("fetch failed"), new Error("ECONNRESET")]) {
      expect(() => classifyPostError(err)).toThrow(UncertainSubmissionError);
    }
  });
});

describe("normalisation", () => {
  const gamma = (version: string | undefined) => ({
    id: "500",
    slug: "m",
    question: "Q ?",
    conditionId: CONDITION,
    ...(version ? { version } : {}),
    outcomes: { yes: { label: "Yes", tokenId: "111", positionId: "999111", price: "0.4" }, no: { label: "No", tokenId: "222", positionId: "999222", price: "0.6" } },
    state: { closed: false, acceptingOrders: true },
    prices: { bestBid: "0", bestAsk: "1" },
    events: [{ id: "900", slug: "e" }]
  });
  it("v2 : position_id, jamais présenté comme token_id ; v1 : token_id ; version inconnue : aucun identifiant", () => {
    const v2 = normalizeMarket(gamma("v2"));
    expect(v2.outcomes[0]).toMatchObject({ asset_id: "999111", asset_type: "position_id", token_id: null, position_id: "999111" });
    const v1 = normalizeMarket(gamma("v1"));
    expect(v1.outcomes[1]).toMatchObject({ asset_id: "222", asset_type: "token_id", token_id: "222", position_id: null });
    const unk = normalizeMarket(gamma(undefined));
    expect(unk.outcomes[0]).toMatchObject({ asset_id: null, asset_type: null, token_id: null, position_id: null });
  });
  it("prix fictifs bestBid=0/bestAsk=1 masqués (null), pas présentés comme des prix", () => {
    expect(normalizeMarket(gamma("v2")).indicative_prices).toMatchObject({ best_bid: null, best_ask: null });
  });
  it("carnet trié (bids décroissants, asks croissants), horodatage amont conservé", () => {
    const b = normalizeOrderBook({ assetId: "1", bids: [{ price: "0.40", size: "1" }, { price: "0.45", size: "2" }], asks: [{ price: "0.60", size: "1" }, { price: "0.55", size: "3" }], timestamp: "1700000000000" }, "1");
    expect(b.bids.map((l) => l.price)).toEqual(["0.45", "0.40"]);
    expect(b.asks.map((l) => l.price)).toEqual(["0.55", "0.60"]);
    expect(b.upstream_timestamp_ms).toBe(1700000000000);
  });
  it("trade : statut et legs maker normalisés", () => {
    const t = normalizeTrade({ id: "t1", takerOrderId: "0xaa", assetId: "1", side: "BUY", price: "0.5", size: "10", status: "confirmed", traderSide: "MAKER", makerOrders: [{ orderId: "0xbb", assetId: "1", side: "SELL", price: "0.5", matchedAmount: "4" }] });
    expect(t).toMatchObject({ status: "CONFIRMED", trader_side: "MAKER", maker_orders: [{ order_id: "0xbb", matched_amount: "4", side: "sell" }] });
  });
});
