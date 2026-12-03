import type { FastifyInstance } from "fastify";
import type { AppDeps } from "../app.js";
import { workerAlive } from "../../workers/health.js";

/** Sondes sans authentification : aucune information sensible. */
export function registerHealthRoutes(app: FastifyInstance, deps: AppDeps): void {
  app.get("/health/live", { config: { rateLimit: false } }, async () => ({ status: "ok" }));
  app.get("/health/ready", { config: { rateLimit: false } }, async (_req, reply) => {
    try {
      await deps.db.query("SELECT 1");
      return { status: "ok" };
    } catch {
      return reply.status(503).send({ status: "unavailable" });
    }
  });
  // Sonde pour une supervision EXTERNE : le worker (réconciliation, Telegram, alertes) publie-t-il son heartbeat ?
  // Si le worker est arrêté, il ne peut plus alerter lui-même : cette sonde le permet de l'extérieur.
  app.get("/health/worker", { config: { rateLimit: false } }, async (_req, reply) => {
    try {
      if (await workerAlive(deps.db)) return { status: "ok" };
      return reply.status(503).send({ status: "stale" });
    } catch {
      return reply.status(503).send({ status: "unavailable" });
    }
  });
}
