import { randomUUID } from "node:crypto";
import type { Queryable } from "../persistence/db.js";
import { generateToken, hashToken, looksLikeToken } from "./tokens.js";

export const SCOPES = ["read", "trade", "cancel", "admin"] as const;
export type Scope = (typeof SCOPES)[number];

export type Principal = {
  id: string;
  name: string;
  kind: "agent" | "operator" | "telegram";
  scopes: Scope[];
};

export function hasScope(p: Principal, scope: Scope): boolean {
  return p.scopes.includes(scope);
}

/**
 * Crée un principal et retourne son token EN CLAIR une seule fois.
 * Règle : un principal de type 'agent' (Instinct) ne peut jamais recevoir le scope admin.
 */
export async function createPrincipal(
  db: Queryable,
  input: { name: string; kind: Principal["kind"]; scopes: Scope[]; withToken: boolean }
): Promise<{ principal: Principal; token: string | null }> {
  if (input.kind === "agent" && input.scopes.includes("admin")) {
    throw new Error("Un agent ne peut pas avoir le scope admin");
  }
  const uniqueScopes = [...new Set(input.scopes)];
  const id = randomUUID();
  const token = input.withToken ? generateToken() : null;
  await db.query(
    `INSERT INTO principals (id, name, kind, scopes, token_hash, token_prefix)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [id, input.name, input.kind, uniqueScopes, token ? hashToken(token) : null, token ? token.slice(0, 8) : null]
  );
  return { principal: { id, name: input.name, kind: input.kind, scopes: uniqueScopes }, token };
}

/** Remplace le token d'un principal (rotation). L'ancien token cesse immédiatement de fonctionner. */
export async function rotatePrincipalToken(db: Queryable, name: string): Promise<string> {
  const token = generateToken();
  const res = await db.query(
    `UPDATE principals SET token_hash = $2, token_prefix = $3 WHERE name = $1 AND revoked_at IS NULL`,
    [name, hashToken(token), token.slice(0, 8)]
  );
  if (res.rowCount !== 1) throw new Error("Principal introuvable ou révoqué");
  return token;
}

export async function revokePrincipal(db: Queryable, name: string): Promise<boolean> {
  const res = await db.query(`UPDATE principals SET revoked_at = now(), token_hash = NULL WHERE name = $1 AND revoked_at IS NULL`, [name]);
  return res.rowCount === 1;
}

export async function findPrincipalByToken(db: Queryable, token: string): Promise<Principal | null> {
  if (!looksLikeToken(token)) return null;
  const { rows } = await db.query<{ id: string; name: string; kind: Principal["kind"]; scopes: Scope[] }>(
    `UPDATE principals SET last_used_at = now()
       WHERE token_hash = $1 AND revoked_at IS NULL
       RETURNING id, name, kind, scopes`,
    [hashToken(token)]
  );
  const row = rows[0];
  return row ? { id: row.id, name: row.name, kind: row.kind, scopes: row.scopes } : null;
}

export async function findPrincipalByName(db: Queryable, name: string): Promise<Principal | null> {
  const { rows } = await db.query<{ id: string; name: string; kind: Principal["kind"]; scopes: Scope[] }>(
    `SELECT id, name, kind, scopes FROM principals WHERE name = $1 AND revoked_at IS NULL`,
    [name]
  );
  const row = rows[0];
  return row ? { id: row.id, name: row.name, kind: row.kind, scopes: row.scopes } : null;
}

/** Principal interne représentant l'opérateur Telegram (scopes complets, sans token HTTP). */
export async function ensureTelegramPrincipal(db: Queryable): Promise<Principal> {
  const existing = await findPrincipalByName(db, "telegram-operator");
  if (existing) return existing;
  const { principal } = await createPrincipal(db, {
    name: "telegram-operator",
    kind: "telegram",
    scopes: ["read", "trade", "cancel", "admin"],
    withToken: false
  });
  return principal;
}

export async function audit(
  db: Queryable,
  entry: { principalId?: string | null; actor: string; action: string; requestId?: string | null; details?: Record<string, unknown> }
): Promise<void> {
  await db.query(
    `INSERT INTO audit_log (principal_id, actor, action, request_id, details) VALUES ($1, $2, $3, $4, $5)`,
    [entry.principalId ?? null, entry.actor, entry.action, entry.requestId ?? null, JSON.stringify(entry.details ?? {})]
  );
}
