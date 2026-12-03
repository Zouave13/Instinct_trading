import type { FastifyReply, FastifyRequest } from "fastify";
import { DTraderError } from "../domain/errors.js";
import type { Db } from "../persistence/db.js";
import type { Principal, Scope } from "../security/principals.js";
import { findPrincipalByToken, hasScope } from "../security/principals.js";

declare module "fastify" {
  interface FastifyRequest {
    principal: Principal | null;
  }
}

export function extractBearer(header: string | undefined): string | null {
  if (!header) return null;
  const m = /^Bearer ([^\s]+)$/.exec(header.trim());
  return m?.[1] ?? null;
}

/** Hook d'authentification : Authorization: Bearer <token>. Réponse 401 JSON si absent ou invalide. */
export function makeAuthenticate(db: Db) {
  return async function authenticate(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    const token = extractBearer(req.headers.authorization);
    if (!token) {
      reply.header("WWW-Authenticate", 'Bearer realm="dtrader"');
      throw new DTraderError("auth_invalide", "Authentification requise : en-tête Authorization: Bearer <token>");
    }
    const principal = await findPrincipalByToken(db, token);
    if (!principal) {
      reply.header("WWW-Authenticate", 'Bearer realm="dtrader", error="invalid_token"');
      throw new DTraderError("auth_invalide", "Token invalide ou révoqué");
    }
    req.principal = principal;
  };
}

export function requireScope(req: FastifyRequest, scope: Scope): Principal {
  const p = req.principal;
  if (!p) throw new DTraderError("auth_invalide", "Authentification requise");
  if (!hasScope(p, scope)) throw new DTraderError("acces_interdit", `Scope '${scope}' requis pour cette opération`);
  return p;
}
