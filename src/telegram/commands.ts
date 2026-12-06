import { ZodError } from "zod";
import { randomBytes } from "node:crypto";
import { D } from "../domain/decimal.js";
import { DTraderError } from "../domain/errors.js";
import type { Db } from "../persistence/db.js";
import type { Principal } from "../security/principals.js";
import { audit } from "../security/principals.js";
import { formatOrderNotification, presentOrder } from "../services/ledger.js";
import type { Actor, PlaceOrderInput } from "../services/order-service.js";
import { PlaceOrderSchema } from "../services/order-service.js";
import type { Services } from "../services/services.js";
import { summarizePolicy } from "../risk/config.js";
import { buildReport } from "../workers/report.js";
import { fmtNum, untrusted } from "./format.js";

import type { PositionView } from "../services/positions.js";
import { POSITION_VIEWS } from "../services/positions.js";

const VIEW_ALIASES: Record<string, PositionView> = {
  ouvertes: "ouvertes", ouverte: "ouvertes", open: "ouvertes",
  resolues: "resolues", resolue: "resolues", resolved: "resolues",
  a_reclamer: "a_reclamer", reclamer: "a_reclamer", redeem: "a_reclamer", redeemable: "a_reclamer",
  toutes: "toutes", tout: "toutes", all: "toutes"
};
const VIEW_TITLES: Record<PositionView, string> = { ouvertes: "ouvertes", resolues: "résolues", a_reclamer: "à réclamer", toutes: "détenues (toutes)" };
/** Montant en dollars (pUSD) ; « n/d » si absent ; signe explicite pour un P&L. */
function usd(v: string | null | undefined, signed = false): string {
  if (v === null || v === undefined || !/^-?\d+(\.\d+)?$/.test(v)) return "n/d";
  const x = new D(v).toDecimalPlaces(4);
  return `${signed && x.gt(0) ? "+" : ""}${x.toFixed()} $`;
}
type PositionLine = {
  question: string | null; outcome_label: string | null; shares: string | null; avg_price?: string | null; average_price?: string | null;
  current_price?: string | null; mark_price?: string | null; current_value?: string | null; mark_value?: string | null; invested_usd: string | null;
  unrealized_pnl: string | null; total_pnl?: string | null; status?: string | null; status_label: string; category: string;
  invested_basis?: string | null;
  pnl?: {
    published: { unrealized: string | null; realized: string | null; total: string | null };
    entry_fees: string | null; net_after_fees_calculated: string | null; net_unavailable_reason: string | null; published_unrealized_check: string;
  };
  market_id: string | null; event_id?: string | null; slug?: string | null;
};
type PositionsReply = {
  simulated: boolean; status?: string; reason?: string; total_in_view?: number; held_total?: number; counts?: Record<string, number>;
  complete?: boolean; incomplete_reason?: string | null; missing_market_id?: number; next_cursor?: string | null; positions: PositionLine[];
  read?: {
    origin: "live" | "cache"; fetched_at: string; age_seconds: number; stale: boolean; backoff_until: string | null;
    last_error: { kind?: string; http_status?: number | null } | null;
  };
};

type PositionsData = {
  state: string; age_seconds?: number | null; last_read_at?: string | null; consecutive_failures?: number;
  last_error?: { kind?: string; http_status?: number | null } | null;
  incident?: { opened_at: string; episodes: number; alerted: boolean; degraded_since: string | null } | null;
  usage?: { decision_portefeuille?: { autorisee: boolean; raisons: string[] } };
};

/** /status : état réel des positions Polymarket et ce qu'il autorise (jamais masqué par le regroupement des alertes). */
function positionsLine(p: PositionsData | undefined): string {
  if (!p || p.state === "non_configure") return "Positions Polymarket : wallet non configuré";
  const age = p.age_seconds === null || p.age_seconds === undefined ? "aucune lecture" : `lues il y a ${p.age_seconds < 120 ? `${p.age_seconds} s` : `${Math.round(p.age_seconds / 60)} min`}`;
  const err = p.consecutive_failures && p.last_error?.kind ? ` ; ${p.consecutive_failures} échec(s) en cours (${p.last_error.kind}${p.last_error.http_status ? ` HTTP ${p.last_error.http_status}` : ""})` : "";
  const inc = p.incident
    ? `\nIncident de notification ouvert depuis ${p.incident.opened_at.slice(11, 19)} UTC (${p.incident.episodes} épisode(s)${p.incident.alerted ? ", alerte envoyée" : ""}) : n'interdit aucune opération`
    : "";
  const dec = p.usage?.decision_portefeuille;
  const decision = dec ? `\nDécisions dépendant des positions : ${dec.autorisee ? "possibles" : `À SUSPENDRE (${dec.raisons.join(" ; ")})`}` : "";
  return `Positions Polymarket : ${p.state.toUpperCase()}, ${age}${err}${inc}${decision}`;
}

