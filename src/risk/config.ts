import { z } from "zod";
import type { Queryable } from "../persistence/db.js";
import { isDecimalString } from "../domain/decimal.js";

const decStr = z.string().refine(isDecimalString, "décimal positif attendu (ex. \"12.5\")");
const nullableDec = decStr.nullable();
const id = z.string().min(1).max(128).regex(/^[A-Za-z0-9_.:-]+$/);

/**
 * Configuration de risque versionnée. Chaque modification crée une nouvelle version (jamais d'édition).
 * Une limite à null signifie « désactivée » : choix explicite de l'administrateur.
 */
export const RiskConfigSchema = z
  .object({
    allowed_strategies: z.array(id).max(100),
    whitelist: z
      .object({
        market_ids: z.array(id).max(1000),
        event_ids: z.array(id).max(1000)
      })
      .strict(),
    correlated_groups: z
      .array(
        z
          .object({
            id,
            market_ids: z.array(id).max(1000).default([]),
            event_ids: z.array(id).max(1000).default([]),
            max_exposure: nullableDec.optional()
          })
          .strict()
      )
      .max(100),
    limits: z
      .object({
        max_order_notional: nullableDec,
        max_market_exposure: nullableDec,
        max_event_exposure: nullableDec,
        max_group_exposure: nullableDec,
        max_total_exposure: nullableDec,
        max_open_orders: z.number().int().min(0).max(1000).nullable(),
        max_daily_loss: nullableDec,
        min_cash_reserve: decStr,
        max_spread: nullableDec,
        min_depth_notional: nullableDec,
        max_book_age_seconds: z.number().int().min(1).max(3600),
        min_seconds_to_end: z.number().int().min(0).max(31_536_000),
        max_orders_per_minute: z.number().int().min(0).max(600).nullable(),
        max_orders_per_day: z.number().int().min(0).max(100_000).nullable()
      })
      .strict(),
    price_alert: z
      .object({
        threshold: decStr,
        window_seconds: z.number().int().min(60).max(7 * 86_400),
        cooldown_seconds: z.number().int().min(60).max(7 * 86_400),
        extra_asset_ids: z.array(z.string().regex(/^\d{1,90}$/)).max(200).default([])
      })
      .strict()
  })
  .strict();

export type RiskConfig = z.infer<typeof RiskConfigSchema>;

export type ActiveRiskConfig = { version: number; config: RiskConfig; created_at: string; created_by: string };

export async function getActiveRiskConfig(db: Queryable): Promise<ActiveRiskConfig> {
  const { rows } = await db.query<{ version: number; config: unknown; created_at: Date; created_by: string }>(
    "SELECT version, config, created_at, created_by FROM trading_config_versions ORDER BY version DESC LIMIT 1"
  );
  const r = rows[0];
  if (!r) throw new Error("Aucune configuration de risque (migrations non appliquées ?)");
  return { version: r.version, config: RiskConfigSchema.parse(r.config), created_at: r.created_at.toISOString(), created_by: r.created_by };
}

/** Crée une nouvelle version (réservé aux administrateurs, contrôlé par l'appelant). */
export async function saveRiskConfig(db: Queryable, config: RiskConfig, createdBy: string, comment: string | null): Promise<number> {
  const parsed = RiskConfigSchema.parse(config);
  const { rows } = await db.query<{ version: number }>(
    `INSERT INTO trading_config_versions (version, config, created_by, comment)
     SELECT COALESCE(MAX(version), 0) + 1, $1, $2, $3 FROM trading_config_versions
     RETURNING version`,
    [JSON.stringify(parsed), createdBy, comment]
  );
  return rows[0]!.version;
}
