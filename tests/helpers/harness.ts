import { Writable } from "node:stream";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../../src/api/app.js";
import type { AppConfig } from "../../src/config/config.js";
import { loadConfig } from "../../src/config/config.js";
import type { Logger } from "../../src/observability/logger.js";
import { createLogger } from "../../src/observability/logger.js";
import type { Db } from "../../src/persistence/db.js";
import { createPool } from "../../src/persistence/db.js";
import { runMigrations } from "../../src/persistence/migrate.js";
import { createPrincipal } from "../../src/security/principals.js";
import type { Principal, Scope } from "../../src/security/principals.js";
import type { Services } from "../../src/services/services.js";
import { buildServices } from "../../src/services/services.js";
import { FakeMarketData, FakeTrading } from "./fake-polymarket.js";

export const TEST_DB_URL = process.env.TEST_DATABASE_URL ?? "postgres://dtrader:dtrader_test@127.0.0.1:5432/dtrader_test";

export async function resetDb(db: Db): Promise<void> {
  await db.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
  await runMigrations(db, new URL("../../migrations", import.meta.url).pathname);
}

export type Harness = {
  db: Db;
  config: AppConfig;
  logger: Logger;
  logs: string[];
  market: FakeMarketData;
  trading: FakeTrading | null;
  services: Services;
  app: FastifyInstance;
  close(): Promise<void>;
};

/** Logger réel (même redaction) écrivant dans un tableau : pour vérifier l'absence de secrets dans les journaux. */
export function capturingLogger(): { logger: Logger; logs: string[] } {
  const logs: string[] = [];
  const stream = new Writable({
    write(chunk, _enc, cb) {
      logs.push(String(chunk));
      cb();
    }
  });
  return { logger: createLogger("debug", "test", stream), logs };
}

export async function makeHarness(opts: { env?: Record<string, string>; withTrading?: boolean } = {}): Promise<Harness> {
  const env = {
    NODE_ENV: "test",
    DATABASE_URL: TEST_DB_URL,
    LOG_LEVEL: "debug",
    REPORT_TIMEZONE: "Europe/Oslo",
    ...(opts.env ?? {})
  } as NodeJS.ProcessEnv;
  const config = loadConfig(env);
  const db = createPool(TEST_DB_URL, 10);
  await resetDb(db);
  const { logger, logs } = capturingLogger();
  const market = new FakeMarketData();
  const trading = opts.withTrading ? new FakeTrading() : null;
  const services = buildServices({ db, config, logger, marketData: market, trading, component: "test" });
  const app = await buildApp({ db, config, logger, services });
  await app.ready();
  return {
    db,
    config,
    logger,
    logs,
    market,
    trading,
    services,
    app,
    async close() {
      await app.close();
      await db.end();
    }
  };
}

export async function makePrincipal(h: Harness, name: string, kind: Principal["kind"], scopes: Scope[]) {
  const { principal, token } = await createPrincipal(h.db, { name, kind, scopes, withToken: true });
  return { principal, token: token! };
}
