import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { DTraderError } from "../../domain/errors.js";
import { getSystemState } from "../../persistence/system-state.js";
import type { AppDeps } from "../app.js";
import { requireScope } from "../auth.js";
import { parseInput } from "../validation.js";

/** Valeurs ressemblant à un secret : refusées (on ne veut pas qu'un secret transite par un test de connexion). */
const SECRET_LIKE: RegExp[] = [
  /dtr_[A-Za-z0-9_-]{20,}/, // token DTrader
  /bearer/i,
  /\d{6,}:[A-Za-z0-9_-]{30,}/, // token de bot Telegram
  /(?:0x)?[0-9a-fA-F]{64}/, // clé privée / secret hex 256 bits
  /-----BEGIN/, // clé PEM
  /\b(?:sk|pk|rk|xox[abp])[-_][A-Za-z0-9]{16,}/, // formats de clés d'API courants
  /(?:\b[a-z]+\b[ ,]+){11,}\b[a-z]+\b/i // phrase mnémonique (12 mots ou plus)
];

const ConnectionTestSchema = z
  .object({
    nonce: z
      .string()
      .min(1)
      .max(64, "nonce : 64 caractères maximum")
      .regex(/^[A-Za-z0-9_.:-]+$/, "nonce : caractères autorisés A-Z a-z 0-9 _ . : -")
  })
  .strict();

export function registerPingRoutes(app: FastifyInstance, deps: AppDeps): void {
  app.get("/ping", async (req) => {
    requireScope(req, "read");
    const sys = await getSystemState(deps.db);
    return { status: "ok", service: "dtrader", mode: sys.mode, message: "pong", request_id: String(req.id) };
  });

  app.post("/connection-test", { bodyLimit: 1024 }, async (req) => {
    const principal = requireScope(req, "read");
    const raw = req.body as { nonce?: unknown } | undefined;
    if (raw && typeof raw.nonce === "string" && SECRET_LIKE.some((re) => re.test(raw.nonce as string))) {
      throw new DTraderError("requete_invalide", "Le nonce ressemble à un secret : valeur refusée (ne jamais envoyer de secret dans ce test)");
    }
    const body = parseInput(ConnectionTestSchema, req.body, "corps");
    return {
      status: "ok",
      service: "dtrader",
      nonce: body.nonce,
      principal: principal.name,
      received_at: new Date().toISOString(),
      request_id: String(req.id)
    };
  });
}
