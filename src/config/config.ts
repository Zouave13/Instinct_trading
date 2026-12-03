import { readFileSync, statSync } from "node:fs";
import { z } from "zod";

/**
 * Configuration lue depuis l'environnement. Les SECRETS ne sont jamais lus depuis une variable
 * d'environnement : uniquement depuis des fichiers (*_FILE) protégés (Docker secrets / chmod 600).
 */

const boolFromEnv = z
  .enum(["true", "false", "1", "0"])
  .optional()
  .transform((v) => v === "true" || v === "1");

const numericIdList = z
  .string()
  .optional()
  .transform((v, ctx) => {
    if (!v || v.trim() === "") return [] as string[];
    const parts = v.split(",").map((s) => s.trim()).filter(Boolean);
    for (const p of parts) {
      if (!/^-?\d{1,20}$/.test(p)) {
        ctx.addIssue({ code: "custom", message: `Identifiant Telegram non numérique: ${p}` });
        return z.NEVER;
      }
    }
    return parts;
  });

const ianaTimezone = z
  .string()
  .optional()
  .refine((tz) => {
    if (!tz) return true;
    try {
      new Intl.DateTimeFormat("en-US", { timeZone: tz });
      return true;
    } catch {
      return false;
    }
  }, "Fuseau IANA invalide");

const EnvSchema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  LOG_LEVEL: z.enum(["fatal", "error", "warn", "info", "debug", "trace"]).default("info"),
  DATABASE_URL: z.string().min(1),
  DATABASE_URL_FILE: z.string().optional(),
  HTTP_HOST: z.string().default("0.0.0.0"),
  HTTP_PORT: z.coerce.number().int().min(1).max(65535).default(8080),
  PUBLIC_BASE_URL: z.url().optional(),
  TRUST_PROXY: boolFromEnv,
  API_RATE_LIMIT_PER_MINUTE: z.coerce.number().int().min(1).default(120),
  API_BODY_LIMIT_BYTES: z.coerce.number().int().min(1024).max(1_048_576).default(16_384),

  DISCOVERY_TTL_SECONDS: z.coerce.number().int().min(30).max(86_400).default(900),

  // Activation du live : nécessite cette barrière d'environnement ET une commande admin.
  DTRADER_LIVE_ALLOWED: boolFromEnv,
  // Déclaration d'éligibilité de l'utilisateur (pays de résidence, ISO 3166-1 alpha-2) et attestation.
  ELIGIBILITY_DECLARED_COUNTRY: z
    .string()
    .regex(/^[A-Z]{2}(-[A-Z0-9]{1,3})?$/)
    .optional(),
  ELIGIBILITY_ATTESTED: boolFromEnv,

  POLYMARKET_WALLET_ADDRESS: z
    .string()
    .regex(/^0x[0-9a-fA-F]{40}$/)
    .optional(),
  POLYMARKET_SIGNER_KEY_FILE: z.string().optional(),
  POLYMARKET_SIGNER_KIND: z.enum(["session_key", "owner_eoa"]).default("session_key"),
  // Date d'expiration de la session key (validUntil renvoyé à l'autorisation ; 180 jours). Surveillée par le worker.
  POLYMARKET_SESSION_KEY_EXPIRES_AT: z
    .string()
    .refine((v) => /^\d{4}-\d{2}-\d{2}(T[\d:.]+(Z|[+-]\d{2}:\d{2}))?$/.test(v) && !Number.isNaN(Date.parse(v)), "date ISO 8601 attendue (ex. 2027-06-01T00:00:00Z)")
    .optional(),
  POLYMARKET_BUILDER_CODE: z
    .string()
    .regex(/^0x[0-9a-fA-F]{64}$/)
    .optional(),

  TELEGRAM_MODE: z.enum(["webhook", "polling", "disabled"]).default("disabled"),
  TELEGRAM_BOT_TOKEN_FILE: z.string().optional(),
  TELEGRAM_WEBHOOK_SECRET_FILE: z.string().optional(),
  TELEGRAM_ALLOWED_USER_IDS: numericIdList,
  TELEGRAM_ALLOWED_CHAT_IDS: numericIdList,
  TELEGRAM_ALERT_CHAT_ID: z
    .string()
    .regex(/^-?\d{1,20}$/)
    .optional(),

  CALLBACK_URL: z.url().optional(),
  CALLBACK_SECRET_FILE: z.string().optional(),
  CALLBACK_ALLOW_PRIVATE_DESTINATIONS: boolFromEnv,

  REPORT_TIMEZONE: ianaTimezone,

  WORKER_RECONCILE_INTERVAL_SECONDS: z.coerce.number().int().min(5).default(30),
  WORKER_PRICE_SAMPLE_INTERVAL_SECONDS: z.coerce.number().int().min(5).default(30),
  UNKNOWN_ORDER_ALERT_AFTER_SECONDS: z.coerce.number().int().min(5).default(60)
});

