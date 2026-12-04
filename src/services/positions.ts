import { D } from "../domain/decimal.js";
import { DTraderError } from "../domain/errors.js";
import type { Queryable } from "../persistence/db.js";
import type { MarketDataPort } from "../polymarket/port.js";
import type { UpstreamPosition } from "../polymarket/types.js";
import { upsertAssetMeta } from "./market-service.js";

/**
 * Positions live : classement par STATUT publié par le Data API v2, jamais par le prix.
 *  - OPEN : marché non résolu -> « ouverte », même à prix nul ;
 *  - REDEEMABLE : marché résolu, parts encore détenues -> « résolue » ; gagnante (valeur > 0, à réclamer), perdue
 *    (valeur publiée = 0, rien à réclamer) ou valeur inconnue (champ absent) ;
 *  - CLOSED : position sortie ;
 *  - toute autre valeur (absente, nouvelle, illisible) -> « statut inconnu », jamais rangée arbitrairement.
 * Constat sur l'API réelle (2026-12-04) : le filtre de requête REDEEMABLE renvoie aussi les positions perdues,
 * contrairement à la documentation du SDK ; d'où la distinction gagnante/perdue faite ici, sur une ligne déjà résolue.
 */
export type PositionCategory = "ouverte" | "resolue_a_reclamer" | "resolue_perdue" | "resolue_valeur_inconnue" | "fermee" | "statut_inconnu";

export const CATEGORY_LABELS: Record<PositionCategory, string> = {
  ouverte: "ouverte",
  resolue_a_reclamer: "résolue, gagnante : à réclamer",
  resolue_perdue: "résolue, perdue : rien à réclamer",
  resolue_valeur_inconnue: "résolue, valeur inconnue",
  fermee: "fermée",
  statut_inconnu: "statut inconnu"
};

const DEC = /^-?\d+(\.\d+)?$/;
const dec = (v: string | null | undefined) => (v !== null && v !== undefined && DEC.test(v) ? new D(v) : null);

export function classifyPosition(p: Pick<UpstreamPosition, "status" | "current_value">): PositionCategory {
  switch (p.status) {
    case "OPEN":
      return "ouverte";
    case "REDEEMABLE": {
      const v = dec(p.current_value);
      if (v === null) return "resolue_valeur_inconnue";
      return v.gt(0) ? "resolue_a_reclamer" : "resolue_perdue";
    }
    case "CLOSED":
      return "fermee";
    default:
      return "statut_inconnu";
  }
}

/** Une position résolue ne porte plus de risque de marché ; toute autre (ouverte, inconnue) en porte. */
export function carriesMarketRisk(category: PositionCategory): boolean {
  return category === "ouverte" || category === "statut_inconnu";
}

export const POSITION_VIEWS = ["ouvertes", "resolues", "a_reclamer", "toutes"] as const;
export type PositionView = (typeof POSITION_VIEWS)[number];

/** Vue par défaut « ouvertes » : les positions au statut inconnu y figurent aussi (signalées), pour ne rien masquer. */
export function inView(view: PositionView, c: PositionCategory): boolean {
  switch (view) {
    case "ouvertes":
      return c === "ouverte" || c === "statut_inconnu";
    case "resolues":
      return c === "resolue_a_reclamer" || c === "resolue_perdue" || c === "resolue_valeur_inconnue";
    case "a_reclamer":
      return c === "resolue_a_reclamer" || c === "resolue_valeur_inconnue";
    case "toutes":
      return true;
  }
}

export function countByCategory(categories: PositionCategory[]): Record<PositionCategory, number> {
  const out = { ouverte: 0, resolue_a_reclamer: 0, resolue_perdue: 0, resolue_valeur_inconnue: 0, fermee: 0, statut_inconnu: 0 };
  for (const c of categories) out[c]++;
  return out;
}

// --------------------------------------------------------------------------------------------- P&L
/** Tolérance du contrôle de cohérence : le Data API arrondit ses montants à 4 décimales. */
const PNL_TOLERANCE = new D("0.0005");

/**
 * P&L : les valeurs publiées par Polymarket sont restituées TELLES QUELLES. Constat sur l'API réelle (2026-12-04) :
 *  - latent publié = current_value - entry_cost_usdc, donc HORS frais d'entrée ;
 *  - à la résolution, Polymarket passe les frais d'entrée en P&L réalisé (total = valeur - coût frais compris).
 * DTrader calcule à part, sans rien modifier, un résultat net frais compris = current_value - total_cost, seulement
 * s'il n'y a pas eu de sortie partielle (sinon le coût publié couvre aussi des parts vendues).
 */
