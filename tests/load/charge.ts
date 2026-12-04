/**
 * Test de charge MODÉRÉ, entièrement isolé : API Fastify réelle écoutant en HTTP sur 127.0.0.1, PostgreSQL
 * local (base de test, réinitialisée), faux Polymarket (latence simulée) et faux Telegram. Aucun appel à un
 * service externe, aucune production. Ne fait pas partie de la suite vitest (nom sans .test.ts).
 *
 * Usage :
 *   TEST_DATABASE_URL=postgres://dtrader:dtrader_test@127.0.0.1:5432/dtrader_test \
 *     node --expose-gc --import tsx tests/load/charge.ts
 * Variables : LOAD_UPSTREAM_LATENCY_MS (30 par défaut), LOAD_SCALE (1 par défaut, multiplie les volumes).
 *
 * Vérifie, en plus des latences : aucune réponse 5xx, réservations ≤ cash, idempotence sous concurrence,
 * chaque update Telegram traitée exactement une fois, limiteur de débit renvoyant des 429 propres.
 */
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Writable } from "node:stream";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../../src/api/app.js";
import { loadConfig } from "../../src/config/config.js";
import { createLogger } from "../../src/observability/logger.js";
import type { Db } from "../../src/persistence/db.js";
import { createPool } from "../../src/persistence/db.js";
import { setMode } from "../../src/persistence/system-state.js";
import { getActiveRiskConfig, saveRiskConfig } from "../../src/risk/config.js";
import { createPrincipal, ensureTelegramPrincipal } from "../../src/security/principals.js";
import { buildServices } from "../../src/services/services.js";
import type { TelegramClient } from "../../src/telegram/client.js";
import { TelegramCommands } from "../../src/telegram/commands.js";
import { TelegramWorker } from "../../src/workers/telegram-worker.js";
import { FakeMarketData, fixtureBook, fixtureMarket } from "../helpers/fake-polymarket.js";
import { resetDb, TEST_DB_URL } from "../helpers/harness.js";

const LATENCY_MS = Number(process.env.LOAD_UPSTREAM_LATENCY_MS ?? 30);
const SCALE = Number(process.env.LOAD_SCALE ?? 1);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const mb = (n: number) => Math.round(n / 1024 / 1024);

