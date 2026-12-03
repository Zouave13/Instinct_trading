/**
 * Vérifie docs/openapi.yaml :
 *  1. validité OpenAPI (swagger-parser, références résolues) ;
 *  2. cohérence avec les routes réellement déclarées par l'application (aucune route non documentée,
 *     aucune opération documentée inexistante) ;
 *  3. operationId présents et uniques ; réponses d'erreur et sécurité Bearer sur /v1.
 * Aucun accès réseau ni base de données (pool non connecté).
 */
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import SwaggerParser from "@apidevtools/swagger-parser";
import { parse } from "yaml";
import { readFileSync } from "node:fs";
import { buildApp } from "../src/api/app.js";
import { loadConfig } from "../src/config/config.js";
import { createLogger } from "../src/observability/logger.js";
import { createPool } from "../src/persistence/db.js";
import { SdkMarketData } from "../src/polymarket/sdk-adapter.js";
import { buildServices } from "../src/services/services.js";

const SPEC = "docs/openapi.yaml";
const errors: string[] = [];

// 1. Validité
const raw = parse(readFileSync(SPEC, "utf8")) as { paths: Record<string, Record<string, { operationId?: string; security?: unknown[]; responses?: Record<string, unknown> }>>; security?: unknown[] };
await SwaggerParser.validate(structuredClone(raw) as never);

// 2. Routes réelles (mode webhook pour inclure la route Telegram ; fichiers secrets temporaires factices).
const dir = mkdtempSync(path.join(tmpdir(), "dtr-oas-"));
const sec = (n: string, v: string) => {
  const p = path.join(dir, n);
  writeFileSync(p, v, { mode: 0o600 });
  return p;
};
const config = loadConfig({
  NODE_ENV: "test",
  DATABASE_URL: "postgres://unused:unused@127.0.0.1:1/unused",
  TELEGRAM_MODE: "webhook",
  TELEGRAM_BOT_TOKEN_FILE: sec("bot", "1:" + "x".repeat(35)),
  TELEGRAM_WEBHOOK_SECRET_FILE: sec("wh", "w".repeat(40)),
  TELEGRAM_ALLOWED_USER_IDS: "1",
  TELEGRAM_ALLOWED_CHAT_IDS: "1"
} as NodeJS.ProcessEnv);
const logger = createLogger("fatal", "openapi-check");
const db = createPool(config.DATABASE_URL, 1);
const services = buildServices({ db, config, logger, marketData: new SdkMarketData(logger), trading: null });
const routes = new Set<string>();
const app = await buildApp({ db, config, logger, services, onRoute: (m, u) => { if (m !== "HEAD" && m !== "OPTIONS") routes.add(`${m.toLowerCase()} ${u.replace(/:([A-Za-z_]+)/g, "{$1}")}`); } });
await app.ready();
await app.close();
await db.end();

const documented = new Set<string>();
const opIds = new Map<string, string>();
for (const [p, ops] of Object.entries(raw.paths)) {
  for (const [m, op] of Object.entries(ops)) {
    if (!["get", "post", "put", "delete", "patch"].includes(m)) continue;
    const key = `${m} ${p}`;
    documented.add(key);
    if (!op.operationId) errors.push(`${key} : operationId manquant`);
    else if (opIds.has(op.operationId)) errors.push(`operationId dupliqué : ${op.operationId}`);
    else opIds.set(op.operationId, key);
    if (p.startsWith("/v1/")) {
      const sec = op.security ?? raw.security;
      if (!Array.isArray(sec) || sec.length === 0) errors.push(`${key} : sécurité Bearer absente`);
      if (!op.responses?.["401"]) errors.push(`${key} : réponse 401 non documentée`);
    }
  }
}
for (const r of routes) if (!documented.has(r)) errors.push(`route non documentée : ${r}`);
for (const d of documented) if (!routes.has(d)) errors.push(`opération documentée inexistante : ${d}`);

if (process.argv.includes("--list")) console.log([...routes].sort().join("\n"));
if (errors.length > 0) {
  console.error(`OpenAPI incohérent (${errors.length}) :\n${errors.map((e) => `  - ${e}`).join("\n")}`);
  process.exit(1);
}
console.log(`OpenAPI valide et cohérent : ${documented.size} opérations, ${routes.size} routes.`);
