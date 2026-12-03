import type { FastifyInstance } from "fastify";
import type { AppDeps } from "../app.js";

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
}
