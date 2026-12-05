import pg from "pg";
import { afterEach, describe, expect, it } from "vitest";
import { UpstreamUnavailableError } from "../../src/polymarket/port.js";
import type { PositionListing, UpstreamPosition } from "../../src/polymarket/types.js";
import { PositionsReader, READ_POLICIES } from "../../src/services/positions-reader.js";
import { Reconciler } from "../../src/workers/reconciler.js";
import type { Harness } from "../helpers/harness.js";
import { makeHarness, TEST_DB_URL } from "../helpers/harness.js";
import { auth, liveSnapshot, paperSetup } from "../helpers/scenario.js";

/**
 * Audit de la coordination des lectures de positions (code de c8ea8a2, sans modification) : quelles routes déclenchent
 * des lectures amont, combien de requêtes Data API un cycle de suivi coûte, et comment l'API et le worker se partagent
 * le verrou, la version d'état et la pause commune.
 */
const POS: UpstreamPosition = {
  asset_id: "4526", condition_id: null, event_id: null, size: "10", avg_price: "0.93", current_price: "0.95", current_value: "9.5", entry_cost: "9.3",
  entry_fees: "0.03", total_cost: "9.33", unrealized_pnl: "0.17", realized_pnl: "0", total_pnl: "0.17", total_size: "10", status: "OPEN", redeemable: false,
  mergeable: false, neg_risk: false, title: "Fixture", slug: "fixture", event_slug: null, outcome: "No", outcome_index: 1, end_date: null
};
const LIVE_ENV = { DTRADER_LIVE_ALLOWED: "true", ELIGIBILITY_ATTESTED: "true", ELIGIBILITY_DECLARED_COUNTRY: "FI", POLYMARKET_WALLET_ADDRESS: "0x" + "1".repeat(40) };
const err429 = () =>
  new UpstreamUnavailableError("Lecture Polymarket impossible (positions)", {
    upstream: { kind: "rate_limited", http_status: 429, retry_after_seconds: null, sdk_error: "RateLimitError" }, operation: "positions"
  });

