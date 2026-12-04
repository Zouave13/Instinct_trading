import { afterEach, describe, expect, it } from "vitest";
import { UpstreamUnavailableError } from "../../src/polymarket/port.js";
import { autonomousPolicy, getActiveRiskConfig, saveRiskConfig } from "../../src/risk/config.js";
import { ensureTelegramPrincipal } from "../../src/security/principals.js";
import { TelegramCommands } from "../../src/telegram/commands.js";
import { Reconciler } from "../../src/workers/reconciler.js";
import type { FakeTrading } from "../helpers/fake-polymarket.js";
import type { Harness } from "../helpers/harness.js";
import { makeHarness } from "../helpers/harness.js";
import { auth, discover, liveSnapshot, orderBody, paperSetup } from "../helpers/scenario.js";

const LIVE_ENV = { DTRADER_LIVE_ALLOWED: "true", ELIGIBILITY_ATTESTED: "true", ELIGIBILITY_DECLARED_COUNTRY: "FI", POLYMARKET_WALLET_ADDRESS: "0x" + "1".repeat(40) };

describe("lectures de positions indisponibles ou incomplètes : décisions dépendantes refusées (live, faux CLOB)", () => {
  let h: Harness;
  let t: FakeTrading;
  let token: string;
  afterEach(async () => h?.close());
  const post = async (over: Record<string, unknown> = {}) =>
    h.app.inject({ method: "POST", url: "/v1/order", headers: auth(token), payload: orderBody(await discover(h, token), over) });

  async function setup() {
    h = await makeHarness({ env: LIVE_ENV, withTrading: true });
    t = h.trading!;
    token = (await paperSetup(h, { mode: "live" })).token; // configuration de test : limites d'exposition ACTIVES
    t.collateralBase = "1000000000";
  }

  it("limite d'exposition active : achat refusé sans instantané, avec un instantané trop ancien ou une liste incomplète ; accepté sinon", async () => {
    await setup();
    let r = await post({ decision_id: "a" }); // aucun instantané
    expect(r.statusCode).toBe(503);
    expect(r.json().error).toMatchObject({ code: "donnees_perimees" });
    expect(r.json().error.details).toMatchObject({ rule: "positions_snapshot", snapshot_as_of: null });
    await liveSnapshot(h);
    await h.db.query("UPDATE portfolio_snapshots SET as_of = now() - interval '20 minutes'");
    r = await post({ decision_id: "b" }); // instantané de 20 min
    expect(r.json().error.details.rule).toBe("positions_snapshot");
    h.market.positionsComplete = false;
    await liveSnapshot(h); // instantané frais mais liste tronquée
    r = await post({ decision_id: "c" });
    expect(r.json().error.details).toMatchObject({ rule: "positions_snapshot", listing_complete: false });
    expect(t.postCalls).toBe(0);
    h.market.positionsComplete = true;
    await liveSnapshot(h);
    r = await post({ decision_id: "d" });
    expect(r.statusCode).toBe(201);
    expect(t.postCalls).toBe(1);
  });

  it("plafonds désactivés : l'achat ne dépend pas des positions (cash réel relu) ; la vente reste refusée si l'inventaire est illisible", async () => {
    await setup();
    await saveRiskConfig(h.db, autonomousPolicy((await getActiveRiskConfig(h.db)).config), "test", "politique autonome");
    // Aucun instantané de positions : achat accepté (aucune limite n'en dépend), cash vérifié en direct.
    expect((await post({ decision_id: "buy-1" })).statusCode).toBe(201);
    // Vente : l'inventaire est relu en direct au CLOB ; lecture impossible => refus, aucun POST.
    t.failConditional = true;
    const posts = t.postCalls;
    const sell = await post({ side: "sell", limit_price: "0.60", decision_id: "sell-1" });
    expect(sell.statusCode).toBe(502);
    expect(sell.json().error).toMatchObject({ code: "upstream_indisponible", retryable: true });
    expect(sell.json().error.details.upstream).toMatchObject({ kind: "timeout" });
    expect(t.postCalls).toBe(posts);
    // Ordres ouverts du compte non vérifiables en totalité : achat ET vente refusés.
    t.failConditional = false;
    t.conditional.set("1111", "50000000");
    t.openOrdersView = { method: "listOpenOrders", scope: "credentials", complete: false, api_keys: 1, limits: ["1 ordre(s) ouvert(s) illisible(s) (prix, taille, côté ou asset absent) : engagement inconnu"] };
    for (const side of ["buy", "sell"] as const) {
      const r = await post({ side, limit_price: side === "buy" ? "0.45" : "0.60", decision_id: `v-${side}` });
      expect(r.statusCode).toBe(409);
      expect(r.json().error.code).toBe("vue_ordres_incomplete");
    }
    expect(t.postCalls).toBe(posts);
  });

  it("GET /v1/positions en échec amont : 502 avec la cause classée (API) et la même cause sur Telegram", async () => {
    await setup();
    h.market.positionsError = new UpstreamUnavailableError("Lecture Polymarket impossible (positions)", {
      upstream: { kind: "rate_limited", http_status: 429, retry_after_seconds: 12, sdk_error: "RateLimitError" }
    });
    const r = await h.app.inject({ method: "GET", url: "/v1/positions?account=live", headers: auth(token) });
    expect(r.statusCode).toBe(502);
    expect(r.json().error).toMatchObject({ code: "upstream_indisponible", retryable: true });
    expect(r.json().error.details.upstream).toEqual({ kind: "rate_limited", http_status: 429, retry_after_seconds: 12, sdk_error: "RateLimitError" });
    const principal = await ensureTelegramPrincipal(h.db);
    const cmd = new TelegramCommands({ db: h.db, services: h.services, principal, allowedUserIds: ["1"], allowedChatIds: ["1"] });
    const tg = await cmd.handle({ updateId: 1, chatId: "1", userId: "1", text: "/positions live", chatType: "private" });
    expect(tg).toContain("[cause : rate_limited HTTP 429, reprise dans 12 s]");
    expect(tg).not.toMatch(/Erreur interne/);
  });
});

