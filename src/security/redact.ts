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
  if (value instanceof Error) {
    return { name: value.name, message: redactString(value.message) };
  }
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
