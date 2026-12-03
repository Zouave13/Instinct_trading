// Vérification d'un callback DTrader côté Instinct (Node.js >= 18, sans dépendance).
// En-têtes reçus : x-dtrader-event-id, x-dtrader-event-type, x-dtrader-timestamp, x-dtrader-signature ("v1=<hex>").
// Signature : HMAC-SHA256(secret, `${timestamp}.${event_id}.${corps brut}`), en hexadécimal.
// Le secret est lu depuis l'environnement ou le coffre d'Instinct : jamais dans le code, un journal ou un message.
import { createHmac, timingSafeEqual } from "node:crypto";

const TOLERANCE_SECONDS = 300;

/**
 * @param {{ secret: string, headers: Record<string, string | undefined>, rawBody: string, seen: { has(id: string): boolean, add(id: string): unknown }, nowSeconds?: number }} p
 * @returns {{ ok: true, event: object } | { ok: false, reason: "missing_headers" | "stale" | "bad_signature" | "replay" | "bad_body" }}
 */
export function verifyDtraderCallback({ secret, headers, rawBody, seen, nowSeconds = Math.floor(Date.now() / 1000) }) {
  const h = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
  const eventId = h["x-dtrader-event-id"];
  const ts = h["x-dtrader-timestamp"];
  const sig = h["x-dtrader-signature"];
  if (!eventId || !ts || !sig || !/^\d{1,12}$/.test(ts) || !sig.startsWith("v1=")) return { ok: false, reason: "missing_headers" };
  // 1. Fraîcheur (limite la fenêtre de rejeu).
  if (Math.abs(nowSeconds - Number(ts)) > TOLERANCE_SECONDS) return { ok: false, reason: "stale" };
  // 2. Signature sur le corps BRUT (avant tout JSON.parse), comparée en temps constant.
  const expected = createHmac("sha256", secret).update(`${ts}.${eventId}.${rawBody}`).digest();
  const given = Buffer.from(sig.slice(3), "hex");
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return { ok: false, reason: "bad_signature" };
  // 3. Anti-rejeu : chaque event_id n'est traité qu'une fois (stockage persistant conseillé, au moins 10 minutes).
  if (seen.has(eventId)) return { ok: false, reason: "replay" };
  let event;
  try {
    event = JSON.parse(rawBody);
  } catch {
    return { ok: false, reason: "bad_body" };
  }
  if (event.event_id !== eventId) return { ok: false, reason: "bad_body" };
  seen.add(eventId);
  return { ok: true, event };
}

// Démonstration : node examples/verify-callback.mjs (secret fictif, aucun appel réseau).
if (import.meta.url === `file://${process.argv[1]}`) {
  const secret = "exemple-de-secret-fictif-pour-demonstration-uniquement";
  const body = JSON.stringify({ event_id: "0b6f5a52-1c1e-4a39-9a51-3f3b8c2f7d10", type: "order.updated", occurred_at: new Date().toISOString(), data: {} });
  const ts = String(Math.floor(Date.now() / 1000));
  const signature = "v1=" + createHmac("sha256", secret).update(`${ts}.0b6f5a52-1c1e-4a39-9a51-3f3b8c2f7d10.${body}`).digest("hex");
  const headers = { "X-DTrader-Event-Id": "0b6f5a52-1c1e-4a39-9a51-3f3b8c2f7d10", "X-DTrader-Timestamp": ts, "X-DTrader-Signature": signature };
  const seen = new Set();
  console.log("1er envoi :", verifyDtraderCallback({ secret, headers, rawBody: body, seen }).ok);
  console.log("rejeu     :", verifyDtraderCallback({ secret, headers, rawBody: body, seen }).reason);
  console.log("falsifié  :", verifyDtraderCallback({ secret, headers, rawBody: body + " ", seen: new Set() }).reason);
}
