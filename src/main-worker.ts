import { writeFile } from "node:fs/promises";
import { bootstrap } from "./bootstrap.js";
import { ensureTelegramPrincipal } from "./security/principals.js";
import { GrammyTelegramClient } from "./telegram/client.js";
import { TelegramCommands } from "./telegram/commands.js";
import { CallbackDelivery } from "./workers/callbacks.js";
import { clearJobError, HealthWatch, setHealth, setJobError } from "./workers/health.js";
import { acquireWorkerLock, workerLockHeld } from "./workers/lock.js";
import { MarketWatch } from "./workers/market-watch.js";
import { checkSessionKeyExpiry } from "./workers/session-key.js";
import { PaperEngine } from "./workers/paper-engine.js";
import { snapshotPaperPortfolio } from "./workers/portfolio.js";
import { PriceAlerts } from "./workers/price-alerts.js";
import { Reconciler } from "./workers/reconciler.js";
import { maybeSendNoonReport } from "./workers/report.js";
import { TelegramWorker } from "./workers/telegram-worker.js";
import { TELEGRAM_WEBHOOK_PATH } from "./api/routes/telegram-webhook.js";

const HEARTBEAT_FILE = process.env.WORKER_HEARTBEAT_FILE ?? "/tmp/dtrader-worker-heartbeat";

const rt = await bootstrap("worker");
const { db, logger, config, services } = rt;
let stopping = false;

// Instance unique : verrou consultatif de session tenu pendant toute la vie du worker.
const lockClient = await db.connect();
if (!(await acquireWorkerLock(lockClient))) {
  logger.error("un autre worker DTrader est déjà actif : arrêt");
  lockClient.release();
  await db.end();
  process.exit(1);
}
// Si la connexion du verrou est perdue, PostgreSQL libère le verrou et un autre worker peut l'obtenir : ce
// processus s'arrête alors immédiatement (Docker le relance, il attendra le verrou) plutôt que de continuer
// comme s'il était encore l'unique exécuteur.
function lockLost(reason: string): never {
  logger.fatal({ reason }, "verrou d'exclusivité du worker perdu : arrêt immédiat");
  process.exit(70);
}
lockClient.on("error", (err) => lockLost(err instanceof Error ? err.message : "erreur de connexion"));
lockClient.on("end", () => {
  if (!stopping) lockLost("connexion du verrou fermée");
});

const timers: NodeJS.Timeout[] = [];
const running = new Set<Promise<unknown>>();

/** Démarrage étalé (min + jitter) des tâches qui lisent Polymarket : pas de rafale de lectures au démarrage. */
const staggerMs = (minSeconds: number, spreadSeconds: number) => Math.round((minSeconds + Math.random() * spreadSeconds) * 1000);

function every(name: string, seconds: number, fn: () => Promise<unknown>, runAtStart = true, startDelayMs = 0) {
  let busy = false;
  let failed = false;
  const tick = () => {
    if (stopping || busy) return;
    busy = true;
    const p = fn()
      .then(async () => {
        if (failed) {
          failed = false;
          await clearJobError(db, name).catch(() => undefined);
        }
      })
      .catch(async (err) => {
        failed = true;
        logger.error({ err, job: name }, "tâche périodique en échec");
        await setJobError(db, name).catch(() => undefined);
      })
      .finally(() => {
        busy = false;
        running.delete(p);
      });
    running.add(p);
  };
  timers.push(setInterval(tick, seconds * 1000));
  if (runAtStart) {
    if (startDelayMs > 0) timers.push(setTimeout(tick, startDelayMs));
    else tick();
  }
}

// Reprise après arrêt : aucune resoumission.
const recovered = await services.orders.recoverInterrupted(120);
logger.info(recovered, "reprise au démarrage effectuée");

