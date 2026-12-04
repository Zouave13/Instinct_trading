import type { Queryable } from "../persistence/db.js";
import type { RiskConfig } from "../risk/config.js";
import type { RiskViolation } from "../risk/engine.js";

/**
 * Registre des stratégies : chaque strategy_id utilisé est enregistré (attribution, audit), sans exécuter de code.
 * Mode « dynamic » : tout identifiant au format valide est accepté tant que le registre n'a pas atteint sa borne
 * (max_registered) ; au-delà, seuls les identifiants déjà connus restent utilisables. Appelé sous le verrou de compte.
 */
export async function registerStrategy(q: Queryable, cfg: RiskConfig, strategyId: string, principalId: string): Promise<RiskViolation | null> {
  const known = await q.query("SELECT 1 FROM strategy_registry WHERE strategy_id = $1", [strategyId]);
  if (known.rowCount === 0 && cfg.strategies.mode === "dynamic") {
    const { rows } = await q.query<{ n: number }>("SELECT COUNT(*)::int AS n FROM strategy_registry");
    if ((rows[0]?.n ?? 0) >= cfg.strategies.max_registered) {
      return {
        ok: false,
        code: "limite_depassee",
        rule: "strategy_registry_full",
        message: `Registre des stratégies plein (${cfg.strategies.max_registered} identifiants) : réutiliser un strategy_id existant ou faire relever la borne par l'administrateur`,
        details: { max_registered: cfg.strategies.max_registered }
      };
    }
  }
  await q.query(
    `INSERT INTO strategy_registry (strategy_id, first_principal_id, orders_count) VALUES ($1, $2, 1)
     ON CONFLICT (strategy_id) DO UPDATE SET last_seen_at = now(), orders_count = strategy_registry.orders_count + 1`,
    [strategyId, principalId]
  );
  return null;
}
