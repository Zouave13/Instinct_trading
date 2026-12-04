import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { presentOrder } from "../../services/ledger.js";
import { CancelSchema, PlaceOrderSchema } from "../../services/order-service.js";
import type { AppDeps } from "../app.js";
import { requireScope } from "../auth.js";
import { actorFor } from "../context.js";
import { parseInput } from "../validation.js";

const IdParams = z.object({ order_id: z.string().max(100) }).strict();
const ClientIdParams = z.object({ client_order_id: z.string().max(100) }).strict();

export function registerOrderRoutes(app: FastifyInstance, deps: AppDeps): void {
  const s = deps.services;
  app.post("/order", async (req, reply) => {
    const actor = actorFor(req, "trade");
    const input = parseInput(PlaceOrderSchema, req.body, "ordre");
    const res = await s.orders.placeOrder(actor, input);
    return reply.status(res.status).send({ ...res.body, request_id: String(req.id) });
  });
  app.post("/cancel", async (req) => {
    const actor = actorFor(req, "cancel");
    const input = parseInput(CancelSchema, req.body, "annulation");
    return { ...(await s.orders.cancel(actor, input)), request_id: String(req.id) };
  });
  // Annulation groupée limitée au PÉRIMÈTRE de l'appelant : ses propres ordres DTrader actifs (mode courant).
  app.post("/cancel-own", async (req) => {
    const actor = actorFor(req, "cancel");
    return { ...(await s.orders.cancelOwn(actor)), request_id: String(req.id) };
  });
  app.get("/order/by-client-order-id/:client_order_id", async (req) => {
    requireScope(req, "read");
    const { client_order_id } = parseInput(ClientIdParams, req.params, "paramètres");
    return { order: presentOrder(await s.orders.findByClientOrderId(client_order_id)), request_id: String(req.id) };
  });
  app.get("/order/:order_id", async (req) => {
    requireScope(req, "read");
    const { order_id } = parseInput(IdParams, req.params, "paramètres");
    return { order: presentOrder(await s.orders.findOrder(order_id)), request_id: String(req.id) };
  });
}
