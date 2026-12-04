import { setMode } from "../../src/persistence/system-state.js";
import type { RiskConfig } from "../../src/risk/config.js";
import { getActiveRiskConfig, saveRiskConfig } from "../../src/risk/config.js";
import type { Harness } from "./harness.js";
import { makePrincipal } from "./harness.js";
import { fixtureBook, fixtureMarket } from "./fake-polymarket.js";

export const auth = (t: string) => ({ authorization: `Bearer ${t}` });

/** Configuration de risque de test : whitelist et stratégie explicites (aucune stratégie inventée). */
export async function permissiveConfig(h: Harness, patch: (c: RiskConfig) => void = () => undefined): Promise<void> {
  const base = (await getActiveRiskConfig(h.db)).config;
  const c: RiskConfig = structuredClone(base);
  c.strategies = { mode: "registry", allowed: ["test_strategy"] };
  c.markets = { mode: "whitelist", market_ids: ["500"], event_ids: [] };
  c.limits.max_order_notional = "50";
  c.limits.max_market_exposure = "100";
  c.limits.max_event_exposure = "100";
  c.limits.max_total_exposure = "200";
  c.limits.max_open_orders = 50;
  c.technical.max_orders_per_minute = 100;
  c.limits.max_orders_per_day = 1000;
  c.limits.max_daily_loss = "disabled";
  patch(c);
  await saveRiskConfig(h.db, c, "test", "config de test");
}

/** Marché + carnet fixture, mode paper, cash fictif, principal Instinct. */
export async function paperSetup(h: Harness, opts: { cash?: string; mode?: "paper" | "live" } = {}) {
  h.market.addMarket(fixtureMarket());
  h.market.books.set("1111", fixtureBook("1111", [["0.48", "100"], ["0.47", "200"]], [["0.52", "50"], ["0.53", "100"]]));
  h.market.books.set("2222", fixtureBook("2222", [["0.47", "100"]], [["0.51", "100"]]));
  await permissiveConfig(h);
  await setMode(h.db, opts.mode ?? "paper", "test");
  if ((opts.mode ?? "paper") === "paper") {
    await h.db.query(`INSERT INTO accounts (id, mode) VALUES ('paper:default','paper') ON CONFLICT DO NOTHING`);
    await h.db.query(`INSERT INTO paper_cash_movements (account_id, amount, reason, created_by) VALUES ('paper:default', $1, 'test', 'test')`, [opts.cash ?? "100"]);
  }
  const instinct = await makePrincipal(h, "instinct", "agent", ["read", "trade", "cancel"]);
  return instinct;
}

export async function discover(h: Harness, token: string, marketId = "500"): Promise<string> {
  const res = await h.app.inject({ method: "GET", url: `/v1/market/${marketId}`, headers: auth(token) });
  if (res.statusCode !== 200) throw new Error(`découverte impossible: ${res.body}`);
  return res.json().discovery_ref as string;
}

export function orderBody(ref: string, over: Record<string, unknown> = {}) {
  return {
    client_order_id: "cid-" + Math.random().toString(36).slice(2, 12),
    market_id: "500",
    asset_id: "1111",
    discovery_ref: ref,
    side: "buy",
    limit_price: "0.45",
    quantity: "10",
    strategy_id: "test_strategy",
    decision_id: "dec-1",
    ...over
  };
}

/**
 * Compte réel simulé : instantané initial des positions (comme le worker à son démarrage, puis toutes les 5 min).
 * Sans lui, un achat live est refusé dès qu'une limite d'exposition est active (positions invérifiables).
 */
export async function liveSnapshot(h: Harness): Promise<void> {
  await expirePositionsReads(h); // instantané sur une lecture neuve des fausses positions (pas sur le cache partagé)
  const { Reconciler } = await import("../../src/workers/reconciler.js");
  await new Reconciler({ db: h.db, trading: h.trading!, market: h.market, notifier: h.services.notifier, logger: h.logger, unknownAlertAfterSeconds: 60 }).snapshot();
}

/** Oublie les lectures de positions partagées (cache court) : la prochaine lecture interroge le faux Data API. */
export async function expirePositionsReads(h: Harness): Promise<void> {
  await h.db.query("DELETE FROM positions_read_state");
}