/** Fraîcheur de la lecture Polymarket des positions : âge toujours affiché, lecture périmée signalée en tête. */
function readFreshness(read: PositionsReply["read"]): string | null {
  if (!read) return null;
  const age = read.age_seconds < 120 ? `${read.age_seconds} s` : `${Math.round(read.age_seconds / 60)} min`;
  if (read.stale) {
    const e = read.last_error;
    const cause = e?.kind ? ` [cause : ${e.kind}${e.http_status ? ` HTTP ${e.http_status}` : ""}]` : "";
    const retry = read.backoff_until ? ` ; nouvel essai après ${read.backoff_until.slice(11, 19)} UTC` : "";
    return `PÉRIMÉ : lecture Polymarket impossible maintenant${cause} ; dernière lecture il y a ${age} (${read.fetched_at})${retry}. Ne pas décider sur ces chiffres.`;
  }
  return `Lecture Polymarket il y a ${age}${read.origin === "cache" ? " (cache partagé)" : ""}.`;
}

export type IncomingMessage = { updateId: number; chatId: string; userId: string; text: string; chatType?: string };

const UNAVAILABLE = new Set(["upstream_indisponible", "donnees_perimees", "rate_limited", "erreur_interne"]);

const SETTLEMENT_LABELS: Record<string, string> = {
  matched: "exécuté, règlement en cours",
  mined: "exécuté, transaction minée",
  confirmed: "exécuté et RÉGLÉ",
  retrying: "exécuté, règlement en nouvel essai",
  failed: "RÈGLEMENT ÉCHOUÉ (non comptabilisé)",
  simulated: "simulé (paper)"
};

/** Menu Telegram (setMyCommands) : mêmes commandes que l'aide. */
export const BOT_COMMANDS: { command: string; description: string }[] = [
  { command: "help", description: "Aide et syntaxe des commandes" },
  { command: "status", description: "Mode, pause, signer, santé des composants" },
  { command: "balance", description: "Solde (cash, réservé, disponible)" },
  { command: "strategies", description: "Résultats par stratégie (journal DTrader)" },
  { command: "positions", description: "Positions : /positions [ouvertes|resolues|a_reclamer|toutes] [page]" },
  { command: "orders", description: "Ordres : /orders [active] [page]" },
  { command: "track", description: "Suivi d'un ordre : /track id" },
  { command: "fills", description: "Exécutions et règlement : /fills [page]" },
  { command: "search", description: "Rechercher des marchés : /search texte" },
  { command: "market", description: "Détail : /market market_id" },
  { command: "price", description: "Prix : /price market_id yes|no" },
  { command: "book", description: "Carnet : /book market_id yes|no" },
  { command: "order", description: "Ordre LIMIT (confirmation requise)" },
  { command: "cancel", description: "Annuler un ordre" },
  { command: "pause", description: "Bloquer les nouveaux ordres (n'annule rien)" },
  { command: "resume", description: "Reprendre le trading" },
  { command: "cancel_all", description: "Annuler tous les ordres actifs (confirmation)" },
  { command: "risk", description: "Limites de risque actives" },
  { command: "report", description: "Rapport immédiat" },
  { command: "mode", description: "Changer de mode (confirmation)" }
];

export const HELP = [
  "DTrader - commandes (format strict) :",
  "/status - état, mode, santé",
  "/balance [paper|live] - solde",
  "/strategies [live|paper] - attribution par stratégie (flux, réalisé des assets refermés)",
  "/positions [live|paper] [ouvertes|resolues|a_reclamer|toutes] [page] - positions (ouvertes par défaut, 8 par page)",
  "/orders [active] [page] - ordres (10 par page) avec leur client_order_id",
  "/track <client_order_id|order_uuid|order_id> - détail et suivi d'un ordre",
  "/fills [page] - exécutions et état de règlement (10 par page)",
  "/search <texte> - rechercher des marchés",
  "/market <market_id> - détail d'un marché",
  "/price <market_id> <outcome:0|1|yes|no> - meilleur bid/ask, midpoint, spread, dernier échange",
  "/book <market_id> <outcome:0|1|yes|no> - carnet (5 niveaux de chaque côté)",
  "/order <market_id> <outcome:0|1|yes|no> <buy|sell> <prix> <quantité> <strategy_id> - prépare un ordre LIMITE (confirmation requise)",
  "/confirm <code> - confirme une action préparée",
  "/cancel <order_uuid|order_id|client_order_id> - annule un ordre",
  "/pause [raison] - suspend les nouveaux ordres (n'annule rien)",
  "/resume - reprend le trading",
  "/cancel_all - annule tous les ordres actifs (confirmation requise ; ne liquide aucune position)",
  "/risk - limites de risque actives",
  "/report - rapport immédiat",
  "/mode <read_only|paper|live> - change de mode (confirmation requise)"
].join("\n");

/**
 * Traitement des commandes Telegram. Autorisation : user_id ET chat_id doivent figurer dans les listes
 * autorisées. Les commandes appellent les MÊMES services que l'API HTTP.
 */
