import { z } from "zod";
import type { Queryable } from "../persistence/db.js";
import { isDecimalString } from "../domain/decimal.js";

const decStr = z.string().refine(isDecimalString, "décimal positif attendu (ex. \"12.5\")");
const id = z.string().min(1).max(128).regex(/^[A-Za-z0-9_.:-]+$/);

/**
 * Politique de risque versionnée (schéma v2). Chaque modification crée une nouvelle version, jamais d'édition.
 * Représentation EXPLICITE :
 *  - une limite métier vaut une valeur ou la chaîne "disabled" (désactivée par choix) ; un champ absent est une
 *    configuration INVALIDE (refusée), jamais une limite désactivée ; aucun grand nombre ne sert de faux « illimité » ;
 *  - markets : "all_eligible" (tous les marchés éligibles) ou "whitelist" (liste) ; une whitelist vide signifie
 *    toujours « aucun marché » ;
 *  - strategies : "dynamic" (tout strategy_id au format valide, registre borné) ou "registry" (liste fixe) ;
 *  - technical : protections techniques non financières (fraîcheur des données, anti-boucle), toujours actives.
 * Les contrôles d'exécution (cash réel, frais, inventaire, réservations, LIMIT, tick, taille minimale, provenance,
 * marché ouvert, éligibilité) ne sont PAS configurables ici : ils s'appliquent quelle que soit la politique.
 */
export const DISABLED = "disabled" as const;
const decLimit = z.union([z.literal(DISABLED), decStr]);
const intLimit = (max: number) => z.union([z.literal(DISABLED), z.number().int().min(0).max(max)]);