// --------------------------------------------------------------------------------------------- outillage
type Sample = { ms: number; status: number; code?: string };
type Json = { error?: { code?: string }; discovery_ref?: string } | null;
function pct(values: number[], p: number): number {
  if (values.length === 0) return 0;
  const s = [...values].sort((a, b) => a - b);
  return Math.round(s[Math.min(s.length - 1, Math.ceil((p / 100) * s.length) - 1)]! * 10) / 10;
}
function summarize(name: string, samples: Sample[], wallMs: number) {
  const ms = samples.map((s) => s.ms);
  const byStatus: Record<string, number> = {};
  for (const s of samples) byStatus[s.status] = (byStatus[s.status] ?? 0) + 1;
  return {
    phase: name,
    requetes: samples.length,
    debit_req_s: Math.round((samples.length / wallMs) * 1000),
    p50_ms: pct(ms, 50),
    p95_ms: pct(ms, 95),
    p99_ms: pct(ms, 99),
    max_ms: pct(ms, 100),
    statuts: byStatus
  };
}
async function runPool<T>(items: T[], concurrency: number, fn: (item: T, i: number) => Promise<Sample>): Promise<{ samples: Sample[]; wallMs: number }> {
  const samples: Sample[] = new Array(items.length);
  let next = 0;
  const t0 = performance.now();
  await Promise.all(
    Array.from({ length: Math.min(concurrency, items.length) }, async () => {
      for (;;) {
        const i = next++;
        if (i >= items.length) return;
        samples[i] = await fn(items[i]!, i);
      }
    })
  );
  return { samples, wallMs: performance.now() - t0 };
}
async function http(base: string, method: string, url: string, headers: Record<string, string>, body?: unknown): Promise<Sample & { json: Json }> {
  const t = performance.now();
  const res = await fetch(base + url, {
    method,
    headers: body === undefined ? headers : { ...headers, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  const text = await res.text();
  let json: Json = null;
  try {
    json = JSON.parse(text) as Json;
  } catch {
    // corps non JSON : json reste null
  }
  return { ms: performance.now() - t, status: res.status, code: json?.error?.code, json };
}
/** Échantillonne l'état du pool PostgreSQL de l'API pendant une phase. */
function poolSampler(db: Db) {
  let maxWaiting = 0;
  let maxTotal = 0;
  const timer = setInterval(() => {
    maxWaiting = Math.max(maxWaiting, db.waitingCount);
    maxTotal = Math.max(maxTotal, db.totalCount);
  }, 5);
  return () => {
    clearInterval(timer);
    return { pool_connexions_max: maxTotal, pool_attente_max: maxWaiting };
  };
}
function memory() {
  (globalThis as { gc?: () => void }).gc?.();
  const m = process.memoryUsage();
  return { rss_mo: mb(m.rss), heap_utilise_mo: mb(m.heapUsed) };
}
class FakeTelegram implements TelegramClient {
  sent: { chatId: string; text: string }[] = [];
  async sendMessage(chatId: string, text: string) {
    await sleep(LATENCY_MS);
    this.sent.push({ chatId, text });
  }
  async getWebhookInfo() {
    return { url: "", pending_update_count: 0 };
  }
  async setWebhook() {}
  async deleteWebhook() {}
  async getUpdates() {
    return [];
  }
}
const failures: string[] = [];
function check(cond: boolean, msg: string) {
  if (!cond) failures.push(msg);
}

// --------------------------------------------------------------------------------------------- montage
const devnull = new Writable({ write: (_c, _e, cb) => cb() });
const logger = createLogger("warn", "load", devnull);
const dir = mkdtempSync(path.join(tmpdir(), "dtr-load-"));
const secret = "s".repeat(20) + "_WEBHOOK_secret_0123456789";
writeFileSync(path.join(dir, "bot"), "123456789:AAH" + "x".repeat(32), { mode: 0o600 });
writeFileSync(path.join(dir, "wh"), secret, { mode: 0o600 });

function env(rateLimit: number): NodeJS.ProcessEnv {
  return {
    NODE_ENV: "test",
    DATABASE_URL: TEST_DB_URL,
    LOG_LEVEL: "warn",
    REPORT_TIMEZONE: "Europe/Oslo",
    API_RATE_LIMIT_PER_MINUTE: String(rateLimit),
    TELEGRAM_MODE: "webhook",
    TELEGRAM_BOT_TOKEN_FILE: path.join(dir, "bot"),
    TELEGRAM_WEBHOOK_SECRET_FILE: path.join(dir, "wh"),
    TELEGRAM_ALLOWED_USER_IDS: "111",
    TELEGRAM_ALLOWED_CHAT_IDS: "111",
    TELEGRAM_ALERT_CHAT_ID: "111"
  } as NodeJS.ProcessEnv;
}

// Faux Polymarket avec latence réseau simulée sur chaque lecture.
const market = new FakeMarketData();
market.addMarket(fixtureMarket());
market.books.set("1111", fixtureBook("1111", [["0.48", "100"], ["0.47", "200"]], [["0.52", "50"], ["0.53", "100"]]));
market.books.set("2222", fixtureBook("2222", [["0.47", "100"]], [["0.51", "100"]]));
for (const k of ["getMarket", "getOrderBook", "searchMarkets", "getPositions"] as const) {
  const target = market as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>;
  const orig = target[k]?.bind(market);
  if (orig) target[k] = async (...a: unknown[]) => (await sleep(LATENCY_MS), orig(...a));
}

// API : pool de 10 connexions (comme en production) ; worker : pool distinct de 5 (comme en production).
const apiDb = createPool(TEST_DB_URL, 10);
await resetDb(apiDb);
const workerDb = createPool(TEST_DB_URL, 5);

async function startApi(rateLimit: number): Promise<{ app: FastifyInstance; base: string }> {
  const config = loadConfig(env(rateLimit));
  const services = buildServices({ db: apiDb, config, logger, marketData: market, trading: null });
  const app = await buildApp({ db: apiDb, config, logger, services });
  await app.listen({ host: "127.0.0.1", port: 0 });
  const addr = app.server.address();
  if (!addr || typeof addr === "string") throw new Error("adresse inattendue");
  return { app, base: `http://127.0.0.1:${addr.port}` };
}

// Scénario paper : cash 500, limites larges pour mesurer le moteur et non les plafonds de cadence.
const base0 = (await getActiveRiskConfig(apiDb)).config;
const rc = structuredClone(base0);
rc.strategies = { mode: "registry", allowed: ["test_strategy"] };
rc.markets = { mode: "whitelist", market_ids: ["500"], event_ids: [] };
Object.assign(rc.limits, {
  max_order_notional: "50",
  max_market_exposure: "10000",
  max_event_exposure: "10000",
  max_total_exposure: "10000",
  max_open_orders: "disabled",
  max_orders_per_day: "disabled",
  max_daily_loss: "disabled"
});
rc.technical.max_orders_per_minute = 600; // borne maximale du schéma : mesurer le moteur, pas l'anti-boucle
await saveRiskConfig(apiDb, rc, "load", "config de charge (base de test isolée)");
await setMode(apiDb, "paper", "load");
await apiDb.query(`INSERT INTO accounts (id, mode) VALUES ('paper:default','paper') ON CONFLICT DO NOTHING`);
const CASH = 500;
await apiDb.query(`INSERT INTO paper_cash_movements (account_id, amount, reason, created_by) VALUES ('paper:default', $1, 'load', 'load')`, [String(CASH)]);
const { token } = await createPrincipal(apiDb, { name: "instinct-load", kind: "agent", scopes: ["read", "trade", "cancel"], withToken: true });
const H = { authorization: `Bearer ${token!}` };

const { app, base } = await startApi(1_000_000);
const results: unknown[] = [];
const mem0 = memory();

// --------------------------------------------------------------------------------------------- phase A : lectures
{
  const routes = ["/v1/status", "/v1/balance", "/v1/positions", "/v1/orders", "/v1/price?asset_id=1111", "/v1/book?asset_id=1111", "/v1/market/500", "/v1/risk", "/v1/ping"];
  const items = Array.from({ length: 3000 * SCALE }, (_, i) => routes[i % routes.length]!);
  const stop = poolSampler(apiDb);
  const { samples, wallMs } = await runPool(items, 50, (u) => http(base, "GET", u, H));
  results.push({ ...summarize("A. lectures API (50 en parallèle)", samples, wallMs), ...stop() });
  check(samples.every((s) => s.status === 200), `A : statuts non 200 : ${JSON.stringify(summarize("", samples, wallMs).statuts)}`);
}

// --------------------------------------------------------------------------------------------- phase B : réservations
const disc = await http(base, "GET", "/v1/market/500", H);
const ref = disc.json?.discovery_ref ?? "";
{
  const N = 300 * SCALE;
  const per = 0.45 * 10; // chaque ordre réserve 4.5 : au plus floor(500 / 4.5) = 111 acceptés
  const stop = poolSampler(apiDb);
  const { samples, wallMs } = await runPool(Array.from({ length: N }, (_, i) => i), 30, (i) =>
    http(base, "POST", "/v1/order", H, {
      client_order_id: `load-b-${i.toString().padStart(6, "0")}`,
      market_id: "500",
      asset_id: "1111",
      discovery_ref: ref,
      side: "buy",
      limit_price: "0.45",
      quantity: "10",
      strategy_id: "test_strategy",
      decision_id: `load-${i}`
    })
  );
  const accepted = samples.filter((s) => s.status === 201).length;
  const refusedOk = samples.filter((s) => s.status !== 201 && s.code === "fonds_insuffisants").length;
  const { rows } = await apiDb.query(`SELECT COALESCE(SUM(reserved_cash),0)::numeric AS s, COUNT(*)::int AS n FROM orders WHERE state = 'open'`);
  const reserved = Number(rows[0].s);
  results.push({ ...summarize("B. ordres distincts concurrents (30 en parallèle)", samples, wallMs), ...stop(), acceptes: accepted, refus_fonds: refusedOk, cash_reserve: reserved, cash: CASH });
  check(accepted === Math.floor(CASH / per), `B : ${accepted} acceptés (attendu ${Math.floor(CASH / per)})`);
  check(accepted + refusedOk === N, `B : réponses inattendues (${N - accepted - refusedOk})`);
  check(reserved <= CASH, `B : réservé ${reserved} > cash ${CASH}`);
  check(samples.every((s) => s.status < 500), "B : réponse 5xx");
}

// --------------------------------------------------------------------------------------------- phase C : idempotence
{
  const body = { client_order_id: "load-c-identique", market_id: "500", asset_id: "1111", discovery_ref: ref, side: "sell", limit_price: "0.60", quantity: "1", strategy_id: "test_strategy", decision_id: "load-c" };
  const { samples, wallMs } = await runPool(Array.from({ length: 100 }, (_, i) => i), 100, () => http(base, "POST", "/v1/order", H, body));
  const { rows } = await apiDb.query(`SELECT COUNT(*)::int AS n FROM orders WHERE client_order_id = 'load-c-identique'`);
  results.push({ ...summarize("C. 100 requêtes identiques simultanées", samples, wallMs), ordres_en_base: rows[0].n });
  check(rows[0].n <= 1, `C : ${rows[0].n} ordres pour un même client_order_id`);
  check(samples.every((s) => s.status < 500), "C : réponse 5xx");
}

// --------------------------------------------------------------------------------------------- phase D : Telegram
{
  const tg = new FakeTelegram();
  const principal = await ensureTelegramPrincipal(apiDb);
  const workerServices = buildServices({ db: workerDb, config: loadConfig(env(120)), logger, marketData: market, trading: null });
  const commands = new TelegramCommands({ db: workerDb, services: workerServices, principal, allowedUserIds: ["111"], allowedChatIds: ["111"] });
  const worker = new TelegramWorker({ db: workerDb, client: tg, commands, logger });
  const texts = ["/status", "/balance", "/price 500 yes", "/orders", "/positions", "/risk", "/book 500 no", "/fills"];
  const unique = 200 * SCALE;
  // 25 % de doublons (Telegram renvoie une update non acquittée) : chaque update_id doit être traitée une fois.
  const ids = [...Array.from({ length: unique }, (_, i) => 1000 + i), ...Array.from({ length: unique / 4 }, (_, i) => 1000 + i * 4)];
  const hook = (id: number) =>
    http(base, "POST", "/telegram/webhook", { "x-telegram-bot-api-secret-token": secret }, {
      update_id: id,
      message: { message_id: id, date: 0, chat: { id: 111, type: "private" }, from: { id: 111, is_bot: false, first_name: "x" }, text: texts[id % texts.length] }
    });
  const { samples, wallMs } = await runPool(ids, 20, hook);
  results.push(summarize("D1. webhook Telegram (20 en parallèle, 25 % de doublons)", samples, wallMs));
  check(samples.every((s) => s.status === 200), "D1 : webhook non 200");
  // Drainage au rythme du worker : lots de 20 updates ; on mesure la durée de chaque lot (cadence de production : 1 lot/s).
  const batch: number[] = [];
  const out: number[] = [];
  for (let guard = 0; guard < 1000; guard++) {
    let t = performance.now();
    const n = await worker.processUpdates(20);
    if (n > 0) batch.push(performance.now() - t);
    t = performance.now();
    const m = await worker.sendOutbox(20);
    if (m > 0) out.push(performance.now() - t);
    if (n === 0 && m === 0) break;
  }
  const { rows } = await apiDb.query(`SELECT status, COUNT(*)::int AS n FROM telegram_updates GROUP BY status ORDER BY status`);
  const done = rows.find((r) => r.status === "done")?.n ?? 0;
  const responses = tg.sent.filter((m) => m.chatId === "111").length;
  results.push({
    phase: "D2. traitement Telegram (worker, lots de 20)",
    updates_en_base: rows,
    reponses_envoyees: responses,
    messages_par_type: Object.entries(
      tg.sent.reduce<Record<string, number>>((acc, m) => ((acc[m.text.split("\n")[0]!.slice(0, 40)] = (acc[m.text.split("\n")[0]!.slice(0, 40)] ?? 0) + 1), acc), {})
    )
      .sort((a, b) => b[1] - a[1])
      .slice(0, 12),
    lot_updates_p50_ms: pct(batch, 50),
    lot_updates_max_ms: pct(batch, 100),
    lot_envoi_p50_ms: pct(out, 50),
    capacite_updates_par_s_cadence_prod: 20,
    capacite_envois_par_s_cadence_prod: 10
  });
  check(done === unique, `D : ${done} updates traitées (attendu ${unique})`);
  check(responses >= unique, `D : ${responses} réponses pour ${unique} updates`);
}

// --------------------------------------------------------------------------------------------- phase E : saturation du pool
{
  const items = Array.from({ length: 2000 * SCALE }, (_, i) => (i % 2 ? "/v1/orders" : "/v1/balance"));
  const stop = poolSampler(apiDb);
  const { samples, wallMs } = await runPool(items, 400, (u) => http(base, "GET", u, H));
  results.push({ ...summarize("E. saturation : 400 lectures simultanées, pool de 10", samples, wallMs), ...stop() });
  check(samples.every((s) => s.status === 200), "E : statut non 200 sous saturation");
}
const memAfter = memory();
await app.close();

// --------------------------------------------------------------------------------------------- phase F : limiteur de débit
{
  const { app: limited, base: b2 } = await startApi(120);
  const { samples, wallMs } = await runPool(Array.from({ length: 200 }, (_, i) => i), 20, () => http(b2, "GET", "/v1/status", H));
  const ok = samples.filter((s) => s.status === 200).length;
  const limitedN = samples.filter((s) => s.status === 429 && s.code === "rate_limited").length;
  results.push({ ...summarize("F. limiteur par défaut (120/min) : rafale de 200", samples, wallMs), acceptees: ok, refusees_429: limitedN });
  check(ok === 120 && limitedN === 80, `F : ${ok} acceptées / ${limitedN} refusées (attendu 120 / 80)`);
  await limited.close();
}

await workerDb.end();
await apiDb.end();
process.stdout.write(
  JSON.stringify(
    {
      conditions: {
        machine: `${process.arch}, Node ${process.version}`,
        latence_amont_simulee_ms: LATENCY_MS,
        echelle: SCALE,
        note: "API et worker dans un même processus Node (deux pools distincts 10 + 5) ; PostgreSQL local ; faux Polymarket et faux Telegram"
      },
      memoire: { avant: mem0, apres: memAfter },
      resultats: results,
      invariants: failures.length === 0 ? "tous respectés" : failures
    },
    null,
    2
  ) + "\n"
);
process.exitCode = failures.length === 0 ? 0 : 1;
