import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { AppDeps } from "../app.js";
import { requireScope } from "../auth.js";
import { actorFor } from "../context.js";
import { parseInput } from "../validation.js";

const ModeBody = z.object({ mode: z.enum(["read_only", "paper", "live"]), confirm: z.string().max(40).optional() }).strict();
const PauseBody = z.object({ reason: z.string().max(200).optional() }).strict();
const RiskBody = z.object({ config: z.unknown(), comment: z.string().max(500).optional() }).strict();
const FundBody = z.object({ amount: z.string().max(40) }).strict();
const ResolveBody = z.object({ resolution: z.literal("absent") }).strict();
const UuidParams = z.object({ order_uuid: z.uuid() }).strict();

/** Routes d'administration : scope admin (jamais attribué à Instinct). */
export function registerAdminRoutes(app: FastifyInstance, deps: AppDeps): void {
  const s = deps.services;
  app.get("/admin/live-gate", async (req) => {
    requireScope(req, "admin");
    return { ...(await s.liveGate.evaluate(true)), request_id: String(req.id) };
  });
  app.post("/admin/mode", async (req) => {
    const actor = actorFor(req, "admin");
    const b = parseInput(ModeBody, req.body, "corps");
    return { state: await s.admin.setMode(actor, b.mode, b.confirm), request_id: String(req.id) };
  });
  app.post("/admin/pause", async (req) => {
    const actor = actorFor(req, "admin");
    const b = parseInput(PauseBody, req.body ?? {}, "corps");
    return { state: await s.admin.pause(actor, b.reason ?? null), request_id: String(req.id) };
  });
  // Pause protectrice accessible au scope « cancel » (Instinct) : elle ne fait que RESTREINDRE le trading.
  // La reprise (/admin/resume) reste réservée à l'admin.
  app.post("/pause", async (req) => {
    const actor = actorFor(req, "cancel");
    const b = parseInput(PauseBody, req.body ?? {}, "corps");
    return { state: await s.admin.pause(actor, b.reason ?? null), request_id: String(req.id) };
  });
  // Reprise par l'agent : lève UNIQUEMENT sa propre suspension (jamais une pause de l'administrateur).
  app.post("/resume", async (req) => {
    const actor = actorFor(req, "trade");
    return { ...(await s.admin.agentResume(actor)), request_id: String(req.id) };
  });
  app.post("/admin/resume", async (req) => {
    const actor = actorFor(req, "admin");
    return { state: await s.admin.resume(actor), request_id: String(req.id) };
  });
  app.get("/admin/risk-config", async (req) => {
    requireScope(req, "admin");
    return { ...(await s.admin.getRiskConfig()), request_id: String(req.id) };
  });
  app.put("/admin/risk-config", async (req) => {
    const actor = actorFor(req, "admin");
    const b = parseInput(RiskBody, req.body, "corps");
    return { ...(await s.admin.setRiskConfig(actor, b.config, b.comment ?? null)), request_id: String(req.id) };
  });
  app.post("/admin/cancel-all", async (req) => {
    const actor = actorFor(req, "admin");
    return { ...(await s.orders.cancelAll(actor)), request_id: String(req.id) };
  });
  app.post("/admin/paper/fund", async (req) => {
    const actor = actorFor(req, "admin");
    const b = parseInput(FundBody, req.body, "corps");
    return { ...(await s.admin.paperFund(actor, b.amount)), request_id: String(req.id) };
  });
  app.post("/admin/orders/:order_uuid/resolve-unknown", async (req) => {
    const actor = actorFor(req, "admin");
    const { order_uuid } = parseInput(UuidParams, req.params, "paramètres");
    parseInput(ResolveBody, req.body, "corps");
    return { ...(await s.admin.resolveUnknownAsAbsent(actor, order_uuid)), request_id: String(req.id) };
  });
}
