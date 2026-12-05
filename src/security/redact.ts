/**
 * Masquage des secrets dans les journaux et messages d'erreur.
 * - valeurs de secrets enregistrées au démarrage (tokens, secrets de webhook, clés) ;
 * - motifs génériques : token de bot Telegram dans les URLs, en-têtes Bearer, tokens DTrader.
 */
const registered = new Set<string>();

export function registerSecret(value: string | null | undefined): void {
  if (value && value.length >= 8) registered.add(value);
}

const PATTERNS: Array<[RegExp, string]> = [
  [/bot\d{3,}:[A-Za-z0-9_-]{20,}/g, "bot[REDACTED]"],
  [/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [REDACTED]"],
  [/dtr_[A-Za-z0-9_-]{43}/g, "dtr_[REDACTED]"]
];
// Note : une clé privée hex (0x + 64 hex) a la même forme qu'un order hash ou un condition id ;
// elle n'est donc pas masquée par motif mais par valeur (registerSecret) au chargement du signer.

export function redactString(input: string): string {
  let out = input;
  for (const secret of registered) {
    if (out.includes(secret)) out = out.split(secret).join("[REDACTED]");
  }
  for (const [re, repl] of PATTERNS) out = out.replace(re, repl);
  return out;
}

/** Masque récursivement les chaînes d'un objet (copie). */
export function redactDeep(value: unknown, depth = 0): unknown {
  if (depth > 8) return "[depth]";
  if (typeof value === "string") return redactString(value);
  if (Array.isArray(value)) return value.map((v) => redactDeep(v, depth + 1));
  if (value instanceof Error) return sanitizeError(value);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (/^(authorization|x-telegram-bot-api-secret-token|cookie|set-cookie|private_?key|secret|password|passphrase|token)$/i.test(k)) {
        out[k] = "[REDACTED]";
      } else {
        out[k] = redactDeep(v, depth + 1);
      }
    }
    return out;
  }
  return value;
}

/**
 * Erreur -> objet journalisable SANS SECRET. Liste blanche explicite : type, message et pile (masqués, bornés),
 * champs diagnostiques primitifs (code, statut, opération…), classification amont (kind, http_status,
 * retry_after_seconds, sdk_error), chaîne de causes (au plus 6 niveaux, assez pour une erreur réseau de fetch) et
 * erreurs agrégées (au plus 3), même traitement. Aucune autre propriété n'est copiée : jamais d'objet
 * requête/réponse, d'en-têtes ou de corps du SDK.
 */
const MAX_CAUSE_DEPTH = 6;
const MAX_MESSAGE = 1000;
const MAX_STACK_LINES = 8;
const MAX_AGGREGATED = 3;
const PRIMITIVE_FIELDS = ["code", "errno", "syscall", "status", "retryable", "retryAfter", "operation", "rule"] as const;
const UPSTREAM_FIELDS = ["kind", "http_status", "retry_after_seconds", "sdk_error"] as const;
/** En-têtes de diagnostic amont autorisés dans les journaux (aucun en-tête d'authentification ni cookie). */
const DIAGNOSTIC_KEYS = new Set([
  "cf-ray", "cf-cache-status", "x-cache", "x-amz-cf-id", "x-amz-cf-pop", "x-trace-id", "via", "server", "date", "retry-after", "content-type", "http_status", "body_bytes"
]);

function safePrimitive(v: unknown): string | number | boolean | null | undefined {
  if (typeof v === "string") return redactString(v).slice(0, 200);
  if (typeof v === "number" || typeof v === "boolean" || v === null) return v;
  return undefined;
}

function pickUpstream(v: unknown): Record<string, unknown> | undefined {
  if (!v || typeof v !== "object") return undefined;
  const out: Record<string, unknown> = {};
  for (const k of UPSTREAM_FIELDS) {
    const p = safePrimitive((v as Record<string, unknown>)[k]);
    if (p !== undefined) out[k] = p;
  }
  return out;
}

export function sanitizeError(e: Error, depth = 0): Record<string, unknown> {
  const out: Record<string, unknown> = { type: e.name, message: redactString(String(e.message ?? "")).slice(0, MAX_MESSAGE) };
  if (typeof e.stack === "string") out.stack = redactString(e.stack).split("\n").slice(0, MAX_STACK_LINES).join("\n");
  const any = e as unknown as Record<string, unknown>;
  for (const k of PRIMITIVE_FIELDS) {
    const p = safePrimitive(any[k]);
    if (p !== undefined) out[k] = p;
  }
  const upstream = pickUpstream(any.upstream);
  if (upstream) out.upstream = upstream;
  if (any.diagnostic && typeof any.diagnostic === "object") {
    const d: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(any.diagnostic as Record<string, unknown>)) {
      if (!DIAGNOSTIC_KEYS.has(k)) continue;
      const p = safePrimitive(v);
      if (p !== undefined) d[k] = p;
    }
    if (Object.keys(d).length) out.diagnostic = d;
  }
  // Erreur DTrader : seuls les détails diagnostiques sont gardés (jamais un ordre ou un corps complet).
  if (any.details && typeof any.details === "object") {
    const d = any.details as Record<string, unknown>;
    const kept: Record<string, unknown> = {};
    const u = pickUpstream(d.upstream);
    if (u) kept.upstream = u;
    for (const k of ["rule", "operation"] as const) {
      const p = safePrimitive(d[k]);
      if (p !== undefined) kept[k] = p;
    }
    if (Object.keys(kept).length) out.details = kept;
  }
  // AggregateError (ex. échec de connexion sur plusieurs adresses) : les premières erreurs, même traitement.
  if (Array.isArray(any.errors) && any.errors.length) {
    out.errors = depth + 1 >= MAX_CAUSE_DEPTH
      ? `[${any.errors.length} erreur(s) tronquée(s)]`
      : any.errors.slice(0, MAX_AGGREGATED).map((x) => (x instanceof Error ? sanitizeError(x, depth + 1) : "[non-Error]"));
  }
  const cause = any.cause;
  if (cause !== undefined) {
    if (depth + 1 >= MAX_CAUSE_DEPTH) out.cause = "[cause tronquée]";
    else if (cause instanceof Error) out.cause = sanitizeError(cause, depth + 1);
    else if (typeof cause === "string") out.cause = redactString(cause).slice(0, 300);
    else out.cause = "[cause non-Error]";
  }
  return out;
}
