import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { setMode } from "../../src/persistence/system-state.js";
import { Reconciler } from "../../src/workers/reconciler.js";
import type { FakeTrading } from "../helpers/fake-polymarket.js";
import type { Harness } from "../helpers/harness.js";
import { makeHarness, makePrincipal } from "../helpers/harness.js";
import { auth, discover, orderBody, liveSnapshot, paperSetup } from "../helpers/scenario.js";

const LIVE_ENV = { DTRADER_LIVE_ALLOWED: "true", ELIGIBILITY_ATTESTED: "true", ELIGIBILITY_DECLARED_COUNTRY: "NO" };

describe("ordres live (faux CLOB, aucun fonds réel)", () => {
  let h: Harness;
  let t: FakeTrading;
  let token: string;
  let rec: Reconciler;

  async function setup(env: Record<string, string> = LIVE_ENV) {
    h = await makeHarness({ env, withTrading: true });
    t = h.trading!;
    token = (await paperSetup(h, { mode: "live" })).token;
    await liveSnapshot(h);
    rec = new Reconciler({ db: h.db, trading: t, market: h.market, notifier: h.services.notifier, logger: h.logger, unknownAlertAfterSeconds: 1 });
  }
  afterEach(async () => h?.close());

  const post = (body: unknown) => h.app.inject({ method: "POST", url: "/v1/order", headers: auth(token), payload: body as object });
  const get = async (uuid: string) => (await h.app.inject({ method: "GET", url: `/v1/order/${uuid}`, headers: auth(token) })).json().order;

  describe("prérequis satisfaits", () => {
    beforeEach(async () => setup());

    it("ordre accepté : hash pré-calculé = order_id, un seul POST", async () => {
      const ref = await discover(h, token);
      const r = await post(orderBody(ref));
      expect(r.statusCode).toBe(201);
      const o = r.json().order;
      expect(o.state).toBe("open");
      expect(o.simulated).toBe(false);
      expect(o.order_id).toBe(o.precomputed_order_hash);
      expect(o.position_id).toBe("1111");
      expect(o.token_id).toBeNull();
      expect(t.postCalls).toBe(1);
    });

    it("timeout APRÈS acceptation distante -> 202 unknown, rejeu sans 2e POST, réconciliation par hash -> open", async () => {
      const ref = await discover(h, token);
      t.behavior = "timeout_after_accept";
      const body = orderBody(ref, { client_order_id: "cid-timeout-0001" });
      const r = await post(body);
      expect(r.statusCode).toBe(202);
      expect(r.json().order.state).toBe("unknown");
      expect(r.json().warning.code).toBe("soumission_indeterminee");
      t.behavior = "accept";
      const replay = await post(body);
      expect(replay.statusCode).toBe(202);
      expect(replay.json().idempotent_replay).toBe(true);
      expect(t.postCalls).toBe(1);
      await rec.run();
      const o = await get(r.json().order.order_uuid);
      expect(o.state).toBe("open");
      expect(o.reserved_cash).toBe("4.5");
      expect(t.postCalls).toBe(1);
    });

    it("timeout AVANT réception -> unknown conservé (réservation gardée), alerte, résolution admin contrôlée", async () => {
      const ref = await discover(h, token);
      t.behavior = "timeout_before_send";
      const r = await post(orderBody(ref));
      const uuid = r.json().order.order_uuid;
      await rec.run();
      let o = await get(uuid);
      expect(o.state).toBe("unknown");
      expect(o.reconcile_state).toBe("indeterminate");
      expect(o.reserved_cash).toBe("4.5");
      const admin = await makePrincipal(h, "admin", "operator", ["read", "trade", "cancel", "admin"]);
      const early = await h.app.inject({ method: "POST", url: `/v1/admin/orders/${uuid}/resolve-unknown`, headers: auth(admin.token), payload: { resolution: "absent" } });
      expect(early.json().error.code).toBe("etat_incompatible");
      await h.db.query("UPDATE orders SET unknown_since = now() - interval '10 minutes' WHERE id = $1", [uuid]);
      await rec.run();
      const alerts = await h.db.query("SELECT COUNT(*)::int AS n FROM event_outbox WHERE dedupe_key LIKE 'alert:%:unknown_stale'");
      expect(alerts.rows[0].n).toBe(1);
      const ok = await h.app.inject({ method: "POST", url: `/v1/admin/orders/${uuid}/resolve-unknown`, headers: auth(admin.token), payload: { resolution: "absent" } });
      expect(ok.statusCode).toBe(200);
      o = await get(uuid);
      expect(o.state).toBe("rejected");
      expect(o.reserved_cash).toBe("0");
      expect(t.postCalls).toBe(1);
    });

    it("crash avant soumission (validated) -> rejeté sans envoi ; crash pendant soumission (submitting) -> unknown puis réconcilié", async () => {
      const ref = await discover(h, token);
      const a = await post(orderBody(ref));
      const b = await post(orderBody(ref));
      const ua = a.json().order.order_uuid;
      const ub = b.json().order.order_uuid;
      await h.db.query("UPDATE orders SET state = 'validated', order_id = NULL, updated_at = now() - interval '10 minutes' WHERE id = $1", [ua]);
      await h.db.query("UPDATE orders SET state = 'submitting', order_id = NULL, updated_at = now() - interval '10 minutes' WHERE id = $1", [ub]);
      const res = await h.services.orders.recoverInterrupted(120);
      expect(res).toEqual({ rejected: 1, unknown: 1 });
      expect((await get(ua)).state).toBe("rejected");
      expect((await get(ua)).reserved_cash).toBe("0");
      expect((await get(ub)).state).toBe("unknown");
      await rec.run();
      expect((await get(ub)).state).toBe("open");
      expect(t.postCalls).toBe(2);
    });

    it("rejet Polymarket -> rejeté, réservation libérée, code mappé", async () => {
      const ref = await discover(h, token);
      t.behavior = "reject";
      const r = await post(orderBody(ref));
      expect(r.json().error.code).toBe("fonds_insuffisants");
      expect(r.json().error.details.order.state).toBe("rejected");
      expect(r.json().error.details.order.reserved_cash).toBe("0");
    });

    it("fills partiels, doublon de trade, annulation, puis règlement échoué", async () => {
      const ref = await discover(h, token);
      const r = await post(orderBody(ref, { quantity: "10", limit_price: "0.45" }));
      const o = r.json().order;
      const trade = (status: string) => ({
        trade_id: "trade-1",
        taker_order_id: "0xother",
        condition_id: null,
        asset_id: "1111",
        side: "sell" as const,
        price: "0.45",
        size: "4",
        status,
        fee_rate_bps: null,
        trader_side: "TAKER" as const,
        maker_orders: [{ order_id: o.order_id, asset_id: "1111", side: "buy" as const, price: "0.45", matched_amount: "4", fee_rate_bps: null }],
        matched_at: new Date().toISOString(),
        updated_at: null,
        tx_hash: null
      });
      t.trades = [trade("MATCHED")];
      t.remote.get(o.order_id)!.size_matched = "4";
      await rec.run();
      let cur = await get(o.order_uuid);
      expect(cur.state).toBe("partially_filled");
      expect(cur.filled_quantity).toBe("4");
      expect(cur.reserved_cash).toBe("2.7");
      await rec.run(); // doublon : aucun nouveau fill
      const fills = await h.db.query("SELECT COUNT(*)::int AS n FROM fills");
      expect(fills.rows[0].n).toBe(1);
      const c = await h.app.inject({ method: "POST", url: "/v1/cancel", headers: auth(token), payload: { order_id: o.order_id } });
      expect(c.json().order.state).toBe("cancelled");
      expect(c.json().order.reserved_cash).toBe("0");
      t.trades = [trade("FAILED")];
      await rec.run();
      cur = await get(o.order_uuid);
      expect(cur.filled_quantity).toBe("0");
      const f = (await h.app.inject({ method: "GET", url: "/v1/fills?account=live", headers: auth(token) })).json().fills;
      expect(f[0].settlement_status).toBe("failed");
      const alert = await h.db.query("SELECT COUNT(*)::int AS n FROM event_outbox WHERE type = 'system.degraded'");
      expect(alert.rows[0].n).toBeGreaterThanOrEqual(1);
    });

    it("ordre absent de la liste des ouverts mais live via fetchOrder : rien n'est libéré ; introuvable : divergence", async () => {
      const ref = await discover(h, token);
      const o = (await post(orderBody(ref))).json().order;
      t.listOpenOrdersForRisk = async () => ({ orders: [], method: "listWalletOpenOrders", scope: "wallet", complete: true, api_keys: null, limits: [] });
      await rec.run();
      expect((await get(o.order_uuid)).state).toBe("open");
      t.remote.delete(o.order_id);
      await rec.run();
      const cur = await get(o.order_uuid);
      expect(cur.state).toBe("open");
      expect(cur.reconcile_state).toBe("divergent");
      expect(cur.reserved_cash).toBe("4.5");
    });

    it("ordres ouverts hors DTrader : comptés dans le cash engagé et l'exposition ; lecture impossible -> refus sans soumission", async () => {
      const ext = (asset: string) => ({ order_id: "0x" + asset.padStart(64, "e"), condition_id: null, asset_id: asset, side: "buy" as const, price: "0.49", original_size: "200", size_matched: "0", status: "live", order_type: "GTC", created_at: null, expires_at: null, signer_address: null, maker_address: null });
      // Un BUY de 98 pUSD resté ouvert sur le site, sur un AUTRE marché : il ne reste que 2 pUSD disponibles.
      t.externalOpen = [ext("9999")];
      const ref = await discover(h, token);
      const r = await post(orderBody(ref));
      expect(r.statusCode).toBe(422);
      expect(r.json().error.code).toBe("fonds_insuffisants");
      expect(t.postCalls).toBe(0);
      // Même marché : avec du cash, le plafond par marché tient compte de l'ordre externe (98 + 4,5 > 100).
      t.externalOpen = [ext("1111")];
      t.collateralBase = "1000000000";
      const r2 = await post(orderBody(await discover(h, token)));
      expect(r2.statusCode).toBe(422);
      expect(r2.json().error.code).toBe("limite_depassee");
      expect(t.postCalls).toBe(0);
      // Lecture des ordres du wallet impossible : refus (fail-closed), aucun POST.
      t.externalOpen = [];
      t.failWalletOrders = true;
      const r3 = await post(orderBody(await discover(h, token)));
      expect(r3.statusCode).toBe(502);
      expect(r3.json().error.code).toBe("upstream_indisponible");
      expect(t.postCalls).toBe(0);
      t.failWalletOrders = false;
      const r4 = await post(orderBody(await discover(h, token)));
      expect(r4.statusCode).toBe(201);
      expect(t.postCalls).toBe(1);
    });

    it("cancel_all : uniquement les ordres de DTrader, un par un ; un ordre passé hors DTrader n'est pas touché ; pause n'empêche pas l'annulation", async () => {
      const ext = { order_id: "0x" + "f".repeat(64), condition_id: null, asset_id: "1111", side: "buy" as const, price: "0.30", original_size: "5", size_matched: "0", status: "live", order_type: "GTC", created_at: null, expires_at: null, signer_address: null, maker_address: null };
      t.remote.set(ext.order_id, ext); // ordre manuel du même compte, visible chez Polymarket
      const a = await post(orderBody(await discover(h, token)));
      const b = await post(orderBody(await discover(h, token), { limit_price: "0.44" }));
      expect([a.statusCode, b.statusCode]).toEqual([201, 201]);
      const admin = await makePrincipal(h, "admin", "operator", ["read", "cancel", "admin"]);
      expect((await h.app.inject({ method: "POST", url: "/v1/pause", headers: auth(token), payload: {} })).statusCode).toBe(200);
      const one = await h.app.inject({ method: "POST", url: "/v1/cancel", headers: auth(token), payload: { client_order_id: a.json().order.client_order_id } });
      expect(one.json().cancel).toBe("confirmed");
      const r = await h.app.inject({ method: "POST", url: "/v1/admin/cancel-all", headers: auth(admin.token), payload: {} });
      expect(r.statusCode).toBe(200);
      expect(t.cancelCalls).not.toContain(ext.order_id);
      expect(t.remote.get(ext.order_id)!.status).toBe("live");
      expect(new Set(t.cancelCalls)).toEqual(new Set([a.json().order.order_id, b.json().order.order_id]));
    });

    it("statut et visibilité de la session key exposés sans secret", async () => {
      const s = (await h.app.inject({ method: "GET", url: "/v1/status", headers: auth(token) })).json();
      expect(s.mode).toBe("live");
      expect(s.signer_kind).toBe("session_key");
      expect(t.describeVisibility().orders).toBeDefined();
    });
  });

  describe("éligibilité", () => {
    it("pays non déclaré : activation live refusée", async () => {
      await setup({ DTRADER_LIVE_ALLOWED: "true", ELIGIBILITY_ATTESTED: "true" });
      await setMode(h.db, "read_only", "test");
      const admin = await makePrincipal(h, "admin", "operator", ["read", "admin"]);
      const r = await h.app.inject({ method: "POST", url: "/v1/admin/mode", headers: auth(admin.token), payload: { mode: "live", confirm: "ACTIVER-LIVE" } });
      expect(r.statusCode).toBe(423);
      expect(r.json().error.details.reasons.join(" ")).toMatch(/pays de résidence/i);
    });

    it("geoblock serveur favorable mais pays déclaré close-only (FR) : BUY refusé, SELL possible", async () => {
      await setup({ ...LIVE_ENV, ELIGIBILITY_DECLARED_COUNTRY: "FR" });
      const ref = await discover(h, token);
      const r = await post(orderBody(ref));
      expect(r.statusCode).toBe(451);
      expect(r.json().error.code).toBe("restriction_geographique");
      t.conditional.set("1111", "5000000");
      const s = await post(orderBody(ref, { side: "sell", limit_price: "0.60", quantity: "5" }));
      expect(s.statusCode).toBe(201);
    });

    it("serveur géobloqué : live impossible", async () => {
      await setup();
      h.market.geoblock = { blocked: true, country: "US", region: null, checked_at: new Date().toISOString(), error: null };
      const gate = await h.services.liveGate.evaluate(true);
      expect(gate.can_activate).toBe(false);
      const ref = await discover(h, token);
      const r = await post(orderBody(ref));
      expect(r.json().error.code).toBe("trading_suspendu");
    });
  });
});
