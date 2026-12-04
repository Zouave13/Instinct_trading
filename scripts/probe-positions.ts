/**
 * Sonde de LECTURE publique des positions d'un wallet (aucune clé, aucun ordre) : exécute la chaîne réelle
 * Data API v2 -> classement par statut -> enrichissement Gamma -> vues, sur une base de TEST (réinitialisée).
 * Usage : TEST_DATABASE_URL=… npx tsx scripts/probe-positions.ts <adresse_wallet> [--from-file reponse.json]
 * --from-file : réponse brute de GET data-api.polymarket.com/v2/positions?user=… déjà capturée, passée par le
 * parseur officiel du SDK (PositionSchema) au lieu d'une nouvelle lecture (l'enrichissement Gamma reste réel).
 */
import { readFileSync } from "node:fs";
import { PositionSchema } from "@polymarket/bindings/data";
import { createLogger } from "../src/observability/logger.js";
import { createPool } from "../src/persistence/db.js";
import { runMigrations } from "../src/persistence/migrate.js";
import type { MarketDataPort } from "../src/polymarket/port.js";
import { normalizePosition, SdkMarketData } from "../src/polymarket/sdk-adapter.js";
import type { UpstreamPosition } from "../src/polymarket/types.js";
import { AccountService } from "../src/services/account-service.js";
import { PositionsReader } from "../src/services/positions-reader.js";
import { POSITION_VIEWS } from "../src/services/positions.js";

const wallet = process.argv[2];
if (!wallet || !/^0x[0-9a-fA-F]{40}$/.test(wallet)) throw new Error("adresse de wallet requise");
const url = process.env.TEST_DATABASE_URL;
if (!url || !/dtrader_test/.test(url)) throw new Error("TEST_DATABASE_URL (base de test) requis : cette sonde réinitialise le schéma");
const db = createPool(url, 2);
await db.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
await runMigrations(db, new URL("../migrations", import.meta.url).pathname);
const sdk = new SdkMarketData(createLogger("warn", "probe"));
let port: MarketDataPort = sdk;
const fi = process.argv.indexOf("--from-file");
if (fi > 0) {
  const raw = JSON.parse(readFileSync(process.argv[fi + 1]!, "utf8")) as { data: unknown[]; pagination?: { has_more?: boolean } };
  const positions = raw.data.map((r) => normalizePosition(PositionSchema.parse(r))).filter((p): p is UpstreamPosition => p !== null);
  const listing = { positions, complete: raw.pagination?.has_more === false && positions.length === raw.data.length, pages: 1 };
  port = new Proxy(sdk, { get: (t, k) => (k === "getPositions" ? async () => listing : Reflect.get(t, k)) });
}
const accounts = new AccountService(db, port, null, wallet, new PositionsReader({ db, market: port, logger: createLogger("warn", "probe") }));
const out: Record<string, unknown> = {};
for (const view of POSITION_VIEWS) {
  const r = (await accounts.positions("live", { view, limit: 100 })) as Record<string, unknown> & { positions: Record<string, unknown>[] };
  out[view] = {
    held_total: r.held_total, counts: r.counts, total_in_view: r.total_in_view, complete: r.complete, missing_market_id: r.missing_market_id, enrichment: r.enrichment,
    positions: r.positions.slice(0, view === "ouvertes" ? 10 : 3).map((p) => ({
      question: p.question, outcome: p.outcome_label, shares: p.shares, avg_price: p.avg_price, current_price: p.current_price, current_value: p.current_value,
      invested_usd: p.invested_usd, unrealized_pnl: p.unrealized_pnl, status: p.status, category: p.category, market_id: p.market_id, event_id: p.event_id
    }))
  };
}
process.stdout.write(JSON.stringify(out, null, 1) + "\n");
await db.end();
