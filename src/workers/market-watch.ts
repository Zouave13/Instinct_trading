import type { Logger } from "../observability/logger.js";
import type { Db } from "../persistence/db.js";
import type { MarketDataPort } from "../polymarket/port.js";
import type { Notifier } from "../services/notifier.js";

const DISPUTED = new Set(["disputed", "challenged", "proposed_disputed"]);

/** Surveillance des marchés détenus / avec ordres : résolution et litiges oracle (UMA). */
export class MarketWatch {
  constructor(private readonly deps: { db: Db; market: MarketDataPort; notifier: Notifier; logger: Logger }) {}

  async run(): Promise<{ checked: number; events: number }> {
    const { db, market, notifier } = this.deps;
    const { rows } = await db.query<{ market_id: string }>(
      `SELECT DISTINCT market_id FROM orders WHERE state IN ('validated','submitting','unknown','open','partially_filled')
       UNION SELECT DISTINCT m.market_id FROM position_snapshots s JOIN asset_meta m ON m.asset_id = s.asset_id
                WHERE COALESCE(s.payload->>'status', '') <> 'REDEEMABLE'
       UNION SELECT DISTINCT market_id FROM fills WHERE market_id IS NOT NULL AND matched_at > now() - interval '60 days'`
    );
    let events = 0;
    for (const { market_id } of rows.slice(0, 200)) {
      try {
        const m = await market.getMarket(market_id);
        if (!m) continue;
        const res = m.condition_id ? await market.getResolution(m.condition_id).catch(() => null) : null;
        const uma = (m.resolution.uma_resolution_status ?? "").toLowerCase();
        const v2 = (m.resolution.v2_resolution_status ?? res?.status ?? "").toLowerCase();
        const disputed = DISPUTED.has(uma) || res?.was_disputed === true;
        const resolved = m.status.closed === true && (uma === "resolved" || v2 === "resolved");
        const state = { closed: m.status.closed, uma, v2, disputed, resolved };
        await db.query(
          `INSERT INTO market_watch (market_id, condition_id, last_state, updated_at) VALUES ($1, $2, $3, now())
           ON CONFLICT (market_id) DO UPDATE SET last_state = EXCLUDED.last_state, updated_at = now()`,
          [market_id, m.condition_id, JSON.stringify(state)]
        );
        const base = { market_id, condition_id: m.condition_id, question: m.question, url: m.url, mechanism: m.resolution.mechanism };
        if (disputed) {
          const id = await notifier.emit(db, "oracle.dispute_detected", { ...base, uma_resolution_status: uma || null, was_disputed: res?.was_disputed ?? null }, `dispute:${market_id}`);
          if (id) {
            events++;
            await notifier.telegram(db, `LITIGE oracle détecté sur le marché ${market_id} (statut ${uma || "n/d"}).`, `tg:dispute:${market_id}`, { priority: "alerte" });
          }
        }
        if (resolved) {
          const id = await notifier.emit(db, "market.resolved", { ...base, uma_resolution_status: uma || null, v2_resolution_status: v2 || null, payouts: res?.payouts ?? null }, `resolved:${market_id}`);
          if (id) {
            events++;
            await notifier.telegram(db, `Marché ${market_id} résolu. Les positions gagnantes peuvent nécessiter un « redeem » manuel (DTrader n'en effectue aucun).`, `tg:resolved:${market_id}`);
          }
        }
      } catch (err) {
        this.deps.logger.warn({ err, market_id }, "surveillance de marché en échec");
      }
    }
    return { checked: rows.length, events };
  }
}
