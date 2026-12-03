import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { ConfigError, loadConfig } from "../../src/config/config.js";

const base = { DATABASE_URL: "postgres://u:p@127.0.0.1:5432/db", NODE_ENV: "production" };

describe("configuration", () => {
  it("variables vides (.env « NOM= ») traitées comme absentes", () => {
    const c = loadConfig({ ...base, TELEGRAM_ALERT_CHAT_ID: "", REPORT_TIMEZONE: "", CALLBACK_URL: "", TELEGRAM_ALLOWED_USER_IDS: "" } as NodeJS.ProcessEnv);
    expect(c.TELEGRAM_ALERT_CHAT_ID).toBeUndefined();
    expect(c.REPORT_TIMEZONE).toBeUndefined();
    expect(c.TELEGRAM_ALLOWED_USER_IDS).toEqual([]);
    expect(c.DTRADER_LIVE_ALLOWED).toBe(false);
  });
  it("placeholders et valeurs invalides refusés sans afficher la valeur", () => {
    expect(() => loadConfig({ ...base, REPORT_TIMEZONE: "<Europe/Ville>" } as NodeJS.ProcessEnv)).toThrow(ConfigError);
    try {
      loadConfig({ ...base, TELEGRAM_ALLOWED_USER_IDS: "12,@pseudo" } as NodeJS.ProcessEnv);
      expect.unreachable();
    } catch (e) {
      expect(String(e)).toMatch(/TELEGRAM_ALLOWED_USER_IDS/);
    }
  });
  it("fichier secret lisible par tous refusé ; secret webhook = token du bot refusé", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "dtr-cfg-"));
    const bot = path.join(dir, "bot");
    writeFileSync(bot, "123456789:AAH" + "z".repeat(32));
    chmodSync(bot, 0o644);
    const env = { ...base, TELEGRAM_MODE: "webhook", TELEGRAM_BOT_TOKEN_FILE: bot, TELEGRAM_ALLOWED_USER_IDS: "1", TELEGRAM_ALLOWED_CHAT_IDS: "1" } as NodeJS.ProcessEnv;
    expect(() => loadConfig(env)).toThrow(/lisible par tous/);
    chmodSync(bot, 0o600);
    expect(() => loadConfig(env)).toThrow(/TELEGRAM_WEBHOOK_SECRET_FILE requis/);
  });
  it("secrets jamais lus depuis une variable d'environnement directe", () => {
    const c = loadConfig({ ...base, TELEGRAM_BOT_TOKEN: "123456789:AAH" + "z".repeat(32) } as NodeJS.ProcessEnv);
    expect(c.secrets.telegramBotToken).toBeNull();
  });
});
