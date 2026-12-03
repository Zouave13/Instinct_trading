import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { ConfigError, loadConfig, loadDatabaseConfig, loadTelegramCliConfig } from "../../src/config/config.js";
import { TEST_DB_URL } from "../helpers/harness.js";

/**
 * Mise à jour APRÈS activation de Telegram (cas réel du 2026-12-03) : .env déclare les chemins des secrets
 * applicatifs (Telegram, Polymarket, callbacks), mais le conteneur « migrate » ne monte que database_url.
 * La migration et la gestion des principals ne doivent dépendre que de la base.
 */
function productionLikeEnv(): NodeJS.ProcessEnv {
  const dir = mkdtempSync(path.join(tmpdir(), "dtr-cli-"));
  const dbFile = path.join(dir, "database_url");
  writeFileSync(dbFile, TEST_DB_URL, { mode: 0o600 });
  return {
    PATH: process.env.PATH,
    NODE_ENV: "production",
    DATABASE_URL_FILE: dbFile,
    TELEGRAM_MODE: "webhook",
    TELEGRAM_ALLOWED_USER_IDS: "8756361545",
    TELEGRAM_ALLOWED_CHAT_IDS: "8756361545",
    TELEGRAM_BOT_TOKEN_FILE: path.join(dir, "absent", "telegram_bot_token"),
    TELEGRAM_WEBHOOK_SECRET_FILE: path.join(dir, "absent", "telegram_webhook_secret"),
    POLYMARKET_WALLET_ADDRESS: "0x5325bfa20b2faa4907093090b65d340c6ef11aa9",
    POLYMARKET_SIGNER_KEY_FILE: path.join(dir, "absent", "polymarket_signer_key"),
    CALLBACK_URL: "https://instinct.example.com/hook",
    CALLBACK_SECRET_FILE: path.join(dir, "absent", "callback_secret")
  };
}

const tsx = path.resolve("node_modules/.bin/tsx");

describe("outils en ligne de commande : configuration minimale", () => {
  it("le scénario est reproduit : la configuration complète échoue faute des secrets applicatifs", () => {
    expect(() => loadConfig(productionLikeEnv())).toThrow(ConfigError);
    expect(loadDatabaseConfig(productionLikeEnv()).DATABASE_URL).toBe(TEST_DB_URL);
  });

  it("migrate réussit avec seulement database_url (Telegram activé, autres secrets non montés)", () => {
    const r = spawnSync(tsx, [path.resolve("src/cli/migrate.ts")], { env: productionLikeEnv(), encoding: "utf8" });
    expect(r.status, r.stderr).toBe(0);
    expect(JSON.parse(r.stdout.trim().split("\n").at(-1)!)).toHaveProperty("already_applied");
    // Seconde exécution (mise à jour sans nouvelle migration) : idempotente.
    const again = spawnSync(tsx, [path.resolve("src/cli/migrate.ts")], { env: productionLikeEnv(), encoding: "utf8" });
    expect(again.status, again.stderr).toBe(0);
    expect(JSON.parse(again.stdout.trim().split("\n").at(-1)!).applied).toEqual([]);
  });

  it("principal list réussit sans les secrets applicatifs", () => {
    const r = spawnSync(tsx, [path.resolve("src/cli/principal.ts"), "list"], { env: productionLikeEnv(), encoding: "utf8" });
    expect(r.status, r.stderr).toBe(0);
    expect(Array.isArray(JSON.parse(r.stdout))).toBe(true);
  });

  it("l'outil Telegram ne lit que ses propres secrets (Polymarket et callbacks absents : sans effet)", () => {
    const env = productionLikeEnv();
    const dir = mkdtempSync(path.join(tmpdir(), "dtr-tg-"));
    const tokenFile = path.join(dir, "telegram_bot_token");
    writeFileSync(tokenFile, "123456789:" + "A".repeat(35), { mode: 0o600 });
    const tg = loadTelegramCliConfig({ ...env, TELEGRAM_BOT_TOKEN_FILE: tokenFile, TELEGRAM_WEBHOOK_SECRET_FILE: "", PUBLIC_BASE_URL: "https://dtrader.example.fr" });
    expect(tg.webhookSecret).toBeNull();
    expect(tg.publicBaseUrl).toBe("https://dtrader.example.fr");
    expect(() => loadTelegramCliConfig(env)).toThrow(/introuvable/);
  });
});
