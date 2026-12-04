import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { DTraderError } from "../../domain/errors.js";
import type { AppDeps } from "../app.js";
import { requireScope } from "../auth.js";
import { POSITION_VIEWS } from "../../services/positions.js";
import { parseInput } from "../validation.js";

const AccountQuery = z.object({ account: z.enum(["paper", "live"]).optional() }).strict();
const ListQuery = z
  .object({
    account: z.enum(["paper", "live"]).optional(),
    state: z
      .enum(["active", "received", "validated", "submitting", "unknown", "open", "partially_filled", "filled", "cancelled", "expired", "rejected"])
      .optional(),
    cursor: z.string().max(200).optional(),
    limit: z.coerce.number().int().min(1).max(200).default(50)
  })
  .strict();
const FillsQuery = ListQuery.omit({ state: true });
const PositionsQuery = z
  .object({
    account: z.enum(["paper", "live"]).optional(),
    view: z.enum(POSITION_VIEWS).default("ouvertes"),
    cursor: z.string().max(200).optional(),
    limit: z.coerce.number().int().min(1).max(100).default(50)
  })
  .strict();
const EventsQuery = z
  .object({
    after: z.string().regex(/^\d{1,19}$/).optional(),
    limit: z.coerce.number().int().min(1).max(200).default(50),
    type: z.string().max(40).optional()
  })
  .strict();

export function registerAccountRoutes(app: FastifyInstance, deps: AppDeps): void {
  const s = deps.services;
  app.get("/status", async (req) => {
    requireScope(req, "read");
    return { ...(await s.status()), request_id: String(req.id) };
  });
  app.get("/balance", async (req) => {
    requireScope(req, "read");
    const q = parseInput(AccountQuery, req.query, "paramètres");
    return { ...(await s.accounts.balance(q.account)), request_id: String(req.id) };
  });
  app.get("/positions", async (req) => {
    requireScope(req, "read");
    const q = parseInput(PositionsQuery, req.query, "paramètres");
    return { ...(await s.accounts.positions(q.account, { view: q.view, limit: q.limit, ...(q.cursor ? { cursor: q.cursor } : {}) })), request_id: String(req.id) };
  });
  app.get("/strategies", async (req) => {
    requireScope(req, "read");
    const q = parseInput(AccountQuery, req.query, "paramètres");
    return { ...(await s.accounts.strategies(q.account)), request_id: String(req.id) };
  });
  app.get("/orders", async (req) => {
    requireScope(req, "read");
    const q = parseInput(ListQuery, req.query, "paramètres");
    return { ...(await s.accounts.listOrders(q.account, q)), request_id: String(req.id) };
  });
  app.get("/fills", async (req) => {
    requireScope(req, "read");
    const q = parseInput(FillsQuery, req.query, "paramètres");
    return { ...(await s.accounts.listFills(q.account, q)), request_id: String(req.id) };
  });
  app.get("/risk", async (req) => {
    requireScope(req, "read");
    const cfg = await s.admin.getRiskConfig();
    return { ...cfg, note: "Lecture seule. Seul un administrateur (pas Instinct) peut modifier ces limites.", request_id: String(req.id) };
  });
  /** Flux d'événements en lecture (alternative aux callbacks) : curseur monotone `seq`. */
  app.get("/events", async (req) => {
    requireScope(req, "read");
    const q = parseInput(EventsQuery, req.query, "paramètres");
    if (q.type && !/^[a-z_.]+$/.test(q.type)) throw new DTraderError("requete_invalide", "type invalide");
    const params: unknown[] = [q.after ?? "0"];
    let where = "seq > $1";
    if (q.type) {
      params.push(q.type);
      where += ` AND type = $${params.length}`;
    }
    params.push(q.limit);
    const { rows } = await deps.db.query<{ seq: string; payload: unknown }>(
      `SELECT seq, payload FROM event_outbox WHERE ${where} ORDER BY seq ASC LIMIT $${params.length}`,
      params
    );
    const last = rows[rows.length - 1];
    return { events: rows.map((r) => ({ seq: r.seq, ...(r.payload as object) })), next_after: last ? last.seq : (q.after ?? "0"), request_id: String(req.id) };
  });
}
