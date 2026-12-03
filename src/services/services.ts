import type { AppConfig } from "../config/config.js";
import type { Logger } from "../observability/logger.js";
import type { Db } from "../persistence/db.js";
import { getSystemState } from "../persistence/system-state.js";
import type { MarketDataPort, TradingPort } from "../polymarket/port.js";
import { getActiveRiskConfig } from "../risk/config.js";
import { AccountService } from "./account-service.js";
import { AdminService } from "./admin-service.js";
import { LiveGateService } from "./live-gate.js";
import { MarketService } from "./market-service.js";
import { Notifier } from "./notifier.js";
import { OrderService } from "./order-service.js";

export const SERVICE_VERSION = "0.1.0";

/**
 * Services métier partagés : les routes HTTP (Instinct) et le bot Telegram appellent EXACTEMENT
 * les mêmes méthodes (même moteur de risque, même idempotence, même journal).
 */
export type Services = {
  config: AppConfig;
  notifier: Notifier;
  liveGate: LiveGateService;
  markets: MarketService;
  accounts: AccountService;
  orders: OrderService;
  admin: AdminService;
  marketData: MarketDataPort;
  trading: TradingPort | null;
  status(): Promise<Record<string, unknown>>;
};

export function buildServices(deps: { db: Db; config: AppConfig; logger: Logger; marketData: MarketDataPort; trading: TradingPort | null }): Services {
  const { db, config, logger, marketData, trading } = deps;
  const notifier = new Notifier({ callbacksEnabled: Boolean(config.CALLBACK_URL), alertChatId: config.TELEGRAM_ALERT_CHAT_ID ?? config.TELEGRAM_ALLOWED_CHAT_IDS[0] ?? null });
  const liveGate = new LiveGateService(config, marketData, trading);
  const timezone = config.REPORT_TIMEZONE ?? "UTC";
  const orders = new OrderService({ db, logger, market: marketData, trading, notifier, liveGate, timezone });
  return {
    config,
    notifier,
    liveGate,
    markets: new MarketService(db, marketData, config.DISCOVERY_TTL_SECONDS),
    accounts: new AccountService(db, marketData, trading, config.POLYMARKET_WALLET_ADDRESS ?? null),
    orders,
    admin: new AdminService({ db, notifier, liveGate, trading }),
    marketData,
    trading,
    async status() {
      const sys = await getSystemState(db);
      const cfg = await getActiveRiskConfig(db);
      const { rows } = await db.query<{ component: string; status: string; details: unknown; updated_at: Date }>(
        "SELECT component, status, details, updated_at FROM component_health ORDER BY component"
      );
      const unknownOrders = await db.query<{ n: string }>("SELECT COUNT(*) AS n FROM orders WHERE state = 'unknown'");
      const gate = await liveGate.evaluate();
      const lim = cfg.config;
      const limitsReady = lim.allowed_strategies.length > 0 && lim.whitelist.market_ids.length + lim.whitelist.event_ids.length > 0;
      // Soumission réelle possible seulement si TOUT est réuni ; chaque raison manquante est listée.
      const liveBlockers = [
        ...(sys.mode !== "live" ? [`mode global = ${sys.mode}`] : []),
        ...(sys.paused ? ["trading en pause"] : []),
        ...(limitsReady ? [] : ["stratégies autorisées ou whitelist vides"]),
        ...gate.blocking_reasons
      ];
      return {
        service: "dtrader",
        version: SERVICE_VERSION,
        mode: sys.mode,
        paused: sys.paused,
        paused_reason: sys.pausedReason,
        mode_updated_at: sys.updatedAt,
        risk_config_version: cfg.version,
        trading_configured: trading !== null,
        signer_kind: trading?.signerKind ?? null,
        polymarket: {
          wallet_address: trading?.walletAddress ?? config.POLYMARKET_WALLET_ADDRESS ?? null,
          signer_address: trading?.signerAddress ?? null,
          wallet_type: trading?.walletType ?? null,
          signer_configured: trading !== null,
          session_key_expires_at: config.POLYMARKET_SESSION_KEY_EXPIRES_AT ?? null
        },
        limits: {
          allowed_strategies: lim.allowed_strategies.length,
          whitelisted_markets: lim.whitelist.market_ids.length,
          whitelisted_events: lim.whitelist.event_ids.length,
          orders_possible: limitsReady
        },
        live_submission: {
          enabled: liveBlockers.length === 0,
          buy_allowed: liveBlockers.length === 0 && gate.buy_allowed,
          sell_allowed: liveBlockers.length === 0 && gate.sell_allowed,
          blocking_reasons: liveBlockers,
          warnings: gate.warnings
        },
        unknown_orders: Number(unknownOrders.rows[0]!.n),
        telegram_mode: config.TELEGRAM_MODE,
        callbacks_enabled: Boolean(config.CALLBACK_URL),
        report_timezone: config.REPORT_TIMEZONE ?? null,
        components: rows.map((r) => ({ component: r.component, status: r.status, details: r.details, updated_at: r.updated_at.toISOString() })),
        as_of: new Date().toISOString()
      };
    }
  };
}
