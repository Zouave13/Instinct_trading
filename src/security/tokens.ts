import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

export const TOKEN_PREFIX = "dtr_";

/** Génère un token d'accès à haute entropie (256 bits). Il n'est affiché qu'une fois. */
export function generateToken(): string {
  return TOKEN_PREFIX + randomBytes(32).toString("base64url");
}

/** Hash stocké en base. SHA-256 suffit pour un secret aléatoire de 256 bits (pas un mot de passe). */
export function hashToken(token: string): Buffer {
  return createHash("sha256").update(token, "utf8").digest();
}

export function safeEqual(a: string, b: string): boolean {
  const ha = createHash("sha256").update(a, "utf8").digest();
  const hb = createHash("sha256").update(b, "utf8").digest();
  return timingSafeEqual(ha, hb);
}

/** Format attendu d'un token DTrader (évite des requêtes DB pour des valeurs manifestement invalides). */
export function looksLikeToken(value: string): boolean {
  return /^dtr_[A-Za-z0-9_-]{43}$/.test(value);
}
