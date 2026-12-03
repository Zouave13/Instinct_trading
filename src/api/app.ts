import { randomUUID } from "node:crypto";
import rateLimit from "@fastify/rate-limit";
import Fastify from "fastify";
import type { FastifyBaseLogger, FastifyError, FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { AppConfig } from "../config/config.js";
import { DTraderError, errorBody } from "../domain/errors.js";
import type { Logger } from "../observability/logger.js";
import type { Db } from "../persistence/db.js";
import type { Services } from "../services/services.js";
import { makeAuthenticate } from "./auth.js";
import { registerAccountRoutes } from "./routes/account.js";
import { registerAdminRoutes } from "./routes/admin.js";
import { registerHealthRoutes } from "./routes/health.js";
import { registerMarketRoutes } from "./routes/markets.js";
import { registerOrderRoutes } from "./routes/orders.js";
import { registerPingRoutes } from "./routes/ping.js";
import { registerTelegramWebhook } from "./routes/telegram-webhook.js";

export type AppDeps = {
  db: Db;
  config: AppConfig;
  logger: Logger;
  services: Services;
  /** Observateur des routes déclarées (utilisé par la vérification de cohérence OpenAPI). */
  onRoute?: (method: string, url: string) => void;
};

export async function buildApp(deps: AppDeps): Promise<FastifyInstance> {
  const { config } = deps;
  const app = Fastify({
    loggerInstance: deps.logger as FastifyBaseLogger,
    // L'identifiant de requête est toujours généré côté serveur (jamais repris du client).
    genReqId: () => `req_${randomUUID()}`,
    requestIdHeader: false,
    bodyLimit: config.API_BODY_LIMIT_BYTES,
    // Derrière Caddy : seul le premier saut (le reverse proxy) est de confiance.
    trustProxy: config.TRUST_PROXY ? (_addr: string, hop: number) => hop === 0 : false,
    return503OnClosing: true,
    routerOptions: { ignoreTrailingSlash: false, maxParamLength: 200 }
  });

  app.decorateRequest("principal", null);
  if (deps.onRoute) {
    const observe = deps.onRoute;
    app.addHook("onRoute", (r) => {
      for (const m of Array.isArray(r.method) ? r.method : [r.method]) observe(String(m), r.url);
    });
  }

  // JSON uniquement : on retire le parseur text/plain par défaut.
  app.removeContentTypeParser("text/plain");

  await app.register(rateLimit, {
    global: true,
    max: config.API_RATE_LIMIT_PER_MINUTE,
    timeWindow: "1 minute",
    keyGenerator: (req) => req.ip,
    errorResponseBuilder: (req, context) => {
      const err = new DTraderError("rate_limited", `Trop de requêtes, réessayer après ${Math.ceil(context.ttl / 1000)} s`);
      return { statusCode: 429, ...errorBody(err, String(req.id)) };
    }
  });

  app.addHook("onSend", async (_req, reply, payload) => {
    reply.header("Cache-Control", "no-store");
    reply.header("X-Content-Type-Options", "nosniff");
    reply.header("Referrer-Policy", "no-referrer");
    reply.header("X-Request-Id", String(_req.id));
    return payload;
  });

  app.setNotFoundHandler((req, reply) => {
    const err = new DTraderError("requete_invalide", "Route inconnue");
    void reply.status(404).send(errorBody(err, String(req.id)));
  });

  app.setErrorHandler((error: FastifyError | DTraderError | Error, req: FastifyRequest, reply: FastifyReply) => {
    const requestId = String(req.id);
    if (error instanceof DTraderError) {
      if (error.status >= 500) req.log.error({ err: error, code: error.code }, "erreur DTrader");
      return reply.status(error.status).send(errorBody(error, requestId));
    }
    const fe = error as FastifyError & { statusCode?: number };
    if (fe.statusCode === 429) {
      return reply.status(429).send(errorBody(new DTraderError("rate_limited", "Trop de requêtes"), requestId));
    }
    if (fe.code === "FST_ERR_CTP_BODY_TOO_LARGE") {
      return reply.status(413).send(errorBody(new DTraderError("requete_invalide", "Corps de requête trop volumineux"), requestId));
    }
    if (fe.code === "FST_ERR_CTP_INVALID_MEDIA_TYPE") {
      return reply.status(415).send(errorBody(new DTraderError("requete_invalide", "Content-Type application/json requis"), requestId));
    }
    if (fe.code === "FST_ERR_CTP_EMPTY_JSON_BODY" || fe.code === "FST_ERR_CTP_INVALID_JSON_BODY" || (fe.statusCode === 400 && fe instanceof SyntaxError)) {
      return reply.status(400).send(errorBody(new DTraderError("requete_invalide", "JSON invalide"), requestId));
    }
    if (fe.statusCode !== undefined && fe.statusCode >= 400 && fe.statusCode < 500) {
      return reply.status(fe.statusCode).send(errorBody(new DTraderError("requete_invalide", "Requête invalide"), requestId));
    }
    // Erreur inattendue : 500 JSON normalisé, sans détail sensible.
    req.log.error({ err: error }, "erreur interne non gérée");
    return reply.status(500).send(errorBody(new DTraderError("erreur_interne", "Erreur interne"), requestId));
  });

  registerHealthRoutes(app, deps);
  registerTelegramWebhook(app, deps);

  await app.register(
    async (v1) => {
      v1.addHook("onRequest", makeAuthenticate(deps.db));
      registerPingRoutes(v1, deps);
      registerMarketRoutes(v1, deps);
      registerAccountRoutes(v1, deps);
      registerOrderRoutes(v1, deps);
      registerAdminRoutes(v1, deps);
    },
    { prefix: "/v1" }
  );

  return app;
}
