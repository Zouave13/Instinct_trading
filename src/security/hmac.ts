import { createHmac, timingSafeEqual } from "node:crypto";

/**
 * Signature des callbacks : v1 = HMAC-SHA256(secret, "<timestamp>.<event_id>.<corps brut>") en hexadécimal.
 * En-têtes : X-DTrader-Event-Id, X-DTrader-Event-Type, X-DTrader-Timestamp (secondes Unix), X-DTrader-Signature: v1=<hex>.
 */
export function signCallback(secret: string, timestamp: number, eventId: string, body: string): string {
  return "v1=" + createHmac("sha256", secret).update(`${timestamp}.${eventId}.${body}`).digest("hex");
}

/**
 * Vérification côté récepteur (Instinct) : signature à temps constant, fenêtre de 5 minutes,
 * et refus des event_id déjà vus (protection contre le rejeu).
 */
export function verifyCallback(opts: {
  secret: string;
  headers: { eventId: string | undefined; timestamp: string | undefined; signature: string | undefined };
  rawBody: string;
  nowSeconds?: number;
  toleranceSeconds?: number;
  seen: { has(id: string): boolean; add(id: string): unknown };
}): { ok: true } | { ok: false; reason: "missing_headers" | "stale" | "bad_signature" | "replay" } {
  const { eventId, timestamp, signature } = opts.headers;
  if (!eventId || !timestamp || !signature || !/^\d{1,12}$/.test(timestamp)) return { ok: false, reason: "missing_headers" };
  const now = opts.nowSeconds ?? Math.floor(Date.now() / 1000);
  if (Math.abs(now - Number(timestamp)) > (opts.toleranceSeconds ?? 300)) return { ok: false, reason: "stale" };
  const expected = Buffer.from(signCallback(opts.secret, Number(timestamp), eventId, opts.rawBody));
  const given = Buffer.from(signature);
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) return { ok: false, reason: "bad_signature" };
  if (opts.seen.has(eventId)) return { ok: false, reason: "replay" };
  opts.seen.add(eventId);
  return { ok: true };
}
