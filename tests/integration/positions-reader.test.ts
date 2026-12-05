import { afterEach, describe, expect, it } from "vitest";
import type { MarketDataPort, UpstreamErrorInfo } from "../../src/polymarket/port.js";
import { UpstreamUnavailableError } from "../../src/polymarket/port.js";
import type { PositionListing, UpstreamPosition } from "../../src/polymarket/types.js";
import { ensureTelegramPrincipal } from "../../src/security/principals.js";
import type { ReadPolicy } from "../../src/services/positions-reader.js";
import { SNAPSHOT_INTERVAL_SECONDS } from "../../src/services/observation.js";
import { BACKOFF_MAX_MS, computeBackoffMs, PositionsReader, READ_POLICIES, RETRY_AFTER_MAX_MS } from "../../src/services/positions-reader.js";
import { TelegramCommands } from "../../src/telegram/commands.js";
import { Reconciler } from "../../src/workers/reconciler.js";
import type { Harness } from "../helpers/harness.js";
import { makeHarness } from "../helpers/harness.js";
import { auth, paperSetup } from "../helpers/scenario.js";

const WALLET = "0x" + "5".repeat(40);
const POS: UpstreamPosition = {
  asset_id: "4526", condition_id: null, event_id: null, size: "10", avg_price: "0.93", current_price: "0.95", current_value: "9.5", entry_cost: "9.3",
  entry_fees: "0.03", total_cost: "9.33", unrealized_pnl: "0.17", realized_pnl: "0", total_pnl: "0.17", total_size: "10", status: "OPEN", redeemable: false,
  mergeable: false, neg_risk: false, title: "Fixture", slug: "fixture", event_slug: null, outcome: "No", outcome_index: 1, end_date: null
};
const upstream = (kind: UpstreamErrorInfo["kind"], http: number | null, retryAfter: number | null = null): UpstreamErrorInfo => ({
  kind, http_status: http, retry_after_seconds: retryAfter, sdk_error: kind === "rate_limited" ? "RateLimitError" : "UnexpectedResponseError"
});
const err429 = (retryAfter: number | null = null) =>
  new UpstreamUnavailableError("Lecture Polymarket impossible (positions)", { upstream: upstream("rate_limited", 429, retryAfter), operation: "positions" });

/** Faux Data API : comportements successifs (liste ou erreur), délai optionnel, compteur de requêtes. */
class ScriptedPositions {
  calls = 0;
  delayMs = 0;
  script: (PositionListing | Error)[] = [];
  async getPositions(): Promise<PositionListing> {
    this.calls++;
    if (this.delayMs) await new Promise((r) => setTimeout(r, this.delayMs));
    const next = this.script.shift() ?? { positions: [POS], complete: true, pages: 1 };
    if (next instanceof Error) throw next;
    return next;
  }
  get port(): MarketDataPort {
    return this as unknown as MarketDataPort;
  }
}

describe("backoff borné, avec jitter, respectant Retry-After", () => {
  it("exponentiel borné à 2 min, jitter entre la moitié et la totalité, Retry-After toujours respecté (borné à 1 h)", () => {
    expect(computeBackoffMs(1, null, () => 0)).toBe(7_500);
    expect(computeBackoffMs(1, null, () => 1)).toBe(15_000);
    expect(computeBackoffMs(3, null, () => 0.5)).toBe(45_000);
    for (const r of [0, 0.3, 1]) {
      const v = computeBackoffMs(12, null, () => r);
      expect(v).toBeGreaterThanOrEqual(BACKOFF_MAX_MS / 2);
      expect(v).toBeLessThanOrEqual(BACKOFF_MAX_MS);
    }
    expect(computeBackoffMs(1, 40, () => 0)).toBe(40_000);
    expect(computeBackoffMs(1, 7_200, () => 0)).toBe(RETRY_AFTER_MAX_MS);
  });
});

