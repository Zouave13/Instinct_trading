/**
 * Sonde de LECTURE publique (aucune authentification, aucun ordre, aucune clé) :
 * vérifie que l'adaptateur SDK lit réellement Gamma / CLOB / geoblock depuis la machine courante.
 * Usage : npx tsx scripts/probe-public-reads.ts [requête]
 */
import { createLogger } from "../src/observability/logger.js";
import { SdkMarketData } from "../src/polymarket/sdk-adapter.js";

const logger = createLogger("warn", "probe");
const md = new SdkMarketData(logger);
const q = process.argv[2] ?? "bitcoin";
const out: Record<string, unknown> = { at: new Date().toISOString() };
async function step(name: string, fn: () => Promise<unknown>) {
  const t0 = Date.now();
  try {
    const result = await fn();
    out[name] = { ok: true, ms: Date.now() - t0, result };
  } catch (err) {
    out[name] = { ok: false, ms: Date.now() - t0, error: err instanceof Error ? `${err.name}: ${err.message}`.slice(0, 200) : String(err), cause: err instanceof Error && err.cause instanceof Error ? `${err.cause.name}: ${err.cause.message}`.slice(0, 200) : undefined };
  }
}
let firstAsset: string | null = null;
let firstMarket: string | null = null;
await step("search", async () => {
  const r = await md.searchMarkets(q, { limit: 3, includeClosed: false });
  const m = r.find((x) => x.outcomes[0]?.asset_id);
  firstAsset = m?.outcomes[0]?.asset_id ?? null;
  firstMarket = m?.market_id ?? null;
  return r.map((x) => ({ market_id: x.market_id, event_id: x.event_id, resolved_by: x.resolution.resolved_by, version: x.protocol_version, outcome0: x.outcomes[0], tick: x.trading.tick_size, accepting: x.status.accepting_orders }));
});
if (firstMarket) await step("market", async () => ((m) => m && { id: m.market_id, condition_id: m.condition_id, event_id: m.event_id, mechanism: m.resolution.mechanism })(await md.getMarket(firstMarket!)));
if (firstAsset) {
  await step("book", async () => ((b) => b && { bids: b.bids.slice(0, 2), asks: b.asks.slice(0, 2), tick: b.tick_size, ts: b.upstream_timestamp_ms })(await md.getOrderBook(firstAsset!)));
  await step("midpoints", () => md.getMidpoints([firstAsset!]));
}
await step("geoblock", async () => ((g) => ({ blocked: g.blocked, country: g.country, region: g.region, error: g.error }))(await md.checkGeoblock()));
console.log(JSON.stringify(out, null, 2));
