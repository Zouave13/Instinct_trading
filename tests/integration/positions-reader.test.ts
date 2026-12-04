import { afterEach, describe, expect, it } from "vitest";
import type { MarketDataPort, UpstreamErrorInfo } from "../../src/polymarket/port.js";
import { UpstreamUnavailableError } from "../../src/polymarket/port.js";
import type { PositionListing, UpstreamPosition } from "../../src/polymarket/types.js";
import { ensureTelegramPrincipal } from "../../src/security/principals.js";
import type { ReadPolicy } from "../../src/services/positions-reader.js";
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

  it("instantané, cycle de 17:28 reproduit (deux 429) : reprise À LA FIN de la pause commune, dans le même cycle, sans attendre 5 min", async () => {
    const { market, reader } = await setup();
    market.script = [err429(), err429()]; // puis succès
    const t0 = clock;
    const read = await reader().read(WALLET, READ_POLICIES.snapshot);
    expect(read).toMatchObject({ origin: "live", stale: false, complete: true });
    expect(market.calls).toBe(3); // 3 requêtes au plus par cycle, aucun réessai du SDK en plus
    // Pauses : fin de la pause commune + jitter (aléa fixé à 0,5) : 11,25 s puis 22,5 s, chacune + 0,5 s.
    expect(sleeps).toEqual([11_750, 23_000]);
    expect(clock - t0).toBeLessThan(60_000); // instantané rétabli en moins d'une minute, pas au cycle suivant
    expect(warnLines()).toHaveLength(2); // chaque 429 reste journalisé avec sa cause
    expect(await state()).toMatchObject({ consecutive_failures: 0, backoff_until: null });
    expect(await health()).toBe("ok");
  });

  it("instantané, refus externe persistant : 3 requêtes espacées puis échec du cycle (jamais périmé) ; le cycle suivant respecte la pause", async () => {
    const { market, reader } = await setup();
    const r = reader();
    market.script = [err429(), err429(), err429(), err429()];
    await expect(r.read(WALLET, READ_POLICIES.snapshot)).rejects.toMatchObject({ upstream: { kind: "rate_limited", http_status: 429 } });
    expect(market.calls).toBe(3);
    expect(sleeps).toHaveLength(2);
    expect(sleeps.reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(READ_POLICIES.snapshot.waitBackoffMs);
    expect(await state()).toMatchObject({ consecutive_failures: 3 });
    expect(await health()).toBe("degraded"); // visible ; alerte si l'état dure au-delà du délai de grâce
    // Cycle suivant (5 min plus tard) : pause expirée, une requête, 429 => pause plus longue (exponentielle).
    clock += 300_000;
    sleeps.length = 0;
    market.script = [err429(), err429(), err429()];
    await expect(r.read(WALLET, READ_POLICIES.snapshot)).rejects.toBeInstanceOf(UpstreamUnavailableError);
    expect(market.calls).toBeLessThanOrEqual(6);
    expect(sleeps.every((ms) => ms >= 30_000)).toBe(true); // pauses de 4e échec et au-delà : 30 s au moins
  });

  it("instantané : Retry-After plus long que le budget d'attente => aucune requête de plus dans ce cycle", async () => {
    const { market, reader } = await setup();
    market.script = [err429(200)];
    await expect(reader().read(WALLET, READ_POLICIES.snapshot)).rejects.toMatchObject({ upstream: { kind: "rate_limited" } });
    expect(market.calls).toBe(1);
    expect(sleeps).toHaveLength(0);
  });

  it("instantané en attente : si l'API relit avec succès après la pause, l'instantané reprend cette lecture sans requête de plus", async () => {
    const { market, reader } = await setup();
    const api = reader();
    const worker = new PositionsReader({
      db: h.db, market: market.port, logger: h.logger, now: () => clock, random: () => 0.5,
      sleep: async (ms) => {
        sleeps.push(ms);
        clock += ms;
        await api.read(WALLET, READ_POLICIES.display); // Instinct ou Telegram lit pendant l'attente du worker
      }
    });
    market.script = [err429()]; // puis succès
    const read = await worker.read(WALLET, READ_POLICIES.snapshot);
    expect(market.calls).toBe(2); // 429 (worker) + succès (API) ; aucune requête de reprise du worker
    expect(read).toMatchObject({ origin: "cache", stale: false, age_seconds: 0 });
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
