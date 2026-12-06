import { afterEach, describe, expect, it } from "vitest";
import type { UpstreamTrade } from "../../src/polymarket/types.js";
import { autonomousPolicy, getActiveRiskConfig, saveRiskConfig } from "../../src/risk/config.js";
import { Reconciler } from "../../src/workers/reconciler.js";
import type { FakeTrading } from "../helpers/fake-polymarket.js";
import { fixtureBook } from "../helpers/fake-polymarket.js";
import type { Harness } from "../helpers/harness.js";
import { makeHarness } from "../helpers/harness.js";
import { auth, discover, liveSnapshot, orderBody, paperSetup } from "../helpers/scenario.js";

/**
 * Ordres introuvables via fetchOrder (404, constaté en production pour des ordres exécutés à l'arrivée). Le 404 seul ne
 * prouve rien : seuls les trades authentifiés rattachés à l'ordre et réglés « confirmed » permettent « ok ». Aucun état
 * d'ordre n'est modifié par un 404 ; toute absence non résolue est visible (motif, indeterminate, alerte).
 */
const LIVE_ENV = { DTRADER_LIVE_ALLOWED: "true", ELIGIBILITY_ATTESTED: "true", ELIGIBILITY_DECLARED_COUNTRY: "FI", POLYMARKET_WALLET_ADDRESS: "0x" + "1".repeat(40), TELEGRAM_ALERT_CHAT_ID: "111" };

