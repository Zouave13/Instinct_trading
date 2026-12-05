import type { Db, Queryable } from "../persistence/db.js";
import { withTransaction } from "../persistence/db.js";
import type { Notifier } from "../services/notifier.js";

export type HealthStatus = "ok" | "degraded" | "error" | "disabled";

/** Enregistre l'état d'un composant ; status_since ne change que lorsque l'état change. */
export async function setHealth(q: Queryable, component: string, status: HealthStatus, details: Record<string, unknown> = {}): Promise<void> {
  await q.query(
    `INSERT INTO component_health (component, status, details, updated_at, status_since) VALUES ($1, $2, $3, now(), now())
     ON CONFLICT (component) DO UPDATE SET
       status = EXCLUDED.status,
       details = EXCLUDED.details,
       updated_at = now(),
       status_since = CASE WHEN component_health.status = EXCLUDED.status THEN component_health.status_since ELSE now() END`,
    [component, status, JSON.stringify(details)]
  );
}

/** Erreur d'une tâche périodique (marquée pour pouvoir être levée automatiquement au prochain succès). */
export async function setJobError(q: Queryable, job: string): Promise<void> {
  await setHealth(q, job, "error", { job_error: true });
}

/** Lève l'erreur posée par setJobError (sans toucher à un état fixé par la tâche elle-même). */
export async function clearJobError(q: Queryable, job: string): Promise<void> {
  await q.query(
    `UPDATE component_health SET status = 'ok', details = '{}'::jsonb, updated_at = now(), status_since = now()
      WHERE component = $1 AND status = 'error' AND details->>'job_error' = 'true'`,
    [job]
  );
}

const BAD = new Set(["degraded", "error"]);

/**
 * Surveillance de santé : alerte Telegram + événement system.degraded quand un composant passe durablement
 * (au-delà de graceSeconds) en « degraded » ou « error », puis message de rétablissement. Une seule alerte par
 * incident (alerted_status), y compris après redémarrage du worker.
 * Limite : si le worker lui-même est arrêté, aucune alerte ne peut partir d'ici (voir GET /health/worker).
 */
export class HealthWatch {
  constructor(
    private readonly deps: {
      db: Db;
      notifier: Notifier;
      graceSeconds?: number;
      /** Composants notifiés par un incident regroupé (voir incidents.ts) : exclus des alertes par composant. */
      excludeComponents?: string[];
    }
  ) {}

  async check(): Promise<{ alerted: number; recovered: number }> {
    const grace = this.deps.graceSeconds ?? 60;
    const { rows } = await this.deps.db.query<{ component: string; status: string; alerted_status: string | null; status_since: Date; details: Record<string, unknown> }>(
      `SELECT component, status, alerted_status, status_since, details FROM component_health
        WHERE ((status IN ('degraded', 'error') AND status_since < now() - make_interval(secs => $1::double precision)
               AND alerted_status IS DISTINCT FROM status)
           OR (status NOT IN ('degraded', 'error') AND alerted_status IS NOT NULL))
          AND component <> ALL($2::text[])`,
      [grace, this.deps.excludeComponents ?? []]
    );
    let alerted = 0;
    let recovered = 0;
    for (const r of rows) {
      await withTransaction(this.deps.db, async (c) => {
        // Re-lecture verrouillée : l'état a pu changer depuis la sélection.
        const cur = (await c.query<{ status: string; alerted_status: string | null; status_since: Date }>(
          "SELECT status, alerted_status, status_since FROM component_health WHERE component = $1 FOR UPDATE",
          [r.component]
        )).rows[0];
        if (!cur) return;
        const since = cur.status_since.toISOString();
        if (BAD.has(cur.status) && cur.alerted_status !== cur.status) {
          const key = `health:${r.component}:${cur.status}:${since}`;
          await this.deps.notifier.emit(c, "system.degraded", { component: r.component, status: cur.status, since }, key);
          await this.deps.notifier.telegram(c, `ALERTE santé : composant « ${r.component} » en état ${cur.status} depuis ${since}. Voir /status.`, key, { priority: "alerte" });
          await c.query("UPDATE component_health SET alerted_status = status WHERE component = $1", [r.component]);
          alerted++;
        } else if (!BAD.has(cur.status) && cur.alerted_status !== null) {
          await this.deps.notifier.telegram(c, `Rétabli : composant « ${r.component} » en état ${cur.status}.`, `health:${r.component}:recovered:${since}`, { priority: "alerte" });
          await c.query("UPDATE component_health SET alerted_status = NULL WHERE component = $1", [r.component]);
          recovered++;
        }
      });
    }
    return { alerted, recovered };
  }
}

/** Âge maximal du heartbeat du worker (écrit toutes les 30 s) avant de le considérer arrêté. */
export const WORKER_STALE_SECONDS = 120;

/** Vrai si le worker a publié un heartbeat « ok » récent. */
export async function workerAlive(q: Queryable): Promise<boolean> {
  const { rows } = await q.query<{ alive: boolean }>(
    `SELECT (status = 'ok' AND updated_at > now() - make_interval(secs => $1::double precision)) AS alive
       FROM component_health WHERE component = 'worker'`,
    [WORKER_STALE_SECONDS]
  );
  return rows[0]?.alive === true;
}
