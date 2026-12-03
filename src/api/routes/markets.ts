import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { AppDeps } from "../app.js";
import { requireScope } from "../auth.js";
import { parseInput } from "../validation.js";

const SearchQuery = z
  .object({
    query: z.string().trim().min(2).max(120),
    limit: z.coerce.number().int().min(1).max(50).default(10),
    include_closed: z.enum(["true", "false"]).default("false")
  })
  .strict();
const MarketParams = z.object({ market_id: z.string().max(40) }).strict();
const AssetQuery = z
  .object({
    asset_id: z.string().max(100).optional(),
    token_id: z.string().max(100).optional(),
    depth: z.coerce.number().int().min(1).max(100).default(20)
  })
  .strict();

export function registerMarketRoutes(app: FastifyInstance, deps: AppDeps): void {
  const s = deps.services;
  app.get("/markets/search", async (req) => {
    const p = requireScope(req, "read");
    const q = parseInput(SearchQuery, req.query, "paramètres");
    return { ...(await s.markets.search(p.id, q.query, q.limit, q.include_closed === "true")), request_id: String(req.id) };
  });
  app.get("/market/:market_id", async (req) => {
    const p = requireScope(req, "read");
    const { market_id } = parseInput(MarketParams, req.params, "paramètres");
    return { ...(await s.markets.getMarket(p.id, market_id)), request_id: String(req.id) };
  });
  app.get("/book", async (req) => {
    requireScope(req, "read");
    const q = parseInput(AssetQuery, req.query, "paramètres");
    return { ...(await s.markets.getBook({ asset_id: q.asset_id, token_id: q.token_id }, q.depth)), request_id: String(req.id) };
  });
  app.get("/price", async (req) => {
    requireScope(req, "read");
    const q = parseInput(AssetQuery.omit({ depth: true }), req.query, "paramètres");
    return { ...(await s.markets.getPrice({ asset_id: q.asset_id, token_id: q.token_id })), request_id: String(req.id) };
  });
}
