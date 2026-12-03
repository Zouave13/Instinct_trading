import { ZodError } from "zod";
import { randomBytes } from "node:crypto";
import { D } from "../domain/decimal.js";
import { DTraderError } from "../domain/errors.js";
import type { Db } from "../persistence/db.js";
import type { Principal } from "../security/principals.js";
import { audit } from "../security/principals.js";
import { formatOrderNotification } from "../services/ledger.js";
import type { Actor, PlaceOrderInput } from "../services/order-service.js";
import { PlaceOrderSchema } from "../services/order-service.js";
import type { Services } from "../services/services.js";
import { buildReport } from "../workers/report.js";
import { fmtNum, untrusted } from "./format.js";

export type IncomingMessage = { updateId: number; chatId: string; userId: string; text: string };

export const HELP = [
  "DTrader - commandes (format strict) :",
  "/status - état, mode, santé",
  "/balance [paper|live] - solde",
  "/positions [paper|live] - positions",
  "/orders [active] - derniers ordres",
  "/fills - dernières exécutions",
  "/search <texte> - rechercher des marchés",
  "/market <market_id> - détail d'un marché",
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
    }
  ) {}

  isAuthorized(m: { chatId: string; userId: string }): boolean {
    return this.deps.allowedUserIds.includes(m.userId) && this.deps.allowedChatIds.includes(m.chatId);
  }

  private actor(m: IncomingMessage): Actor {
    return { principal: this.deps.principal, channel: "telegram", requestId: `tg_${m.updateId}`, label: `telegram:${m.userId}` };
  }

  /** Retourne le texte de réponse (ou null si le message doit être ignoré). */
  async handle(m: IncomingMessage): Promise<string | null> {
    if (!this.isAuthorized(m)) {
      await audit(this.deps.db, { actor: `telegram:${m.userId}`, action: "telegram.unauthorized", details: { chat_id: m.chatId } });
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
      if (err instanceof DTraderError) return `Refusé (${err.code}) : ${err.message}`;
      if (err instanceof ZodError) return `Paramètres invalides : ${err.issues.map((i) => `${i.path.join(".")} ${i.message}`).join(" ; ").slice(0, 300)}`;
      throw err;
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
          `Signer live : ${st.trading_configured ? st.signer_kind : "non configuré"}`,
          `Ordres incertains : ${st.unknown_orders}`,
          `Composants :\n${comps || "- (aucun heartbeat)"}`
        ].join("\n");
      }
      case "balance": {
        const b = await s.accounts.balance(this.accountArg(args));
        const tag = b.simulated ? "[PAPER - fictif] " : "";
        if (b.status === "unavailable") return `Solde indisponible : ${"reason" in b ? b.reason : "n/d"}`;
        return `${tag}Solde ${b.currency} : ${fmtNum(b.collateral)}\nRéservé (ordres actifs) : ${fmtNum(b.reserved_by_open_orders)}\nDisponible : ${fmtNum(b.available)}\nSource : ${b.source} @ ${b.as_of}${b.stale ? " (PÉRIMÉ)" : ""}`;
      }
      case "positions": {
        const p = await s.accounts.positions(this.accountArg(args));
        const rows = (p.positions as { asset_id: string; size: string; outcome_label?: string | null; outcome?: string | null; market_id?: string | null; mark_price?: string | null; current_price?: string | null }[]).slice(0, 20);
        if (rows.length === 0) return `${p.simulated ? "[PAPER] " : ""}Aucune position.`;
        return `${p.simulated ? "[PAPER] " : ""}Positions (${p.source}) :\n` + rows.map((r) => `- ${r.size} × ${untrusted(r.outcome_label ?? r.outcome ?? "?", 40)} (marché ${r.market_id ?? "?"}) prix ${fmtNum(r.mark_price ?? r.current_price ?? null)}`).join("\n");
      }
      case "orders": {
        const list = await s.accounts.listOrders(undefined, { state: args === "active" ? "active" : undefined, limit: 10 });
        if (list.orders.length === 0) return "Aucun ordre.";
        return list.orders.map((o) => `- ${o.state} ${o.side} ${o.quantity}@${o.limit_price} exéc ${o.filled_quantity} [${o.client_order_id}] ${o.order_uuid}`).join("\n");
      }
      case "fills": {
        const f = await s.accounts.listFills(undefined, { limit: 10 });
        if (f.fills.length === 0) return "Aucune exécution.";
        return f.fills.map((x) => `- ${x.side} ${x.quantity}@${x.price} ${x.settlement_status} (${x.matched_at})`).join("\n");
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
          ...mk.outcomes.map((o) => `Outcome ${o.index} ${untrusted(o.label, 30)} : ${o.asset_type ?? "?"} ${o.asset_id ?? "n/d"}`),
          `Résolution : ${mk.resolution.mechanism}`,
          mk.url ? `URL : ${mk.url}` : ""
        ].filter(Boolean).join("\n");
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
        const l = c.config.limits;
        return [
          `Config risque v${c.version} (par ${c.created_by})`,
          `Stratégies autorisées : ${c.config.allowed_strategies.join(", ") || "(aucune)"}`,
          `Whitelist marchés : ${c.config.whitelist.market_ids.length} | événements : ${c.config.whitelist.event_ids.length}`,
          `Max/ordre ${fmtNum(l.max_order_notional)} | marché ${fmtNum(l.max_market_exposure)} | événement ${fmtNum(l.max_event_exposure)} | total ${fmtNum(l.max_total_exposure)}`,
          `Ordres actifs max ${fmtNum(l.max_open_orders === null ? null : String(l.max_open_orders))} | perte jour max ${fmtNum(l.max_daily_loss)} | réserve ${l.min_cash_reserve}`,
          `Spread max ${fmtNum(l.max_spread)} | carnet max ${l.max_book_age_seconds}s | fin min ${l.min_seconds_to_end}s`,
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

  private accountArg(args: string): "paper" | "live" | undefined {
    return args === "paper" || args === "live" ? args : undefined;
  }

  private async prepareOrder(m: IncomingMessage, args: string): Promise<string> {
    const parts = args.split(/\s+/);
    if (parts.length !== 6) return "Usage : /order <market_id> <outcome:0|1|yes|no> <buy|sell> <prix> <quantité> <strategy_id>";
    const [marketId, outcomeArg, side, price, qty, strategy] = parts as [string, string, string, string, string, string];
    if (!/^\d{1,30}$/.test(marketId)) return "market_id invalide";
    if (side !== "buy" && side !== "sell") return "side : buy ou sell";
    const r = await this.deps.services.markets.getMarket(this.deps.principal.id, marketId);
    const outcomes = r.market.outcomes;
    const idx = outcomeArg === "yes" ? 0 : outcomeArg === "no" ? 1 : /^\d$/.test(outcomeArg) ? Number(outcomeArg) : -1;
    const outcome = outcomes[idx];
    if (!outcome?.asset_id) return "Outcome invalide ou identifiant de trading indisponible pour ce marché.";
    const input: PlaceOrderInput = PlaceOrderSchema.parse({
      client_order_id: `tg-${String(m.updateId).padStart(12, "0")}`,
      market_id: marketId,
      asset_id: outcome.asset_id,
      discovery_ref: r.discovery_ref,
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
      `Ordre LIMITE ${side.toUpperCase()} ${qty} × « ${untrusted(outcome.label, 30)} » @ ${price} (≈ ${notional} pUSD)\nMarché [${marketId}] ${untrusted(r.market.question, 150)}\n${outcome.asset_type} ${outcome.asset_id}`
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