describe("coordination des lectures de positions : appels indirects, cycle de suivi, verrou, exécutions", () => {
  let h: Harness;
  let token: string;
  let calls = 0;
  let delayMs = 0;
  let complete = true;
  const script: Error[] = [];
  afterEach(async () => h?.close());

  async function setup() {
    h = await makeHarness({ env: LIVE_ENV, withTrading: true });
    token = (await paperSetup(h, { mode: "live" })).token;
    h.trading!.collateralBase = "1000000000";
    calls = 0;
    delayMs = 0;
    complete = true;
    script.length = 0;
    h.market.getPositions = async (): Promise<PositionListing> => {
      calls++;
      if (delayMs) await new Promise((r) => setTimeout(r, delayMs));
      const e = script.shift();
      if (e) throw e;
      return { positions: [POS], complete, pages: 1 };
    };
  }
  const get = (url: string) => h.app.inject({ method: "GET", url, headers: auth(token) });
  const wallet = () => h.trading!.walletAddress;

  it("/status, /balance, /orders, /fills, /events, /strategies, /risk et la recherche de marchés ne lisent jamais les positions amont", async () => {
    await setup();
    for (const url of ["/v1/status", "/v1/balance?account=live", "/v1/orders?account=live", "/v1/fills?account=live", "/v1/events", "/v1/strategies?account=live", "/v1/risk", "/v1/markets/search?query=fixture"]) {
      const r = await get(url);
      expect(r.statusCode, url).toBe(200);
    }
    expect(calls).toBe(0);
    // Seule GET /v1/positions (compte réel) lit la Data API ; le paper ne la lit pas.
    expect((await get("/v1/positions?account=paper")).statusCode).toBe(200);
    expect(calls).toBe(0);
    expect((await get("/v1/positions?account=live")).statusCode).toBe(200);
    expect(calls).toBe(1);
  });

  it("une heure de suivi toutes les 5 min (horloge simulée) : coût Data API selon le polling d'Instinct", async () => {
    await setup();
    // Deux lecteurs sur la même base : l'API (Instinct) et le worker (instantané), avec la même horloge simulée.
    let clock = Date.now();
    const opts = { db: h.db, market: h.market, logger: h.logger, now: () => clock, random: () => 0.5, sleep: async () => undefined };
    const api = new PositionsReader({ ...opts, component: "api" });
    const worker = new PositionsReader({ ...opts, component: "worker" });
    async function hour(polls: number[]) {
      await h.db.query("DELETE FROM positions_read_state");
      calls = 0;
      const start = clock;
      for (let cycle = 0; cycle < 12; cycle++) {
        const t0 = start + cycle * 300_000;
        clock = t0;
        await worker.read(wallet(), READ_POLICIES.snapshot); // instantané du worker
        for (const offset of polls) {
          clock = t0 + offset * 1000;
          await api.read(wallet(), READ_POLICIES.display); // GET /v1/positions d'Instinct
        }
      }
      clock = start + 3_600_000;
      return calls;
    }
    expect(await hour([100, 140])).toBe(36); // doublon de tâche, polls à 40 s d'écart : 12 (worker) + 24 (API)
    expect(await hour([100, 105])).toBe(24); // doublon à 5 s d'écart : le second sert le cache de 15 s
    expect(await hour([100])).toBe(24); // une seule tâche avec /positions : 12 + 12
    expect(await hour([])).toBe(12); // /positions retiré du polling : le worker seul
    expect(await hour([10])).toBe(12); // poll 10 s après l'instantané : servi par le cache court (15 s)
    expect(await hour([20])).toBe(24); // poll 20 s après : cache de 15 s dépassé, une requête de plus par cycle
  });

  it("API et worker simultanés après expiration du cache : une seule requête amont, même version d'état", async () => {
    await setup();
    delayMs = 150;
    const workerReader = new PositionsReader({ db: h.db, market: h.market, logger: h.logger, component: "worker" });
    const reconciler = new Reconciler({ db: h.db, trading: h.trading!, market: h.market, notifier: h.services.notifier, logger: h.logger, unknownAlertAfterSeconds: 60, positions: workerReader });
    const [a, b, , c] = await Promise.all([get("/v1/positions?account=live"), get("/v1/positions?account=live"), reconciler.snapshot(), get("/v1/status")]);
    expect(calls).toBe(1);
    expect(a.json().decision.inputs.state_version).toBe(b.json().decision.inputs.state_version);
    expect(c.statusCode).toBe(200);
    const snap = (await h.db.query("SELECT details->'positions_read' AS r FROM portfolio_snapshots ORDER BY id DESC LIMIT 1")).rows[0].r;
    expect(["live", "cache"]).toContain(snap.origin);
  });

  it("429 pendant la reprise : la pause commune s'allonge, aucune requête des lecteurs concurrents, instantané jamais périmé", async () => {
    await setup();
    await get("/v1/positions?account=live");
    await h.db.query("UPDATE positions_read_state SET fetched_at = now() - interval '100 seconds'");
    script.push(err429());
    expect((await get("/v1/positions?account=live")).json().stale).toBe(true); // 1er 429
    await h.db.query("UPDATE positions_read_state SET backoff_until = now() - interval '1 second'"); // fin de pause
    script.push(err429());
    const rs = await Promise.all([get("/v1/positions?account=live"), get("/v1/positions?account=live"), get("/v1/status")]);
    expect(calls).toBe(3); // lecture initiale + 2 requêtes (une par pause), jamais une par appelant
    const st = (await h.db.query("SELECT consecutive_failures, backoff_until > now() AS paused FROM positions_read_state")).rows[0];
    expect(st).toMatchObject({ consecutive_failures: 2, paused: true });
    for (const r of rs.slice(0, 2)) expect(r.json()).toMatchObject({ stale: true, decision: { usable: false, reason_codes: ["echec_en_cours"] } });
    await expect(liveSnapshotDuringPause()).rejects.toBeInstanceOf(UpstreamUnavailableError);
    expect(calls).toBe(3);
  });
  async function liveSnapshotDuringPause() {
    return new Reconciler({ db: h.db, trading: h.trading!, market: h.market, notifier: h.services.notifier, logger: h.logger, unknownAlertAfterSeconds: 60 }).snapshot();
  }

  it("exécution DTrader après la lecture : décision suspendue sur /positions et /status, puis utilisable après la lecture suivante", async () => {
    await setup();
    await get("/v1/positions?account=live");
    await h.db.query("INSERT INTO accounts (id, mode, wallet_address) VALUES ($1, 'live', $2) ON CONFLICT DO NOTHING", [`live:${wallet().toLowerCase()}`, wallet()]);
    await h.db.query(
      `INSERT INTO fills (account_id, fill_id, order_id, asset_id, side, price, quantity, settlement_status, matched_at, source)
       VALUES ($1, 't1', '0xabc', '4526', 'buy', 0.5, 2, 'matched', now(), 'clob_rest')`,
      [`live:${wallet().toLowerCase()}`]
    );
    const p1 = (await get("/v1/positions?account=live")).json(); // cache de moins de 15 s
    const s1 = (await get("/v1/status")).json().positions_data.decision;
    expect(p1.decision).toMatchObject({ usable: false, reason_codes: ["executions_depuis_lecture"] });
    expect(s1).toMatchObject({ usable: false, reason_codes: ["executions_depuis_lecture"] });
    expect(calls).toBe(1);
    await h.db.query("UPDATE positions_read_state SET fetched_at = fetched_at - interval '16 seconds'"); // cache expiré
    const p2 = (await get("/v1/positions?account=live")).json();
    expect(calls).toBe(2);
    expect(p2.decision).toMatchObject({ usable: true, reason_codes: [] });
    expect((await get("/v1/status")).json().positions_data.decision.usable).toBe(true);
  });

  it("crash du détenteur du verrou : le verrou est libéré avec sa connexion, la lecture en attente aboutit", async () => {
    await setup();
    const holder = new pg.Client({ connectionString: TEST_DB_URL });
    await holder.connect();
    holder.on("error", () => undefined);
    await holder.query("BEGIN");
    await holder.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`positions-read:${wallet().toLowerCase()}`]);
    const pid = (await holder.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows[0]!.pid;
    const pending = get("/v1/positions?account=live");
    await new Promise((r) => setTimeout(r, 300));
    expect(calls).toBe(0); // bloquée derrière le détenteur
    await h.db.query("SELECT pg_terminate_backend($1)", [pid]); // le détenteur « meurt » au milieu de sa lecture
    const r = await pending;
    expect(r.statusCode).toBe(200);
    expect(r.json()).toMatchObject({ stale: false, read: { origin: "live" } });
    expect(calls).toBe(1);
    await holder.end().catch(() => undefined);
  });

  it("liste incomplète ou lecture trop ancienne : décision refusée, même motif sur /positions et /status", async () => {
    await setup();
    complete = false;
    const p = (await get("/v1/positions?account=live")).json();
    const s = (await get("/v1/status")).json().positions_data;
    expect(p.decision).toMatchObject({ usable: false, reason_codes: ["liste_incomplete"] });
    expect(s.decision).toMatchObject({ usable: false, reason_codes: ["liste_incomplete"], inputs: { state_version: p.decision.inputs.state_version } });
    complete = true;
    await liveSnapshot(h); // relit (cache expiré) : complète
    await h.db.query("UPDATE positions_read_state SET fetched_at = now() - interval '400 seconds'");
    expect((await get("/v1/status")).json().positions_data.decision).toMatchObject({ usable: false, reason_codes: ["lecture_trop_ancienne"] });
  });
});
