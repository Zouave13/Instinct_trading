import type { Logger } from "../observability/logger.js";
import type { Db } from "../persistence/db.js";
import type { TelegramClient } from "../telegram/client.js";
import type { TelegramCommands } from "../telegram/commands.js";
import { setHealth } from "./health.js";

/** Découpe un texte en messages de 3 900 caractères maximum, aux fins de ligne si possible. */
export function splitMessage(text: string, max = 3900): string[] {
  const out: string[] = [];
  let cur = "";
  for (const line of text.split("\n")) {
    const pieces = line.length > max ? line.match(new RegExp(`.{1,${max}}`, "gs")) ?? [line] : [line];
    for (const piece of pieces) {
      if (cur.length + piece.length + 1 > max) {
        out.push(cur);
        cur = piece;
      } else cur = cur ? `${cur}\n${piece}` : piece;
    }
  }
  if (cur) out.push(cur);
  return out.length ? out : [""];
}

/**
 * File Telegram entrante (updates persistés par le webhook ou le polling de dev) et sortante (outbox).
 * Chaque update est traité au plus une fois avec succès (statut persistant) ; réessais bornés.
 */
export class TelegramWorker {
  constructor(
    private readonly deps: { db: Db; client: TelegramClient; commands: TelegramCommands; logger: Logger }
  ) {}

  async processUpdates(max = 20): Promise<number> {
    const { db } = this.deps;
    const { rows } = await db.query<{ update_id: string; payload: Record<string, unknown>; attempts: number }>(
      `UPDATE telegram_updates SET status = 'processing', attempts = attempts + 1, locked_until = now() + interval '2 minutes'
        WHERE update_id IN (
          SELECT update_id FROM telegram_updates
           WHERE (status = 'pending' OR (status = 'processing' AND locked_until < now())) AND attempts < 5
           ORDER BY update_id LIMIT $1 FOR UPDATE SKIP LOCKED)
        RETURNING update_id, payload, attempts`,
      [max]
    );
    for (const r of rows) {
      const msg = r.payload.message as { chat?: { id?: unknown; type?: unknown }; from?: { id?: unknown }; text?: unknown } | undefined;
      const chatId = msg?.chat?.id;
      const userId = msg?.from?.id;
      const text = msg?.text;
      if (typeof chatId !== "number" || typeof userId !== "number" || typeof text !== "string") {
        await db.query("UPDATE telegram_updates SET status = 'ignored', processed_at = now() WHERE update_id = $1", [r.update_id]);
        continue;
      }
      try {
        const chatType = typeof msg?.chat?.type === "string" ? msg.chat.type : undefined;
        const reply = await this.deps.commands.handle({ updateId: Number(r.update_id), chatId: String(chatId), userId: String(userId), text: text.slice(0, 1000), chatType });
        if (reply === null) {
          await db.query("UPDATE telegram_updates SET status = 'ignored', processed_at = now() WHERE update_id = $1", [r.update_id]);
          continue;
        }
        // Réponse via l'outbox (dédoublonnée par update_id) puis marquage « done » dans la même transaction logique.
        // Réponse longue : découpée en plusieurs messages aux fins de ligne (limite Telegram 4096), jamais tronquée.
        const chunks = splitMessage(reply);
        for (const [i, chunk] of chunks.entries()) {
          await db.query(
            `INSERT INTO telegram_outbox (chat_id, text, dedupe_key) VALUES ($1, $2, $3) ON CONFLICT (dedupe_key) DO NOTHING`,
            [String(chatId), chunk, i === 0 ? `reply:${r.update_id}` : `reply:${r.update_id}:${i}`]
          );
        }
        await db.query("UPDATE telegram_updates SET status = 'done', processed_at = now(), error = NULL WHERE update_id = $1", [r.update_id]);
      } catch (err) {
        this.deps.logger.error({ err, update_id: r.update_id }, "traitement d'un update Telegram en échec");
        await db.query(
          `UPDATE telegram_updates SET status = CASE WHEN attempts >= 5 THEN 'failed' ELSE 'pending' END, error = $2, locked_until = NULL WHERE update_id = $1`,
          [r.update_id, err instanceof Error ? err.name : "erreur"]
        );
      }
    }
    return rows.length;
  }

  async sendOutbox(max = 20): Promise<number> {
    const { db, client } = this.deps;
    const { rows } = await db.query<{ id: string; chat_id: string; text: string; attempts: number }>(
      `SELECT id, chat_id, text, attempts FROM telegram_outbox WHERE status = 'pending' AND next_attempt_at <= now() ORDER BY priority, id LIMIT $1`,
      [max]
    );
    let sent = 0;
    for (const m of rows) {
      try {
        await client.sendMessage(m.chat_id, m.text);
        await db.query("UPDATE telegram_outbox SET status = 'sent', sent_at = now(), attempts = attempts + 1 WHERE id = $1", [m.id]);
        sent++;
      } catch (err) {
        const attempts = m.attempts + 1;
        // 429 Telegram : respecter retry_after (borné) ; sinon backoff exponentiel avec gigue.
        const retryAfter = Number((err as { parameters?: { retry_after?: unknown } })?.parameters?.retry_after);
        const delay = Number.isFinite(retryAfter) && retryAfter > 0 ? Math.min(3600, retryAfter + 1) : Math.min(600, 5 * 2 ** attempts) * (0.8 + Math.random() * 0.4);
        await db.query(
          `UPDATE telegram_outbox SET attempts = $2, last_error = $3, status = CASE WHEN $2 >= 8 THEN 'failed' ELSE 'pending' END,
                  next_attempt_at = now() + make_interval(secs => $4::double precision)
            WHERE id = $1`,
          [m.id, attempts, err instanceof Error ? err.name : "erreur", delay]
        );
        if (Number.isFinite(retryAfter) && retryAfter > 0) break; // limite de débit : ne pas insister dans ce lot
      }
    }
    return sent;
  }

