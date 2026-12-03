import { Api } from "grammy";

/** Sous-ensemble de l'API Bot utilisé par DTrader (interface pour pouvoir la simuler en test). */
export interface TelegramClient {
  sendMessage(chatId: string, text: string): Promise<void>;
  getWebhookInfo(): Promise<{ url: string; pending_update_count: number; last_error_date?: number; last_error_message?: string }>;
  setWebhook(url: string, secretToken: string): Promise<void>;
  deleteWebhook(): Promise<void>;
  getUpdates(offset: number, timeoutSeconds: number): Promise<{ update_id: number }[]>;
}

export class GrammyTelegramClient implements TelegramClient {
  private readonly api: Api;
  constructor(token: string) {
    this.api = new Api(token);
  }
  async sendMessage(chatId: string, text: string): Promise<void> {
    // Texte brut (pas de parse_mode) : aucun balisage interprété, y compris dans les textes de marchés externes.
    await this.api.sendMessage(chatId, text, { link_preview_options: { is_disabled: true } });
  }
  async getWebhookInfo() {
    const i = await this.api.getWebhookInfo();
    return {
      url: i.url ?? "",
      pending_update_count: i.pending_update_count,
      ...(i.last_error_date !== undefined ? { last_error_date: i.last_error_date } : {}),
      ...(i.last_error_message !== undefined ? { last_error_message: i.last_error_message } : {})
    };
  }
  async setWebhook(url: string, secretToken: string): Promise<void> {
    await this.api.setWebhook(url, { secret_token: secretToken, allowed_updates: ["message"], max_connections: 5, drop_pending_updates: false });
  }
  async deleteWebhook(): Promise<void> {
    await this.api.deleteWebhook({ drop_pending_updates: false });
  }
  async getUpdates(offset: number, timeoutSeconds: number) {
    return this.api.getUpdates({ offset, timeout: timeoutSeconds, allowed_updates: ["message"] });
  }
  /** Menu des commandes affiché par Telegram (conversations privées). */
  async setMyCommands(commands: { command: string; description: string }[]): Promise<void> {
    await this.api.setMyCommands(commands, { scope: { type: "all_private_chats" } });
  }
}