describe("lectures de positions coordonnées (API et worker, base partagée)", () => {
  let h: Harness;
  afterEach(async () => h?.close());
  let clock = Date.parse("2026-12-04T16:00:00Z");
  const sleeps: number[] = [];
  const fixedClock = () => ({
    now: () => clock,
    random: () => 0.5,
    sleep: async (ms: number) => {
      sleeps.push(ms);
      clock += ms;
    }
  });
  async function setup() {
    h = await makeHarness({ env: { POLYMARKET_WALLET_ADDRESS: WALLET } });
    clock = Date.parse("2026-12-04T16:00:00Z");
    sleeps.length = 0;
    const market = new ScriptedPositions();
    const reader = (opts: { fake?: boolean } = { fake: true }) =>
      new PositionsReader({ db: h.db, market: market.port, logger: h.logger, ...(opts.fake ? fixedClock() : {}) });
    return { market, reader };
  }
  // Ligne brute de l'état partagé (objet non typé, comme r.json() dans les tests d'API).
  const state = async () => (await h.db.query("SELECT * FROM positions_read_state")).rows[0];
  const health = async () => (await h.db.query("SELECT status FROM component_health WHERE component = 'polymarket_positions'")).rows[0]?.status;
  const warnLines = () => h.logs.map((l) => JSON.parse(l)).filter((l) => l.msg?.startsWith("positions : échec"));

  it("lectures simultanées dans un processus : une seule requête, résultat partagé", async () => {
    const { market, reader } = await setup();
    market.delayMs = 50;
    const r = reader();
    const reads = await Promise.all(Array.from({ length: 5 }, () => r.read(WALLET, READ_POLICIES.display)));
    expect(market.calls).toBe(1);
    expect(new Set(reads.map((x) => x.fetched_at)).size).toBe(1);
    expect(reads.every((x) => x.origin === "live" && !x.stale)).toBe(true);
  });

  it("API et worker (deux lecteurs, même base) en même temps : une seule requête ; l'autre reçoit la lecture faite pendant son attente", async () => {
    const { market, reader } = await setup();
    market.delayMs = 300;
    const [a, b] = await Promise.all([reader({ fake: false }).read(WALLET, READ_POLICIES.display), reader({ fake: false }).read(WALLET, READ_POLICIES.snapshot)]);
    expect(market.calls).toBe(1);
    expect(a.fetched_at).toBe(b.fetched_at);
    expect(Number((await state())!.attempts_total)).toBe(1);
  });

  it("cache court explicite : origine, âge ; au-delà de 15 s (affichage) ou 30 s (instantané), nouvelle requête", async () => {
    const { market, reader } = await setup();
    const r = reader();
    expect(await r.read(WALLET, READ_POLICIES.display)).toMatchObject({ origin: "live", age_seconds: 0, stale: false, complete: true });
    clock += 10_000;
    expect(await r.read(WALLET, READ_POLICIES.display)).toMatchObject({ origin: "cache", age_seconds: 10, stale: false });
    clock += 15_000; // 25 s
    expect(await r.read(WALLET, READ_POLICIES.snapshot)).toMatchObject({ origin: "cache", age_seconds: 25 });
    expect(market.calls).toBe(1);
    expect(await r.read(WALLET, READ_POLICIES.display)).toMatchObject({ origin: "live", age_seconds: 0 });
    expect(market.calls).toBe(2);
  });

  it("429 : pause COMMUNE ; l'autre processus n'envoie aucune requête ; l'affichage sert la dernière lecture marquée PÉRIMÉE avec sa cause", async () => {
    const { market, reader } = await setup();
    const api = reader();
    const worker = reader();
    await api.read(WALLET, READ_POLICIES.display); // t0
    clock += 20_000;
    market.script = [err429()];
    const stale = await api.read(WALLET, READ_POLICIES.display);
    expect(stale).toMatchObject({ origin: "cache", stale: true, age_seconds: 20, last_error: { kind: "rate_limited", http_status: 429 } });
    expect(stale.backoff_until).not.toBeNull();
    expect(market.calls).toBe(2);
    clock += 1_000;
    const other = await worker.read(WALLET, READ_POLICIES.display);
    expect(other).toMatchObject({ stale: true, age_seconds: 21, last_error: { kind: "rate_limited" } });
    expect(market.calls).toBe(2); // aucune requête pendant la pause, quel que soit le processus
    await expect(worker.read(WALLET, READ_POLICIES.probe)).rejects.toMatchObject({
      message: expect.stringContaining("aucune requête envoyée"), upstream: { kind: "rate_limited", http_status: 429 }
    });
    expect(market.calls).toBe(2);
    const st = (await state())!;
    expect(st).toMatchObject({ consecutive_failures: 1, last_error: { kind: "rate_limited", http_status: 429 } });
    expect(Number(st.rate_limited_total)).toBe(1);
    expect(Number(st.skipped_backoff_total)).toBeGreaterThanOrEqual(2);
    expect(Number(st.served_stale_total)).toBe(2);
    expect(await health()).toBe("degraded"); // visible ; alerte par la surveillance de santé si l'état dure
    expect(warnLines()[0]).toMatchObject({ level: 40, consecutive_failures: 1, err: { upstream: { kind: "rate_limited", http_status: 429 } } });
  });

  it("Retry-After de 40 s respecté par tous ; au-delà, nouvelle requête ; succès : pause levée et santé rétablie", async () => {
    const { market, reader } = await setup();
    const r = reader();
    market.script = [err429(40)];
    await expect(r.read(WALLET, READ_POLICIES.display)).rejects.toMatchObject({ upstream: { kind: "rate_limited", retry_after_seconds: 40 } });
    clock += 39_000;
    await expect(r.read(WALLET, READ_POLICIES.display)).rejects.toMatchObject({ upstream: { retry_after_seconds: 1 } });
    expect(market.calls).toBe(1);
    clock += 2_000;
    expect(await r.read(WALLET, READ_POLICIES.display)).toMatchObject({ origin: "live", stale: false });
    expect(market.calls).toBe(2);
    expect(await state()).toMatchObject({ consecutive_failures: 0, backoff_until: null });
    expect(await health()).toBe("ok");
  });

  it("jamais de donnée périmée de plus de 15 min à l'affichage, ni aucune donnée périmée pour l'instantané", async () => {
    const { market, reader } = await setup();
    const r = reader();
    await r.read(WALLET, READ_POLICIES.display);
    clock += 16 * 60_000;
    market.script = [err429()];
    await expect(r.read(WALLET, READ_POLICIES.display)).rejects.toBeInstanceOf(UpstreamUnavailableError);
    clock += 60 * 60_000;
    const snapshotNoWait: ReadPolicy = { ...READ_POLICIES.snapshot, waitBackoffMs: 0 };
    market.script = [err429()];
    await r.read(WALLET, READ_POLICIES.display).catch(() => undefined); // pose une pause
    await expect(r.read(WALLET, snapshotNoWait)).rejects.toBeInstanceOf(UpstreamUnavailableError);
  });

  it("instantané : une requête au plus par appel, aucune pendant la pause commune (délai restant indiqué), jamais périmé", async () => {
    const { market, reader } = await setup();
    const r = reader();
    await r.read(WALLET, READ_POLICIES.snapshot);
    clock += 60_000;
    market.script = [err429(), err429()];
    await expect(r.read(WALLET, READ_POLICIES.snapshot)).rejects.toMatchObject({ upstream: { kind: "rate_limited", http_status: 429 } });
    expect(market.calls).toBe(2); // 1 succès + 1 refus ; aucune attente ni second essai dans l'appel
    expect(sleeps).toHaveLength(0);
    clock += 5_000; // pause commune en cours (11,25 s avec l'aléa fixé à 0,5)
    await expect(r.read(WALLET, READ_POLICIES.snapshot)).rejects.toMatchObject({
      message: expect.stringContaining("aucune requête envoyée"), upstream: { retry_after_seconds: 7 }
    });
    expect(market.calls).toBe(2);
  });

  it("règle unique, cycle de 18:00 reproduit (trois 429) : reprises à la fin de chaque pause, rétabli dès la première requête acceptée", async () => {
    const { market, reader } = await setup();
    const r = reader();
    market.script = [err429(), err429(), err429()]; // puis succès
    const t0 = clock;
    const times: number[] = [];
    for (;;) {
      times.push(clock - t0);
      try {
        await r.read(WALLET, READ_POLICIES.snapshot);
        break;
      } catch {
        // Reprise planifiée par le worker : fin de la pause commune + jitter (voir main-worker / scheduler.ts).
        const until = Date.parse((await state())!.backoff_until);
        clock = until + 1_500;
      }
    }
    expect(market.calls).toBe(4);
    expect(times.map((x) => Math.round(x / 1000))).toEqual([0, 13, 37, 83]); // pauses 11,25 s, 22,5 s, 45 s (+ 1,5 s)
    expect(times.at(-1)!).toBeLessThan(SNAPSHOT_INTERVAL_SECONDS * 1000); // rétabli avant le cycle suivant
    expect(await state()).toMatchObject({ consecutive_failures: 0, backoff_until: null });
  });

  it("refus durable (1 h) : requêtes bornées par la pause exponentielle, plafonnée à la cadence normale (5 min)", async () => {
    const { market, reader } = await setup();
    const r = reader();
    market.script = Array.from({ length: 100 }, () => err429());
    const t0 = clock;
    while (clock - t0 < 3_600_000) {
      await r.read(WALLET, READ_POLICIES.snapshot).catch(() => undefined);
      const until = Date.parse((await state())!.backoff_until);
      clock = Math.max(until, clock) + 1_500;
    }
    expect(market.calls).toBeLessThanOrEqual(24); // cadence normale : 12 par heure
    expect(computeBackoffMs(12, null, () => 1)).toBe(BACKOFF_MAX_MS);
    expect(BACKOFF_MAX_MS).toBe(SNAPSHOT_INTERVAL_SECONDS * 1000);
  });

  it("Retry-After respecté même au-delà de la cadence normale : aucune requête avant son terme", async () => {
    const { market, reader } = await setup();
    const r = reader();
    market.script = [err429(600)];
    await expect(r.read(WALLET, READ_POLICIES.snapshot)).rejects.toMatchObject({ upstream: { kind: "rate_limited" } });
    clock += 599_000;
    await expect(r.read(WALLET, READ_POLICIES.snapshot)).rejects.toMatchObject({ upstream: { retry_after_seconds: 1 } });
    expect(market.calls).toBe(1);
  });

  it("pendant la pause, une lecture réussie par l'API est reprise par l'instantané de reprise sans requête de plus", async () => {
    const { market, reader } = await setup();
    const api = reader();
    const worker = reader();
    market.script = [err429()]; // puis succès
    await expect(worker.read(WALLET, READ_POLICIES.snapshot)).rejects.toBeInstanceOf(UpstreamUnavailableError);
    clock += 12_000; // fin de la pause commune
    expect(await api.read(WALLET, READ_POLICIES.display)).toMatchObject({ origin: "live" }); // Instinct ou Telegram
    clock += 2_000;
    expect(await worker.read(WALLET, READ_POLICIES.snapshot)).toMatchObject({ origin: "cache", stale: false, age_seconds: 2 });
    expect(market.calls).toBe(2);
  });

  it("journal : une ligne par requête réelle (usage, processus, résultat, en-têtes de diagnostic), aucune pour un cache ou une pause", async () => {
    const { market, reader } = await setup();
    const r = new PositionsReader({ db: h.db, market: market.port, logger: h.logger, component: "worker", ...fixedClock() });
    await r.read(WALLET, READ_POLICIES.snapshot);
    await r.read(WALLET, READ_POLICIES.display); // cache
    clock += 60_000;
    const e = err429();
    e.diagnostic = { http_status: 429, "cf-ray": "abc123-HEL", "x-cache": "Error from cloudfront", body_bytes: 0 };
    market.script = [e];
    await r.read(WALLET, READ_POLICIES.display); // repli périmé
    await reader().read(WALLET, READ_POLICIES.display); // pause : aucune requête
    const rows = (await h.db.query("SELECT purpose, component, outcome, http_status, positions_count, diagnostic FROM positions_read_attempts ORDER BY id")).rows;
    expect(rows).toEqual([
      { purpose: "snapshot", component: "worker", outcome: "ok", http_status: 200, positions_count: 1, diagnostic: null },
      { purpose: "display", component: "worker", outcome: "rate_limited", http_status: 429, positions_count: null, diagnostic: { http_status: 429, "cf-ray": "abc123-HEL", "x-cache": "Error from cloudfront", body_bytes: 0 } }
    ]);
  });

  it("échec non passager (réponse inattendue) : aucun réessai, aucune pause, santé en erreur", async () => {
    const { market, reader } = await setup();
    market.script = [new UpstreamUnavailableError("Lecture Polymarket impossible (positions)", { upstream: upstream("unexpected_response", null), operation: "positions" })];
    await expect(reader().read(WALLET, READ_POLICIES.snapshot)).rejects.toMatchObject({ upstream: { kind: "unexpected_response" } });
    expect(market.calls).toBe(1);
    expect(sleeps).toHaveLength(0);
    expect(await state()).toMatchObject({ backoff_until: null });
    expect(await health()).toBe("error");
  });
});

