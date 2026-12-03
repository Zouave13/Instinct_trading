import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Harness } from "../helpers/harness.js";
import { makeHarness, makePrincipal } from "../helpers/harness.js";

/** Jalon 1 : connectivité Instinct (ping, connection-test, 401 JSON, pas de secret dans les logs, aucun ordre). */
describe("jalon connectivité", () => {
  let h: Harness;
  let token: string;
  let readOnlyToken: string;

  beforeAll(async () => {
    h = await makeHarness();
    token = (await makePrincipal(h, "instinct", "agent", ["read", "trade", "cancel"])).token;
    readOnlyToken = (await makePrincipal(h, "lecteur", "agent", ["read"])).token;
  });
  afterAll(async () => h.close());

  const auth = (t: string) => ({ authorization: `Bearer ${t}` });

  it("GET /v1/ping avec token valide -> réponse exacte attendue", async () => {
    const res = await h.app.inject({ method: "GET", url: "/v1/ping", headers: auth(token) });
    expect(res.statusCode).toBe(200);
    expect(res.headers["content-type"]).toMatch(/application\/json/);
    const body = res.json();
    expect(body).toEqual({ status: "ok", service: "dtrader", mode: "read_only", message: "pong", request_id: expect.stringMatching(/^req_[0-9a-f-]{36}$/) });
    expect(res.headers["x-request-id"]).toBe(body.request_id);
    expect(res.headers["cache-control"]).toBe("no-store");
  });

  it("401 JSON si token absent", async () => {
    const res = await h.app.inject({ method: "GET", url: "/v1/ping" });
    expect(res.statusCode).toBe(401);
    expect(res.headers["www-authenticate"]).toMatch(/^Bearer/);
    expect(res.json()).toEqual({ error: { code: "auth_invalide", message: expect.any(String), retryable: false, request_id: expect.any(String) } });
  });

  it("401 JSON si token mauvais, mal formé ou mauvais schéma", async () => {
    for (const header of [`Bearer dtr_${"A".repeat(43)}`, "Bearer abc", `Basic ${token}`, `Bearer  ${token} x`]) {
      const res = await h.app.inject({ method: "GET", url: "/v1/ping", headers: { authorization: header } });
      expect(res.statusCode).toBe(401);
      expect(res.json().error.code).toBe("auth_invalide");
    }
  });

  it("POST /v1/connection-test renvoie le nonce", async () => {
    const res = await h.app.inject({ method: "POST", url: "/v1/connection-test", headers: auth(token), payload: { nonce: "instinct-test-001" } });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ status: "ok", nonce: "instinct-test-001", principal: "instinct", request_id: expect.any(String) });
  });

  it("connection-test : champs inconnus, nonce trop long, mauvais type, JSON invalide, content-type", async () => {
    const bad = [
      { nonce: "x", extra: 1 },
      { nonce: "a".repeat(65) },
      { nonce: 12 },
      {},
      { nonce: "avec espace" }
    ];
    for (const payload of bad) {
      const res = await h.app.inject({ method: "POST", url: "/v1/connection-test", headers: auth(token), payload });
      expect(res.statusCode).toBe(400);
      expect(res.json().error.code).toBe("requete_invalide");
    }
    const notJson = await h.app.inject({ method: "POST", url: "/v1/connection-test", headers: { ...auth(token), "content-type": "application/json" }, payload: "{nonce" });
    expect(notJson.statusCode).toBe(400);
    const text = await h.app.inject({ method: "POST", url: "/v1/connection-test", headers: { ...auth(token), "content-type": "text/plain" }, payload: "nonce" });
    expect(text.statusCode).toBe(415);
    const big = await h.app.inject({ method: "POST", url: "/v1/connection-test", headers: auth(token), payload: { nonce: "x".repeat(5000) } });
    expect(big.statusCode).toBe(413);
  });

  it("connection-test refuse les valeurs ressemblant à des secrets", async () => {
    for (const nonce of [token, "0x" + "a".repeat(64), "123456789:" + "A".repeat(35)]) {
      const res = await h.app.inject({ method: "POST", url: "/v1/connection-test", headers: auth(token), payload: { nonce } });
      expect(res.statusCode).toBe(400);
      expect(res.json().error.code).toBe("requete_invalide");
    }
  });

  it("aucun ordre possible en read_only (et scope trade exigé)", async () => {
    const order = {
      client_order_id: "cid-readonly-0001",
      market_id: "500",
      asset_id: "1111",
      discovery_ref: "disc_" + "a".repeat(24),
      side: "buy",
      limit_price: "0.5",
      quantity: "10",
      strategy_id: "s1",
      decision_id: "d1"
    };
    const res = await h.app.inject({ method: "POST", url: "/v1/order", headers: auth(token), payload: order });
    expect(res.statusCode).toBe(423);
    expect(res.json().error.code).toBe("trading_suspendu");
    const ro = await h.app.inject({ method: "POST", url: "/v1/order", headers: auth(readOnlyToken), payload: order });
    expect(ro.statusCode).toBe(403);
    expect(ro.json().error.code).toBe("acces_interdit");
    const { rows } = await h.db.query("SELECT COUNT(*)::int AS n FROM orders");
    expect(rows[0].n).toBe(0);
  });

  it("Instinct (agent) n'a pas accès aux routes admin", async () => {
    for (const [method, url, payload] of [
      ["POST", "/v1/admin/mode", { mode: "live", confirm: "ACTIVER-LIVE" }],
      ["PUT", "/v1/admin/risk-config", { config: {} }],
      ["POST", "/v1/admin/resume", {}]
    ] as const) {
      const res = await h.app.inject({ method, url, headers: auth(token), payload });
      expect(res.statusCode).toBe(403);
    }
  });

  it("route inconnue -> 404 JSON ; santé sans auth", async () => {
    const res = await h.app.inject({ method: "GET", url: "/v1/nope", headers: auth(token) });
    expect(res.statusCode).toBe(404);
    expect(res.json().error.code).toBe("requete_invalide");
    expect((await h.app.inject({ method: "GET", url: "/health/live" })).json()).toEqual({ status: "ok" });
    expect((await h.app.inject({ method: "GET", url: "/health/ready" })).json()).toEqual({ status: "ok" });
  });

  it("aucun token ni en-tête Authorization dans les journaux", async () => {
    await h.app.inject({ method: "GET", url: "/v1/ping", headers: auth(token) });
    await h.app.inject({ method: "GET", url: "/v1/ping", headers: { authorization: "Bearer dtr_" + "B".repeat(43) } });
    const all = h.logs.join("\n");
    expect(all.length).toBeGreaterThan(0);
    expect(all).not.toContain(token);
    expect(all).not.toContain("dtr_" + "B".repeat(43));
    expect(all).not.toMatch(/Bearer dtr_/);
  });
});
