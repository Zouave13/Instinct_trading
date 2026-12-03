import { statSync } from "node:fs";
import { loadConfig } from "../config/config.js";

/**
 * Validation de la configuration (mêmes règles qu'au démarrage) et inventaire des valeurs manquantes.
 * N'affiche AUCUN secret : uniquement la présence et la taille non nulle des fichiers secrets.
 * Code de sortie 1 si la configuration est invalide (le service refuserait de démarrer).
 */
function secretFile(path: string | undefined): "absent" | "vide" | "présent" | "non configuré" {
  if (!path) return "non configuré";
  try {
    return statSync(path).size > 0 ? "présent" : "vide";
  } catch {
    return "absent";
  }
}

try {
  const c = loadConfig();
  const missing: string[] = [];
  if (!c.PUBLIC_BASE_URL) missing.push("PUBLIC_BASE_URL");
  if (c.TELEGRAM_MODE === "disabled") missing.push("Telegram (TELEGRAM_MODE=disabled)");
  if (!c.POLYMARKET_WALLET_ADDRESS) missing.push("POLYMARKET_WALLET_ADDRESS");
  if (!c.POLYMARKET_SIGNER_KEY_FILE) missing.push("signer Polymarket (POLYMARKET_SIGNER_KEY_FILE)");
  if (c.POLYMARKET_SIGNER_KIND === "session_key" && c.POLYMARKET_SIGNER_KEY_FILE && !c.POLYMARKET_SESSION_KEY_EXPIRES_AT) missing.push("POLYMARKET_SESSION_KEY_EXPIRES_AT");
  if (!c.REPORT_TIMEZONE) missing.push("REPORT_TIMEZONE (rapport de midi désactivé)");
  if (!c.ELIGIBILITY_DECLARED_COUNTRY) missing.push("ELIGIBILITY_DECLARED_COUNTRY");
  if (!c.ELIGIBILITY_ATTESTED) missing.push("ELIGIBILITY_ATTESTED");
  if (!c.DTRADER_LIVE_ALLOWED) missing.push("DTRADER_LIVE_ALLOWED (barrière live)");
  console.log(
    JSON.stringify(
      {
        configuration: "valide",
        public_base_url: c.PUBLIC_BASE_URL ?? null,
        telegram: {
          mode: c.TELEGRAM_MODE,
          utilisateurs_autorises: c.TELEGRAM_ALLOWED_USER_IDS.length,
          chats_autorises: c.TELEGRAM_ALLOWED_CHAT_IDS.length,
          token: secretFile(c.TELEGRAM_BOT_TOKEN_FILE),
          secret_webhook: secretFile(c.TELEGRAM_WEBHOOK_SECRET_FILE)
        },
        polymarket: {
          wallet: c.POLYMARKET_WALLET_ADDRESS ?? null,
          signer_kind: c.POLYMARKET_SIGNER_KIND,
          cle_signer: secretFile(c.POLYMARKET_SIGNER_KEY_FILE),
          expiration_session_key: c.POLYMARKET_SESSION_KEY_EXPIRES_AT ?? null
        },
        live: {
          barriere_serveur: c.DTRADER_LIVE_ALLOWED,
          pays_declare: c.ELIGIBILITY_DECLARED_COUNTRY ?? null,
          attestation: c.ELIGIBILITY_ATTESTED
        },
        callbacks: c.CALLBACK_URL ? { url: c.CALLBACK_URL, secret: secretFile(c.CALLBACK_SECRET_FILE) } : "désactivés (GET /v1/events)",
        rapport_midi: c.REPORT_TIMEZONE ?? "désactivé",
        manquant: missing
      },
      null,
      2
    )
  );
} catch (err) {
  console.error(err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
}