export class TelegramCommands {
  constructor(
    private readonly deps: {
      db: Db;
      services: Services;
      principal: Principal;
      allowedUserIds: string[];
      allowedChatIds: string[];
      logger?: { error: (obj: unknown, msg: string) => void };
    }
  ) {}

  /** Utilisateur ET chat autorisés, et conversation privée uniquement (aucun groupe, canal ou forum). */
  isAuthorized(m: { chatId: string; userId: string; chatType?: string }): boolean {
    return m.chatType === "private" && this.deps.allowedUserIds.includes(m.userId) && this.deps.allowedChatIds.includes(m.chatId);
  }

  private actor(m: IncomingMessage): Actor {
    return { principal: this.deps.principal, channel: "telegram", requestId: `tg_${m.updateId}`, label: `telegram:${m.userId}` };
  }

  /** Retourne le texte de réponse (ou null si le message doit être ignoré). */
  async handle(m: IncomingMessage): Promise<string | null> {
    if (!this.isAuthorized(m)) {
      await audit(this.deps.db, { actor: `telegram:${m.userId}`, action: "telegram.unauthorized", details: { chat_id: m.chatId, chat_type: m.chatType ?? null } });
      return null; // aucune réponse à un inconnu
    }
    const text = m.text.trim();
    const match = /^\/([a-z_]+)(?:@[A-Za-z0-9_]+)?(?:\s+([\s\S]*))?$/.exec(text);
    if (!match) return "Commande non reconnue. Seules les commandes structurées sont acceptées.\n\n" + HELP;
    const cmd = match[1]!;
    const args = (match[2] ?? "").trim();
    try {
      return await this.dispatch(m, cmd, args);
    } catch (err) {
      if (err instanceof DTraderError) {
        // Source indisponible : ce n'est pas un refus métier ; aucune action n'a été effectuée.
        if (UNAVAILABLE.has(err.code)) {
          const up = (err.details?.upstream ?? null) as { kind?: string; http_status?: number | null; retry_after_seconds?: number | null } | null;
          const cause = up?.kind ? ` [cause : ${up.kind}${up.http_status ? ` HTTP ${up.http_status}` : ""}${up.retry_after_seconds ? `, reprise dans ${up.retry_after_seconds} s` : ""}]` : "";
          return `Indisponible (${err.code}) : ${err.message}${cause}\nAucune action effectuée. Réessayer plus tard.`;
        }
        if (err.code === "operation_non_supportee") return `Non pris en charge pour ce compte (${err.code}) : ${err.message}\nAucune action effectuée.`;
        return `Refusé (${err.code}) : ${err.message}`;
      }
      if (err instanceof ZodError) return `Paramètres invalides : ${err.issues.map((i) => `${i.path.join(".")} ${i.message}`).join(" ; ").slice(0, 300)}\nAucune action effectuée.`;
      this.deps.logger?.error({ err, update_id: m.updateId }, "commande Telegram en échec");
      return `Erreur interne (référence tg_${m.updateId}). Aucune action effectuée.`;
    }
  }

