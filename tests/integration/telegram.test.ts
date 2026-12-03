import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ensureTelegramPrincipal } from "../../src/security/principals.js";
import type { TelegramClient } from "../../src/telegram/client.js";
import { TelegramCommands } from "../../src/telegram/commands.js";
import { TelegramWorker } from "../../src/workers/telegram-worker.js";
import type { Harness } from "../helpers/harness.js";
import { makeHarness } from "../helpers/harness.js";
import { paperSetup } from "../helpers/scenario.js";

const BOT_TOKEN = "123456789:AAH" + "x".repeat(32);
const SECRET = "s".repeat(20) + "_WEBHOOK_secret_0123456789";

function secretFile(dir: string, name: string, value: string): string {
  const p = path.join(dir, name);
  writeFileSync(p, value, { mode: 0o600 });
  return p;
}

class FakeTelegram implements TelegramClient {
  sent: { chatId: string; text: string }[] = [];
  async sendMessage(chatId: string, text: string) {
    this.sent.push({ chatId, text });
  }
  async getWebhookInfo() {
    return { url: "", pending_update_count: 0 };
  }
  async setWebhook() {}
  async deleteWebhook() {}
  async getUpdates() {
    return [];
  }
}

describe("Telegram", () => {
  let h: Harness;
  let tg: FakeTelegram;
  let worker: TelegramWorker;

  beforeEach(async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "dtr-"));
    h = await makeHarness({
      env: {
        TELEGRAM_MODE: "webhook",
        TELEGRAM_BOT_TOKEN_FILE: secretFile(dir, "bot", BOT_TOKEN),
        TELEGRAM_WEBHOOK_SECRET_FILE: secretFile(dir, "wh", SECRET),
        TELEGRAM_ALLOWED_USER_IDS: "111",
        TELEGRAM_ALLOWED_CHAT_IDS: "111,-1002",
        TELEGRAM_ALERT_CHAT_ID: "111"
      }
    });
    await paperSetup(h);
    tg = new FakeTelegram();
    const principal = await ensureTelegramPrincipal(h.db);
    const commands = new TelegramCommands({ db: h.db, services: h.services, principal, allowedUserIds: ["111"], allowedChatIds: ["111", "-1002"] });
    worker = new TelegramWorker({ db: h.db, client: tg, commands, logger: h.logger });
  });
  afterEach(async () => h.close());

  const update = (id: number, text: string, userId = 111, chatId = 111) => ({ update_id: id, message: { message_id: id, date: 0, chat: { id: chatId, type: "private" }, from: { id: userId, is_bot: false, first_name: "x" }, text } });
  const hook = (body: unknown, secret: string | null = SECRET) =>
    h.app.inject({ method: "POST", url: "/telegram/webhook", headers: secret ? { "x-telegram-bot-api-secret-token": secret } : {}, payload: body as object });

  async function roundtrip(text: string, id: number, userId = 111, chatId = 111): Promise<string | undefined> {
    expect((await hook(update(id, text, userId, chatId))).statusCode).toBe(200);
    await worker.processUpdates();
    await worker.sendOutbox();
    return tg.sent.filter((m) => m.chatId === String(chatId)).at(-1)?.text;
  }

  it("webhook falsifié (secret absent ou faux) -> 401, rien n'est mis en file", async () => {
    expect((await hook(update(1, "/status"), null)).statusCode).toBe(401);
    expect((await hook(update(1, "/status"), "mauvais_secret_" + "x".repeat(30))).statusCode).toBe(401);
    const { rows } = await h.db.query("SELECT COUNT(*)::int AS n FROM telegram_updates");
    expect(rows[0].n).toBe(0);
  });

  it("update dupliqué -> traité une seule fois", async () => {
    await hook(update(10, "/status"));
    await hook(update(10, "/status"));
    await hook(update(10, "/status"));
    await worker.processUpdates();
    await worker.sendOutbox();
    expect(tg.sent.filter((m) => m.text.startsWith("Mode :"))).toHaveLength(1);
  });

  it("utilisateur non autorisé ou chat non autorisé -> ignoré sans réponse, audité", async () => {
    await hook(update(20, "/status", 999, 111));
    await hook(update(21, "/status", 111, 555));
    // Utilisateur autorisé mais dans un groupe (même ID de chat) : refusé, seule la conversation privée compte.
    const group = update(22, "/status");
    await hook({ ...group, message: { ...group.message, chat: { id: 111, type: "group" } } });
    await worker.processUpdates();
    await worker.sendOutbox();
    expect(tg.sent).toHaveLength(0);
    const { rows } = await h.db.query("SELECT status FROM telegram_updates ORDER BY update_id");
    expect(rows.map((r) => r.status)).toEqual(["ignored", "ignored", "ignored"]);
    const a = await h.db.query("SELECT COUNT(*)::int AS n FROM audit_log WHERE action = 'telegram.unauthorized'");
    expect(a.rows[0].n).toBe(3);
  });

  it("/price et /book : lecture du carnet de l'issue choisie", async () => {
    const price = await roundtrip("/price 500 yes", 40);
    expect(price).toMatch(/Bid .* \| Ask .* \| Mid .* \| Spread/);
    const book = await roundtrip("/book 500 no", 41);
    expect(book).toMatch(/ASKS \(vente\)/);
    expect(book).toMatch(/BIDS \(achat\)/);
    expect(await roundtrip("/price 500", 42)).toMatch(/Usage : \/price/);
  });

  it("texte libre refusé ; /order exige une confirmation et passe par le même moteur", async () => {
    expect(await roundtrip("achète du bitcoin", 30)).toMatch(/commandes structurées/);
    const prep = await roundtrip("/order 500 yes buy 0.45 10 test_strategy", 31);
    expect(prep).toMatch(/Pour confirmer/);
    const code = /\/confirm ([0-9A-F]{8})/.exec(prep!)![1]!;
    const { rows: before } = await h.db.query("SELECT COUNT(*)::int AS n FROM orders");
    expect(before[0].n).toBe(0);
    const done = await roundtrip(`/confirm ${code}`, 32);
    expect(done).toMatch(/\[PAPER\] Ordre OUVERT/);
    expect(await roundtrip(`/confirm ${code}`, 33)).toMatch(/déjà utilisé/);
    const { rows } = await h.db.query("SELECT channel, state FROM orders");
    expect(rows).toEqual([{ channel: "telegram", state: "open" }]);
    // Notifications distinctes vers le chat d'alerte (outbox dédupliquée).
    const notes = await h.db.query("SELECT dedupe_key FROM telegram_outbox WHERE dedupe_key LIKE 'tg:order:%'");
    expect(notes.rows.map((r) => r.dedupe_key.split(":").at(-1))).toContain("open");
  });

  it("/pause n'annule pas les ordres ; /resume reprend ; /cancel_all demande confirmation", async () => {
    const prep = await roundtrip("/order 500 yes buy 0.45 10 test_strategy", 40);
    await roundtrip(`/confirm ${/\/confirm ([0-9A-F]{8})/.exec(prep!)![1]}`, 41);
    expect(await roundtrip("/pause test", 42)).toMatch(/PAUSE/);
    const open = await h.db.query("SELECT COUNT(*)::int AS n FROM orders WHERE state = 'open'");
    expect(open.rows[0].n).toBe(1);
    expect(await roundtrip("/resume", 43)).toMatch(/repris/);
    const ca = await roundtrip("/cancel_all", 44);
    expect(ca).toMatch(/aucune position ne sera liquidée/);
    await roundtrip(`/confirm ${/\/confirm ([0-9A-F]{8})/.exec(ca!)![1]}`, 45);
    const after = await h.db.query("SELECT COUNT(*)::int AS n FROM orders WHERE state = 'cancelled'");
    expect(after.rows[0].n).toBe(1);
  });

  it("le token du bot et le secret du webhook n'apparaissent jamais dans les journaux", async () => {
    await hook(update(50, "/status"), SECRET);
    await hook(update(51, "/status"), "faux_secret_" + "y".repeat(30));
    h.logger.info({ url: `https://api.telegram.org/bot${BOT_TOKEN}/sendMessage` }, "test de masquage");
    const all = h.logs.join("\n");
    expect(all).not.toContain(BOT_TOKEN);
    expect(all).not.toContain(SECRET);
  });
});