export function explainPnl(p: Pick<UpstreamPosition, "current_value" | "entry_cost" | "total_cost" | "entry_fees" | "unrealized_pnl" | "realized_pnl" | "total_pnl" | "size" | "total_size">) {
  const value = dec(p.current_value);
  const entry = dec(p.entry_cost);
  const total = dec(p.total_cost);
  const unreal = dec(p.unrealized_pnl);
  const size = dec(p.size);
  const totalSize = dec(p.total_size);
  const partialExit = size !== null && totalSize !== null ? !size.eq(totalSize) : null;
  let net: string | null = null;
  let reason: string | null = null;
  if (value === null || total === null) reason = "valeur ou coût frais compris non publié";
  else if (partialExit === null) reason = "total_size non publié : sortie partielle impossible à exclure";
  else if (partialExit) reason = "sortie partielle : le coût publié couvre aussi des parts vendues";
  else net = value.minus(total).toFixed();
  let check: "coherent" | "ecart" | "non_verifiable" = "non_verifiable";
  if (unreal !== null && value !== null && entry !== null && partialExit === false) {
    check = unreal.minus(value.minus(entry)).abs().lte(PNL_TOLERANCE) ? "coherent" : "ecart";
  }
  return {
    published: { unrealized: p.unrealized_pnl, realized: p.realized_pnl, total: p.total_pnl },
    published_basis: "Polymarket : latent = valeur - coût d'entrée hors frais ; frais d'entrée passés en réalisé à la résolution",
    entry_fees: p.entry_fees,
    net_after_fees_calculated: net,
    net_formula: "current_value - total_cost (calcul DTrader, frais compris)",
    net_unavailable_reason: reason,
    published_unrealized_check: check
  };
}

// --------------------------------------------------------------------------------------------- pagination
type Cursor = { o: number; v: string };
export function encodePositionsCursor(c: Cursor): string {
  return Buffer.from(JSON.stringify(c)).toString("base64url");
}
export function decodePositionsCursor(raw: string | undefined, view: string): number {
  if (!raw) return 0;
  try {
    const c = JSON.parse(Buffer.from(raw, "base64url").toString("utf8")) as Partial<Cursor>;
    if (typeof c.o === "number" && Number.isSafeInteger(c.o) && c.o >= 0 && c.v === view) return c.o;
  } catch {
    // curseur illisible : refusé ci-dessous
  }
  throw new DTraderError("requete_invalide", "cursor invalide (ou obtenu pour une autre vue)");
}

export function paginate<T>(items: T[], offset: number, limit: number, view: string): { page: T[]; next_cursor: string | null } {
  const page = items.slice(offset, offset + limit);
  return { page, next_cursor: offset + limit < items.length ? encodePositionsCursor({ o: offset + limit, v: view }) : null };
}

// --------------------------------------------------------------------------------------------- enrichissement
export type AssetMetaRow = { asset_id: string; asset_type: string; market_id: string; event_id: string | null; outcome_label: string | null; question: string | null; condition_id: string | null };

/**
 * Cache négatif borné (processus) des condition_id introuvables ou en échec : évite de solliciter Gamma à chaque
 * lecture. Le cache positif est la table asset_meta (une ligne par asset, alimentée par les sources officielles).
 */
export class ConditionLookupCache {
  private readonly misses = new Map<string, number>();
  constructor(
    private readonly maxEntries = 1000,
    private readonly ttlMs = 15 * 60 * 1000
  ) {}
  isFresh(conditionId: string, now = Date.now()): boolean {
    const at = this.misses.get(conditionId.toLowerCase());
    if (at === undefined) return false;
    if (now - at > this.ttlMs) {
      this.misses.delete(conditionId.toLowerCase());
      return false;
    }
    return true;
  }
  remember(conditionId: string, now = Date.now()): void {
    const k = conditionId.toLowerCase();
    this.misses.delete(k);
    this.misses.set(k, now);
    while (this.misses.size > this.maxEntries) this.misses.delete(this.misses.keys().next().value as string);
  }
  get size(): number {
    return this.misses.size;
  }
}

/** Au plus 100 condition_id recherchés par appel (5 requêtes de 20) : latence et charge bornées. */
export const MAX_CONDITION_LOOKUPS = 100;

