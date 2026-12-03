import { D } from "./decimal.js";
import type { Dec } from "./decimal.js";
import type { BookLevel } from "../polymarket/types.js";

/**
 * Modèle de fill PAPER (version « paper_model_v1 »), volontairement conservateur :
 *
 * 1. À la soumission, la partie « marketable » d'un ordre limite s'exécute contre la liquidité AFFICHÉE
 *    du côté opposé, niveau par niveau, aux prix du carnet, sans dépasser la limite
 *    (BUY : asks <= limite ; SELL : bids >= limite). Rôle taker, frais taker appliqués.
 * 2. Le reliquat repose dans le carnet. Il ne s'exécute QUE si le marché traverse strictement la limite
 *    (BUY : un ask apparaît strictement SOUS la limite ; SELL : un bid strictement AU-DESSUS).
 *    Un prix qui TOUCHE la limite n'est PAS un fill (position dans la file inconnue).
 *    Quantité exécutée = min(reliquat, quantité affichée au-delà de la limite) au prix limite, rôle maker, sans frais.
 * 3. Chaque instantané de carnet (hash) ne peut produire qu'un fill par ordre (dédoublonnage).
 * Limites connues : pas de file d'attente, pas d'impact de marché, pas de latence, pas d'échec de règlement.
 */
export const PAPER_MODEL_VERSION = "paper_model_v1";

export type SimFill = { price: string; quantity: string; role: "taker" | "maker" };

export function simulateMarketable(side: "buy" | "sell", limit: Dec, quantity: Dec, book: { bids: BookLevel[]; asks: BookLevel[] }): SimFill[] {
  const levels = side === "buy" ? book.asks : book.bids;
  const fills: SimFill[] = [];
  let remaining = quantity;
  for (const lvl of levels) {
    if (remaining.lte(0)) break;
    const p = new D(lvl.price);
    const crosses = side === "buy" ? p.lte(limit) : p.gte(limit);
    if (!crosses) break; // niveaux triés : le suivant ne croise pas non plus
    const take = D.min(new D(lvl.size), remaining);
    if (take.lte(0)) continue;
    fills.push({ price: p.toFixed(), quantity: take.toFixed(), role: "taker" });
    remaining = remaining.minus(take);
  }
  return fills;
}

/** Vrai si l'ordre croiserait le carnet (utilisé pour refuser un post_only qui serait taker). */
export function wouldCross(side: "buy" | "sell", limit: Dec, book: { bids: BookLevel[]; asks: BookLevel[] }): boolean {
  if (side === "buy") {
    const a = book.asks[0];
    return a !== undefined && new D(a.price).lte(limit);
  }
  const b = book.bids[0];
  return b !== undefined && new D(b.price).gte(limit);
}

export function simulateRestingTradeThrough(
  side: "buy" | "sell",
  limit: Dec,
  remaining: Dec,
  book: { bids: BookLevel[]; asks: BookLevel[] }
): SimFill | null {
  if (remaining.lte(0)) return null;
  const levels = side === "buy" ? book.asks : book.bids;
  let available = new D(0);
  for (const lvl of levels) {
    const p = new D(lvl.price);
    const through = side === "buy" ? p.lt(limit) : p.gt(limit);
    if (!through) break;
    available = available.plus(lvl.size);
  }
  if (available.lte(0)) return null;
  const qty = D.min(available, remaining);
  return { price: limit.toFixed(), quantity: qty.toFixed(), role: "maker" };
}
