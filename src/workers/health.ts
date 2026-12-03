import type { Queryable } from "../persistence/db.js";

export async function setHealth(q: Queryable, component: string, status: "ok" | "degraded" | "error" | "disabled", details: Record<string, unknown> = {}): Promise<void> {
  await q.query(
    `INSERT INTO component_health (component, status, details, updated_at) VALUES ($1, $2, $3, now())
     ON CONFLICT (component) DO UPDATE SET status = EXCLUDED.status, details = EXCLUDED.details, updated_at = now()`,
    [component, status, JSON.stringify(details)]
  );
}
