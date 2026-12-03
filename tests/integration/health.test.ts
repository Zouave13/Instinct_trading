import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { clearJobError, HealthWatch, setHealth, setJobError } from "../../src/workers/health.js";
import type { Harness } from "../helpers/harness.js";
import { makeHarness } from "../helpers/harness.js";

/** Recule l'horodatage d'un état (simule son ancienneté sans attendre). */
async function age(h: Harness, component: string, seconds: number) {
  await h.db.query(
    "UPDATE component_health SET status_since = now() - make_interval(secs => $2::double precision), updated_at = now() - make_interval(secs => $2::double precision) WHERE component = $1",
    [component, seconds]
  );
}

async function outbox(h: Harness): Promise<string[]> {
  const { rows } = await h.db.query<{ text: string }>("SELECT text FROM telegram_outbox ORDER BY id");
  return rows.map((r) => r.text);
}

describe("surveillance de santé", () => {
  let h: Harness;
  beforeEach(async () => {
    h = await makeHarness({ env: { TELEGRAM_ALERT_CHAT_ID: "111" } });
  });
  afterEach(async () => h.close());

  it("une alerte par incident durable, puis un message de rétablissement", async () => {
    const watch = new HealthWatch({ db: h.db, notifier: h.services.notifier, graceSeconds: 60 });
    await setHealth(h.db, "telegram_webhook", "degraded", { url_matches: false });
    expect(await watch.check()).toEqual({ alerted: 0, recovered: 0 }); // délai de grâce : pas d'alerte sur un incident bref
    await age(h, "telegram_webhook", 120);
    expect(await watch.check()).toEqual({ alerted: 1, recovered: 0 });
    // L'état reste dégradé (mises à jour répétées) : aucune nouvelle alerte.
    await setHealth(h.db, "telegram_webhook", "degraded", { url_matches: false });
    expect(await watch.check()).toEqual({ alerted: 0, recovered: 0 });
    const ev = await h.db.query("SELECT payload FROM event_outbox WHERE type = 'system.degraded'");
    expect(ev.rows).toHaveLength(1);
    expect((ev.rows[0] as { payload: { data: { component: string } } }).payload.data.component).toBe("telegram_webhook");
    await setHealth(h.db, "telegram_webhook", "ok", {});
    expect(await watch.check()).toEqual({ alerted: 0, recovered: 1 });
    expect(await watch.check()).toEqual({ alerted: 0, recovered: 0 });
    const texts = await outbox(h);
    expect(texts).toHaveLength(2);
    expect(texts[0]).toContain("ALERTE santé");
    expect(texts[1]).toContain("Rétabli");
  });

  it("erreur de tâche périodique levée au succès suivant, sans écraser un état posé par la tâche", async () => {
    await setJobError(h.db, "market_watch");
    await clearJobError(h.db, "market_watch");
    const r1 = await h.db.query<{ status: string }>("SELECT status FROM component_health WHERE component = 'market_watch'");
    expect(r1.rows[0]!.status).toBe("ok");
    await setHealth(h.db, "callbacks", "degraded", { failed: 2 });
    await clearJobError(h.db, "callbacks");
    const r2 = await h.db.query<{ status: string }>("SELECT status FROM component_health WHERE component = 'callbacks'");
    expect(r2.rows[0]!.status).toBe("degraded");
  });

  it("GET /health/worker : 503 sans heartbeat ou heartbeat ancien, 200 si récent ; aucune authentification", async () => {
    expect((await h.app.inject({ method: "GET", url: "/health/worker" })).statusCode).toBe(503);
    await setHealth(h.db, "worker", "ok", { pid: 1 });
    const ok = await h.app.inject({ method: "GET", url: "/health/worker" });
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toEqual({ status: "ok" });
    await age(h, "worker", 300);
    const stale = await h.app.inject({ method: "GET", url: "/health/worker" });
    expect(stale.statusCode).toBe(503);
    expect(stale.json()).toEqual({ status: "stale" });
  });
});

describe("expiration de la session key", () => {
  let h: Harness;
  beforeEach(async () => {
    h = await makeHarness();
  });
  afterEach(async () => h.close());

  it("ok, puis degraded à moins de 14 jours, puis error une fois expirée", async () => {
    const { checkSessionKeyExpiry } = await import("../../src/workers/session-key.js");
    const now = new Date("2026-12-03T00:00:00Z");
    expect(await checkSessionKeyExpiry(h.db, "2027-05-01T00:00:00Z", now)).toBe("ok");
    expect(await checkSessionKeyExpiry(h.db, "2026-12-10T00:00:00Z", now)).toBe("degraded");
    expect(await checkSessionKeyExpiry(h.db, "2026-12-01T00:00:00Z", now)).toBe("error");
    expect(await checkSessionKeyExpiry(h.db, null, now)).toBe("disabled");
  });
});
