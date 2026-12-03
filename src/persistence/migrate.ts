import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import type { Db } from "./db.js";
import { withTransaction } from "./db.js";

export type MigrationResult = { applied: string[]; alreadyApplied: string[] };

/**
 * Applique les migrations SQL versionnées (fichiers NNNN_nom.sql) dans l'ordre.
 * - Un verrou consultatif empêche deux exécutions concurrentes.
 * - Le checksum de chaque migration appliquée est vérifié : une migration modifiée après
 *   application provoque une erreur (jamais de réécriture silencieuse de l'historique).
 */
export async function runMigrations(db: Db, dir: string): Promise<MigrationResult> {
  const files = (await readdir(dir)).filter((f) => /^\d{4}_[a-z0-9_]+\.sql$/.test(f)).sort();
  const applied: string[] = [];
  const alreadyApplied: string[] = [];
  await withTransaction(db, async (client) => {
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended('dtrader:migrations', 0))");
    await client.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
      version TEXT PRIMARY KEY,
      checksum TEXT NOT NULL,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )`);
    const { rows } = await client.query<{ version: string; checksum: string }>(
      "SELECT version, checksum FROM schema_migrations"
    );
    const known = new Map(rows.map((r) => [r.version, r.checksum]));
    for (const file of files) {
      const sql = await readFile(path.join(dir, file), "utf8");
      const checksum = createHash("sha256").update(sql).digest("hex");
      const version = file.replace(/\.sql$/, "");
      const existing = known.get(version);
      if (existing !== undefined) {
        if (existing !== checksum) {
          throw new Error(`Migration ${version} modifiée après application (checksum différent)`);
        }
        alreadyApplied.push(version);
        continue;
      }
      await client.query(sql);
      await client.query("INSERT INTO schema_migrations (version, checksum) VALUES ($1, $2)", [version, checksum]);
      applied.push(version);
    }
  });
  return { applied, alreadyApplied };
}

/**
 * Vérifie, sans rien modifier, que toutes les migrations du répertoire sont appliquées avec le bon checksum.
 * Utilisé au démarrage de l'API et du worker : ils refusent de démarrer sur un schéma non à jour.
 */
export async function pendingMigrations(db: Db, dir: string): Promise<string[]> {
  const files = (await readdir(dir)).filter((f) => /^\d{4}_[a-z0-9_]+\.sql$/.test(f)).sort();
  const exists = await db.query<{ ok: boolean }>("SELECT to_regclass('public.schema_migrations') IS NOT NULL AS ok");
  if (!exists.rows[0]?.ok) return files.map((f) => f.replace(/\.sql$/, ""));
  const { rows } = await db.query<{ version: string; checksum: string }>("SELECT version, checksum FROM schema_migrations");
  const known = new Map(rows.map((r) => [r.version, r.checksum]));
  const problems: string[] = [];
  for (const file of files) {
    const version = file.replace(/\.sql$/, "");
    const checksum = createHash("sha256").update(await readFile(path.join(dir, file), "utf8")).digest("hex");
    const existing = known.get(version);
    if (existing === undefined) problems.push(version);
    else if (existing !== checksum) problems.push(`${version} (checksum différent)`);
  }
  return problems;
}
