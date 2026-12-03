import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadDatabaseConfig } from "../config/config.js";
import { createPool } from "../persistence/db.js";
import { runMigrations } from "../persistence/migrate.js";

/**
 * Migrations contrôlées : exécutées explicitement (jamais au démarrage implicite de l'API).
 * Seule la configuration de la base est lue : le conteneur « migrate » ne monte que database_url.
 */
const config = loadDatabaseConfig();
const db = createPool(config.DATABASE_URL, 1);
const dir = process.env.MIGRATIONS_DIR ?? path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../migrations");
try {
  const res = await runMigrations(db, dir);
  console.log(JSON.stringify({ applied: res.applied, already_applied: res.alreadyApplied.length }));
} catch (err) {
  console.error(`Migration en échec : ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
} finally {
  await db.end();
}
