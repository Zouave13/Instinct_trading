import { afterEach, describe, expect, it } from "vitest";
import { UpstreamUnavailableError } from "../../src/polymarket/port.js";
import { autonomousPolicy, getActiveRiskConfig, saveRiskConfig } from "../../src/risk/config.js";
import { CONFIRM_MS, IncidentWatch } from "../../src/workers/incidents.js";
import type { FakeTrading } from "../helpers/fake-polymarket.js";
import type { Harness } from "../helpers/harness.js";
import { makeHarness } from "../helpers/harness.js";
import { auth, discover, expirePositionsReads, liveSnapshot, orderBody, paperSetup } from "../helpers/scenario.js";

/**
 * Chemin complet de soumission (POST /v1/order, compte réel, faux CLOB) face à l'incident de NOTIFICATION « positions » :
 * l'incident n'interdit rien ; les seuls blocages sont les contrôles directs (cash, ordres ouverts, parts détenues) et,
 * si une limite d'exposition est active, l'instantané des positions. Aucun ordre réel.
 */
const LIVE_ENV = { DTRADER_LIVE_ALLOWED: "true", ELIGIBILITY_ATTESTED: "true", ELIGIBILITY_DECLARED_COUNTRY: "FI", POLYMARKET_WALLET_ADDRESS: "0x" + "1".repeat(40), TELEGRAM_ALERT_CHAT_ID: "111" };
const err429 = () =>
  new UpstreamUnavailableError("Lecture Polymarket impossible (positions)", {
    upstream: { kind: "rate_limited", http_status: 429, retry_after_seconds: null, sdk_error: "RateLimitError" }, operation: "positions"
  });

