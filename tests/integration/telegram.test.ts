import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ensureTelegramPrincipal } from "../../src/security/principals.js";
import type { TelegramClient } from "../../src/telegram/client.js";
import { TelegramCommands } from "../../src/telegram/commands.js";
import { splitMessage, TelegramWorker } from "../../src/workers/telegram-worker.js";
import type { Harness } from "../helpers/harness.js";
import { makeHarness } from "../helpers/harness.js";
import { auth, discover, orderBody, paperSetup } from "../helpers/scenario.js";
import { makePrincipal } from "../helpers/harness.js";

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
    await worker.sendOutbox(100);
    // Réponse liée à CETTE update (les notifications d'ordres, moins prioritaires, partent après elle).
    const { rows } = await h.db.query<{ text: string }>(
      "SELECT text FROM telegram_outbox WHERE status = 'sent' AND chat_id = $1 AND (dedupe_key = $2 OR dedupe_key LIKE $2 || ':%') ORDER BY id",
      [chatId, `reply:${id}`]
    );
    return rows.length > 0 ? rows.map((r) => r.text).join("\n") : undefined;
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

  it("/track, /orders paginé, /fills : identifiants utilisables, quantités et règlement distincts", async () => {
    const prep = await roundtrip("/order 500 yes buy 0.45 10 test_strategy", 60);
    await roundtrip(`/confirm ${/\/confirm ([0-9A-F]{8})/.exec(prep!)![1]}`, 61);
    const list = await roundtrip("/orders active", 62);
    const cid = /\/track (tg-\d{12})/.exec(list!)![1]!;
    expect(list).toMatch(/exécuté 0, restant 10/);
    const tr = await roundtrip(`/track ${cid}`, 63);
    expect(tr).toMatch(/Ordre open/);
    expect(tr).toMatch(/Exécuté 0 \| restant 10/);
    expect(tr).toMatch(/order_uuid [0-9a-f-]{36}/);
    expect(tr).toMatch(/Exécutions : aucune/);
    const uuid = /order_uuid ([0-9a-f-]{36})/.exec(tr!)![1]!;
    expect(await roundtrip(`/track ${uuid}`, 64)).toMatch(new RegExp(cid));
    expect(await roundtrip("/track inconnu-0000", 65)).toMatch(/Refusé \(ordre_introuvable\)/);
    expect(await roundtrip("/orders active 2", 66)).toMatch(/Aucun ordre sur cette page/);
    expect(await roundtrip("/orders 99", 67)).toMatch(/Usage : \/orders/);
    expect(await roundtrip("/fills", 68)).toBe("Aucune exécution.");
    // Un fill réglé et un fill au règlement échoué sont présentés différemment.
    await h.db.query(
      `INSERT INTO fills (account_id, fill_id, order_id, order_uuid, market_id, asset_id, side, price, quantity, fee, liquidity_role, settlement_status, matched_at, source)
       SELECT account_id, 'f1', order_id, id, market_id, asset_id, side, 0.45, 2, 0, 'maker', 'confirmed', now(), 'test' FROM orders LIMIT 1`
    );
    await h.db.query(
      `INSERT INTO fills (account_id, fill_id, order_id, order_uuid, market_id, asset_id, side, price, quantity, fee, liquidity_role, settlement_status, matched_at, source)
       SELECT account_id, 'f2', order_id, id, market_id, asset_id, side, 0.45, 1, 0, 'maker', 'failed', now(), 'test' FROM orders LIMIT 1`
    );
    const fills = await roundtrip("/fills", 69);
    expect(fills).toMatch(/exécuté et RÉGLÉ/);
    expect(fills).toMatch(/RÈGLEMENT ÉCHOUÉ/);
  });

  it("/market : correspondance yes/no explicite et règles ; source indisponible : message clair, aucune action", async () => {
    const mk = await roundtrip("/market 500", 70);
    expect(mk).toMatch(/Issue 0 \(= yes\)/);
    expect(mk).toMatch(/Issue 1 \(= no\)/);
    expect(mk).toMatch(/Règles \(extrait/);
    h.market.failReads = true;
    const down = await roundtrip("/price 500 yes", 71);
    expect(down).toMatch(/^Indisponible \(upstream_indisponible\)/);
    expect(down).toMatch(/Aucune action effectuée/);
    h.market.failReads = false;
  });

  it("commande mal formée : jamais de transaction ni d'action préparée ; erreur inattendue : réponse, pas de silence", async () => {
    for (const [i, t] of ["/order 500 yes buy 0.45", "/order 500 maybe buy 0.45 10 test_strategy", "/order 500 yes hold 0.45 10 test_strategy", "/order abc yes buy 0.45 10 x", "/confirm 1234", "/cancel"].entries()) {
      const r = await roundtrip(t, 80 + i);
      expect(r).not.toMatch(/Pour confirmer/);
    }
    const pending = await h.db.query("SELECT COUNT(*)::int AS n FROM telegram_pending_actions");
    expect(pending.rows[0].n).toBe(0);
    const orders = await h.db.query("SELECT COUNT(*)::int AS n FROM orders");
    expect(orders.rows[0].n).toBe(0);
    const original = h.services.accounts.listFills.bind(h.services.accounts);
    h.services.accounts.listFills = async () => {
      throw new Error("panne simulée");
    };
    expect(await roundtrip("/fills", 90)).toMatch(/^Erreur interne \(référence tg_90\)\. Aucune action effectuée\./);
    h.services.accounts.listFills = original;
  });

  it("/confirm lié au chat et à l'utilisateur ; une réponse longue est découpée sans perte", async () => {
    const prep = await roundtrip("/order 500 yes buy 0.45 10 test_strategy", 95);
    const code = /\/confirm ([0-9A-F]{8})/.exec(prep!)![1]!;
    // Autre chat autorisé (même utilisateur) : le code n'y est pas valable.
    expect(await roundtrip(`/confirm ${code}`, 96, 111, -1002)).toMatch(/Code inconnu, expiré ou déjà utilisé/);
    const none = await h.db.query("SELECT COUNT(*)::int AS n FROM orders");
    expect(none.rows[0].n).toBe(0);
    const long = Array.from({ length: 300 }, (_, i) => `ligne ${i} ${"x".repeat(40)} montant 12.34`).join("\n");
    const parts = splitMessage(long);
    expect(parts.length).toBeGreaterThan(1);
    expect(parts.every((p) => p.length <= 3900)).toBe(true);
    expect(parts.join("\n")).toBe(long);
  });

  it("/confirm après changement de conditions (tick, marché fermé) : refus, aucun ajustement silencieux du prix", async () => {
    const prep = await roundtrip("/order 500 yes buy 0.45 10 test_strategy", 120);
    const code = /\/confirm ([0-9A-F]{8})/.exec(prep!)![1]!;
    // Entre la préparation et la confirmation, le pas de prix passe à 0.1 : 0.45 n'est plus valide.
    h.market.books.get("1111")!.tick_size = "0.1";
    const r = await roundtrip(`/confirm ${code}`, 121);
    expect(r).toMatch(/Refusé \(prix_invalide\)/);
    const rows = await h.db.query<{ limit_price: string; state: string }>("SELECT limit_price::text, state FROM orders");
    // L'intention est enregistrée puis refusée telle quelle : 0.45, jamais arrondie à 0.4 ou 0.5.
    expect(rows.rows).toEqual([{ limit_price: "0.4500000000", state: "rejected" }]);
    // Marché fermé entre préparation et confirmation : refus.
    h.market.books.get("1111")!.tick_size = "0.01";
    const prep2 = await roundtrip("/order 500 yes buy 0.45 10 test_strategy", 122);
    const code2 = /\/confirm ([0-9A-F]{8})/.exec(prep2!)![1]!;
    const m = h.market.markets.get("500")!;
    h.market.markets.set("500", { ...m, status: { ...m.status, closed: true, accepting_orders: false } });
    expect(await roundtrip(`/confirm ${code2}`, 123)).toMatch(/^Refusé \(marche_ferme\)/);
    const open = await h.db.query("SELECT COUNT(*)::int AS n FROM orders WHERE state = 'open'");
    expect(open.rows[0].n).toBe(0);
  });

  it("rafale d'ordres : alertes et réponses passent d'abord, notifications d'ordres regroupées au-delà du seuil", async () => {
    // Régression (test de charge isolé) : 300 ordres -> ~600 notifications en FIFO, une alerte attendait derrière.
    const n = h.services.notifier;
    for (let i = 0; i < 30; i++) await n.telegram(h.db, `ordre ${i}`, `t:o:${i}`, { priority: "ordre", coalescible: true });
    await n.telegram(h.db, "exécution", "t:fill", { priority: "ordre" }); // exécution : jamais regroupée
    await n.telegram(h.db, "ALERTE test", "t:alert", { priority: "alerte" });
    await hook(update(900, "/status"));
    await worker.processUpdates();
    const { rows } = await h.db.query("SELECT priority, COUNT(*)::int AS n FROM telegram_outbox WHERE status = 'pending' GROUP BY priority ORDER BY priority");
    // 20 notifications + 1 exécution (2) ; 1 synthèse de rafale + 1 réponse (1) ; 1 alerte (0).
    expect(rows).toEqual([
      { priority: 0, n: 1 },
      { priority: 1, n: 2 },
      { priority: 2, n: 21 }
    ]);
    await worker.sendOutbox(3);
    expect(tg.sent.map((m) => m.text.split("\n")[0])).toEqual(["ALERTE test", expect.stringMatching(/^Rafale d'ordres/), expect.stringMatching(/^Mode :/)]);
  });

  it("priorités appliquées par le moteur : notification d'ordre = 2, changement de mode = alerte", async () => {
    const { token } = await makePrincipal(h, "instinct-prio", "agent", ["read", "trade", "cancel"]);
    const ref = await discover(h, token);
    const r = await h.app.inject({ method: "POST", url: "/v1/order", headers: auth(token), payload: orderBody(ref) });
    expect(r.statusCode).toBe(201);
    const { rows } = await h.db.query("SELECT DISTINCT priority FROM telegram_outbox WHERE dedupe_key LIKE 'tg:order:%'");
    expect(rows).toEqual([{ priority: 2 }]);
    const admin = await makePrincipal(h, "op", "operator", ["read", "admin"]);
    await h.app.inject({ method: "POST", url: "/v1/admin/pause", headers: auth(admin.token), payload: { reason: "test" } });
    const p = await h.db.query("SELECT priority FROM telegram_outbox WHERE text LIKE 'PAUSE activée%'");
    expect(p.rows).toEqual([{ priority: 0 }]);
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