export const RiskConfigSchema = z
  .object({
    schema_version: z.literal(2),
    markets: z.discriminatedUnion("mode", [
      z.object({ mode: z.literal("all_eligible") }).strict(),
      z.object({ mode: z.literal("whitelist"), market_ids: z.array(id).max(1000), event_ids: z.array(id).max(1000) }).strict()
    ]),
    strategies: z.discriminatedUnion("mode", [
      z.object({ mode: z.literal("dynamic"), max_registered: z.number().int().min(1).max(10_000) }).strict(),
      z.object({ mode: z.literal("registry"), allowed: z.array(id).max(100) }).strict()
    ]),
    correlated_groups: z
      .array(
        z
          .object({
            id,
            market_ids: z.array(id).max(1000).default([]),
            event_ids: z.array(id).max(1000).default([]),
            max_exposure: decLimit.optional()
          })
          .strict()
      )
      .max(100),
    /** Limites MÉTIER (choix de l'utilisateur). */
    limits: z
      .object({
        max_order_notional: decLimit,
        max_market_exposure: decLimit,
        max_event_exposure: decLimit,
        max_group_exposure: decLimit,
        max_total_exposure: decLimit,
        max_open_orders: intLimit(1000),
        max_orders_per_day: intLimit(100_000),
        max_daily_loss: decLimit,
        /** "0" = aucune réserve choisie par l'utilisateur ; frais et engagements existants restent toujours déduits. */
        min_cash_reserve: decStr,
        max_spread: decLimit,
        min_depth_notional: decLimit,
        min_seconds_to_end: intLimit(31_536_000)
      })
      .strict(),
    /** Protections TECHNIQUES, non financières : toujours actives (jamais "disabled"). */
    technical: z
      .object({
        /** Âge maximal du carnet utilisé pour décider (données fraîches). */
        max_book_age_seconds: z.number().int().min(1).max(3600),
        /** Anti-boucle : ordres validés par minute (les annulations ne comptent pas). */
        max_orders_per_minute: z.number().int().min(1).max(600)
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
export type DecLimit = z.infer<typeof decLimit>;

/** Schéma v1 (versions enregistrées avant 2026-12-04) : null signifiait déjà « désactivé ». Lecture seule. */
const nullableDec = decStr.nullable();
const RiskConfigV1Schema = z
  .object({
    allowed_strategies: z.array(id).max(100),
    whitelist: z.object({ market_ids: z.array(id).max(1000), event_ids: z.array(id).max(1000) }).strict(),
    correlated_groups: z
      .array(z.object({ id, market_ids: z.array(id).max(1000).default([]), event_ids: z.array(id).max(1000).default([]), max_exposure: nullableDec.optional() }).strict())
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
    price_alert: RiskConfigSchema.shape.price_alert
  })
  .strict();

const orDisabled = <T>(v: T | null): T | typeof DISABLED => (v === null ? DISABLED : v);

/** Conversion fidèle v1 -> v2 (null -> "disabled", whitelist -> markets.whitelist, liste -> strategies.registry). */
export function upgradeV1(c: z.infer<typeof RiskConfigV1Schema>): RiskConfig {
  const l = c.limits;
  return {
    schema_version: 2,
    markets: { mode: "whitelist", market_ids: c.whitelist.market_ids, event_ids: c.whitelist.event_ids },
    strategies: { mode: "registry", allowed: c.allowed_strategies },
    correlated_groups: c.correlated_groups.map((g) => {
      const { max_exposure, ...rest } = g;
      return max_exposure === undefined ? rest : { ...rest, max_exposure: orDisabled(max_exposure) };
    }),
    limits: {
      max_order_notional: orDisabled(l.max_order_notional),
      max_market_exposure: orDisabled(l.max_market_exposure),
      max_event_exposure: orDisabled(l.max_event_exposure),
      max_group_exposure: orDisabled(l.max_group_exposure),
      max_total_exposure: orDisabled(l.max_total_exposure),
      max_open_orders: orDisabled(l.max_open_orders),
      max_orders_per_day: orDisabled(l.max_orders_per_day),
      max_daily_loss: orDisabled(l.max_daily_loss),
      min_cash_reserve: l.min_cash_reserve,
      max_spread: orDisabled(l.max_spread),
      min_depth_notional: orDisabled(l.min_depth_notional),
      min_seconds_to_end: l.min_seconds_to_end
    },
    // v1 : 0 ou null désactivait l'anti-boucle ; v2 le rend obligatoire (borne haute du schéma, documentée).
    technical: { max_book_age_seconds: l.max_book_age_seconds, max_orders_per_minute: l.max_orders_per_minute || 600 },
    price_alert: c.price_alert
  };
}

export function parseStoredRiskConfig(raw: unknown): { config: RiskConfig; stored_schema_version: 1 | 2 } {
  if (raw && typeof raw === "object" && (raw as { schema_version?: unknown }).schema_version === 2) {
    return { config: RiskConfigSchema.parse(raw), stored_schema_version: 2 };
  }
  return { config: upgradeV1(RiskConfigV1Schema.parse(raw)), stored_schema_version: 1 };
}

export type ActiveRiskConfig = { version: number; config: RiskConfig; stored_schema_version: 1 | 2; created_at: string; created_by: string; comment: string | null };

export async function getActiveRiskConfig(db: Queryable): Promise<ActiveRiskConfig> {
  const { rows } = await db.query<{ version: number; config: unknown; created_at: Date; created_by: string; comment: string | null }>(
    "SELECT version, config, created_at, created_by, comment FROM trading_config_versions ORDER BY version DESC LIMIT 1"
  );
  const r = rows[0];
  if (!r) throw new Error("Aucune configuration de risque (migrations non appliquées ?)");
  const p = parseStoredRiskConfig(r.config);
  return { version: r.version, config: p.config, stored_schema_version: p.stored_schema_version, created_at: r.created_at.toISOString(), created_by: r.created_by, comment: r.comment };
}

/** Crée une nouvelle version (réservé aux administrateurs, contrôlé par l'appelant). Toujours enregistrée en v2. */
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

/**
 * Politique « autonome » demandée par l'utilisateur (2026-12-04) : tous marchés éligibles, stratégies dynamiques,
 * aucune limite métier personnalisée, aucune réserve, aucun stop-loss automatique. Les protections techniques et
 * l'alerte de prix de la version de base sont conservées telles quelles.
 */
export const AUTONOMOUS_ANTI_LOOP_ORDERS_PER_MINUTE = 30;
export const AUTONOMOUS_STRATEGY_REGISTRY_MAX = 500;
export function autonomousPolicy(base: RiskConfig): RiskConfig {
  return {
    schema_version: 2,
    markets: { mode: "all_eligible" },
    strategies: { mode: "dynamic", max_registered: AUTONOMOUS_STRATEGY_REGISTRY_MAX },
    correlated_groups: [],
    limits: {
      max_order_notional: DISABLED,
      max_market_exposure: DISABLED,
      max_event_exposure: DISABLED,
      max_group_exposure: DISABLED,
      max_total_exposure: DISABLED,
      max_open_orders: DISABLED,
      max_orders_per_day: DISABLED,
      max_daily_loss: DISABLED,
      min_cash_reserve: "0",
      max_spread: DISABLED,
      min_depth_notional: DISABLED,
      min_seconds_to_end: DISABLED
    },
    technical: { max_book_age_seconds: base.technical.max_book_age_seconds, max_orders_per_minute: AUTONOMOUS_ANTI_LOOP_ORDERS_PER_MINUTE },
    price_alert: base.price_alert
  };
}

const BUSINESS_LIMITS = [
  "max_order_notional",
  "max_market_exposure",
  "max_event_exposure",
  "max_group_exposure",
  "max_total_exposure",
  "max_open_orders",
  "max_orders_per_day",
  "max_daily_loss",
  "max_spread",
  "min_depth_notional",
  "min_seconds_to_end"
] as const;

/** Résumé lisible et vérifiable de la politique active (API, Telegram, CLI). */
export function summarizePolicy(c: RiskConfig) {
  const active = BUSINESS_LIMITS.filter((k) => c.limits[k] !== DISABLED).map((k) => `${k}=${String(c.limits[k])}`);
  const groups = c.correlated_groups.filter((g) => (g.max_exposure ?? c.limits.max_group_exposure) !== DISABLED).length;
  const reserve = c.limits.min_cash_reserve;
  const marketsReady = c.markets.mode === "all_eligible" || c.markets.market_ids.length + c.markets.event_ids.length > 0;
  const strategiesReady = c.strategies.mode === "dynamic" || c.strategies.allowed.length > 0;
  const parts = [
    c.markets.mode === "all_eligible" ? "Tous marchés éligibles" : `Whitelist (${c.markets.market_ids.length} marché(s), ${c.markets.event_ids.length} événement(s))`,
    c.strategies.mode === "dynamic" ? "stratégies dynamiques" : `stratégies préinscrites (${c.strategies.allowed.length})`,
    reserve === "0" ? "totalité du capital disponible" : `réserve de cash ${reserve}`,
    active.length === 0 && groups === 0 ? "pas de plafond métier personnalisé" : `plafonds métier actifs : ${[...active, ...(groups ? [`${groups} groupe(s) corrélé(s)`] : [])].join(", ")}`,
    c.limits.max_daily_loss === DISABLED ? "pas de stop-loss automatique" : `seuil de perte journalière ${c.limits.max_daily_loss}`
  ];
  return {
    text: `${parts.join(" ; ")}.`,
    markets_mode: c.markets.mode,
    strategies_mode: c.strategies.mode,
    business_limits_active: active,
    technical: c.technical,
    orders_possible_by_policy: marketsReady && strategiesReady,
    technical_note:
      `Protections techniques conservées : carnet de moins de ${c.technical.max_book_age_seconds} s, au plus ${c.technical.max_orders_per_minute} ordres validés par minute (anti-boucle, non financier) ; ` +
      "cash réel, frais, inventaire, réservations, LIMIT, tick, taille minimale, provenance, marché ouvert et éligibilité toujours contrôlés."
  };
}
