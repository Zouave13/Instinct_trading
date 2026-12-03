import { loadTelegramCliConfig } from "../config/config.js";
import { GrammyTelegramClient } from "../telegram/client.js";
import { TELEGRAM_WEBHOOK_PATH } from "../api/routes/telegram-webhook.js";
import { BOT_COMMANDS } from "../telegram/commands.js";

/**
 * Gestion du bot Telegram (le token et le secret sont lus depuis leurs fichiers, jamais affichés).
 *   telegram ids            : identifiants (from.id, chat.id, type) des derniers messages reçus, AVANT activation
 *                             du webhook (getUpdates) ; n'affiche ni token ni contenu complet des messages ;
 *   telegram set-webhook    : enregistre le webhook (secret_token) ET le menu des commandes ;
 *   telegram info | delete-webhook
 */
const cmd = process.argv[2];
let tg: ReturnType<typeof loadTelegramCliConfig>;
try {
  // Seuls le token, le secret du webhook et l'URL publique sont lus (pas les secrets Polymarket ni callbacks).
  tg = loadTelegramCliConfig();
} catch (err) {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
}
const client = new GrammyTelegramClient(tg.token);
try {
  if (cmd === "info") {
    const i = await client.getWebhookInfo();
    console.log(JSON.stringify({ url: i.url, pending_update_count: i.pending_update_count, last_error_date: i.last_error_date ?? null, last_error_message: i.last_error_message ?? null }, null, 2));
  } else if (cmd === "set-webhook") {
    if (!tg.publicBaseUrl || !tg.webhookSecret) throw new Error("PUBLIC_BASE_URL et TELEGRAM_WEBHOOK_SECRET_FILE requis");
    const url = new URL(TELEGRAM_WEBHOOK_PATH, tg.publicBaseUrl).toString();
    if (!url.startsWith("https://")) throw new Error("Le webhook doit être en HTTPS");
    await client.setWebhook(url, tg.webhookSecret);
    await client.setMyCommands(BOT_COMMANDS);
    const i = await client.getWebhookInfo();
    console.log(JSON.stringify({ webhook: i.url, url_conforme: i.url === url, secret_token: "configuré (non affiché)", commandes: BOT_COMMANDS.length, pending_update_count: i.pending_update_count, last_error_message: i.last_error_message ?? null }));
  } else if (cmd === "ids") {
    const info = await client.getWebhookInfo();
    if (info.url) throw new Error("Webhook actif : getUpdates est indisponible (utiliser « telegram info »)");
    const updates = (await client.getUpdates(0, 0)) as { update_id: number; message?: { date?: number; text?: string; chat?: { id?: number; type?: string }; from?: { id?: number; is_bot?: boolean } } }[];
    const rows = updates
      .filter((u) => u.message?.from && u.message.chat)
      .map((u) => ({
        user_id: String(u.message!.from!.id),
        chat_id: String(u.message!.chat!.id),
        chat_type: u.message!.chat!.type ?? null,
        is_bot: u.message!.from!.is_bot ?? null,
        date: u.message!.date ? new Date(u.message!.date * 1000).toISOString() : null,
        texte: (u.message!.text ?? "").slice(0, 12)
      }));
    console.log(JSON.stringify({ messages: rows, note: rows.length ? "Utiliser les IDs d'un message envoyé par vous, en chat privé." : "Aucun message : envoyer /start au bot puis relancer." }, null, 2));
  } else if (cmd === "delete-webhook") {
    await client.deleteWebhook();
    console.log(JSON.stringify({ webhook: "supprimé" }));
  } else {
    throw new Error("commande : ids | info | set-webhook | delete-webhook");
  }
} catch (err) {
  console.error(err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
}
