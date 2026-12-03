import type { Queryable } from "../persistence/db.js";
import { SESSION_KEY_WARN_DAYS } from "../risk/eligibility.js";
import { setHealth } from "./health.js";

/**
 * Surveillance de l'expiration de la session key (180 jours, non prolongeable : il faut en autoriser une nouvelle).
 * L'état « session_key » passe en degraded à moins de 14 jours, en error une fois expirée ; HealthWatch alerte.
 */
export async function checkSessionKeyExpiry(q: Queryable, expiresAt: string | null, now = new Date()): Promise<"ok" | "degraded" | "error" | "disabled"> {
  if (!expiresAt) {
    await setHealth(q, "session_key", "disabled", { reason: "POLYMARKET_SESSION_KEY_EXPIRES_AT non renseignée" });
    return "disabled";
  }
  const exp = Date.parse(expiresAt);
  const daysLeft = Math.floor((exp - now.getTime()) / 86_400_000);
  const status = exp <= now.getTime() ? "error" : daysLeft < SESSION_KEY_WARN_DAYS ? "degraded" : "ok";
  await setHealth(q, "session_key", status, { expires_at: new Date(exp).toISOString(), days_left: daysLeft });
  return status;
}