describe("réconciliation d'ordres introuvables (404) : preuve par les trades authentifiés uniquement", () => {
  let h: Harness;
  let t: FakeTrading;
  let token: string;
  let rec: Reconciler;
  let n = 0;
  afterEach(async () => h?.close());

  async function setup(opts: { matchedAtSubmission: boolean; orderFound?: boolean } = { matchedAtSubmission: true }) {
    h = await makeHarness({ env: LIVE_ENV, withTrading: true });
    t = h.trading!;
    token = (await paperSetup(h, { mode: "live" })).token;
    await saveRiskConfig(h.db, autonomousPolicy((await getActiveRiskConfig(h.db)).config), "test", "politique autonome");
    h.market.books.set("1111", fixtureBook("1111", [["0.19", "100"]], [["0.20", "100"]]));
    t.collateralBase = "100000000";
    if (opts.matchedAtSubmission) {
      const post = t.postOrder.bind(t);
      t.postOrder = async (p) => {
        const r = await post(p);
        if (opts.orderFound) {
          const o = t.remote.get(p.orderHash)!;
          o.status = "matched";
          o.size_matched = o.original_size;
        } else {
          t.remote.delete(p.orderHash); // fetchOrder → 404 pour un ordre exécuté à l'arrivée (constaté en production)
        }
        return r.kind === "accepted" ? { ...r, status: "matched" } : r;
      };
    }
    rec = new Reconciler({ db: h.db, trading: t, market: h.market, notifier: h.services.notifier, logger: h.logger, unknownAlertAfterSeconds: 60 });
    await liveSnapshot(h);
  }
  async function place(over: Record<string, unknown> = {}) {
    const r = await h.app.inject({ method: "POST", url: "/v1/order", headers: auth(token), payload: orderBody(await discover(h, token), { decision_id: `d-${++n}`, limit_price: "0.20", quantity: "5", ...over }) });
    expect(r.statusCode).toBe(201);
    return r.json().order as { order_uuid: string; order_id: string };
  }
  function trade(orderId: string, status: string, over: Partial<UpstreamTrade> = {}): UpstreamTrade {
    return {
      trade_id: `tr-${orderId.slice(2, 10)}`, taker_order_id: orderId, condition_id: null, asset_id: "1111", side: "buy", price: "0.2", size: "5", status,
      fee_rate_bps: "0", trader_side: "TAKER", maker_orders: [], matched_at: new Date().toISOString(), updated_at: new Date().toISOString(), tx_hash: "0x" + "ab".repeat(32), ...over
    };
  }
  const row = async (orderId: string) =>
    (await h.db.query("SELECT state, reconcile_state, reconcile_detail, filled_quantity, reserved_cash FROM orders WHERE order_id = $1", [orderId])).rows[0];
  const alerts = async () => (await h.db.query("SELECT text FROM telegram_outbox WHERE text LIKE 'ALERTE réconciliation%' ORDER BY id")).rows.map((r) => r.text as string);

  it("cas de production : 404, trades authentifiés confirmés égaux à la quantité => ok (motif « confirmé par les trades »), état inchangé", async () => {
    await setup();
    const o = await place();
    t.trades = [trade(o.order_id, "TRADE_STATUS_CONFIRMED")];
    await rec.run(); // ingestion => filled
    await rec.run(); // confirmation
    const r = await row(o.order_id);
    expect(r).toMatchObject({ state: "filled", reconcile_state: "ok" });
    expect(r.reconcile_detail).toContain("confirmé par 1 trade(s) authentifié(s) réglé(s) (confirmed)");
    expect(r.reconcile_detail).toContain("introuvable via fetchOrder (404)");
    const api = (await h.app.inject({ method: "GET", url: "/v1/orders?account=live", headers: auth(token) })).json();
    expect(api.orders.find((x: { order_id: string }) => x.order_id === o.order_id).reconcile_detail).toContain("trade(s) authentifié(s)");
    expect(await alerts()).toEqual([]);
  });

  it("404 et règlement en cours : pending avec motif ; au-delà d'1 h : indeterminate + alerte ; puis confirmé => ok", async () => {
    await setup();
    const o = await place();
    t.trades = [trade(o.order_id, "TRADE_STATUS_MINED")];
    await rec.run();
    await rec.run();
    expect(await row(o.order_id)).toMatchObject({ state: "filled", reconcile_state: "pending", reconcile_detail: expect.stringContaining("règlement en cours : 1 fill(s) non confirmé(s)") });
    await h.db.query("UPDATE fills SET matched_at = now() - interval '2 hours'");
    await rec.run();
    expect(await row(o.order_id)).toMatchObject({ reconcile_state: "indeterminate", reconcile_detail: expect.stringContaining("depuis plus d'1 h") });
    expect((await alerts()).some((a) => a.includes("reglement_non_confirme"))).toBe(true);
    t.trades = [trade(o.order_id, "TRADE_STATUS_CONFIRMED", { matched_at: new Date(Date.now() - 7_200_000).toISOString() })];
    await rec.run();
    await rec.run();
    expect(await row(o.order_id)).toMatchObject({ state: "filled", reconcile_state: "ok" });
  });

  it("404 et fill échoué : divergent (jamais ok), exécution retirée, état non réécrit", async () => {
    await setup();
    const o = await place();
    t.trades = [trade(o.order_id, "TRADE_STATUS_MATCHED")];
    await rec.run();
    t.trades = [trade(o.order_id, "TRADE_STATUS_FAILED")];
    await rec.run();
    await rec.run();
    expect(await row(o.order_id)).toMatchObject({ state: "filled", reconcile_state: "divergent", filled_quantity: "0.0000000000" });
  });

  it("404 et trades confirmés supérieurs à la quantité : divergent + alerte", async () => {
    await setup();
    const o = await place();
    t.trades = [trade(o.order_id, "TRADE_STATUS_CONFIRMED", { size: "6" })];
    await rec.run();
    await rec.run();
    expect(await row(o.order_id)).toMatchObject({ state: "filled", reconcile_state: "divergent", reconcile_detail: expect.stringContaining("trades confirmés 6 > quantité de l'ordre 5") });
    expect((await alerts()).some((a) => a.includes("trades_excedent"))).toBe(true);
  });

  it("404 sur un ordre annulé (quantité partielle) : jamais « annulé prouvé » ni ok ; indeterminate + alerte, état inchangé", async () => {
    await setup();
    const o = await place();
    t.trades = [trade(o.order_id, "TRADE_STATUS_CONFIRMED", { size: "2" })];
    await rec.run(); // 2 parts sur 5 : partially_filled
    await h.db.query("UPDATE orders SET state = 'cancelled', reconcile_state = 'pending' WHERE order_id = $1", [o.order_id]); // annulation incertaine
    await rec.run();
    const r = await row(o.order_id);
    expect(r).toMatchObject({ state: "cancelled", reconcile_state: "indeterminate" });
    expect(r.reconcile_detail).toContain("état cancelled avec 1 fill(s) (2 part(s) confirmée(s)) : non prouvable par les trades");
    expect((await alerts()).some((a) => a.includes("absence_non_resolue"))).toBe(true);
  });

  it("accepté « matched » sans trade encore visible : pas de fausse divergence ; réservation conservée ; après 10 min : indeterminate + alerte ; trades => filled puis ok", async () => {
    await setup();
    const o = await place();
    await rec.run(); // aucun trade, fetchOrder 404
    let r = await row(o.order_id);
    expect(r).toMatchObject({ state: "open", reconcile_state: "pending", reconcile_detail: expect.stringContaining("trades authentifiés pas encore visibles") });
    expect(Number(r.reserved_cash)).toBeGreaterThan(0); // aucune libération sur un simple 404
    expect(await alerts()).toEqual([]); // 39aa906 : « Ordre ouvert introuvable » (divergent)
    await h.db.query("UPDATE orders SET submitted_at = now() - interval '11 minutes' WHERE order_id = $1", [o.order_id]);
    await rec.run();
    r = await row(o.order_id);
    expect(r).toMatchObject({ state: "open", reconcile_state: "indeterminate" });
    expect((await alerts()).some((a) => a.includes("trades_absents"))).toBe(true);
    t.trades = [trade(o.order_id, "TRADE_STATUS_CONFIRMED")];
    await rec.run();
    await rec.run();
    expect(await row(o.order_id)).toMatchObject({ state: "filled", reconcile_state: "ok", reserved_cash: "0.0000000000" });
  });

  it("comportement conservé : ordre resté au carnet puis disparu => divergent (réservation conservée)", async () => {
    await setup({ matchedAtSubmission: false });
    const live = await place({ limit_price: "0.19" });
    t.remote.delete(live.order_id);
    await rec.run();
    expect(await row(live.order_id)).toMatchObject({ state: "open", reconcile_state: "divergent" });
  });

  it("comportement conservé : exécuté à l'arrivée mais trouvé par fetchOrder => confirmation par l'ordre Polymarket (size_matched)", async () => {
    await setup({ matchedAtSubmission: true, orderFound: true });
    const o = await place();
    t.trades = [trade(o.order_id, "TRADE_STATUS_MATCHED")];
    await rec.run();
    await rec.run();
    expect(await row(o.order_id)).toMatchObject({ state: "filled", reconcile_state: "ok", reconcile_detail: expect.stringContaining("confirmé par l'ordre Polymarket : 5 part(s)") });
  });
});
