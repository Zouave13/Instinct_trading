import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { hashTypedData, recoverAddress } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { describe, expect, it } from "vitest";
import { SdkTrading } from "../../src/polymarket/sdk-adapter.js";
import { deriveProxyWallet, signerWalletRelation, WALLET_DERIVATION } from "../../src/polymarket/wallet-derivation.js";
import { capturingLogger } from "../helpers/harness.js";

// Clé de TEST publique (jamais utilisée sur un compte réel). Aucun appel réseau : fetch est simulé.
const TEST_KEY = ("0x" + "33".repeat(32)) as `0x${string}`;
const OWNER = privateKeyToAccount(TEST_KEY).address;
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
    calls.push(`${init?.method ?? "GET"} ${url.host}${url.pathname}${url.search}`);
    const key = url.host + url.pathname;
    if (key in routes) return new Response(JSON.stringify(routes[key]), { status: 200, headers: { "content-type": "application/json" } });
    return new Response(JSON.stringify({ error: "offline" }), { status: 404, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
}

function keyFile(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "dtr-key-"));
  const f = path.join(dir, "key");
  writeFileSync(f, TEST_KEY, { mode: 0o600 });
  return f;
}

describe("Proxy Wallet Polymarket (ancien type) avec clé propriétaire : chemin hors ligne avec le SDK réel", () => {
  it("constantes officielles : l'implémentation du proxy est celle relevée sur le compte inspecté", () => {
    expect(WALLET_DERIVATION.proxyImplementation.toLowerCase()).toBe("0x44e999d5c2f66ef0861317f9a4805ac2e90aeb4f");
    expect(WALLET_DERIVATION.proxyFactory.toLowerCase()).toBe("0xab45c5a4b0c941a2f231c04c3f49182e1a254052");
  });

  it("la dérivation DTrader du proxy coïncide avec la classification du SDK (OWNER / POLY_PROXY) ; ordre signé par le propriétaire", async () => {
    const proxy = deriveProxyWallet(OWNER);
    expect(signerWalletRelation(OWNER, proxy)).toBe("OWNER_POLY_PROXY");
    const calls: string[] = [];
    const { logger, logs } = capturingLogger();
    const t = await SdkTrading.create({ keyFile: keyFile(), walletAddress: proxy, signerKind: "owner_eoa", logger, fetchImpl: offlineFetch(calls) });
    expect(t.walletType).toBe(String(2 - 1)); // WalletType.POLY_PROXY = 1 (énumération du SDK)
    const prepared = await t.prepareLimitOrder({ assetId: ASSET, side: "buy", price: "0.45", size: "10", expirationEpochSeconds: null, postOnly: false });
    const so = prepared.signedOrder as Record<string, string | number>;
    // Proxy Polymarket : fonds et parts au proxy (maker), signature par le propriétaire (signer), type 1.
    expect(String(so.maker).toLowerCase()).toBe(proxy.toLowerCase());
    expect(String(so.signer).toLowerCase()).toBe(OWNER.toLowerCase());
    expect(so).toMatchObject({ makerAmount: "4500000", takerAmount: "10000000", side: "BUY", signatureType: 1 });
    // Le hash pré-calculé est bien le digest signé : la signature se vérifie avec la clé du propriétaire.
    const recovered = await recoverAddress({ hash: prepared.orderHash as `0x${string}`, signature: so.signature as `0x${string}` });
    expect(recovered.toLowerCase()).toBe(OWNER.toLowerCase());
    expect(calls.filter((c) => c.startsWith("POST"))).toEqual([]);
    expect(logs.join("\n")).not.toContain(TEST_KEY.slice(2));
    expect(typeof hashTypedData).toBe("function");
  });

  it("clé du propriétaire déclarée comme session key : refusée (live désactivé), aucune ambiguïté sur les pouvoirs", async () => {
    const proxy = deriveProxyWallet(OWNER);
    const { logger } = capturingLogger();
    await expect(SdkTrading.create({ keyFile: keyFile(), walletAddress: proxy, signerKind: "session_key", logger, fetchImpl: offlineFetch([]) })).rejects.toThrow(/OWNER.*session_key/);
  });

  it("mauvaise clé pour ce proxy : le SDK la prendrait pour une session key ; DTrader refuse si « owner_eoa » est déclaré", async () => {
    const someoneElsesProxy = deriveProxyWallet("0x" + "44".repeat(20) as `0x${string}`);
    expect(signerWalletRelation(OWNER, someoneElsesProxy)).toBe("AUTRE_SESSION_KEY_OU_DEPOSIT_WALLET");
    const { logger } = capturingLogger();
    await expect(SdkTrading.create({ keyFile: keyFile(), walletAddress: someoneElsesProxy, signerKind: "owner_eoa", logger, fetchImpl: offlineFetch([]) })).rejects.toThrow(/SESSION_KEY.*owner_eoa/);
  });
});