  private async dispatch(m: IncomingMessage, cmd: string, args: string): Promise<string> {
    const s = this.deps.services;
    const actor = this.actor(m);
    switch (cmd) {
      case "start":
      case "help":
        return HELP;
      case "status": {
        const st = await s.status();
        const comps = (st.components as { component: string; status: string; updated_at: string }[])
          .map((c) => `- ${c.component} : ${c.status} (${c.updated_at})`)
          .join("\n");
        return [
          `Mode : ${st.mode}${st.paused ? ` (PAUSE : ${st.paused_reason ?? ""})` : ""}`,
          `Config risque : v${st.risk_config_version}`,
          `Wallet : ${(st.polymarket as { wallet_address: string | null }).wallet_address ?? "non configuré"} | signer : ${st.trading_configured ? `${st.signer_kind} (${(st.polymarket as { wallet_type: string | null }).wallet_type ?? "?"})` : "non configuré"}`,
          `Soumission live : ${(st.live_submission as { enabled: boolean }).enabled ? "ACTIVE" : "bloquée"}${(st.live_submission as { blocking_reasons: string[] }).blocking_reasons.length ? `\n- ${(st.live_submission as { blocking_reasons: string[] }).blocking_reasons.slice(0, 8).join("\n- ")}` : ""}`,
          `Ordres incertains : ${st.unknown_orders}`,
          positionsLine(st.positions_data as PositionsData | undefined),
          `Composants :\n${comps || "- (aucun heartbeat)"}`
        ].join("\n");
      }
      case "balance": {
        const b = await s.accounts.balance(this.accountArg(args));
        const tag = b.simulated ? "[PAPER - fictif] " : "[COMPTE RÉEL] ";
        if (b.status === "unavailable") return `Solde indisponible : ${"reason" in b ? b.reason : "n/d"}`;
        if (!("open_orders_view" in b)) {
          return `${tag}Solde ${b.currency} : ${fmtNum(b.collateral)}\nRéservé (ordres DTrader actifs) : ${fmtNum(b.reserved_by_open_orders)}\nDisponible : ${fmtNum(b.available)}\nSource : ${b.source} @ ${b.as_of}${b.stale ? " (PÉRIMÉ)" : ""}`;
        }
        const v = b.open_orders_view;
        const err = b.open_orders_error;
        const lines = [`${tag}Solde ${b.currency} : ${fmtNum(b.collateral)}`, `Réservé (ordres DTrader actifs) : ${fmtNum(b.reserved_by_open_orders)}`];
        if (err || !v) lines.push(`Ordres hors DTrader : INCONNUS (${err ? `${err.code} : ${err.message}` : "lecture impossible"})`);
        else if (v.complete) lines.push(`Ordres hors DTrader : ${fmtNum(b.committed_by_external_orders)} engagés (${b.external_open_orders} ordre(s))`);
        else lines.push(`Ordres hors DTrader : au moins ${fmtNum(b.committed_by_external_orders)} engagés (${b.external_open_orders} ordre(s) visibles) - vue PARTIELLE`);
        if (b.available_certainty === "certain") lines.push(`Disponible : ${fmtNum(b.available)}`);
        else if (b.available_certainty === "majorant") lines.push(`Disponible : au plus ${fmtNum(b.available_upper_bound)} (NON garanti : vue partielle des ordres ouverts)`);
        else lines.push("Disponible : INCONNU (ordres ouverts non lisibles)");
        if (v) {
          lines.push(`Périmètre : ${v.method} (${v.scope === "wallet" ? "tous les signers du wallet" : "ordres passés avec les identifiants API de DTrader"})${v.api_keys !== null ? ` ; ${v.api_keys} identifiant(s) API sur le compte` : ""}`);
          for (const l of v.limits) lines.push(`Limite : ${l}`);
        }
        if (!v?.complete) lines.push("Nouvelles soumissions live : bloquées tant que les ordres ouverts ne sont pas vérifiables en totalité.");
        lines.push(`Source : ${b.source} @ ${b.as_of}${b.stale ? " (PÉRIMÉ)" : ""}`);
        return lines.join("\n");
      }
      case "positions":
        return this.positions(args);
      case "strategies": {
        const r = await s.accounts.strategies(this.accountArg(args));
        if (r.strategies.length === 0) return `${r.simulated ? "[PAPER] " : "[COMPTE RÉEL] "}Aucune stratégie dans le journal DTrader.`;
        const lines = r.strategies.slice(0, 15).map((x) =>
          `- ${untrusted(x.strategy_id, 40)} : ${x.orders.total} ordre(s) (${x.orders.active} actif(s), ${x.orders.filled} exécuté(s), ${x.orders.partially_filled} partiel(s), ${x.orders.rejected} rejeté(s)${x.orders.unknown ? `, ${x.orders.unknown} INCERTAIN(S)` : ""})\n` +
          `  achats ${x.flows.bought_cost} $ | ventes ${x.flows.sold_proceeds} $ | frais ${x.flows.fees ?? `inconnus (barème ≈ ${x.flows.fees_estimated_from_schedule ?? "?"})`} $ | réalisé (assets refermés) ${x.realized_pnl_closed_assets ?? "n/d"} $ | assets ouverts ${x.open_assets}`
        );
        return [`${r.simulated ? "[PAPER] " : "[COMPTE RÉEL] "}Stratégies (journal DTrader, flux et non gains latents) :`, ...lines, "Latent : /positions. Limites d'attribution : GET /v1/strategies."].join("\n");
      }
      case "orders": {
        const parts = args.split(/\s+/).filter(Boolean);
        const active = parts.includes("active");
        const pageArg = parts.find((x) => x !== "active");
        if (pageArg !== undefined && !/^[1-9]$|^10$/.test(pageArg)) return "Usage : /orders [active] [page 1-10]";
        const page = pageArg ? Number(pageArg) : 1;
        const list = await s.accounts.listOrders(undefined, { state: active ? "active" : undefined, limit: page * 10 + 1 });
        const rows = list.orders.slice((page - 1) * 10, page * 10);
        if (rows.length === 0) return page === 1 ? `Aucun ordre${active ? " actif" : ""}.` : "Aucun ordre sur cette page.";
        const more = list.orders.length > page * 10 ? `\nSuite : /orders${active ? " active" : ""} ${page + 1}` : "";
        return rows
          .map((o) => `${o.simulated ? "[PAPER] " : ""}${o.state} ${o.side.toUpperCase()} ${o.quantity} @ ${o.limit_price} | exécuté ${o.filled_quantity}, restant ${o.remaining_quantity}\n  /track ${o.client_order_id}`)
          .join("\n") + more;
      }
      case "track": {
        if (!args || args.includes(" ")) return "Usage : /track <client_order_id|order_uuid|order_id>";
        const row = /^[0-9a-f]{8}-[0-9a-f-]{27}$|^0x[0-9a-fA-F]{64}$|^paper:/.test(args) ? await s.orders.findOrder(args) : await s.orders.findByClientOrderId(args);
        const o = presentOrder(row);
        const fills = await this.deps.db.query<{ settlement_status: string; n: string; qty: string }>(
          "SELECT settlement_status, COUNT(*) AS n, SUM(quantity) AS qty FROM fills WHERE order_uuid = $1 GROUP BY settlement_status ORDER BY settlement_status",
          [row.id]
        );
        return [
          `${o.simulated ? "[PAPER]" : "[LIVE]"} Ordre ${o.state}${o.cancel_state ? ` | annulation : ${o.cancel_state}` : ""}${o.reconcile_state !== "none" ? ` | réconciliation : ${o.reconcile_state}` : ""}`,
          `${o.side.toUpperCase()} ${o.quantity} × « ${untrusted(o.outcome_label, 30)} » @ ${o.limit_price} (marché ${o.market_id}, ${o.time_in_force}${o.post_only ? ", post-only" : ""})`,
          `Exécuté ${o.filled_quantity}${o.average_fill_price ? ` @ moy. ${o.average_fill_price}` : ""} | restant ${o.remaining_quantity} | frais ${o.fees_paid ?? `inconnus (barème ≈ ${o.fees_estimated_from_schedule ?? "?"})`}`,
          fills.rows.length ? `Exécutions : ${fills.rows.map((f) => `${f.n} × ${SETTLEMENT_LABELS[f.settlement_status] ?? f.settlement_status} (${new D(f.qty).toFixed()} parts)`).join(" ; ")}` : "Exécutions : aucune",
          o.reject_code ? `Motif : ${o.reject_code} - ${untrusted(o.reject_reason, 200)}` : "",
          `client_order_id ${o.client_order_id}`,
          `order_uuid ${o.order_uuid}`,
          `order_id ${o.order_id ?? "(pas encore attribué)"}`,
          `Créé ${o.created_at} | mis à jour ${o.updated_at}`,
          o.state === "unknown" ? "Issue incertaine : aucune resoumission automatique ; réconciliation en cours." : ""
        ].filter(Boolean).join("\n");
      }
      case "fills": {
        if (args && !/^([1-9]|10)$/.test(args)) return "Usage : /fills [page 1-10]";
        const page = args ? Number(args) : 1;
        const f = await s.accounts.listFills(undefined, { limit: page * 10 + 1 });
        const rows = f.fills.slice((page - 1) * 10, page * 10);
        if (rows.length === 0) return page === 1 ? "Aucune exécution." : "Aucune exécution sur cette page.";
        const more = f.fills.length > page * 10 ? `\nSuite : /fills ${page + 1}` : "";
        return rows
          .map((x) => `${x.side.toUpperCase()} ${x.quantity} @ ${x.price}${x.fee ? ` (frais ${x.fee})` : ""} — ${SETTLEMENT_LABELS[x.settlement_status] ?? x.settlement_status}\n  ${x.matched_at}${x.client_order_id ? ` | /track ${x.client_order_id}` : ""}`)
          .join("\n") + more;
      }
      case "search": {
        if (args.length < 2 || args.length > 120) return "Usage : /search <texte de 2 à 120 caractères>";
        const r = await s.markets.search(this.deps.principal.id, args, 8, false);
        if (r.markets.length === 0) return "Aucun marché actif trouvé.";
        return "Résultats (textes Polymarket, non vérifiés) :\n" + r.markets.map((mk) => `- [${mk.market_id}] ${untrusted(mk.question, 120)} | bid ${fmtNum(mk.indicative_prices.best_bid)} ask ${fmtNum(mk.indicative_prices.best_ask)}`).join("\n");
      }
      case "market": {
        if (!/^\d{1,30}$/.test(args)) return "Usage : /market <market_id numérique>";
        const r = await s.markets.getMarket(this.deps.principal.id, args);
        const mk = r.market;
        return [
          `[${mk.market_id}] ${untrusted(mk.question, 200)}`,
          `Statut : ${mk.status.closed ? "fermé" : mk.status.accepting_orders ? "accepte les ordres" : "n'accepte pas d'ordres"} | fin ${fmtNum(mk.end_date)}`,
          `Protocole ${fmtNum(mk.protocol_version)} | tick ${fmtNum(mk.trading.tick_size)} | min ${fmtNum(mk.trading.min_order_size)} parts`,
          ...mk.outcomes.map((o) => `Issue ${o.index}${o.index === 0 ? " (= yes)" : o.index === 1 ? " (= no)" : ""} « ${untrusted(o.label, 30)} » : ${o.asset_type ?? "?"} ${o.asset_id ?? "n/d"}`),
          `Résolution : ${mk.resolution.mechanism}`,
          `Règles (extrait, texte Polymarket non vérifié) : ${untrusted(mk.rules_text, 600)}`,
          mk.url ? `Règles complètes : ${mk.url}` : ""
        ].filter(Boolean).join("\n");
      }
      case "price": {
        const o = await this.resolveOutcome(args, "/price");
        if (typeof o === "string") return o;
        const p = await s.markets.getPrice({ asset_id: o.assetId });
        return [
          `[${o.marketId}] ${untrusted(o.question, 120)} — « ${untrusted(o.label, 30)} »`,
          `Bid ${fmtNum(p.best_bid)} | Ask ${fmtNum(p.best_ask)} | Mid ${fmtNum(p.midpoint)} | Spread ${fmtNum(p.spread)}`,
          `Dernier échange ${fmtNum(p.last_trade_price)}${p.last_trade_side ? ` (${p.last_trade_side})` : ""}`,
          `Carnet ${p.as_of ? `@ ${p.as_of}` : "horodatage inconnu"}${p.stale ? " (PÉRIMÉ)" : ""}`
        ].join("\n");
      }
      case "book": {
        const o = await this.resolveOutcome(args, "/book");
        if (typeof o === "string") return o;
        const b = await s.markets.getBook({ asset_id: o.assetId }, 5);
        const lv = (l: { price: string; size: string }[]) => (l.length ? l.map((x) => `${x.price} × ${x.size}`).join("\n") : "(vide)");
        return [
          `[${o.marketId}] « ${untrusted(o.label, 30)} » | tick ${fmtNum(b.tick_size)} | min ${fmtNum(b.min_order_size)} parts`,
          `ASKS (vente) :\n${lv([...b.asks].reverse())}`,
          `BIDS (achat) :\n${lv(b.bids)}`,
          `Spread ${fmtNum(b.spread)} | ${b.as_of ? `@ ${b.as_of}` : "horodatage inconnu"}${b.stale ? " (PÉRIMÉ)" : ""}`
        ].join("\n");
      }
      case "order":
        return this.prepareOrder(m, args);
      case "confirm":
        return this.confirm(m, args);
      case "cancel": {
        if (!args) return "Usage : /cancel <order_uuid|order_id|client_order_id>";
        const input = /^[0-9a-f-]{36}$|^0x[0-9a-fA-F]{64}$|^paper:/.test(args) ? { order_id: args } : { client_order_id: args };
        const r = await s.orders.cancel(actor, input);
        return `Annulation : ${r.cancel}\n` + formatOrderNotification(r.order, null);
      }
      case "pause":
        await s.admin.pause(actor, args ? args.slice(0, 200) : null);
        return "Trading en PAUSE. Les ordres ouverts restent ouverts (utiliser /cancel_all pour annuler).";
      case "resume":
        await s.admin.resume(actor);
        return "Trading repris.";
      case "cancel_all":
        return this.createPending(m, { type: "cancel_all" }, "Annuler TOUS les ordres actifs du mode courant (aucune position ne sera liquidée).");
      case "risk": {
        const c = await s.admin.getRiskConfig();
        const p = summarizePolicy(c.config);
        const l = c.config.limits;
        return [
          `Politique v${c.version} (par ${c.created_by}, ${c.created_at.slice(0, 10)})${c.comment ? ` : ${untrusted(c.comment, 120)}` : ""}`,
          p.text,
          `Plafonds métier actifs : ${p.business_limits_active.length ? p.business_limits_active.join(", ") : "aucun"}`,
          `Réserve de cash : ${l.min_cash_reserve === "0" ? "aucune (frais et engagements existants toujours déduits)" : l.min_cash_reserve}`,
          p.technical_note,
          `Alerte prix : ${c.config.price_alert.threshold} sur ${c.config.price_alert.window_seconds}s (cooldown ${c.config.price_alert.cooldown_seconds}s)`
        ].join("\n");
      }
      case "report":
        return buildReport(this.deps.db, s, null);
      case "mode": {
        if (!["read_only", "paper", "live"].includes(args)) return "Usage : /mode <read_only|paper|live>";
        if (args === "live") {
          const gate = await s.liveGate.evaluate(true);
          if (!gate.can_activate) return "Live impossible :\n- " + gate.blocking_reasons.join("\n- ");
        }
        return this.createPending(m, { type: "mode", mode: args }, `Passer en mode ${args}.`);
      }
      default:
        return "Commande inconnue.\n\n" + HELP;
    }
  }