export async function loadAssetMeta(q: Queryable, assetIds: string[], conditionIds: string[]): Promise<{ byAsset: Map<string, AssetMetaRow>; byCondition: Map<string, AssetMetaRow> }> {
  const byAsset = new Map<string, AssetMetaRow>();
  const byCondition = new Map<string, AssetMetaRow>();
  if (assetIds.length === 0 && conditionIds.length === 0) return { byAsset, byCondition };
  const { rows } = await q.query<AssetMetaRow>(
    `SELECT asset_id, asset_type, market_id, event_id, outcome_label, question, condition_id FROM asset_meta
      WHERE asset_id = ANY($1) OR lower(condition_id) = ANY($2) ORDER BY updated_at`,
    [assetIds, conditionIds.map((c) => c.toLowerCase())]
  );
  for (const r of rows) {
    if (assetIds.includes(r.asset_id)) byAsset.set(r.asset_id, r);
    if (r.condition_id) byCondition.set(r.condition_id.toLowerCase(), r);
  }
  return { byAsset, byCondition };
}

/**
 * Complète asset_meta pour les positions dont l'asset n'y figure pas, depuis Gamma (listMarkets par condition_id,
 * marchés fermés compris). Une erreur de lecture n'interrompt rien : les champs restent ceux publiés par le Data API.
 */
export async function enrichPositionMeta(
  q: Queryable,
  market: MarketDataPort,
  positions: UpstreamPosition[],
  cache: ConditionLookupCache
): Promise<{ looked_up: number; found: number; failed: boolean; skipped_by_bound: number }> {
  const { byAsset } = await loadAssetMeta(q, positions.map((p) => p.asset_id), []);
  const wanted = [
    ...new Set(
      positions
        .filter((p) => !byAsset.has(p.asset_id) && p.condition_id && /^0x[0-9a-fA-F]{64}$/.test(p.condition_id) && !cache.isFresh(p.condition_id))
        .map((p) => p.condition_id!.toLowerCase())
    )
  ];
  const batch = wanted.slice(0, MAX_CONDITION_LOOKUPS);
  if (batch.length === 0) return { looked_up: 0, found: 0, failed: false, skipped_by_bound: 0 };
  let markets;
  try {
    markets = await market.getMarketsByConditionIds(batch);
  } catch {
    for (const c of batch) cache.remember(c);
    return { looked_up: batch.length, found: 0, failed: true, skipped_by_bound: wanted.length - batch.length };
  }
  const found = new Set<string>();
  for (const m of markets) {
    if (!m.condition_id || !batch.includes(m.condition_id.toLowerCase())) continue; // n'accepter que ce qui a été demandé
    found.add(m.condition_id.toLowerCase());
    for (const o of m.outcomes) await upsertAssetMeta(q, m, o.index);
  }
  for (const c of batch) if (!found.has(c)) cache.remember(c);
  return { looked_up: batch.length, found: found.size, failed: false, skipped_by_bound: wanted.length - batch.length };
}

/**
 * Fusion des métadonnées : la valeur publiée par le Data API est prioritaire et n'est jamais remplacée par null ;
 * asset_meta (source officielle Gamma) ne fait que compléter ce qui manque. Rien n'est inventé.
 */
export function presentLivePosition(p: UpstreamPosition, meta: { byAsset: Map<string, AssetMetaRow>; byCondition: Map<string, AssetMetaRow> }) {
  const m = meta.byAsset.get(p.asset_id) ?? null;
  const mc = p.condition_id ? (meta.byCondition.get(p.condition_id.toLowerCase()) ?? null) : null;
  const category = classifyPosition(p);
  const question = p.title ?? m?.question ?? mc?.question ?? null;
  const outcome = p.outcome ?? m?.outcome_label ?? null;
  const marketId = m?.market_id ?? mc?.market_id ?? null;
  const eventId = p.event_id ?? m?.event_id ?? mc?.event_id ?? null;
  return {
    ...p,
    question,
    outcome_label: outcome,
    market_id: marketId,
    event_id: eventId,
    asset_type: m?.asset_type ?? null,
    category,
    status_label: CATEGORY_LABELS[category],
    shares: p.size,
    invested_usd: p.total_cost ?? p.entry_cost,
    invested_basis: p.total_cost !== null ? "frais compris" : p.entry_cost !== null ? "hors frais" : null,
    pnl: explainPnl(p),
    metadata_source: {
      question: p.title ? "data_api" : question ? "asset_meta" : null,
      market_id: marketId ? "asset_meta" : null,
      event_id: p.event_id ? "data_api" : eventId ? "asset_meta" : null
    }
  };
}
export type PresentedLivePosition = ReturnType<typeof presentLivePosition>;
