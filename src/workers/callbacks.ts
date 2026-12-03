import { Agent, request } from "undici";
import type { Logger } from "../observability/logger.js";
import type { Db } from "../persistence/db.js";
import { signCallback } from "../security/hmac.js";
import { resolveSafe, SsrfError } from "../security/ssrf.js";
import type { Resolver } from "../security/ssrf.js";
import type { Notifier } from "../services/notifier.js";

export const MAX_CALLBACK_ATTEMPTS = 10;

export type HttpPoster = (url: URL, pinned: { address: string; family: 4 | 6 }, headers: Record<string, string>, body: string) => Promise<number>;

/** POST HTTPS vers une adresse épinglée (anti DNS-rebinding), sans redirection, délai borné, réponse ignorée. */
export const undiciPoster: HttpPoster = async (url, pinned, headers, body) => {
  const agent = new Agent({
    connect: {
      lookup: (_host: string, opts: { all?: boolean }, cb: (err: Error | null, address: string | { address: string; family: number }[], family?: number) => void) => {
        if (opts?.all) cb(null, [{ address: pinned.address, family: pinned.family }]);
        else cb(null, pinned.address, pinned.family);
      }
    },
    headersTimeout: 10_000,
    bodyTimeout: 10_000,
    connectTimeout: 10_000
  });
  try {
    const res = await request(url, { method: "POST", headers, body, dispatcher: agent });
    await res.body.dump({ limit: 64 * 1024 }).catch(() => undefined);
    return res.statusCode;
  } finally {
    await agent.close();
  }
};

/**
 * Livraison des événements (outbox) vers l'URL configurée par l'administrateur : HMAC, horodatage,
 * réessais bornés avec backoff exponentiel, file morte (dead) + alerte Telegram.
 */
export class CallbackDelivery {
  constructor(
    private readonly deps: {
      db: Db;
      url: string;
      secret: string;
      allowPrivate: boolean;
      notifier: Notifier;
      logger: Logger;
      poster?: HttpPoster;
      resolver?: Resolver;
    }
  ) {}

  async deliverBatch(max = 20): Promise<{ delivered: number; failed: number }> {
    const { db } = this.deps;
    const { rows } = await db.query<{ event_id: string; type: string; payload: unknown; attempts: number }>(
      `SELECT event_id, type, payload, attempts FROM event_outbox WHERE status = 'pending' AND next_attempt_at <= now() ORDER BY seq LIMIT $1`,
      [max]
    );
    let delivered = 0;
    let failed = 0;
    const url = new URL(this.deps.url);
    for (const ev of rows) {
      const body = JSON.stringify(ev.payload);
      const ts = Math.floor(Date.now() / 1000);
      const headers = {
        "content-type": "application/json",
        "user-agent": "dtrader-callbacks/1",
        "x-dtrader-event-id": ev.event_id,
        "x-dtrader-event-type": ev.type,
        "x-dtrader-timestamp": String(ts),
        "x-dtrader-signature": signCallback(this.deps.secret, ts, ev.event_id, body)
      };
      let error: string | null = null;
      try {
        const pinned = await resolveSafe(url.hostname, this.deps.allowPrivate, this.deps.resolver);
        const status = await (this.deps.poster ?? undiciPoster)(url, pinned, headers, body);
        if (status < 200 || status >= 300) error = `HTTP ${status}`;
      } catch (err) {
        error = err instanceof SsrfError ? `ssrf: ${err.message}` : err instanceof Error ? err.name : "erreur";
      }
      if (!error) {
        await db.query("UPDATE event_outbox SET status = 'delivered', delivered_at = now(), attempts = attempts + 1, last_error = NULL WHERE event_id = $1", [ev.event_id]);
        delivered++;
        continue;
      }
      failed++;
      const attempts = ev.attempts + 1;
      const dead = attempts >= MAX_CALLBACK_ATTEMPTS || error.startsWith("ssrf:");
      await db.query(
        `UPDATE event_outbox SET attempts = $2, last_error = $3, status = $4,
                next_attempt_at = now() + make_interval(secs => $5::double precision)
          WHERE event_id = $1`,
        [ev.event_id, attempts, error.slice(0, 200), dead ? "dead" : "pending", Math.min(3600, 10 * 2 ** attempts)]
      );
      if (dead) {
        await this.deps.notifier.telegram(db, `Callback Instinct en file morte (${ev.type}, ${ev.event_id}) : ${error.slice(0, 100)}`, `tg:dead:${ev.event_id}`, { priority: "alerte" });
      }
    }
    return { delivered, failed };
  }
}