describe("instantané live : lecture des positions réessayée seulement sur échec passager, chaque échec journalisé", () => {
  let h: Harness;
  afterEach(async () => h?.close());
  const rateLimited = () =>
    new UpstreamUnavailableError("Lecture Polymarket impossible (positions)", {
      operation: "positions",
      upstream: { kind: "rate_limited", http_status: 429, retry_after_seconds: null, sdk_error: "RateLimitError" }
    });
  async function reconcilerFailing(errors: Error[]) {
    h = await makeHarness({ env: LIVE_ENV, withTrading: true });
    await paperSetup(h, { mode: "live" });
    let calls = 0;
    const real = h.market.getPositions.bind(h.market);
    h.market.getPositions = async () => {
      calls++;
      const e = errors.shift();
      if (e) throw e;
      return real();
    };
    const rec = new Reconciler({ db: h.db, trading: h.trading!, market: h.market, notifier: h.services.notifier, logger: h.logger, unknownAlertAfterSeconds: 60, positionsRetryDelaysMs: [0, 0] });
    return { rec, calls: () => calls };
  }
  const warnings = () => h.logs.map((l) => JSON.parse(l)).filter((l) => l.msg?.startsWith("instantané : lecture des positions"));

  it("429 puis succès : instantané enregistré, l'échec reste visible dans les journaux avec sa cause classée", async () => {
    const { rec, calls } = await reconcilerFailing([rateLimited()]);
    await rec.snapshot();
    expect(calls()).toBe(2);
    const snaps = await h.db.query("SELECT 1 FROM portfolio_snapshots");
    expect(snaps.rowCount).toBe(1);
    const w = warnings();
    expect(w).toHaveLength(1);
    expect(w[0]).toMatchObject({ level: 40, attempt: 1, err: { operation: "positions", upstream: { kind: "rate_limited", http_status: 429 } } });
  });

  it("échecs passagers répétés : 3 essais au plus, puis l'erreur classée remonte (santé en erreur), aucun instantané inventé", async () => {
    const { rec, calls } = await reconcilerFailing([rateLimited(), rateLimited(), rateLimited(), rateLimited()]);
    await expect(rec.snapshot()).rejects.toMatchObject({ upstream: { kind: "rate_limited" } });
    expect(calls()).toBe(3);
    expect(warnings()).toHaveLength(2);
    expect((await h.db.query("SELECT 1 FROM portfolio_snapshots")).rowCount).toBe(0);
  });

  it("échec non passager (réponse inattendue) : aucun réessai", async () => {
    const bad = new UpstreamUnavailableError("Lecture Polymarket impossible (positions)", {
      operation: "positions",
      upstream: { kind: "unexpected_response", http_status: null, retry_after_seconds: null, sdk_error: "UnexpectedResponseError" }
    });
    const { rec, calls } = await reconcilerFailing([bad]);
    await expect(rec.snapshot()).rejects.toBe(bad);
    expect(calls()).toBe(1);
    expect(warnings()).toHaveLength(0);
  });
});
