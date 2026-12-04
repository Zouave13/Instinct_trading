import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { signCallback, verifyCallback } from "../../src/security/hmac.js";
import { isBlockedAddress } from "../../src/security/ssrf.js";
import { CallbackDelivery } from "../../src/workers/callbacks.js";
import type { HttpPoster } from "../../src/workers/callbacks.js";
import { buildServices } from "../../src/services/services.js";
import { MarketWatch } from "../../src/workers/market-watch.js";
import { PriceAlerts } from "../../src/workers/price-alerts.js";
import { maybeSendNoonReport } from "../../src/workers/report.js";
import { fixtureBook } from "../helpers/fake-polymarket.js";
import type { Harness } from "../helpers/harness.js";
import { makeHarness, makePrincipal } from "../helpers/harness.js";
import { auth, discover, orderBody, paperSetup, permissiveConfig } from "../helpers/scenario.js";

const SECRET = "cb_secret_" + "k".repeat(30);
const publicDns = async () => [{ address: "93.184.215.14", family: 4 as const }];

describe("événements Instinct, alertes et rapport", () => {
  let h: Harness;
  let token: string;
  beforeEach(async () => {
    h = await makeHarness({ env: { TELEGRAM_ALERT_CHAT_ID: "111" } });
    token = (await paperSetup(h)).token;
  });
  afterEach(async () => h.close());

  it("GET /v1/events : flux ordonné avec curseur, événements d'ordre", async () => {
    const ref = await discover(h, token);
    await h.app.inject({ method: "POST", url: "/v1/order", headers: auth(token), payload: orderBody(ref) });
    const r1 = (await h.app.inject({ method: "GET", url: "/v1/events?limit=1", headers: auth(token) })).json();
    expect(r1.events).toHaveLength(1);
    const r2 = (await h.app.inject({ method: "GET", url: `/v1/events?after=${r1.next_after}`, headers: auth(token) })).json();
    expect(r2.events.every((e: { seq: string }) => BigInt(e.seq) > BigInt(r1.next_after))).toBe(true);
    expect([...r1.events, ...r2.events].some((e: { type: string; data: { order: { state: string } } }) => e.type === "order.updated" && e.data.order.state === "open")).toBe(true);
  });

  it("callbacks signés HMAC ; vérification : falsification, horodatage ancien, rejeu", async () => {
    await h.db.query("UPDATE event_outbox SET status = 'pending'");
    await h.services.notifier.emit(h.db, "system.degraded", { component: "test" }, "k1");
    await h.db.query("UPDATE event_outbox SET status = 'pending'");
    const received: { headers: Record<string, string>; body: string }[] = [];
    const poster: HttpPoster = async (_u, _p, headers, body) => {
      received.push({ headers, body });
      return 200;
    };
    const cb = new CallbackDelivery({ db: h.db, url: "https://instinct.example.com/hook", secret: SECRET, allowPrivate: false, notifier: h.services.notifier, logger: h.logger, poster, resolver: publicDns });
    const res = await cb.deliverBatch();
    expect(res.delivered).toBeGreaterThan(0);
    const seen = new Set<string>();
    const first = received[0]!;
    const hdr = { eventId: first.headers["x-dtrader-event-id"], timestamp: first.headers["x-dtrader-timestamp"], signature: first.headers["x-dtrader-signature"] };
    expect(verifyCallback({ secret: SECRET, headers: hdr, rawBody: first.body, seen })).toEqual({ ok: true });
    expect(verifyCallback({ secret: SECRET, headers: hdr, rawBody: first.body, seen })).toEqual({ ok: false, reason: "replay" });
    expect(verifyCallback({ secret: SECRET, headers: hdr, rawBody: first.body + " ", seen: new Set() })).toEqual({ ok: false, reason: "bad_signature" });
    expect(verifyCallback({ secret: "autre", headers: hdr, rawBody: first.body, seen: new Set() })).toEqual({ ok: false, reason: "bad_signature" });
    const old = Math.floor(Date.now() / 1000) - 3600;
    expect(verifyCallback({ secret: SECRET, headers: { ...hdr, timestamp: String(old), signature: signCallback(SECRET, old, hdr.eventId!, first.body) }, rawBody: first.body, seen: new Set() })).toEqual({ ok: false, reason: "stale" });
  });

  it("callbacks : réessais bornés puis file morte ; destination privée refusée (SSRF)", async () => {
    await h.services.notifier.emit(h.db, "system.degraded", { component: "test" }, "k2");
    await h.db.query("UPDATE event_outbox SET status = 'pending'");
    const failing: HttpPoster = async () => 500;
    const cb = new CallbackDelivery({ db: h.db, url: "https://instinct.example.com/hook", secret: SECRET, allowPrivate: false, notifier: h.services.notifier, logger: h.logger, poster: failing, resolver: publicDns });
    for (let i = 0; i < 10; i++) {
      await h.db.query("UPDATE event_outbox SET next_attempt_at = now() WHERE status = 'pending'");
      await cb.deliverBatch(100);
    }
    const { rows } = await h.db.query("SELECT DISTINCT status, attempts FROM event_outbox");
    expect(rows).toEqual([{ status: "dead", attempts: 10 }]);
    await h.services.notifier.emit(h.db, "system.degraded", { component: "ssrf" }, "k3");
    await h.db.query("UPDATE event_outbox SET status = 'pending', attempts = 0, next_attempt_at = now() WHERE dedupe_key = 'k3'");
    let called = false;
    const ssrf = new CallbackDelivery({ db: h.db, url: "https://127.0.0.1/hook", secret: SECRET, allowPrivate: false, notifier: h.services.notifier, logger: h.logger, poster: async () => ((called = true), 200) });
    await ssrf.deliverBatch();
    expect(called).toBe(false);
    const k3 = await h.db.query("SELECT status, last_error FROM event_outbox WHERE dedupe_key = 'k3'");
    expect(k3.rows[0].status).toBe("dead");
    expect(k3.rows[0].last_error).toMatch(/ssrf/);
    // DNS rebinding : un nom public qui résout (aussi) vers une adresse privée est refusé.
    await h.services.notifier.emit(h.db, "system.degraded", { component: "rebind" }, "k4");
    await h.db.query("UPDATE event_outbox SET status = 'pending', attempts = 0, next_attempt_at = now() WHERE dedupe_key = 'k4'");
    const rebind = new CallbackDelivery({
      db: h.db, url: "https://instinct.example.com/hook", secret: SECRET, allowPrivate: false, notifier: h.services.notifier, logger: h.logger,
      poster: async () => ((called = true), 200),
      resolver: async () => [{ address: "93.184.215.14", family: 4 }, { address: "::ffff:169.254.169.254", family: 6 }]
    });
    await rebind.deliverBatch();
    expect(called).toBe(false);
    const k4 = await h.db.query("SELECT status FROM event_outbox WHERE dedupe_key = 'k4'");
    expect(k4.rows[0].status).toBe("dead");
  });

  it("classification SSRF des adresses", () => {
    for (const ip of ["127.0.0.1", "10.1.2.3", "172.16.0.1", "192.168.1.1", "169.254.169.254", "100.64.0.1", "0.0.0.0", "::1", "::", "fe80::1", "fd00::1", "::ffff:127.0.0.1", "::ffff:10.0.0.1", "64:ff9b::a00:1", "224.0.0.1"]) {
      expect(isBlockedAddress(ip), ip).toBe(true);
    }
    for (const ip of ["1.1.1.1", "8.8.8.8", "2606:4700:4700::1111", "::ffff:8.8.8.8"]) expect(isBlockedAddress(ip), ip).toBe(false);
  });

  it("alerte « 15 points » : variation absolue de 0.15 avec fenêtre et cooldown", async () => {
    await permissiveConfig(h, (c) => (c.price_alert = { threshold: "0.15", window_seconds: 3600, cooldown_seconds: 3600, extra_asset_ids: ["1111"] }));
    const pa = new PriceAlerts({ db: h.db, market: h.market, notifier: h.services.notifier, logger: h.logger });
    const t0 = new Date(Date.now() - 1800_000);
    h.market.books.set("1111", fixtureBook("1111", [["0.39", "10"]], [["0.41", "10"]]));
    await pa.run(t0); // référence 0.40
    h.market.books.set("1111", fixtureBook("1111", [["0.53", "10"]], [["0.55", "10"]]));
    expect((await pa.run(new Date(t0.getTime() + 60_000))).alerts).toBe(0); // +0.14 : pas d'alerte
    h.market.books.set("1111", fixtureBook("1111", [["0.54", "10"]], [["0.56", "10"]]));
    expect((await pa.run(new Date(t0.getTime() + 120_000))).alerts).toBe(1); // +0.15 : alerte
    h.market.books.set("1111", fixtureBook("1111", [["0.70", "10"]], [["0.72", "10"]]));
    expect((await pa.run(new Date(t0.getTime() + 180_000))).alerts).toBe(0); // cooldown
    const ev = await h.db.query("SELECT payload FROM event_outbox WHERE type = 'price.moved'");
    expect(ev.rows[0].payload.data).toMatchObject({ reference_price: "0.4", current_price: "0.55", change: "0.15", threshold: "0.15", window_seconds: 3600 });
  });

  it("rapport de midi : fuseau IANA explicite, une seule fois par jour, persistant", async () => {
    const morning = new Date("2026-12-03T10:00:00Z"); // 11:00 à Oslo
    const noon = new Date("2026-12-03T11:30:00Z"); // 12:30 à Oslo
    expect(await maybeSendNoonReport(h.db, h.services, morning)).toBe("not_due");
    expect(await maybeSendNoonReport(h.db, h.services, noon)).toBe("sent");
    expect(await maybeSendNoonReport(h.db, h.services, new Date(noon.getTime() + 600_000))).toBe("already_sent");
    const { rows } = await h.db.query("SELECT text FROM telegram_outbox WHERE dedupe_key = 'noon_report:2026-12-03'");
    expect(rows).toHaveLength(1);
    expect(rows[0].text).toMatch(/Europe\/Oslo/);
    expect(rows[0].text).toMatch(/\[PAPER\]/);
  });

  it("surveillance : litige oracle puis résolution -> un seul événement chacun", async () => {
    const ref = await discover(h, token);
    await h.app.inject({ method: "POST", url: "/v1/order", headers: auth(token), payload: orderBody(ref) });
    const mw = new MarketWatch({ db: h.db, market: h.market, notifier: h.services.notifier, logger: h.logger });
    expect((await mw.run()).events).toBe(0);
    const base = h.market.markets.get("500")!;
    h.market.addMarket({ ...base, resolution: { ...base.resolution, uma_resolution_status: "disputed" } });
    expect((await mw.run()).events).toBe(1);
    expect((await mw.run()).events).toBe(0); // dédoublonné
    h.market.addMarket({ ...base, status: { ...base.status, closed: true, accepting_orders: false }, resolution: { ...base.resolution, uma_resolution_status: "resolved" } });
    expect((await mw.run()).events).toBe(1);
    const { rows } = await h.db.query("SELECT type FROM event_outbox WHERE type IN ('oracle.dispute_detected','market.resolved') ORDER BY seq");
    expect(rows.map((r) => r.type)).toEqual(["oracle.dispute_detected", "market.resolved"]);
    const tg = await h.db.query("SELECT text FROM telegram_outbox WHERE dedupe_key = 'tg:resolved:500'");
    expect(tg.rows[0].text).toMatch(/aucun/);
  });

  it("suspension par l'agent : persistante, ordres ouverts conservés, levée par l'agent lui-même ; pas de reprise admin pour l'agent", async () => {
    const ref = await discover(h, token);
    await h.app.inject({ method: "POST", url: "/v1/order", headers: auth(token), payload: orderBody(ref) });
    const p = await h.app.inject({ method: "POST", url: "/v1/pause", headers: auth(token), payload: { reason: "volatilité anormale" } });
    expect(p.statusCode).toBe(200); // l'agent a le scope cancel : il peut suspendre
    expect(p.json().state).toMatchObject({ paused: false, agentSuspended: true, agentSuspendedReason: "volatilité anormale" });
    expect((await h.app.inject({ method: "POST", url: "/v1/admin/pause", headers: auth(token), payload: {} })).statusCode).toBe(403);
    // « Redémarrage » : nouveaux services sur la même base.
    const restarted = buildServices({ db: h.db, config: h.config, logger: h.logger, marketData: h.market, trading: null });
    const st = (await restarted.status()) as { agent_suspension: { active: boolean }; live_submission: { blocking_reasons: string[] } };
    expect(st.agent_suspension.active).toBe(true);
    expect(st.live_submission.blocking_reasons).toContain("trading suspendu par l'agent");
    const open = await h.db.query("SELECT COUNT(*)::int AS n FROM orders WHERE state = 'open'");
    expect(open.rows[0].n).toBe(1);
    const ref2 = await discover(h, token);
    const r = await h.app.inject({ method: "POST", url: "/v1/order", headers: auth(token), payload: orderBody(ref2, { client_order_id: "after-pause-0001" }) });
    expect(r.statusCode).toBe(423);
    expect(r.json().error.message).toMatch(/suspendu par l'agent/);
    expect((await h.app.inject({ method: "POST", url: "/v1/admin/resume", headers: auth(token) })).statusCode).toBe(403);
    const own = await h.app.inject({ method: "POST", url: "/v1/resume", headers: auth(token) });
    expect(own.statusCode).toBe(200);
    expect(own.json()).toMatchObject({ agent_suspension_lifted: true, admin_pause_remains: false });
    const r2 = await h.app.inject({ method: "POST", url: "/v1/order", headers: auth(token), payload: orderBody(ref2, { client_order_id: "after-resume-0001" }) });
    expect(r2.statusCode).toBe(201);
  });

  it("pause ADMINISTRATEUR : l'agent ne peut pas la lever (sa reprise ne lève que sa propre suspension)", async () => {
    const admin = await makePrincipal(h, "op", "operator", ["read", "cancel", "admin"]);
    expect((await h.app.inject({ method: "POST", url: "/v1/admin/pause", headers: auth(admin.token), payload: { reason: "supervision" } })).statusCode).toBe(200);
    await h.app.inject({ method: "POST", url: "/v1/pause", headers: auth(token), payload: { reason: "agent" } });
    const own = await h.app.inject({ method: "POST", url: "/v1/resume", headers: auth(token) });
    expect(own.statusCode).toBe(200);
    expect(own.json()).toMatchObject({ agent_suspension_lifted: true, admin_pause_remains: true });
    expect(own.json().note).toMatch(/administrateur/);
    const ref = await discover(h, token);
    const r = await h.app.inject({ method: "POST", url: "/v1/order", headers: auth(token), payload: orderBody(ref) });
    expect(r.statusCode).toBe(423);
    expect(r.json().error.message).toMatch(/administrateur/);
    // Un opérateur n'utilise pas la reprise agent ; la reprise administrateur lève tout.
    expect((await h.app.inject({ method: "POST", url: "/v1/resume", headers: auth(admin.token) })).statusCode).toBe(403);
    expect((await h.app.inject({ method: "POST", url: "/v1/admin/resume", headers: auth(admin.token) })).statusCode).toBe(200);
    expect((await h.app.inject({ method: "POST", url: "/v1/order", headers: auth(token), payload: orderBody(ref, { client_order_id: "after-admin-resume" }) })).statusCode).toBe(201);
  });
});
