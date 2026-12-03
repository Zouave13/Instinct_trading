import type { FastifyInstance } from "fastify";
import { DTraderError, errorBody } from "../../domain/errors.js";
import { safeEqual } from "../../security/tokens.js";
import type { AppDeps } from "../app.js";

export const TELEGRAM_WEBHOOK_PATH = "/telegram/webhook";

/**
 * Webhook Telegram (production) :
 *  - authentification par l'en-tête X-Telegram-Bot-Api-Secret-Token (comparaison à temps constant) ;
 *  - mise en file DURABLE (table telegram_updates, dédoublonnée par update_id) AVANT l'acquittement 200 ;
 *  - aucun traitement métier synchrone : le worker traite la file.
 */
export function registerTelegramWebhook(app: FastifyInstance, deps: AppDeps): void {
  const secret = deps.config.secrets.telegramWebhookSecret;
  if (deps.config.TELEGRAM_MODE !== "webhook" || !secret) return;
  app.post(TELEGRAM_WEBHOOK_PATH, { bodyLimit: 256 * 1024, config: { rateLimit: { max: 600, timeWindow: "1 minute" } } }, async (req, reply) => {
    const header = req.headers["x-telegram-bot-api-secret-token"];
    if (typeof header !== "string" || !safeEqual(header, secret)) {
      req.log.warn("webhook Telegram : secret invalide ou absent");
      return reply.status(401).send(errorBody(new DTraderError("auth_invalide", "Non autorisé"), String(req.id)));
    }
    const body = req.body as { update_id?: unknown } | null;
    const updateId = body?.update_id;
    if (typeof updateId !== "number" || !Number.isSafeInteger(updateId) || updateId < 0) {
      return reply.status(400).send(errorBody(new DTraderError("requete_invalide", "update_id manquant"), String(req.id)));
    }
    const res = await deps.db.query(
      "INSERT INTO telegram_updates (update_id, payload) VALUES ($1, $2) ON CONFLICT (update_id) DO NOTHING",
      [updateId, JSON.stringify(body)]
    );
    if (res.rowCount === 0) req.log.info({ update_id: updateId }, "update Telegram dupliqué ignoré");
    return reply.status(200).send({ ok: true });
  });
}