  /** « <market_id> <0|1|yes|no> » -> issue du marché (asset_id vérifié par la lecture du marché). */
  private async resolveOutcome(args: string, usage: string): Promise<string | { marketId: string; assetId: string; label: string; question: string; discoveryRef: string }> {
    const parts = args.split(/\s+/).filter(Boolean);
    if (parts.length !== 2 || !/^\d{1,30}$/.test(parts[0]!)) return `Usage : ${usage} <market_id> <outcome:0|1|yes|no>`;
    const [marketId, outcomeArg] = parts as [string, string];
    const r = await this.deps.services.markets.getMarket(this.deps.principal.id, marketId);
    const idx = outcomeArg === "yes" ? 0 : outcomeArg === "no" ? 1 : /^\d$/.test(outcomeArg) ? Number(outcomeArg) : -1;
    const outcome = r.market.outcomes[idx];
    if (!outcome?.asset_id) return "Outcome invalide ou identifiant de trading indisponible pour ce marché.";
    return { marketId, assetId: outcome.asset_id, label: outcome.label, question: r.market.question ?? "", discoveryRef: r.discovery_ref };
  }

  /**
   * /positions [live|paper] [ouvertes|resolues|a_reclamer|toutes] [page] : vue « ouvertes » par défaut, 8 par page.
   * Parts détenues et dollars investis sont toujours distingués ; un champ absent est affiché « n/d », jamais deviné.
   */
  private async positions(args: string): Promise<string> {
    const usage = "Usage : /positions [live|paper] [ouvertes|resolues|a_reclamer|toutes] [page]";
    let account: "paper" | "live" | undefined;
    let view: PositionView = "ouvertes";
    let page = 1;
    for (const t of args.split(/\s+/).filter(Boolean)) {
      const k = t.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
      if (k === "live" || k === "paper") account = k;
      else if (VIEW_ALIASES[k]) view = VIEW_ALIASES[k];
      else if (/^[1-9]\d?$/.test(k)) page = Number(k);
      else return usage;
    }
    const perPage = 8;
    const r = (await this.deps.services.accounts.positions(account, { view, limit: perPage, offset: (page - 1) * perPage })) as unknown as PositionsReply;
    if (r.status === "unavailable") return `Positions live indisponibles : ${r.reason === "wallet_non_configure" ? "adresse du wallet non configurée (POLYMARKET_WALLET_ADDRESS)" : (r.reason ?? "n/d")}.`;
    const pages = Math.max(1, Math.ceil((r.total_in_view ?? 0) / perPage));
    if (r.simulated) {
      if (r.positions.length === 0) return page === 1 ? "[PAPER] Aucune position." : "[PAPER] Aucune position sur cette page.";
      const lines = r.positions.map((p, i) => [
        `${(page - 1) * perPage + i + 1}. « ${untrusted(p.question, 90)} » - ${untrusted(p.outcome_label, 30)}`,
        `   ${fmtNum(p.shares)} parts | prix moyen ${fmtNum(p.average_price)} | prix actuel ${fmtNum(p.mark_price)}`,
        `   Valeur ${usd(p.mark_value)} | investi ${usd(p.invested_usd)} | P&L latent ${usd(p.unrealized_pnl, true)}`,
        `   Marché ${p.market_id ?? "n/d"}`
      ].join("\n"));
      return [`[PAPER] Positions (ledger fictif) - page ${page}/${pages}`, ...lines, r.next_cursor ? `Suite : /positions paper ${page + 1}` : ""].filter(Boolean).join("\n");
    }
    const c = r.counts ?? ({} as Record<string, number>);
    const resolved = (c.resolue_a_reclamer ?? 0) + (c.resolue_perdue ?? 0) + (c.resolue_valeur_inconnue ?? 0);
    const head = [
      `[COMPTE RÉEL] Positions ${VIEW_TITLES[view]} : ${r.total_in_view ?? 0} - page ${page}/${pages}`,
      `Détenues : ${r.held_total ?? 0} (${c.ouverte ?? 0} ouverte(s), ${resolved} résolue(s) dont ${c.resolue_a_reclamer ?? 0} à réclamer, ${c.statut_inconnu ?? 0} au statut inconnu)`
    ];
    const freshness = readFreshness(r.read);
    if (freshness) head.push(freshness);
    if (r.complete === false) head.push(`ATTENTION : liste incomplète (${r.incomplete_reason ?? "pagination interrompue"}) ; compteurs partiels.`);
    if (r.positions.length === 0) {
      head.push(page === 1 ? "Aucune position dans cette vue." : "Aucune position sur cette page.");
    }
    const body = r.positions.map((p, i) => {
      const ref = p.market_id ? `marché ${p.market_id}` : `ID marché inconnu${p.slug ? ` (slug ${untrusted(p.slug, 60)})` : ""}`;
      const x = p.pnl;
      const realized = x?.published.realized ?? null;
      const published =
        realized !== null && /^-?\d+(\.\d+)?$/.test(realized) && !new D(realized).isZero()
          ? `P&L publié ${usd(x?.published.total, true)} (latent ${usd(x?.published.unrealized, true)}, réalisé ${usd(realized, true)})`
          : `P&L publié ${usd(x?.published.unrealized ?? p.unrealized_pnl, true)} (hors frais)`;
      const net = x?.net_after_fees_calculated ? `net calculé ${usd(x.net_after_fees_calculated, true)} (frais compris)` : `net calculé n/d${x?.net_unavailable_reason ? ` (${x.net_unavailable_reason})` : ""}`;
      const gap = x?.published_unrealized_check === "ecart" ? " | ÉCART publié/calculé : à vérifier" : "";
      const invested = `investi ${usd(p.invested_usd)}${p.invested_basis === "frais compris" && p.pnl?.entry_fees ? ` (dont frais ${usd(p.pnl.entry_fees)})` : p.invested_basis === "hors frais" ? " (hors frais)" : ""}`;
      return [
        `${(page - 1) * perPage + i + 1}. « ${untrusted(p.question, 90)} » - ${untrusted(p.outcome_label, 30)}`,
        `   ${fmtNum(p.shares)} parts | prix moyen ${fmtNum(p.avg_price)} | prix actuel ${fmtNum(p.current_price)}`,
        `   Valeur ${usd(p.current_value)} | ${invested}`,
        `   ${published} | ${net}${gap}`,
        `   Statut : ${p.status_label}${p.category === "statut_inconnu" ? ` (reçu : ${untrusted(p.status, 20)})` : ""} | ${ref}${p.event_id ? ` | événement ${p.event_id}` : ""}`
      ].join("\n");
    });
    const foot: string[] = [];
    if ((r.missing_market_id ?? 0) > 0) foot.push(`${r.missing_market_id} position(s) détenue(s) sans ID de marché (enrichissement Gamma indisponible) : référence = slug.`);
    if (r.positions.length > 0) foot.push("P&L publié = chiffres Polymarket (latent hors frais d'entrée). Net calculé = valeur - investi frais compris (DTrader).");
    if (r.next_cursor) foot.push(`Suite : /positions ${view} ${page + 1}`);
    foot.push(`Vues : ${POSITION_VIEWS.filter((v) => v !== view).map((v) => `/positions ${v}`).join(" | ")}`);
    return [...head, ...body, ...foot].join("\n");
  }

