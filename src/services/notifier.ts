import { randomUUID } from "node:crypto";
import type { Queryable } from "../persistence/db.js";

export const EVENT_TYPES = [
  "order.updated",
  "fill.updated",
  "market.resolved",
  "oracle.dispute_detected",
  "price.moved",
  "risk.triggered",
  "system.degraded"
] as const;
export type EventType = (typeof EVENT_TYPES)[number];

/**
 * Outbox transactionnelle : les événements et notifications sont écrits dans la MÊME transaction
 * que le changement d'état qui les cause. La livraison (callback HTTPS, Telegram) est asynchrone.
 */
export class Notifier {
  constructor(
    private readonly opts: {
      callbacksEnabled: boolean;
      alertChatId: string | null;
    }
  ) {}

  /** Enregistre un événement (toujours consultable via GET /v1/events). Idempotent par dedupeKey. */
  async emit(q: Queryable, type: EventType, data: Record<string, unknown>, dedupeKey: string | null): Promise<string | null> {
    const eventId = randomUUID();
    const occurredAt = new Date().toISOString();
    const payload = { event_id: eventId, type, occurred_at: occurredAt, data };
    const { rows } = await q.query<{ event_id: string }>(
      `INSERT INTO event_outbox (event_id, type, payload, dedupe_key, status)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (dedupe_key) DO NOTHING
       RETURNING event_id`,
      [eventId, type, JSON.stringify(payload), dedupeKey, this.opts.callbacksEnabled ? "pending" : "disabled"]
    );
    return rows[0]?.event_id ?? null;
  }

  /**
   * Message Telegram vers le chat d'alerte configuré (texte brut, jamais de secret).
   * Priorité d'envoi : « alerte » (santé, réconciliation, ordre incertain, actions d'administration) avant
   * « info » (rapports, marchés, réponses aux commandes) avant « ordre » (cycle de vie des ordres).
   * Rafale : au-delà de TELEGRAM_ORDER_FLOOD_THRESHOLD notifications d'ordres en attente pour le chat, les
   * notifications d'ordres « regroupables » ne sont plus mises en file une par une ; un seul message de
   * synthèse par minute le signale (la source de vérité reste /orders, /fills et GET /v1/events). Les
   * alertes, les exécutions (fills) et les réponses ne sont jamais regroupées.
   */
  async telegram(
    q: Queryable,
    text: string,
    dedupeKey: string | null,
    opts: { chatId?: string; priority?: TelegramPriority; coalescible?: boolean } = {}
  ): Promise<"queued" | "coalesced" | "skipped"> {
    const target = opts.chatId ?? this.opts.alertChatId;
    if (!target) return "skipped";
    const priority = TELEGRAM_PRIORITY[opts.priority ?? "info"];
    if (opts.coalescible && priority === TELEGRAM_PRIORITY.ordre) {
      const { rows } = await q.query<{ n: number }>(
        `SELECT COUNT(*)::int AS n FROM telegram_outbox WHERE status = 'pending' AND chat_id = $1 AND priority = $2`,
        [target, priority]
      );
      if ((rows[0]?.n ?? 0) >= TELEGRAM_ORDER_FLOOD_THRESHOLD) {
        const minute = new Date().toISOString().slice(0, 16);
        await q.query(
          `INSERT INTO telegram_outbox (chat_id, text, dedupe_key, priority) VALUES ($1, $2, $3, $4)
           ON CONFLICT (dedupe_key) DO NOTHING`,
          [
            target,
            `Rafale d'ordres (${minute.replace("T", " ")} UTC) : plus de ${TELEGRAM_ORDER_FLOOD_THRESHOLD} notifications d'ordres en attente d'envoi. ` +
              "Les notifications suivantes (reçu, ouvert, rejeté, annulé, expiré) sont regroupées ; les exécutions et les alertes restent envoyées. " +
              "Détail : /orders, /fills. Si la rafale n'est pas voulue : /pause.",
            `tg:flood:${target}:${minute}`,
            TELEGRAM_PRIORITY.info
          ]
        );
        return "coalesced";
      }
    }
    await q.query(
      `INSERT INTO telegram_outbox (chat_id, text, dedupe_key, priority) VALUES ($1, $2, $3, $4)
       ON CONFLICT (dedupe_key) DO NOTHING`,
      [target, text.slice(0, 4000), dedupeKey, priority]
    );
    return "queued";
  }
}

export type TelegramPriority = "alerte" | "info" | "ordre";
export const TELEGRAM_PRIORITY: Record<TelegramPriority, number> = { alerte: 0, info: 1, ordre: 2 };
/** Nombre de notifications d'ordres en attente (par chat) au-delà duquel elles sont regroupées. */
export const TELEGRAM_ORDER_FLOOD_THRESHOLD = 20;
