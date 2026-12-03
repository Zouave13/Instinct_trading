import type { AppConfig } from "./config/config.js";
import { loadConfig } from "./config/config.js";
import type { Logger } from "./observability/logger.js";
import { createLogger } from "./observability/logger.js";
import type { Db } from "./persistence/db.js";
import { createPool } from "./persistence/db.js";
import type { MarketDataPort, TradingPort } from "./polymarket/port.js";
import { SdkMarketData, SdkTrading } from "./polymarket/sdk-adapter.js";
import { registerSecret } from "./security/redact.js";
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
    } catch (err) {
      // Démarrage en lecture seule plutôt qu'en échec : le live restera bloqué (prérequis non satisfaits).
      logger.error({ err }, "client Polymarket authentifié indisponible : live désactivé");
      trading = null;
    }
  } else {
    logger.info("aucun signer Polymarket configuré : lecture publique uniquement");
  }
  const services = buildServices({ db, config, logger, marketData, trading });
  return { config, logger, db, services, marketData, trading };
}
