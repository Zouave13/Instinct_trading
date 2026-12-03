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
    accounts: new AccountService(db, marketData, trading),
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