const paper = new PaperEngine(db, rt.marketData, services.notifier, logger);
every("paper_engine", config.WORKER_RECONCILE_INTERVAL_SECONDS, async () => {
  await paper.tick();
  await setHealth(db, "paper_engine", "ok");
});
every("paper_portfolio", 300, () => snapshotPaperPortfolio(db, rt.marketData), true, staggerMs(10, 10));

if (rt.trading) {
  // Même lecteur de positions que l'API et Telegram de ce processus (mutualisation), coordonné avec l'API par la base.
  const reconciler = new Reconciler({
    db, trading: rt.trading, market: rt.marketData, notifier: services.notifier, logger, unknownAlertAfterSeconds: config.UNKNOWN_ORDER_ALERT_AFTER_SECONDS,
    positions: services.positionsReader
  });
  every("reconciler", config.WORKER_RECONCILE_INTERVAL_SECONDS, () => reconciler.run());
  // Premier instantané 20 à 35 s après le démarrage (et non pendant la rafale initiale), puis toutes les 5 min.
  every("live_snapshot", 300, async () => {
    await reconciler.snapshot();
    await setHealth(db, "live_snapshot", "ok");
  }, true, staggerMs(20, 15));
} else {
  await setHealth(db, "reconciler", "disabled", { reason: "signer non configuré" });
}

const alerts = new PriceAlerts({ db, market: rt.marketData, notifier: services.notifier, logger });
every("price_alerts", config.WORKER_PRICE_SAMPLE_INTERVAL_SECONDS, async () => {
  const r = await alerts.run();
  await setHealth(db, "price_alerts", "ok", r);
}, true, staggerMs(5, 5));
const watch = new MarketWatch({ db, market: rt.marketData, notifier: services.notifier, logger });
every("market_watch", 300, async () => {
  const r = await watch.run();
  await setHealth(db, "market_watch", "ok", r);
}, true, staggerMs(40, 20));

every("noon_report", 60, async () => {
  const r = await maybeSendNoonReport(db, services);
  if (r === "not_configured") await setHealth(db, "noon_report", "disabled", { reason: "REPORT_TIMEZONE non configuré" });
});

if (config.CALLBACK_URL && config.secrets.callbackSecret) {
  const cb = new CallbackDelivery({ db, url: config.CALLBACK_URL, secret: config.secrets.callbackSecret, allowPrivate: config.CALLBACK_ALLOW_PRIVATE_DESTINATIONS, notifier: services.notifier, logger });
  every("callbacks", 5, async () => {
    const r = await cb.deliverBatch();
    await setHealth(db, "callbacks", r.failed > 0 ? "degraded" : "ok", r);
  });
} else {
  await setHealth(db, "callbacks", "disabled", { reason: "CALLBACK_URL non configurée (GET /v1/events disponible)" });
}

if (config.TELEGRAM_MODE !== "disabled" && config.secrets.telegramBotToken) {
  const client = new GrammyTelegramClient(config.secrets.telegramBotToken);
  const principal = await ensureTelegramPrincipal(db);
  const commands = new TelegramCommands({ db, services, principal, allowedUserIds: config.TELEGRAM_ALLOWED_USER_IDS, allowedChatIds: config.TELEGRAM_ALLOWED_CHAT_IDS, logger });
  const tg = new TelegramWorker({ db, client, commands, logger });
  every("telegram_updates", 1, () => tg.processUpdates(), true);
  every("telegram_outbox", 2, async () => {
    await tg.sendOutbox();
    await tg.outboxHealth();
  }, true);
  const expected = config.TELEGRAM_MODE === "webhook" && config.PUBLIC_BASE_URL ? new URL(TELEGRAM_WEBHOOK_PATH, config.PUBLIC_BASE_URL).toString() : null;
  // Contrôle toutes les 60 s ; une URL incorrecte n'est signalée qu'au 2e contrôle consécutif (voir checkWebhook).
  every("telegram_webhook_check", 60, () => tg.checkWebhook(expected));
  if (config.TELEGRAM_MODE === "polling") {
    if (config.NODE_ENV === "production") {
      logger.error("TELEGRAM_MODE=polling refusé en production (utiliser le webhook)");
    } else {
      const info = await client.getWebhookInfo();
      if (info.url) {
        logger.error("un webhook Telegram est configuré : polling refusé (jamais les deux en parallèle)");
      } else {
        const loop = async () => {
          while (!stopping) {
            try {
              await tg.pollOnce();
            } catch (err) {
              logger.warn({ err }, "polling Telegram en échec");
              await new Promise((r) => setTimeout(r, 5000));
            }
          }
        };
        running.add(loop());
      }
    }
  }
} else {
  await setHealth(db, "telegram", "disabled", { reason: "TELEGRAM_MODE=disabled ou token absent" });
  await setHealth(db, "telegram_webhook", "disabled", { reason: "TELEGRAM_MODE=disabled ou token absent" });
}

