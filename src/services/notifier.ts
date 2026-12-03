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

  /** Message Telegram vers le chat d'alerte configuré (texte brut, jamais de secret). */
  async telegram(q: Queryable, text: string, dedupeKey: string | null, chatId?: string): Promise<void> {
    const target = chatId ?? this.opts.alertChatId;
    if (!target) return;
    await q.query(
      `INSERT INTO telegram_outbox (chat_id, text, dedupe_key) VALUES ($1, $2, $3)
       ON CONFLICT (dedupe_key) DO NOTHING`,
      [target, text.slice(0, 4000), dedupeKey]
    );
  }
}