export type Env = z.infer<typeof EnvSchema>;

export type AppConfig = Env & {
  secrets: {
    telegramBotToken: string | null;
    telegramWebhookSecret: string | null;
    callbackSecret: string | null;
    // La clé du signer n'est PAS chargée ici : elle est lue uniquement par l'adaptateur live.
  };
};

export class ConfigError extends Error {}

/** Lit un secret depuis un fichier. Refuse les fichiers lisibles par « others ». */
export function readSecretFile(filePath: string, label: string): string {
  let st;
  try {
    st = statSync(filePath);
  } catch {
    throw new ConfigError(`Fichier secret introuvable pour ${label}`);
  }
  if ((st.mode & 0o004) !== 0) {
    throw new ConfigError(`Fichier secret ${label} lisible par tous (chmod 600/640 requis)`);
  }
  const value = readFileSync(filePath, "utf8").trim();
  if (value.length === 0) throw new ConfigError(`Fichier secret vide pour ${label}`);
  return value;
}

/** Copie de l'environnement où une variable vide (« NOM= » dans .env) est traitée comme absente. */
function withoutEmpty(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const source = { ...env };
  for (const k of Object.keys(source)) if (source[k] === "") delete source[k];
  return source;
}

/** Idem, avec l'URL de la base résolue depuis DATABASE_URL_FILE si nécessaire. */
function normalizedSource(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const source = withoutEmpty(env);
  if (!source.DATABASE_URL && source.DATABASE_URL_FILE) {
    source.DATABASE_URL = readSecretFile(source.DATABASE_URL_FILE, "DATABASE_URL_FILE");
  }
  return source;
}

const DatabaseEnvSchema = z.object({
  DATABASE_URL: z.string().min(1),
  LOG_LEVEL: z.enum(["fatal", "error", "warn", "info", "debug", "trace"]).default("info")
});
export type DatabaseConfig = z.infer<typeof DatabaseEnvSchema>;

/**
 * Configuration MINIMALE des outils qui n'utilisent que la base (migrations, principals) : aucun autre secret
 * n'est lu. Une mise à jour reste ainsi possible quels que soient les secrets applicatifs déclarés dans .env
 * (Telegram, Polymarket, callbacks), y compris dans un conteneur où ils ne sont pas montés.
 */
export function loadDatabaseConfig(env: NodeJS.ProcessEnv = process.env): DatabaseConfig {
  const parsed = DatabaseEnvSchema.safeParse(normalizedSource(env));
  if (!parsed.success) {
    throw new ConfigError(`Configuration invalide: ${parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`);
  }
  return parsed.data;
}

const WEBHOOK_SECRET_RE = /^[A-Za-z0-9_-]{32,256}$/;