describe("chemin de soumission : incident de notification, positions périmées, reprise, motifs de refus", () => {
  let h: Harness;
  let t: FakeTrading;
  let token: string;
  let n = 0;
  afterEach(async () => h?.close());

  async function setup(opts: { autonomous: boolean }) {
    h = await makeHarness({ env: LIVE_ENV, withTrading: true });
    t = h.trading!;
    token = (await paperSetup(h, { mode: "live" })).token; // configuration de test : limites d'exposition actives
    if (opts.autonomous) await saveRiskConfig(h.db, autonomousPolicy((await getActiveRiskConfig(h.db)).config), "test", "politique autonome");
    t.collateralBase = "1000000000";
    t.conditional.set("1111", "50000000"); // 50 parts détenues (lues au CLOB)
    await liveSnapshot(h);
  }
  const post = async (over: Record<string, unknown> = {}) =>
    h.app.inject({ method: "POST", url: "/v1/order", headers: auth(token), payload: orderBody(await discover(h, token), { decision_id: `d-${++n}`, ...over }) });
  const buy = () => post();
  const sell = () => post({ side: "sell", limit_price: "0.60" });
  const status = async () => (await h.app.inject({ method: "GET", url: "/v1/status", headers: auth(token) })).json();
  /** Incident de notification ouvert et alerté, en attente de confirmation de stabilité (lectures déjà rétablies). */
  async function openAlertedIncident() {
    await h.db.query(
      `INSERT INTO incidents (family, opened_at, bad_since, last_bad_at, alerted_at, last_reminder_at)
       VALUES ('positions_polymarket', now() - interval '10 minutes', NULL, now() - interval '2 minutes', now() - interval '6 minutes', now() - interval '6 minutes')`
    );
  }
  /** Lectures en échec (429) depuis 10 min : pause commune en cours, dernière lecture réussie ancienne. */
  async function failingReads() {
    await h.db.query(
      `UPDATE positions_read_state SET fetched_at = now() - interval '10 minutes', consecutive_failures = 2, backoff_until = now() + interval '60 seconds',
              last_error = '{"kind":"rate_limited","http_status":429,"retry_after_seconds":null,"sdk_error":"RateLimitError"}', last_error_at = now()`
    );
    await h.db.query("UPDATE portfolio_snapshots SET as_of = now() - interval '20 minutes'");
    h.market.positionsError = err429();
  }

  it("incident de notification ouvert, données fraîches et complètes : décision autorisée, achat ET vente acceptés", async () => {
    await setup({ autonomous: true });
    await openAlertedIncident();
    const st = await status();
    expect(st.positions_data.incident).toMatchObject({ notification_only: true, affects_operations: false, alerted: true });
    expect(st.positions_data.decision).toMatchObject({ usable: true, reason_codes: [] });
    expect(st.live_submission).toMatchObject({ enabled: true, blocking_reasons: [] });
    expect((await buy()).statusCode).toBe(201);
    expect((await sell()).statusCode).toBe(201);
    expect(t.postCalls).toBe(2);
  });

  it("positions périmées (429 en cours) : décision de portefeuille suspendue ; achat et vente continuent sur leurs lectures directes", async () => {
    await setup({ autonomous: true });
    await failingReads();
    const st = await status();
    expect(st.positions_data.decision).toMatchObject({ usable: false, reason_codes: ["lecture_trop_ancienne", "echec_en_cours"] });
    expect(st.positions_data.usage.achat).toMatchObject({ depend_des_positions: false, autorise_par_les_positions: true });
    expect(st.positions_data.usage.vente.depend_des_positions).toBe(false);
    const pos = (await h.app.inject({ method: "GET", url: "/v1/positions?account=live", headers: auth(token) })).json();
    expect(pos).toMatchObject({ stale: true, decision: { usable: false } });
    // Achat : cash et ordres ouverts relus en direct ; vente : parts détenues relues en direct au CLOB.
    expect((await buy()).statusCode).toBe(201);
    expect((await sell()).statusCode).toBe(201);
    // Vente dont l'inventaire n'est pas lisible au CLOB : refus (jamais d'inventaire supposé), aucun POST.
    t.failConditional = true;
    const posts = t.postCalls;
    const r = await sell();
    expect(r.statusCode).toBe(502);
    expect(r.json().error).toMatchObject({ code: "upstream_indisponible", retryable: true, details: { upstream: { kind: "timeout" } } });
    expect(t.postCalls).toBe(posts);
  });

  it("positions périmées avec une limite d'exposition ACTIVE : seul l'achat est refusé (503, règle positions_snapshot) ; la vente continue", async () => {
    await setup({ autonomous: false });
    await failingReads();
    const r = await buy();
    expect(r.statusCode).toBe(503);
    expect(r.json().error).toMatchObject({ code: "donnees_perimees", retryable: true, details: { rule: "positions_snapshot", max_age_seconds: 900 } });
    expect(r.json().request_id ?? r.json().error.request_id).toBeTruthy();
    expect((await sell()).statusCode).toBe(201);
  });

  it("reprise après un 429 : décision possible dès la première lecture réussie, incident encore ouvert (confirmation non requise)", async () => {
    await setup({ autonomous: true });
    await failingReads();
    await openAlertedIncident();
    expect((await status()).positions_data.decision.usable).toBe(false);
    // Fin de la pause commune, Polymarket répond de nouveau : une lecture réussie suffit.
    h.market.positionsError = null;
    await h.db.query("UPDATE positions_read_state SET backoff_until = now() - interval '1 second'");
    await expirePositionsReads(h);
    await liveSnapshot(h);
    const st = await status();
    expect(st.positions_data.decision).toMatchObject({ usable: true, reason_codes: [] });
    expect(st.positions_data.incident).toMatchObject({ affects_operations: false }); // toujours ouvert
    const watch = new IncidentWatch({ db: h.db, notifier: h.services.notifier });
    await h.db.query("UPDATE incidents SET last_bad_at = now()");
    expect(await watch.check()).toBe("none"); // confirmation de stabilité en cours (15 min)
    expect(CONFIRM_MS).toBe(15 * 60_000);
    expect((await buy()).statusCode).toBe(201); // aucune attente de la clôture
  });

  it("refus de soumission : code stable, règle précise et cause exploitable, sans POST au CLOB", async () => {
    await setup({ autonomous: true });
    const before = t.postCalls;
    // Cash insuffisant (relu en direct).
    t.collateralBase = "1000000"; // 1 pUSD
    let r = await buy();
    expect(r.statusCode).toBe(422);
    expect(r.json().error).toMatchObject({ code: "fonds_insuffisants", details: { rule: "cash_reserve" } });
    t.collateralBase = "1000000000";
    // Parts insuffisantes (relues en direct au CLOB).
    t.conditional.set("1111", "1000000"); // 1 part
    r = await sell();
    expect(r.json().error).toMatchObject({ code: "position_insuffisante", details: { rule: "no_short" } });
    t.conditional.set("1111", "50000000");
    // Ordres ouverts du compte non vérifiables en totalité.
    t.openOrdersView = { method: "listOpenOrders", scope: "credentials", complete: false, api_keys: 2, limits: ["2 identifiant(s) API sur ce compte"] };
    r = await buy();
    expect(r.statusCode).toBe(409);
    expect(r.json().error).toMatchObject({ code: "vue_ordres_incomplete", details: { limits: ["2 identifiant(s) API sur ce compte"] } });
    t.openOrdersView = { method: "listWalletOpenOrders", scope: "wallet", complete: true, api_keys: null, limits: [] };
    // Suspension par l'agent : motif repris tel quel.
    await h.app.inject({ method: "POST", url: "/v1/pause", headers: auth(token), payload: { reason: "test" } });
    r = await buy();
    expect(r.statusCode).toBe(423);
    expect(r.json().error).toMatchObject({ code: "trading_suspendu" });
    expect(r.json().error.message).toContain("suspendu par l'agent");
    expect(t.postCalls).toBe(before);
    // Chaque refus porte un request_id et un indicateur retryable.
    expect(r.json().error).toHaveProperty("request_id");
    expect(r.json().error).toHaveProperty("retryable");
  });
});
