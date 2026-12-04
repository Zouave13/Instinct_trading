import { D } from "../domain/decimal.js";
import type { Logger } from "../observability/logger.js";
import type { Db } from "../persistence/db.js";
import type { MarketDataPort } from "../polymarket/port.js";
import { getActiveRiskConfig } from "../risk/config.js";
import type { Notifier } from "../services/notifier.js";

/**
 * Alerte de variation de prix : « 15 points » = variation ABSOLUE de 0.15 sur l'échelle 0-1 (midpoint),
 * mesurée entre le plus ancien échantillon de la fenêtre (référence) et le midpoint courant, avec cooldown par asset.
 */
export class PriceAlerts {
  constructor(private readonly deps: { db: Db; market: MarketDataPort; notifier: Notifier; logger: Logger }) {}

  async watchedAssets(): Promise<string[]> {
    const cfg = await getActiveRiskConfig(this.deps.db);
    const { rows } = await this.deps.db.query<{ asset_id: string }>(
      `SELECT DISTINCT asset_id FROM orders WHERE state IN ('validated','submitting','unknown','open','partially_filled')
       UNION SELECT DISTINCT asset_id FROM position_snapshots WHERE COALESCE(payload->>'status', '') <> 'REDEEMABLE'
       UNION SELECT asset_id FROM fills GROUP BY asset_id, account_id
             HAVING SUM(CASE WHEN side = 'buy' THEN quantity ELSE -quantity END) FILTER (WHERE settlement_status <> 'failed') > 0`
    );
    return [...new Set([...rows.map((r) => r.asset_id), ...cfg.config.price_alert.extra_asset_ids])].slice(0, 100);
  }

  async run(now = new Date()): Promise<{ sampled: number; alerts: number }> {
    const { db } = this.deps;
    const cfg = (await getActiveRiskConfig(db)).config.price_alert;
    const assets = await this.watchedAssets();
    if (assets.length === 0) return { sampled: 0, alerts: 0 };
    const mids = await this.deps.market.getMidpoints(assets);
    let sampled = 0;
    let alerts = 0;
    const threshold = new D(cfg.threshold);
    for (const asset of assets) {
      const mid = mids[asset];
      if (!mid || !/^\d+(\.\d+)?$/.test(mid)) continue;
      await db.query("INSERT INTO price_samples (asset_id, at, midpoint) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING", [asset, now, mid]);
      sampled++;
      const ref = await db.query<{ midpoint: string; at: Date }>(
        `SELECT midpoint, at FROM price_samples WHERE asset_id = $1 AND at >= $2::timestamptz - make_interval(secs => $3) AND midpoint IS NOT NULL ORDER BY at ASC LIMIT 1`,
        [asset, now, cfg.window_seconds]
      );
      const r = ref.rows[0];
      if (!r) continue;
      const change = new D(mid).minus(r.midpoint);
      if (change.abs().lt(threshold)) continue;
      const st = await db.query<{ last_alert_at: Date }>("SELECT last_alert_at FROM price_alert_state WHERE asset_id = $1", [asset]);
      const last = st.rows[0]?.last_alert_at;
      if (last && now.getTime() - last.getTime() < cfg.cooldown_seconds * 1000) continue;
      await db.query(
        `INSERT INTO price_alert_state (asset_id, last_alert_at, last_reference, last_price) VALUES ($1, $2, $3, $4)
         ON CONFLICT (asset_id) DO UPDATE SET last_alert_at = EXCLUDED.last_alert_at, last_reference = EXCLUDED.last_reference, last_price = EXCLUDED.last_price`,
        [asset, now, r.midpoint, mid]
      );
      const meta = await db.query<{ market_id: string; outcome_label: string | null }>("SELECT market_id, outcome_label FROM asset_meta WHERE asset_id = $1", [asset]);
      const data = {
        asset_id: asset,
        market_id: meta.rows[0]?.market_id ?? null,
        outcome_label: meta.rows[0]?.outcome_label ?? null,
        reference_price: new D(r.midpoint).toFixed(),
        reference_at: r.at.toISOString(),
        current_price: new D(mid).toFixed(),
        change: change.toFixed(),
        abs_change: change.abs().toFixed(),
        threshold: threshold.toFixed(),
        window_seconds: cfg.window_seconds,
        cooldown_seconds: cfg.cooldown_seconds,
        scale: "0-1 (midpoint)"
      };
      await this.deps.notifier.emit(db, "price.moved", data, `price:${asset}:${now.toISOString()}`);
      await this.deps.notifier.telegram(db, `Variation de prix ${change.gt(0) ? "+" : ""}${change.toFixed()} (seuil ${threshold.toFixed()}) sur ${data.outcome_label ?? "asset"} (marché ${data.market_id ?? "?"}) : ${data.reference_price} -> ${data.current_price} en ${cfg.window_seconds}s`, `tg:price:${asset}:${now.toISOString()}`);
      alerts++;
    }
    await db.query("DELETE FROM price_samples WHERE at < $1::timestamptz - make_interval(secs => $2)", [now, cfg.window_seconds * 2]);
    return { sampled, alerts };
  }
}
