import type { FastifyRequest } from "fastify";
import type { Scope } from "../security/principals.js";
import type { Actor } from "../services/order-service.js";
import { requireScope } from "./auth.js";

/** Construit l'acteur (principal + canal + request_id) après contrôle du scope. */
export function actorFor(req: FastifyRequest, scope: Scope): Actor {
  const principal = requireScope(req, scope);
  return { principal, channel: "api", requestId: String(req.id), label: principal.name };
}
