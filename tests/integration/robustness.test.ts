import { afterEach, describe, expect, it } from "vitest";
import { setMode } from "../../src/persistence/system-state.js";
import { getOrderRow, IllegalTransitionError, transition } from "../../src/services/ledger.js";
import { LiveGateService } from "../../src/services/live-gate.js";
import { acquireWorkerLock, workerLockHeld } from "../../src/workers/lock.js";
import type { FakeTrading } from "../helpers/fake-polymarket.js";
import type { Harness } from "../helpers/harness.js";
import { makeHarness, makePrincipal } from "../helpers/harness.js";
import { auth, discover, orderBody, liveSnapshot, paperSetup } from "../helpers/scenario.js";

const LIVE_ENV = { DTRADER_LIVE_ALLOWED: "true", ELIGIBILITY_ATTESTED: "true", ELIGIBILITY_DECLARED_COUNTRY: "NO" };

describe("robustesse : états, concurrence, exclusivité", () => {
  let h: Harness;
  afterEach(async () => h?.close());

  it("machine à états : un ordre terminé ne revient jamais ; une écriture sur un état périmé est refusée", async () => {
    h = await makeHarness();
    const { token } = await paperSetup(h);
    const r = await h.app.inject({ method: "POST", url: "/v1/order", headers: auth(token), payload: orderBody(await discover(h, token)) });
    const uuid = r.json().order.order_uuid as string;
    const stale = (await getOrderRow(h.db, uuid))!; // lu « open »
    await h.db.query("UPDATE orders SET state = 'cancelled' WHERE id = $1", [uuid]);
    // Écriture fondée sur une lecture périmée (open) alors que la base dit cancelled : refusée.
    await expect(transition(h.db, h.services.notifier, stale, "filled", "test")).rejects.toMatchObject({ reason: "concurrente" });
    // Depuis l'état final lui-même : aucune sortie autorisée.
    const fresh = (await getOrderRow(h.db, uuid))!;
    await expect(transition(h.db, h.services.notifier, fresh, "open", "test")).rejects.toBeInstanceOf(IllegalTransitionError);
    expect((await getOrderRow(h.db, uuid))!.state).toBe("cancelled");
  });

  it("agent : ne peut pas annuler l'ordre d'un autre principal ; l'administrateur peut", async () => {
    h = await makeHarness();
    const { token } = await paperSetup(h);
    const other = await makePrincipal(h, "autre-agent", "agent", ["read", "trade", "cancel"]);
    const r = await h.app.inject({ method: "POST", url: "/v1/order", headers: auth(other.token), payload: orderBody(await discover(h, other.token)) });
    const cid = r.json().order.client_order_id as string;
    const denied = await h.app.inject({ method: "POST", url: "/v1/cancel", headers: auth(token), payload: { client_order_id: cid } });
    expect(denied.statusCode).toBe(403);
    expect(denied.json().error.code).toBe("acces_interdit");
    const admin = await makePrincipal(h, "admin", "operator", ["read", "cancel", "admin"]);
    const ok = await h.app.inject({ method: "POST", url: "/v1/cancel", headers: auth(admin.token), payload: { client_order_id: cid } });
    expect(ok.json().cancel).toBe("confirmed");
  });

  describe("live", () => {
    let t: FakeTrading;
    let token: string;
    async function setup() {
      h = await makeHarness({ env: LIVE_ENV, withTrading: true });
      t = h.trading!;
      token = (await paperSetup(h, { mode: "live" })).token;
      await liveSnapshot(h);
    }
    const post = (body: unknown) => h.app.inject({ method: "POST", url: "/v1/order", headers: auth(token), payload: body as object });

    it("course POST / réconciliation : l'état avancé par la réconciliation n'est pas ramené à « open »", async () => {
      await setup();
      t.duringPost = async (hash) => {
        // Pendant le trajet de la réponse, la réconciliation a constaté une exécution partielle.
        await h.db.query("UPDATE orders SET state = 'partially_filled', order_id = $1 WHERE precomputed_order_hash = $1", [hash]);
      };
      const r = await post(orderBody(await discover(h, token)));
      expect(r.statusCode).toBe(201);
      expect(r.json().order.state).toBe("partially_filled");
      const ev = await h.db.query("SELECT COUNT(*)::int AS n FROM order_events WHERE to_state = 'open'");
      expect(ev.rows[0].n).toBe(0);
    });

    it("ordre « unknown » visible chez Polymarket par son hash : pas compté deux fois (réservation + externe)", async () => {
      await setup();
      t.collateralBase = "10000000"; // 10 pUSD
      t.behavior = "timeout_after_accept";
      const first = await post(orderBody(await discover(h, token)));
      expect(first.statusCode).toBe(202); // unknown, 4,5 réservés, ordre vivant chez Polymarket sous son hash
      await h.db.query("UPDATE orders SET order_id = NULL");
      t.behavior = "accept";
      const second = await post(orderBody(await discover(h, token), { decision_id: "dec-2" })); // autre décision
      // 4,5 (réservé) + 4,5 (nouveau) <= 10 : accepté. Double comptage => 13,5 > 10 => refus à tort.
      expect(second.statusCode).toBe(201);
    });

    it("solde live : les ordres ouverts hors DTrader réduisent le disponible ; lecture impossible => disponible inconnu (null)", async () => {
      await setup();
      t.externalOpen = [{ order_id: "0x" + "e".repeat(64), condition_id: null, asset_id: "1111", side: "buy", price: "0.50", original_size: "20", size_matched: "4", status: "live", order_type: "GTC", created_at: null, expires_at: null, signer_address: null, maker_address: null }];
      const r = await post(orderBody(await discover(h, token)));
      expect(r.statusCode).toBe(201);
      const b = (await h.app.inject({ method: "GET", url: "/v1/balance?account=live", headers: auth(token) })).json();
      // 100 pUSD ; DTrader 4,5 réservés ; externe (20-4) × 0,50 = 8 => disponible 87,5.
      expect(b).toMatchObject({ collateral: "100", reserved_by_open_orders: "4.5", committed_by_external_orders: "8", external_open_orders: 1, available: "87.5" });
      t.failWalletOrders = true;
      const u = (await h.app.inject({ method: "GET", url: "/v1/balance?account=live", headers: auth(token) })).json();
      expect(u.collateral).toBe("100");
      expect(u.committed_by_external_orders).toBeNull();
      expect(u.available).toBeNull();
    });

    it("geoblock indisponible : échec mis en cache 60 s (pas un appel sortant par /status)", async () => {
      await setup();
      let calls = 0;
      const market = { ...h.market, checkGeoblock: async () => ((calls += 1), { blocked: null, country: null, region: null, checked_at: new Date().toISOString(), error: "HTTP 503" }) };
      const gate = new LiveGateService(h.config, market as never, t);
      await gate.evaluate();
      await gate.evaluate();
      await gate.evaluate();
      expect(calls).toBe(1);
      expect((await gate.evaluate()).can_activate).toBe(false);
    });
  });

  it("verrou du worker : unique ; perdu avec sa connexion, il est détecté et un autre worker peut le prendre", async () => {
    h = await makeHarness();
    await setMode(h.db, "read_only", "test");
    const a = await h.db.connect();
    const b = await h.db.connect();
    try {
      expect(await acquireWorkerLock(a)).toBe(true);
      expect(await acquireWorkerLock(b)).toBe(false);
      expect(await workerLockHeld(a)).toBe(true);
      expect(await workerLockHeld(b)).toBe(false);
      const pid = (await a.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows[0]!.pid;
      a.on("error", () => undefined); // la terminaison provoque une erreur de connexion attendue
      await b.query("SELECT pg_terminate_backend($1)", [pid]);
      await new Promise((r) => setTimeout(r, 200));
      expect(await workerLockHeld(a)).toBe(false); // le worker A doit s'arrêter
      expect(await acquireWorkerLock(b)).toBe(true); // B devient l'unique exécuteur
    } finally {
      a.release(true);
      b.release(true);
    }
  });
});
