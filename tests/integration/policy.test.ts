import { afterEach, describe, expect, it } from "vitest";
import { autonomousPolicy, DISABLED, getActiveRiskConfig, saveRiskConfig, summarizePolicy } from "../../src/risk/config.js";
import type { RiskConfig } from "../../src/risk/config.js";
import { fixtureBook, fixtureMarket } from "../helpers/fake-polymarket.js";
import type { Harness } from "../helpers/harness.js";
import { makeHarness, makePrincipal } from "../helpers/harness.js";
import { auth, discover, orderBody, paperSetup } from "../helpers/scenario.js";

const SUMMARY = "Tous marchés éligibles ; stratégies dynamiques ; totalité du capital disponible ; pas de plafond métier personnalisé ; pas de stop-loss automatique.";

async function applyAutonomous(h: Harness, patch: (c: RiskConfig) => void = () => undefined) {
  const c = autonomousPolicy((await getActiveRiskConfig(h.db)).config);
  patch(c);
  await saveRiskConfig(h.db, c, "test", "politique autonome (test)");
}

describe("politique autonome : plafonds désactivés, tous marchés éligibles, stratégies dynamiques (paper, faux Polymarket)", () => {
  let h: Harness;
  let token: string;
  afterEach(async () => h?.close());
  const post = (body: unknown, t = token) => h.app.inject({ method: "POST", url: "/v1/order", headers: auth(t), payload: body as object });

  async function setup(cash = "1000") {
    h = await makeHarness();
    token = (await paperSetup(h, { cash })).token;
    await applyAutonomous(h);
  }

  it("représentation explicite : résumé, aucune limite métier active, protections techniques listées, version journalisée", async () => {
    await setup();
    const st = (await h.app.inject({ method: "GET", url: "/v1/status", headers: auth(token) })).json();
    expect(st.policy).toMatchObject({ summary: SUMMARY, markets_mode: "all_eligible", strategies_mode: "dynamic", business_limits_active: [], orders_possible: true });
    expect(st.policy.technical).toEqual({ max_book_age_seconds: 60, max_orders_per_minute: 30 });
    const active = await getActiveRiskConfig(h.db);
    expect(active.config.limits.max_order_notional).toBe(DISABLED); // « disabled », jamais null ni un grand nombre
    expect(active.stored_schema_version).toBe(2);
    expect(summarizePolicy(active.config).text).toBe(SUMMARY);
  });

  it("plafonds désactivés : ordre bien au-delà des anciens plafonds (5 $/ordre, 5 ordres actifs) accepté ; le cash réel reste la limite", async () => {
    await setup("1000");
    const ref = await discover(h, token);
    const big = await post(orderBody(ref, { limit_price: "0.45", quantity: "1000" })); // 450 $
    expect(big.statusCode).toBe(201);
    for (let i = 0; i < 6; i++) expect((await post(orderBody(ref, { limit_price: "0.40", quantity: "10", decision_id: `d-${i}` }))).statusCode).toBe(201);
    // Cash restant : 1000 - 450 - 6 × 4 = 526 ; un ordre de 0.45 × 1200 = 540 dépasse : refus, aucune dépense au-delà du compte.
    const over = await post(orderBody(ref, { limit_price: "0.45", quantity: "1200", decision_id: "d-over" }));
    expect(over.statusCode).toBe(422);
    expect(over.json().error).toMatchObject({ code: "fonds_insuffisants" });
    expect(over.json().error.details).toMatchObject({ rule: "cash_reserve", min_cash_reserve: "0" });
    // Exactement le reste : accepté (réserve nulle, engagements existants déduits).
    expect((await post(orderBody(ref, { limit_price: "0.50", quantity: "1052", decision_id: "d-exact" }))).statusCode).toBe(201);
    expect((await post(orderBody(ref, { limit_price: "0.10", quantity: "10", decision_id: "d-after" }))).json().error.code).toBe("fonds_insuffisants");
  });

  it("tous marchés éligibles : marché absent de toute whitelist accepté ; marché fermé toujours refusé (contrôle technique)", async () => {
    await setup();
    h.market.addMarket(fixtureMarket({ id: "777", yes: "7771", no: "7772", condition_id: "0x" + "77".repeat(32), event_id: "977" }));
    h.market.books.set("7771", fixtureBook("7771", [["0.30", "100"]], [["0.35", "100"]]));
    const ref = await discover(h, token, "777");
    expect((await post(orderBody(ref, { market_id: "777", asset_id: "7771", limit_price: "0.30" }))).statusCode).toBe(201);
    h.market.addMarket(fixtureMarket({ id: "778", yes: "7781", no: "7782", condition_id: "0x" + "78".repeat(32), status: { active: false, closed: true, archived: false, accepting_orders: false, enable_order_book: true } }));
    h.market.books.set("7781", fixtureBook("7781", [["0.30", "100"]], [["0.35", "100"]]));
    const ref2 = await discover(h, token, "778");
    const closed = await post(orderBody(ref2, { market_id: "778", asset_id: "7781", limit_price: "0.30", decision_id: "d-closed" }));
    expect(closed.statusCode).toBeGreaterThanOrEqual(400);
    expect(closed.json().error.code).toBe("marche_ferme");
  });

  it("whitelist vide = toujours « aucun marché » (jamais détournée en « tous »)", async () => {
    await setup();
    await applyAutonomous(h, (c) => (c.markets = { mode: "whitelist", market_ids: [], event_ids: [] }));
    const r = await post(orderBody(await discover(h, token)));
    expect(r.json().error.code).toBe("marche_non_autorise");
  });

  it("stratégies dynamiques : nouvel identifiant accepté et enregistré ; format invalide refusé ; registre borné", async () => {
    await setup();
    await applyAutonomous(h, (c) => (c.strategies = { mode: "dynamic", max_registered: 2 }));
    const ref = await discover(h, token);
    expect((await post(orderBody(ref, { strategy_id: "momentum_v7", decision_id: "a" }))).statusCode).toBe(201);
    expect((await post(orderBody(ref, { strategy_id: "mean-reversion.2", decision_id: "b" }))).statusCode).toBe(201);
    const reg = await h.db.query("SELECT strategy_id, orders_count FROM strategy_registry ORDER BY strategy_id");
    expect(reg.rows).toEqual([{ strategy_id: "mean-reversion.2", orders_count: 1 }, { strategy_id: "momentum_v7", orders_count: 1 }]);
    const full = await post(orderBody(ref, { strategy_id: "troisieme", decision_id: "c" }));
    expect(full.json().error.details.rule).toBe("strategy_registry_full");
    expect((await post(orderBody(ref, { strategy_id: "momentum_v7", decision_id: "d" }))).statusCode).toBe(201); // identifiant connu : toujours accepté
    expect((await post(orderBody(ref, { strategy_id: "rm -rf /", decision_id: "e" }))).statusCode).toBe(400);
  });

  it("inventaire : vente sans parts refusée ; réservations atomiques sous concurrence sans plafond métier", async () => {
    await setup("100");
    const ref = await discover(h, token);
    expect((await post(orderBody(ref, { side: "sell", limit_price: "0.60" }))).json().error.code).toBe("position_insuffisante");
    // 10 ordres concurrents de 0.45 × 50 = 22,5 : au plus 4 tiennent dans 100.
    const results = await Promise.all(Array.from({ length: 10 }, (_, i) => post(orderBody(ref, { client_order_id: `conc-${i}0000`, quantity: "50", limit_price: "0.45", decision_id: `c-${i}` }))));
    expect(results.filter((r) => r.statusCode === 201)).toHaveLength(4);
    expect(results.filter((r) => r.statusCode !== 201).every((r) => r.json().error.code === "fonds_insuffisants")).toBe(true);
    const { rows } = await h.db.query("SELECT COALESCE(SUM(reserved_cash),0)::text AS s FROM orders WHERE state = 'open'");
    expect(Number(rows[0].s)).toBeLessThanOrEqual(100);
  });

  it("anti-boucle technique : refus 429 rate_limited (jamais présenté comme un plafond financier)", async () => {
    await setup();
    await applyAutonomous(h, (c) => (c.technical.max_orders_per_minute = 3));
    const ref = await discover(h, token);
    for (let i = 0; i < 3; i++) expect((await post(orderBody(ref, { decision_id: `l-${i}` }))).statusCode).toBe(201);
    const r = await post(orderBody(ref, { decision_id: "l-3" }));
    expect(r.statusCode).toBe(429);
    expect(r.json().error).toMatchObject({ code: "rate_limited", retryable: true });
    expect(r.json().error.details.rule).toBe("orders_per_minute");
  });

  it("permissions de l'agent : pas de politique, de mode ni de reprise admin ; annulation groupée limitée à ses propres ordres", async () => {
    await setup();
    const forbidden = [
      h.app.inject({ method: "PUT", url: "/v1/admin/risk-config", headers: auth(token), payload: { config: autonomousPolicy((await getActiveRiskConfig(h.db)).config) } }),
      h.app.inject({ method: "POST", url: "/v1/admin/mode", headers: auth(token), payload: { mode: "live", confirm: "ACTIVER-LIVE" } }),
      h.app.inject({ method: "POST", url: "/v1/admin/resume", headers: auth(token) }),
      h.app.inject({ method: "POST", url: "/v1/admin/cancel-all", headers: auth(token) })
    ];
    for (const r of await Promise.all(forbidden)) expect(r.statusCode).toBe(403);
    const other = await makePrincipal(h, "autre-agent", "agent", ["read", "trade", "cancel"]);
    const ref = await discover(h, token);
    const mine = (await post(orderBody(ref, { decision_id: "m1" }))).json().order;
    const theirs = (await post(orderBody(await discover(h, other.token), { decision_id: "t1" }), other.token)).json().order;
    const c = await h.app.inject({ method: "POST", url: "/v1/cancel-own", headers: auth(token) });
    expect(c.statusCode).toBe(200);
    expect(c.json()).toMatchObject({ scope: "own_orders", attempted: 1 });
    expect(c.json().results[0]).toMatchObject({ order_uuid: mine.order_uuid, result: "confirmed" });
    const t = await h.db.query("SELECT state FROM orders WHERE id = $1", [theirs.order_uuid]);
    expect(t.rows[0].state).toBe("open"); // l'ordre d'un autre principal n'est pas touché
  });

  it("attribution : flux par stratégie, réalisé seulement pour les assets refermés, limites explicites", async () => {
    await setup();
    const ref = await discover(h, token);
    // Achat marketable (exécuté à 0.52) puis revente marketable à 0.48 : asset refermé par la stratégie.
    expect((await post(orderBody(ref, { strategy_id: "aller_retour", limit_price: "0.52", quantity: "10", decision_id: "ar1" }))).json().order.state).toBe("filled");
    expect((await post(orderBody(ref, { strategy_id: "aller_retour", side: "sell", limit_price: "0.48", quantity: "10", decision_id: "ar2" }))).json().order.state).toBe("filled");
    await post(orderBody(ref, { strategy_id: "attente", limit_price: "0.40", decision_id: "at1" })); // reste ouvert, non exécuté
    const s = (await h.app.inject({ method: "GET", url: "/v1/strategies", headers: auth(token) })).json();
    const ar = s.strategies.find((x: { strategy_id: string }) => x.strategy_id === "aller_retour");
    expect(ar.flows).toMatchObject({ bought_shares: expect.stringMatching(/^10/), sold_shares: expect.stringMatching(/^10/) });
    expect(Number(ar.realized_pnl_closed_assets)).toBeCloseTo(-0.4, 6); // (0.48 - 0.52) × 10, sans frais (marché fixture)
    expect(ar.closed_assets).toBe(1);
    const at = s.strategies.find((x: { strategy_id: string }) => x.strategy_id === "attente");
    expect(at).toMatchObject({ realized_pnl_closed_assets: null, orders: { active: 1, filled: 0 } });
    expect(s.attribution_limits.join(" ")).toMatch(/latente/);
  });
});