describe("API, Telegram et instantané sur le lecteur partagé (harness, faux Data API)", () => {
  let h: Harness;
  afterEach(async () => h?.close());

  it("GET /v1/positions : horodatage = lecture Polymarket, origine et âge ; périmée = stale + cause ; trop ancienne = 502 avec délai de reprise", async () => {
    h = await makeHarness({ env: { POLYMARKET_WALLET_ADDRESS: WALLET } });
    h.market.positions = [POS];
    const { token } = await paperSetup(h);
    const get = () => h.app.inject({ method: "GET", url: "/v1/positions?account=live", headers: auth(token) });
    const first = (await get()).json();
    expect(first.read).toMatchObject({ origin: "live", stale: false, complete: true, cache_max_age_seconds: 15, last_error: null, backoff_until: null });
    expect(first.as_of).toBe(first.read.fetched_at);
    const second = (await get()).json();
    expect(second.read.origin).toBe("cache");
    expect(second.as_of).toBe(first.as_of); // jamais présentée comme une lecture neuve

    // Lecture de 5 min, pause partagée en cours après un 429 : servie PÉRIMÉE, explicitement.
    await h.db.query(
      `UPDATE positions_read_state SET fetched_at = now() - interval '5 minutes', backoff_until = now() + interval '60 seconds',
              last_error = '{"kind":"rate_limited","http_status":429,"retry_after_seconds":null,"sdk_error":"RateLimitError"}'`
    );
    const stale = (await get()).json();
    expect(stale).toMatchObject({ stale: true, status: "degraded", read: { stale: true, origin: "cache", last_error: { kind: "rate_limited", http_status: 429 } } });
    expect(stale.read.age_seconds).toBeGreaterThanOrEqual(299);
    const principal = await ensureTelegramPrincipal(h.db);
    const cmd = new TelegramCommands({ db: h.db, services: h.services, principal, allowedUserIds: ["1"], allowedChatIds: ["1"] });
    const tg = await cmd.handle({ updateId: 7, chatId: "1", userId: "1", text: "/positions live", chatType: "private" });
    expect(tg).toContain("PÉRIMÉ : lecture Polymarket impossible maintenant [cause : rate_limited HTTP 429] ; dernière lecture il y a 5 min");
    expect(tg).toContain("Ne pas décider sur ces chiffres.");

    // Lecture de 20 min : rien de servi ; 502 avec la cause et le délai restant de la pause.
    await h.db.query("UPDATE positions_read_state SET fetched_at = now() - interval '20 minutes'");
    const r = await get();
    expect(r.statusCode).toBe(502);
    expect(r.json().error.details.upstream).toMatchObject({ kind: "rate_limited", http_status: 429 });
    expect(r.json().error.details.upstream.retry_after_seconds).toBeGreaterThanOrEqual(55);
    expect(r.json().error.details.upstream.retry_after_seconds).toBeLessThanOrEqual(60);
  });

  it("instantané live daté de la LECTURE des positions (lecture partagée récente réutilisée), pas de son écriture", async () => {
    h = await makeHarness({ env: { DTRADER_LIVE_ALLOWED: "true", ELIGIBILITY_ATTESTED: "true", ELIGIBILITY_DECLARED_COUNTRY: "FI", POLYMARKET_WALLET_ADDRESS: WALLET }, withTrading: true });
    h.market.positions = [POS];
    await paperSetup(h, { mode: "live" });
    const read = await h.services.positionsReader.read(h.trading!.walletAddress, READ_POLICIES.display);
    await h.db.query("UPDATE positions_read_state SET fetched_at = fetched_at - interval '20 seconds'");
    await new Reconciler({ db: h.db, trading: h.trading!, market: h.market, notifier: h.services.notifier, logger: h.logger, unknownAlertAfterSeconds: 60, positions: h.services.positionsReader }).snapshot();
    const snap = (await h.db.query("SELECT as_of, details FROM portfolio_snapshots ORDER BY id DESC LIMIT 1")).rows[0];
    expect(snap.as_of.getTime()).toBe(Date.parse(read.fetched_at) - 20_000);
    expect(snap.details.positions_read).toMatchObject({ origin: "cache" });
    expect(snap.details.positions_read.age_seconds).toBeGreaterThanOrEqual(20);
  });
});
