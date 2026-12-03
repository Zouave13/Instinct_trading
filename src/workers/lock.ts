import type { PoolClient } from "pg";

/** Clé du verrou consultatif qui garantit un seul worker actif. */
export const WORKER_LOCK_SQL_KEY = "hashtextextended('dtrader-worker', 0)";

/** Tente d'acquérir le verrou de session du worker sur une connexion dédiée (non bloquant). */
export async function acquireWorkerLock(client: PoolClient): Promise<boolean> {
  const { rows } = await client.query<{ ok: boolean }>(`SELECT pg_try_advisory_lock(${WORKER_LOCK_SQL_KEY}) AS ok`);
  return rows[0]?.ok === true;
}

/**
 * Vérifie que CETTE connexion détient encore le verrou. Un verrou de session disparaît avec sa connexion
 * (redémarrage de PostgreSQL, coupure réseau, terminaison) : un autre worker peut alors l'obtenir. Le worker
 * ne doit pas continuer comme s'il était encore l'unique exécuteur : toute erreur ou absence => false.
 */
export async function workerLockHeld(client: PoolClient): Promise<boolean> {
  try {
    // Cette connexion dédiée ne détient que ce verrou : il suffit de vérifier un verrou consultatif de SESSION
    // (objsubid = 1 pour une clé bigint) accordé à ce processus serveur.
    const { rows } = await client.query<{ held: boolean }>(
      `SELECT EXISTS (
         SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND pid = pg_backend_pid() AND granted AND objsubid = 1
       ) AS held`
    );
    return rows[0]?.held === true;
  } catch {
    return false;
  }
}
