import type { AppConfig } from "./config/config.js";
import { loadConfig } from "./config/config.js";
import type { Logger } from "./observability/logger.js";
import { createLogger } from "./observability/logger.js";
import type { Db } from "./persistence/db.js";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createPool } from "./persistence/db.js";
import { pendingMigrations } from "./persistence/migrate.js";
import type { MarketDataPort, TradingPort } from "./polymarket/port.js";
import { SdkMarketData, SdkTrading } from "./polymarket/sdk-adapter.js";
import { registerSecret } from "./security/redact.js";
import { setHealth } from "./workers/health.js";
import type { Services } from "./services/services.js";
import { buildServices } from "./services/services.js";

export type Runtime = { config: AppConfig; logger: Logger; db: Db; services: Services; marketData: MarketDataPort; trading: TradingPort | null };

/** Initialisation commune API / worker. La clé du signer n'est lue que si wallet ET fichier sont configurés. */
export async function bootstrap(component: string): Promise<Runtime> {
  const config = loadConfig();
  registerSecret(config.secrets.telegramBotToken);
  registerSecret(config.secrets.telegramWebhookSecret);
  registerSecret(config.secrets.callbackSecret);
  const logger = createLogger(config.LOG_LEVEL, component);
  const db = createPool(config.DATABASE_URL, component === "api" ? 10 : 5);
  // Migrations contrôlées : jamais appliquées implicitement ; démarrage refusé si le schéma n'est pas à jour.
  const migrationsDir = process.env.MIGRATIONS_DIR ?? path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../migrations");
  const pending = await pendingMigrations(db, migrationsDir);
  if (pending.length > 0) {
    logger.fatal({ pending }, "schéma de base non à jour : exécuter la migration contrôlée (voir docs/deploiement.md)");
    await db.end();
    throw new Error("Migrations en attente");
  }
  const marketData = new SdkMarketData(logger);
  let trading: TradingPort | null = null;
  if (config.POLYMARKET_WALLET_ADDRESS && config.POLYMARKET_SIGNER_KEY_FILE) {
    try {
      trading = await SdkTrading.create({
        keyFile: config.POLYMARKET_SIGNER_KEY_FILE,
        walletAddress: config.POLYMARKET_WALLET_ADDRESS,
        signerKind: config.POLYMARKET_SIGNER_KIND,
        ...(config.POLYMARKET_BUILDER_CODE ? { builderCode: config.POLYMARKET_BUILDER_CODE } : {}),
        logger
      });
      await setHealth(db, "polymarket_signer", "ok", { wallet_type: trading.walletType, signer_kind: trading.signerKind });
    } catch (err) {
      // Démarrage en lecture seule plutôt qu'en échec : le live restera bloqué (prérequis non satisfaits).
      logger.error({ err }, "client Polymarket authentifié indisponible : live désactivé");
      trading = null;
      await setHealth(db, "polymarket_signer", "error", { reason: err instanceof Error ? err.message.slice(0, 200) : "erreur" });
    }
  } else {
    logger.info("aucun signer Polymarket configuré : lecture publique uniquement");
    await setHealth(db, "polymarket_signer", "disabled", { reason: "wallet ou fichier de clé non configuré" });
  }
  const services = buildServices({ db, config, logger, marketData, trading, component });
  return { config, logger, db, services, marketData, trading };
}
