import { loadConfig } from "../config/config.js";
import { GrammyTelegramClient } from "../telegram/client.js";
import { TELEGRAM_WEBHOOK_PATH } from "../api/routes/telegram-webhook.js";

/**
 * Gestion du webhook Telegram (le token et le secret sont lus depuis leurs fichiers, jamais affichés).
 *   telegram info | set-webhook | delete-webhook
 */
const cmd = process.argv[2];
const config = loadConfig();
const token = config.secrets.telegramBotToken;
if (!token) {
  console.error("TELEGRAM_BOT_TOKEN_FILE non configuré");
  process.exit(1);
}
const client = new GrammyTelegramClient(token);
try {
  if (cmd === "info") {
    const i = await client.getWebhookInfo();
    console.log(JSON.stringify({ url: i.url, pending_update_count: i.pending_update_count, last_error_date: i.last_error_date ?? null, last_error_message: i.last_error_message ?? null }, null, 2));
  } else if (cmd === "set-webhook") {
    if (!config.PUBLIC_BASE_URL || !config.secrets.telegramWebhookSecret) throw new Error("PUBLIC_BASE_URL et TELEGRAM_WEBHOOK_SECRET_FILE requis");
    const url = new URL(TELEGRAM_WEBHOOK_PATH, config.PUBLIC_BASE_URL).toString();
    if (!url.startsWith("https://")) throw new Error("Le webhook doit être en HTTPS");
    await client.setWebhook(url, config.secrets.telegramWebhookSecret);
    console.log(JSON.stringify({ webhook: url, secret_token: "configuré (non affiché)" }));
  } else if (cmd === "delete-webhook") {
    await client.deleteWebhook();
    console.log(JSON.stringify({ webhook: "supprimé" }));
  } else {
    throw new Error("commande : info | set-webhook | delete-webhook");
  }
} catch (err) {
  console.error(err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
}
