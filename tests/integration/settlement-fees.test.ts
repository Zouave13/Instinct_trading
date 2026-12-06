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
 * Cycle réel reproduit sur faux CLOB (aucun ordre réel) : ordre marketable accepté « matched » à la soumission, trade
 * ingéré, règlement qui progresse (statuts SDK v2 « TRADE_STATUS_* »), frais taker non publiés par le trade.
 */
const LIVE_ENV = { DTRADER_LIVE_ALLOWED: "true", ELIGIBILITY_ATTESTED: "true", ELIGIBILITY_DECLARED_COUNTRY: "FI", POLYMARKET_WALLET_ADDRESS: "0x" + "1".repeat(40), TELEGRAM_ALERT_CHAT_ID: "111" };

describe("exécution immédiate, réconciliation, règlement et frais (cycle RU-UA / Chicago reproduit)", () => {
  let h: Harness;
  let t: FakeTrading;
  let token: string;
  let rec: Reconciler;
  let n = 0;
  afterEach(async () => h?.close());

  async function setup(opts: { fees: boolean }) {
    h = await makeHarness({ env: LIVE_ENV, withTrading: true });
    t = h.trading!;
    token = (await paperSetup(h, { mode: "live" })).token;
    await saveRiskConfig(h.db, autonomousPolicy((await getActiveRiskConfig(h.db)).config), "test", "politique autonome");
    // Marché de type « Chicago » : ask à 0,20 ; barème taker 0,05 × p(1−p) (0,008 par part à 0,20) si fees.
    const m = h.market.markets.get("500")!;
    m.trading = { ...m.trading, fees_enabled: opts.fees, fee_type: opts.fees ? "taker" : null, fee_rate: opts.fees ? "0.05" : null, fee_exponent: opts.fees ? 1 : null };
    h.market.books.set("1111", fixtureBook("1111", [["0.19", "100"]], [["0.20", "100"]]));
    t.collateralBase = "100000000"; // 100 pUSD
    t.conditional.set("1111", "5000000");
    // Polymarket répond « matched » à un ordre marketable (exécuté immédiatement).
    const post = t.postOrder.bind(t);
    t.postOrder = async (p) => {
      const r = await post(p);
      const o = t.remote.get(p.orderHash)!;
      o.status = "matched";
      o.size_matched = o.original_size;
      return r.kind === "accepted" ? { ...r, status: "matched" } : r;
    };
    rec = new Reconciler({ db: h.db, trading: t, market: h.market, notifier: h.services.notifier, logger: h.logger, unknownAlertAfterSeconds: 60 });
    await liveSnapshot(h);
  }
  async function place(over: Record<string, unknown>) {
    const r = await h.app.inject({ method: "POST", url: "/v1/order", headers: auth(token), payload: orderBody(await discover(h, token), { decision_id: `d-${++n}`, ...over }) });
    expect(r.statusCode).toBe(201);
    return r.json().order as { order_uuid?: string; id?: string; order_id: string; reconcile_state: string; state: string };
  }
  function trade(orderId: string, status: string, over: Partial<UpstreamTrade> = {}): UpstreamTrade {
    return {
      trade_id: `tr-${orderId.slice(2, 10)}`, taker_order_id: orderId, condition_id: null, asset_id: "1111", side: "buy", price: "0.2", size: "5", status,
      fee_rate_bps: "500", trader_side: "TAKER", maker_orders: [], matched_at: new Date().toISOString(), updated_at: new Date().toISOString(), tx_hash: "0x" + "ab".repeat(32), ...over
    };
  }
  const order = async (orderId: string) =>
    (await h.db.query("SELECT state, reconcile_state, filled_quantity, fees_paid, fee_rate_reserved, reserved_cash, reserved_shares FROM orders WHERE order_id = $1", [orderId])).rows[0];
  const fills = async (orderId: string) => (await h.db.query("SELECT settlement_status, fee, liquidity_role, quantity, price FROM fills WHERE order_id = $1", [orderId])).rows;

  it("achat exécuté à la soumission : « pending » levé après ingestion, règlement suivi jusqu'à « confirmed », réservations libérées", async () => {
    await setup({ fees: true });
    const o = await place({ limit_price: "0.20", quantity: "5" });
    expect(o).toMatchObject({ state: "open", reconcile_state: "pending" });
    t.trades = [trade(o.order_id, "TRADE_STATUS_MATCHED")];
    await rec.run();
    expect(await order(o.order_id)).toMatchObject({ state: "filled", reconcile_state: "ok", reserved_cash: "0.0000000000" }); // c8ea8a2 : « pending » figé
    expect(await fills(o.order_id)).toMatchObject([{ settlement_status: "matched", liquidity_role: "taker", fee: null }]);
    t.trades = [trade(o.order_id, "TRADE_STATUS_MINED")];
    await rec.run();
    expect((await fills(o.order_id))[0].settlement_status).toBe("mined"); // c8ea8a2 : reste « matched »
    t.trades = [trade(o.order_id, "TRADE_STATUS_CONFIRMED")];
    await rec.run();
    expect((await fills(o.order_id))[0].settlement_status).toBe("confirmed");
    // Soumission suivante non bloquée par l'ordre précédent ; aucune réservation résiduelle.
    const bal = (await h.app.inject({ method: "GET", url: "/v1/balance?account=live", headers: auth(token) })).json();
    expect(bal.reserved_by_open_orders).toBe("0");
    await place({ limit_price: "0.20", quantity: "5" });
  });

  it("frais taker non publiés : jamais affichés « 0 » ; estimation barème 0,04 pour 5 parts à 0,20 (constaté on-chain par Instinct)", async () => {
    await setup({ fees: true });
    const o = await place({ limit_price: "0.20", quantity: "5" });
    t.trades = [trade(o.order_id, "TRADE_STATUS_CONFIRMED")];
    await rec.run();
    const row = await order(o.order_id);
    expect(row.fees_paid).toBeNull(); // c8ea8a2 : 0
    expect(row.fee_rate_reserved).toBe("0.0080000000");
    const api = (await h.app.inject({ method: "GET", url: "/v1/orders?account=live", headers: auth(token) })).json();
    const presented = api.orders.find((x: { order_id: string }) => x.order_id === o.order_id);
    expect(presented).toMatchObject({ fees_paid: null, fees_status: "inconnus", fees_estimated_from_schedule: "0.04" });
    const strat = (await h.app.inject({ method: "GET", url: "/v1/strategies?account=live", headers: auth(token) })).json().strategies[0];
    expect(strat.flows).toMatchObject({ bought_cost: "1.0000000000", fees: null, fees_unknown_orders: 1, fees_estimated_from_schedule: "0.04" });
    expect(strat.net_cost_open_assets).toBe("1.04"); // coût net avec l'estimation (c8ea8a2 : 1)
  });

  it("aller-retour sans frais (marché sans barème, type RU-UA) : estimation 0, réalisé = ventes − achats", async () => {
    await setup({ fees: false });
    const b = await place({ limit_price: "0.20", quantity: "5" });
    t.trades = [trade(b.order_id, "TRADE_STATUS_CONFIRMED")];
    await rec.run();
    const s = await place({ side: "sell", limit_price: "0.19", quantity: "5" });
    t.trades = [trade(b.order_id, "TRADE_STATUS_CONFIRMED"), trade(s.order_id, "TRADE_STATUS_CONFIRMED", { trade_id: "tr-sell", side: "sell", price: "0.19" })];
    await rec.run();
    const strat = (await h.app.inject({ method: "GET", url: "/v1/strategies?account=live", headers: auth(token) })).json().strategies[0];
    expect(strat.flows).toMatchObject({ bought_cost: "1.0000000000", sold_proceeds: "0.9500000000", fees: null, fees_unknown_orders: 2, fees_estimated_from_schedule: "0" });
    expect(strat.realized_pnl_closed_assets).toBe("-0.05");
    expect(strat.realized_pnl_fee_basis).toMatch(/estimation barème/);
  });

  it("règlement ÉCHOUÉ (TRADE_STATUS_FAILED) : détecté, exécution retirée, ordre divergent, alerte (c8ea8a2 : jamais détecté)", async () => {
    await setup({ fees: true });
    const o = await place({ limit_price: "0.20", quantity: "5" });
    t.trades = [trade(o.order_id, "TRADE_STATUS_MATCHED")];
    await rec.run();
    t.trades = [trade(o.order_id, "TRADE_STATUS_FAILED")];
    await rec.run();
    await rec.run();
    expect((await fills(o.order_id))[0].settlement_status).toBe("failed");
    expect(await order(o.order_id)).toMatchObject({ filled_quantity: "0.0000000000", reconcile_state: "divergent" });
    const alerts = (await h.db.query("SELECT text FROM telegram_outbox WHERE text LIKE 'ALERTE réconciliation%'")).rows.map((r) => r.text);
    expect(alerts.some((x: string) => x.includes("Règlement ÉCHOUÉ"))).toBe(true);
  });
});