every("housekeeping", 3600, async () => {
  await db.query("DELETE FROM discovery_refs WHERE expires_at < now() - interval '7 days'");
  await db.query("DELETE FROM telegram_pending_actions WHERE expires_at < now() - interval '1 day'");
  await db.query("DELETE FROM telegram_updates WHERE status IN ('done','ignored') AND received_at < now() - interval '30 days'");
  // Rétention bornée (le disque du serveur est limité) ; ordres, fills, audit et versions de risque sont conservés.
  await db.query("DELETE FROM telegram_outbox WHERE status = 'sent' AND created_at < now() - interval '30 days'");
  await db.query("DELETE FROM telegram_outbox WHERE status = 'failed' AND created_at < now() - interval '90 days'");
  await db.query("DELETE FROM event_outbox WHERE status IN ('delivered','disabled') AND created_at < now() - interval '30 days'");
  await db.query("DELETE FROM event_outbox WHERE status = 'dead' AND created_at < now() - interval '90 days'");
  await db.query("DELETE FROM balance_snapshots WHERE as_of < now() - interval '90 days'");
  await db.query("DELETE FROM portfolio_snapshots WHERE as_of < now() - interval '400 days'");
});
if (rt.trading?.signerKind === "session_key") {
  every("session_key_expiry", 3600, () => checkSessionKeyExpiry(db, config.POLYMARKET_SESSION_KEY_EXPIRES_AT ?? null));
}
// Alerte Telegram + événement system.degraded sur dégradation durable d'un composant, puis rétablissement.
const healthWatch = new HealthWatch({ db, notifier: services.notifier });
every("health_watch", 60, () => healthWatch.check(), false);
// Exclusivité vérifiée toutes les 15 s sur la connexion du verrou (au-delà des événements de connexion).
every("worker_lock", 15, async () => {
  if (!stopping && !(await workerLockHeld(lockClient))) lockLost("verrou absent de pg_locks pour cette session");
}, false);
// Reprise périodique (pas seulement au démarrage du worker) : un arrêt de l'API pendant une soumission laisse un
// ordre en « submitting » ; il passe en « unknown » (jamais resoumis) puis la réconciliation le résout par hash.
every("recovery", 60, () => services.orders.recoverInterrupted(120), false);
every("worker_heartbeat", 30, async () => {
  await setHealth(db, "worker", "ok", { pid: process.pid });
  // Fichier de vie local pour le healthcheck du conteneur (aucune donnée sensible).
  await writeFile(HEARTBEAT_FILE, new Date().toISOString()).catch(() => undefined);
}, true);

async function shutdown(signal: string) {
  if (stopping) return;
  stopping = true;
  logger.info({ signal }, "arrêt gracieux du worker");
  for (const t of timers) clearInterval(t);
  const timeout = new Promise((r) => setTimeout(r, 20_000));
  await Promise.race([Promise.allSettled([...running]), timeout]);
  await setHealth(db, "worker", "disabled", { reason: "arrêt" }).catch(() => undefined);
  lockClient.release();
  await db.end();
  process.exit(0);
}
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));
logger.info("worker DTrader démarré");