  private accountArg(args: string): "paper" | "live" | undefined {
    return args === "paper" || args === "live" ? args : undefined;
  }

  private async prepareOrder(m: IncomingMessage, args: string): Promise<string> {
    const parts = args.split(/\s+/);
    if (parts.length !== 6) return "Usage : /order <market_id> <outcome:0|1|yes|no> <buy|sell> <prix> <quantité> <strategy_id>";
    const [marketId, outcomeArg, side, price, qty, strategy] = parts as [string, string, string, string, string, string];
    if (side !== "buy" && side !== "sell") return "side : buy ou sell";
    const o = await this.resolveOutcome(`${marketId} ${outcomeArg}`, "/order");
    if (typeof o === "string") return o;
    const input: PlaceOrderInput = PlaceOrderSchema.parse({
      client_order_id: `tg-${String(m.updateId).padStart(12, "0")}`,
      market_id: marketId,
      asset_id: o.assetId,
      discovery_ref: o.discoveryRef,
      side,
      limit_price: price,
      quantity: qty,
      strategy_id: strategy,
      decision_id: `telegram-${m.userId}-${m.updateId}`
    });
    const notional = /^\d+(\.\d+)?$/.test(price) && /^\d+(\.\d+)?$/.test(qty) ? new D(price).mul(qty).toFixed() : "?";
    return this.createPending(
      m,
      { type: "order", input },
      `Ordre LIMITE ${side.toUpperCase()} ${qty} × « ${untrusted(o.label, 30)} » @ ${price} (≈ ${notional} pUSD)\nMarché [${marketId}] ${untrusted(o.question, 150)}\nasset_id ${o.assetId}`
    );
  }