describe("politique autonome en live (faux CLOB, aucun fonds réel) : états incertains", () => {
  let h: Harness;
  afterEach(async () => h?.close());

  it("timeout après acceptation : 202 unknown ; un nouvel identifiant pour la MÊME décision est refusé ; aucune resoumission", async () => {
    h = await makeHarness({ env: { DTRADER_LIVE_ALLOWED: "true", ELIGIBILITY_ATTESTED: "true", ELIGIBILITY_DECLARED_COUNTRY: "FI" }, withTrading: true });
    const t = h.trading!;
    const { token } = await paperSetup(h, { mode: "live" });
    await applyAutonomous(h);
    t.collateralBase = "69680880";
    t.behavior = "timeout_after_accept";
    const ref = await discover(h, token);
    const first = await h.app.inject({ method: "POST", url: "/v1/order", headers: auth(token), payload: orderBody(ref, { decision_id: "dec-x", quantity: "100" }) });
    expect(first.statusCode).toBe(202);
    expect(first.json().order.state).toBe("unknown");
    t.behavior = "accept";
    const again = await h.app.inject({ method: "POST", url: "/v1/order", headers: auth(token), payload: orderBody(ref, { decision_id: "dec-x", quantity: "100" }) });
    expect(again.statusCode).toBe(409);
    expect(again.json().error.details).toMatchObject({ blocking_state: "unknown", decision_id: "dec-x" });
    expect(t.postCalls).toBe(1); // un seul POST au total
    // Le rejeu du même client_order_id renvoie l'état connu, sans POST.
    const replay = await h.app.inject({ method: "POST", url: "/v1/order", headers: auth(token), payload: { ...orderBody(ref, { decision_id: "dec-x", quantity: "100" }), client_order_id: first.json().order.client_order_id } });
    expect(replay.statusCode).toBe(202);
    expect(t.postCalls).toBe(1);
    // Pays déclaré FI : non listé par Polymarket ; achat et vente permis par la barrière.
    const gate = (await h.app.inject({ method: "GET", url: "/v1/status", headers: auth(token) })).json();
    expect(gate.eligibility).toMatchObject({ declared_country: "FI", attested_by_user: true, declared_jurisdiction_status: "not_listed" });
    expect(gate.eligibility.source).toMatch(/non vérifiée par DTrader/);
  });
});
