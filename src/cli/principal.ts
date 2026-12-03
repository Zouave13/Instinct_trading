import { loadDatabaseConfig } from "../config/config.js";
import { createPool } from "../persistence/db.js";
import { audit, createPrincipal, revokePrincipal, rotatePrincipalToken, SCOPES } from "../security/principals.js";
import type { Scope } from "../security/principals.js";

/**
 * Gestion des principals (tokens Bearer). Le token n'est affiché QU'UNE FOIS, sur la sortie standard.
 * Usage :
 *   principal create <nom> <agent|operator> <scopes séparés par des virgules>
 *   principal rotate <nom>
 *   principal revoke <nom>
 *   principal list
 * Rediriger la sortie vers un fichier protégé (umask 077) plutôt que l'afficher à l'écran si possible.
 */
const [cmd, name, kind, scopesArg] = process.argv.slice(2);
// Seule la base est nécessaire : aucun secret applicatif (Telegram, Polymarket, callbacks) n'est lu.
const config = loadDatabaseConfig();
const db = createPool(config.DATABASE_URL, 1);
try {
  if (cmd === "create") {
    if (!name || !/^[a-z0-9_-]{3,40}$/.test(name)) throw new Error("nom invalide ([a-z0-9_-]{3,40})");
    if (kind !== "agent" && kind !== "operator") throw new Error("type : agent | operator");
    const scopes = (scopesArg ?? "read").split(",").map((s) => s.trim()) as Scope[];
    for (const s of scopes) if (!(SCOPES as readonly string[]).includes(s)) throw new Error(`scope inconnu : ${s}`);
    const { principal, token } = await createPrincipal(db, { name, kind, scopes, withToken: true });
    await audit(db, { principalId: principal.id, actor: "cli", action: "principal.create", details: { name, kind, scopes } });
    console.log(JSON.stringify({ name: principal.name, kind, scopes: principal.scopes, token, warning: "Token affiché une seule fois. Ne pas le coller dans un chat." }));
  } else if (cmd === "rotate") {
    if (!name) throw new Error("nom requis");
    const token = await rotatePrincipalToken(db, name);
    await audit(db, { actor: "cli", action: "principal.rotate", details: { name } });
    console.log(JSON.stringify({ name, token, warning: "Ancien token révoqué immédiatement. Token affiché une seule fois." }));
  } else if (cmd === "revoke") {
    if (!name) throw new Error("nom requis");
    const ok = await revokePrincipal(db, name);
    await audit(db, { actor: "cli", action: "principal.revoke", details: { name, ok } });
    console.log(JSON.stringify({ name, revoked: ok }));
  } else if (cmd === "list") {
    const { rows } = await db.query(
      "SELECT name, kind, scopes, token_prefix, created_at, last_used_at, revoked_at FROM principals ORDER BY created_at"
    );
    console.log(JSON.stringify(rows, null, 2));
  } else {
    throw new Error("commande : create | rotate | revoke | list");
  }
} catch (err) {
  console.error(err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
} finally {
  await db.end();
}
