import { createSecureClient, production } from "@polymarket/client";
import { privateKey } from "@polymarket/client/viem";
import { privateKeyToAccount } from "viem/accounts";
import { describe, expect, it } from "vitest";
import { restrictedSigner } from "../../src/polymarket/sdk-adapter.js";
import { assertAllowedTypedData, ORDER_EXCHANGES } from "../../src/polymarket/signer-policy.js";
import { deriveProxyWallet } from "../../src/polymarket/wallet-derivation.js";

// Clé de TEST publique (jamais utilisée sur un compte réel). Aucun appel réseau réel.
const KEY = ("0x" + "33".repeat(32)) as `0x${string}`;
const OWNER = privateKeyToAccount(KEY).address;
const PROXY = deriveProxyWallet(OWNER);
const contracts = (production as unknown as { contracts: Record<string, string> }).contracts;
const owner = { wallet: PROXY, signer: OWNER, signerKind: "owner_eoa" as const };
const order = (over: Record<string, unknown> = {}, domain: Record<string, unknown> = {}) => ({
  domain: { name: "Polymarket CTF Exchange", version: "2", chainId: 137, verifyingContract: contracts.standardExchange, ...domain },
  primaryType: "Order",
  message: { maker: PROXY, signer: OWNER, signatureType: 1, tokenId: 1n, makerAmount: 1n, takerAmount: 1n, side: 0, ...over }
});

describe("politique de signature : la clé ne signe que l'authentification CLOB et les ordres du wallet configuré", () => {
  it("contrats d'échange officiels du SDK épinglé (3)", () => {
    expect(ORDER_EXCHANGES.size).toBe(3);
    expect(ORDER_EXCHANGES.has(contracts.standardExchange!.toLowerCase())).toBe(true);
  });

  it("acceptés : ClobAuth de la clé, Order maker = proxy et signer = propriétaire", () => {
    expect(() => assertAllowedTypedData({ domain: { name: "ClobAuthDomain", version: "1", chainId: 137 }, primaryType: "ClobAuth", message: { address: OWNER } }, owner)).not.toThrow();
    expect(() => assertAllowedTypedData(order(), owner)).not.toThrow();
    expect(() => assertAllowedTypedData(order({}, { verifyingContract: contracts.negRiskExchange }), owner)).not.toThrow();
  });

  it("refusés : autre maker, autre signer, contrat non officiel, autre chaîne, authentification d'une autre adresse", () => {
    expect(() => assertAllowedTypedData(order({ maker: "0x" + "9".repeat(40) }), owner)).toThrow(/maker/);
    expect(() => assertAllowedTypedData(order({ signer: "0x" + "9".repeat(40) }), owner)).toThrow(/signer/);
    expect(() => assertAllowedTypedData(order({}, { verifyingContract: contracts.collateralToken }), owner)).toThrow(/échange officiel/);
    expect(() => assertAllowedTypedData(order({}, { chainId: 1 }), owner)).toThrow(/chainId/);
    expect(() => assertAllowedTypedData({ domain: { name: "ClobAuthDomain", chainId: 137 }, primaryType: "ClobAuth", message: { address: "0x" + "9".repeat(40) } }, owner)).toThrow(/autre adresse/);
  });

  it("refusés : transactions de wallet (Batch, SafeTx), retrait, création de proxy, opérations, type inconnu ; ERC-1271 pour une clé propriétaire", () => {
    for (const primaryType of ["Batch", "SafeTx", "Withdraw", "CreateProxy", "Op", "Permit", undefined]) {
      expect(() => assertAllowedTypedData({ domain: { chainId: 137, name: "Polymarket", verifyingContract: PROXY }, primaryType, message: {} }, owner)).toThrow(/non autorisé/);
    }
    const wrapped = { domain: { chainId: 137, verifyingContract: contracts.standardExchange }, primaryType: "TypedDataSign", message: { verifyingContract: PROXY, contents: { maker: PROXY } } };
    expect(() => assertAllowedTypedData(wrapped, owner)).toThrow(/session key/);
    expect(() => assertAllowedTypedData(wrapped, { ...owner, signerKind: "session_key" })).not.toThrow();
  });

  it("signer remis au SDK : signMessage et sendTransaction toujours refusés", async () => {
    const s = restrictedSigner(privateKey(KEY), owner);
    await expect(s.signMessage("n'importe quoi")).rejects.toThrow(/signMessage non autorisé/);
    await expect(s.sendTransaction({})).rejects.toThrow(/transaction on-chain/);
    await expect(s.signTypedData({ domain: { chainId: 137, name: "Polymarket" }, primaryType: "Withdraw", types: {}, message: {} } as never)).rejects.toThrow(/non autorisé/);
  });

  it("SDK réel, hors ligne : un transfert de fonds depuis le Proxy échoue ; seule l'authentification a été signée", async () => {
    const calls: string[] = [];
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
      calls.push(`${init?.method ?? "GET"} ${url.host}${url.pathname}`);
      if (url.pathname === "/auth/api-key") return Response.json({ apiKey: "00000000-0000-4000-8000-000000000000", secret: "c2VjcmV0c2VjcmV0c2VjcmV0", passphrase: "p" });
      if (url.pathname === "/deployed") return Response.json({ deployed: true });
      return Response.json({ error: "offline" }, { status: 404 });
    }) as typeof fetch;
    const base = restrictedSigner(privateKey(KEY), owner);
    const signed: string[] = [];
    const signer = {
      ...base,
      signTypedData: async (p: Parameters<typeof base.signTypedData>[0]) => {
        const r = await base.signTypedData(p);
        signed.push(String((p as { primaryType?: unknown }).primaryType));
        return r;
      }
    };
    const client = (await createSecureClient({ signer: signer as never, wallet: PROXY, fetch: fetchImpl })) as unknown as { transferErc20(r: unknown): Promise<unknown> };
    await expect(client.transferErc20({ amount: 1n, recipientAddress: OWNER, tokenAddress: contracts.collateralToken })).rejects.toThrow();
    expect(signed).toEqual(["ClobAuth"]);
    expect(calls.some((c) => c.startsWith("POST"))).toBe(false);
  });
});
