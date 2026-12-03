import pg from "pg";

// NUMERIC -> string (jamais de float pour les montants).
pg.types.setTypeParser(pg.types.builtins.NUMERIC, (v: string) => v);
// INT8 -> string pour éviter toute perte de précision (update_id Telegram tient dans un Number, mais on reste strict).
pg.types.setTypeParser(pg.types.builtins.INT8, (v: string) => v);

export type Db = pg.Pool;
export type DbClient = pg.PoolClient;
export type Queryable = pg.Pool | pg.PoolClient;

export function createPool(databaseUrl: string, max = 10): Db {
  const pool = new pg.Pool({
    connectionString: databaseUrl,
    max,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 10_000,
    application_name: "dtrader"
  });
  // Une erreur sur un client inactif ne doit pas tuer le processus.
  pool.on("error", () => undefined);
  return pool;
}

/** Exécute fn dans une transaction. Rollback sur toute exception. */
export async function withTransaction<T>(db: Db, fn: (client: DbClient) => Promise<T>): Promise<T> {
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (err) {
    try {
      await client.query("ROLLBACK");
    } catch {
      // ignore
    }
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Verrou consultatif transactionnel sur une clé textuelle (sérialise les sections critiques
 * par compte : réservation de risque, soumission).
 */
export async function lockKey(client: DbClient, key: string): Promise<void> {
  await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [key]);
}