  private async createPending(m: IncomingMessage, action: Record<string, unknown>, summary: string): Promise<string> {
    const code = randomBytes(4).toString("hex").toUpperCase();
    await this.deps.db.query(
      `INSERT INTO telegram_pending_actions (code, chat_id, user_id, action, expires_at) VALUES ($1, $2, $3, $4, now() + interval '2 minutes')`,
      [code, m.chatId, m.userId, JSON.stringify(action)]
    );
    return `${summary}\n\nPour confirmer dans les 2 minutes : /confirm ${code}`;
  }

  private async confirm(m: IncomingMessage, args: string): Promise<string> {
    if (!/^[0-9A-F]{8}$/.test(args)) return "Usage : /confirm <code à 8 caractères>";
    const { rows } = await this.deps.db.query<{ action: Record<string, unknown> }>(
      `UPDATE telegram_pending_actions SET consumed_at = now()
        WHERE code = $1 AND chat_id = $2 AND user_id = $3 AND consumed_at IS NULL AND expires_at > now()
        RETURNING action`,
      [args, m.chatId, m.userId]
    );
    const action = rows[0]?.action;
    if (!action) return "Code inconnu, expiré ou déjà utilisé.";
    const actor = this.actor(m);
    const s = this.deps.services;
    if (action.type === "order") {
      const res = await s.orders.placeOrder(actor, PlaceOrderSchema.parse(action.input));
      const warn = res.body.warning ? `\nATTENTION : ${res.body.warning.message}` : "";
      return formatOrderNotification(res.body.order, null) + warn;
    }
    if (action.type === "cancel_all") {
      const r = await s.orders.cancelAll(actor);
      return `Annulation globale (${r.mode}) : ${r.attempted} ordre(s)\n` + r.results.map((x) => `- ${x.order_uuid} : ${x.result}`).join("\n");
    }
    if (action.type === "mode") {
      const st = await s.admin.setMode(actor, action.mode as "read_only" | "paper" | "live", action.mode === "live" ? "ACTIVER-LIVE" : undefined);
      return `Mode actuel : ${st.mode}`;
    }
    return "Action inconnue.";
  }
}