/** Configuration de l'outil Telegram : token, secret du webhook (facultatif) et URL publique, rien d'autre. */
export function loadTelegramCliConfig(env: NodeJS.ProcessEnv = process.env): { token: string; webhookSecret: string | null; publicBaseUrl: string | null } {
  const source = withoutEmpty(env);
  if (!source.TELEGRAM_BOT_TOKEN_FILE) throw new ConfigError("TELEGRAM_BOT_TOKEN_FILE non configuré");
  const token = readSecretFile(source.TELEGRAM_BOT_TOKEN_FILE, "TELEGRAM_BOT_TOKEN_FILE");
  const webhookSecret = source.TELEGRAM_WEBHOOK_SECRET_FILE ? readSecretFile(source.TELEGRAM_WEBHOOK_SECRET_FILE, "TELEGRAM_WEBHOOK_SECRET_FILE") : null;
  if (webhookSecret !== null && (!WEBHOOK_SECRET_RE.test(webhookSecret) || webhookSecret === token)) {
    throw new ConfigError("Secret webhook Telegram invalide (32-256 caractères A-Z a-z 0-9 _ -, distinct du token)");
  }
  const url = source.PUBLIC_BASE_URL ?? null;
  if (url !== null && !z.url().safeParse(url).success) throw new ConfigError("PUBLIC_BASE_URL invalide");
  return { token, webhookSecret, publicBaseUrl: url };
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const source = normalizedSource(env);
  const parsed = EnvSchema.safeParse(source);
  if (!parsed.success) {
    // Messages sans valeurs : seuls les noms de variables et la nature de l'erreur.
    const details = parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ");
    throw new ConfigError(`Configuration invalide: ${details}`);
  }
  const e = parsed.data;
  const telegramBotToken = e.TELEGRAM_BOT_TOKEN_FILE ? readSecretFile(e.TELEGRAM_BOT_TOKEN_FILE, "TELEGRAM_BOT_TOKEN_FILE") : null;
  const telegramWebhookSecret = e.TELEGRAM_WEBHOOK_SECRET_FILE
    ? readSecretFile(e.TELEGRAM_WEBHOOK_SECRET_FILE, "TELEGRAM_WEBHOOK_SECRET_FILE")
    : null;
  if (telegramWebhookSecret !== null && !WEBHOOK_SECRET_RE.test(telegramWebhookSecret)) {
    throw new ConfigError("Secret webhook Telegram invalide (32-256 caractères A-Z a-z 0-9 _ -)");
  }
  if (telegramWebhookSecret !== null && telegramBotToken !== null && telegramWebhookSecret === telegramBotToken) {
    throw new ConfigError("Le secret du webhook Telegram doit être distinct du token du bot");
  }
  const callbackSecret = e.CALLBACK_SECRET_FILE ? readSecretFile(e.CALLBACK_SECRET_FILE, "CALLBACK_SECRET_FILE") : null;
  if (e.TELEGRAM_MODE !== "disabled") {
    if (!telegramBotToken) throw new ConfigError("TELEGRAM_BOT_TOKEN_FILE requis quand TELEGRAM_MODE != disabled");
    if (e.TELEGRAM_ALLOWED_USER_IDS.length === 0 || e.TELEGRAM_ALLOWED_CHAT_IDS.length === 0) {
      throw new ConfigError("TELEGRAM_ALLOWED_USER_IDS et TELEGRAM_ALLOWED_CHAT_IDS sont requis (IDs numériques)");
    }
  }
  if (e.TELEGRAM_MODE === "webhook" && !telegramWebhookSecret) {
    throw new ConfigError("TELEGRAM_WEBHOOK_SECRET_FILE requis en mode webhook");
  }
  if (e.CALLBACK_URL) {
    const u = new URL(e.CALLBACK_URL);
    if (u.protocol !== "https:" && !e.CALLBACK_ALLOW_PRIVATE_DESTINATIONS) {
      throw new ConfigError("CALLBACK_URL doit être en https");
    }
    if (u.username || u.password) throw new ConfigError("CALLBACK_URL ne doit pas contenir d'identifiants");
    if (!callbackSecret) throw new ConfigError("CALLBACK_SECRET_FILE requis quand CALLBACK_URL est défini");
  }
  return { ...e, secrets: { telegramBotToken, telegramWebhookSecret, callbackSecret } };
}
