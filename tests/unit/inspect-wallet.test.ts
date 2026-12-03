import { spawn } from "node:child_process";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { describe, expect, it } from "vitest";

/** Nœud RPC Polygon simulé (aucun accès réseau) : un comportement par cas. */
function mockRpc(handler: (method: string, params: unknown[]) => string): Promise<{ url: string; close: () => void }> {
  return new Promise((resolve) => {
    const srv = createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        const { method, params } = JSON.parse(body) as { method: string; params: unknown[] };
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ jsonrpc: "2.0", id: 1, result: handler(method, params) }));
      });
    });
    srv.listen(0, "127.0.0.1", () => resolve({ url: `http://127.0.0.1:${(srv.address() as AddressInfo).port}`, close: () => srv.close() }));
  });
}

function inspect(rpcs: string): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const p = spawn(path.resolve("deploy/scripts/inspect-wallet.sh"), ["0x5325bfa20b2faa4907093090b65d340c6ef11aa9", rpcs], {
      env: { ...process.env, INSPECT_OFFLINE_APIS: "1", NO_PROXY: "127.0.0.1", no_proxy: "127.0.0.1" }
    });
    let out = "";
    p.stdout.on("data", (c) => (out += c));
    p.on("close", (code) => (code === 0 ? resolve(JSON.parse(out) as Record<string, unknown>) : reject(new Error(`code ${code}`))));
  });
}

const OFFICIAL_IMPL = "44e999d5c2f66ef0861317f9a4805ac2e90aeb4f";
const base = (code: string) => (method: string, params: unknown[]) => {
  if (method === "eth_chainId") return "0x89";
  if (method === "eth_getCode") return code;
  if (method === "eth_getStorageAt") return "0x" + "0".repeat(64);
  const data = (params[0] as { data: string }).data;
  if (data === "0x313ce567") return "0x" + "6".padStart(64, "0");
  if (data.startsWith("0x70a08231")) return "0x" + (69680880).toString(16);
  return "0x";
};

describe("inspect-wallet.sh (nœud Polygon simulé)", () => {
  it("Proxy confirmé par l'implémentation officielle ; montant exact ; nœud d'un autre réseau écarté", async () => {
    const wrong = await mockRpc((m) => (m === "eth_chainId" ? "0x1" : "0x"));
    const ok = await mockRpc(base("0x363d3d373d3d3d363d73" + OFFICIAL_IMPL + "5af43d82803e903d91602b57fd5bf3"));
    try {
      const r = await inspect(`${wrong.url},${ok.url}`);
      expect(r.type).toMatchObject({ valeur: "Proxy Wallet Polymarket (ancien type)", certitude: "confirmé" });
      expect(r.pusd_onchain).toMatchObject({ montant: "69.68088", decimales: 6 });
      expect((r.rpc_ecartes as { raison: string }[])[0]!.raison).toMatch(/chainId 1/);
      expect(r.session_key_possible).toMatch(/^non/);
    } finally {
      wrong.close();
      ok.close();
    }
  });

  it("clone EIP-1167 d'une autre implémentation : « inconnu », jamais « Proxy Polymarket »", async () => {
    const ok = await mockRpc(base("0x363d3d373d3d3d363d73" + "ab".repeat(20) + "5af43d82803e903d91602b57fd5bf3"));
    try {
      expect((await inspect(ok.url)).type).toMatchObject({ certitude: "inconnu" });
    } finally {
      ok.close();
    }
  });

  it("réponse malformée : type et solde « indisponible », jamais un solde nul", async () => {
    const bad = await mockRpc((m) => (m === "eth_chainId" ? "0x89" : "pas-hexadécimal"));
    try {
      const r = await inspect(bad.url);
      expect((r.type as { valeur: string }).valeur).toMatch(/^indisponible/);
      expect(String(r.pusd_onchain)).toMatch(/^indisponible/);
    } finally {
      bad.close();
    }
  });
});