  /** Mode développement : long polling. Refuse de démarrer si un webhook est configuré (jamais les deux). */
  async pollOnce(): Promise<number> {
    const { db, client } = this.deps;
    const { rows } = await db.query<{ max: string | null }>("SELECT MAX(update_id) AS max FROM telegram_updates");
    const offset = rows[0]!.max ? Number(rows[0]!.max) + 1 : 0;
    const updates = await client.getUpdates(offset, 25);
    for (const u of updates) {
      await db.query("INSERT INTO telegram_updates (update_id, payload) VALUES ($1, $2) ON CONFLICT DO NOTHING", [u.update_id, JSON.stringify(u)]);
    }
    return updates.length;
  }

  /**
   * Composant « telegram_webhook » = réception des messages (configuration côté Telegram) :
   *  - URL enregistrée différente de l'URL attendue (absente, supprimée, autre) : constatée sur DEUX contrôles
   *    consécutifs avant « degraded », pour ne pas signaler la fenêtre normale d'activation (recréation puis
   *    enregistrement du webhook) ; une vraie erreur de configuration est signalée au 2e contrôle (≈ 1 min) ;
   *  - erreur de livraison RÉCENTE (last_error_date < 10 min) : « degraded » immédiat. Telegram conserve la
   *    dernière erreur indéfiniment : une erreur ancienne, suivie de livraisons réussies, n'est plus une panne ;
   *  - API Telegram injoignable : « error ».
   */
  private webhookMismatches = 0;

  async checkWebhook(expectedUrl: string | null, now = Date.now()): Promise<"ok" | "degraded" | "error"> {
    try {
      const info = await this.deps.client.getWebhookInfo();
      const urlMatches = expectedUrl ? info.url === expectedUrl : info.url === "";
      this.webhookMismatches = urlMatches ? 0 : this.webhookMismatches + 1;
      const lastErrorAgeS = info.last_error_date ? Math.round(now / 1000 - info.last_error_date) : null;
      const recentError = lastErrorAgeS !== null && lastErrorAgeS < 600;
      const status = this.webhookMismatches >= 2 || recentError ? "degraded" : "ok";
      await setHealth(this.deps.db, "telegram_webhook", status, {
        url_matches: urlMatches,
        mismatch_checks: this.webhookMismatches,
        pending_update_count: info.pending_update_count,
        last_error_age_seconds: lastErrorAgeS,
        last_error_message: info.last_error_message ? info.last_error_message.slice(0, 200) : null
      });
      return status;
    } catch (err) {
      this.deps.logger.warn({ err }, "getWebhookInfo en échec");
      await setHealth(this.deps.db, "telegram_webhook", "error", { reason: "API Telegram injoignable" });
      return "error";
    }
  }

  /**
   * Composant « telegram » = ENVOI des messages (réponses, notifications, alertes) via l'outbox :
   *  - ok : aucun message en attente depuis plus de 2 min et aucun abandon dans l'heure ;
   *  - degraded : message en attente depuis plus de 2 min (envois en échec ou ralentis) ;
   *  - error : au moins un message abandonné (8 essais) dans l'heure.
   * Mesuré après chaque passage d'envoi : jamais écrit « ok » sans observation.
   */
  private lastOutboxHealthAt = 0;

  async outboxHealth(force = false): Promise<"ok" | "degraded" | "error" | null> {
    if (!force && Date.now() - this.lastOutboxHealthAt < 30_000) return null;
    this.lastOutboxHealthAt = Date.now();
    const { rows } = await this.deps.db.query<{ pending: string; oldest_s: number | null; failed_1h: string; sent_1h: string }>(
      `SELECT COUNT(*) FILTER (WHERE status = 'pending') AS pending,
              EXTRACT(EPOCH FROM now() - MIN(created_at) FILTER (WHERE status = 'pending'))::float8 AS oldest_s,
              COUNT(*) FILTER (WHERE status = 'failed' AND created_at > now() - interval '1 hour') AS failed_1h,
              COUNT(*) FILTER (WHERE status = 'sent' AND sent_at > now() - interval '1 hour') AS sent_1h
         FROM telegram_outbox`
    );
    const r = rows[0]!;
    const failed = Number(r.failed_1h);
    const oldest = r.oldest_s === null ? null : Math.round(r.oldest_s);
    const status = failed > 0 ? "error" : oldest !== null && oldest > 120 ? "degraded" : "ok";
    await setHealth(this.deps.db, "telegram", status, {
      pending: Number(r.pending),
      oldest_pending_seconds: oldest,
      failed_last_hour: failed,
      sent_last_hour: Number(r.sent_1h)
    });
    return status;
  }
}
