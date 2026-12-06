import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { HealthWatch, setHealth } from "../../src/workers/health.js";
import { ALERT_AFTER_MS, CONFIRM_MS, IncidentWatch, POSITIONS_FAMILY, REMINDER_EVERY_MS } from "../../src/workers/incidents.js";
import type { Harness } from "../helpers/harness.js";
import { makeHarness } from "../helpers/harness.js";

const WALLET = "0x" + "7".repeat(40);
const MIN = 60_000;

describe("incident regroupé « positions Polymarket » : notifications humaines utilisables", () => {
  let h: Harness;
  let t0: number;
  let clock: number;
  let watch: IncidentWatch;
  beforeEach(async () => {
    h = await makeHarness({ env: { TELEGRAM_ALERT_CHAT_ID: "111" } });
    t0 = Date.now() - 6 * 3_600_000; // passé : les horodatages restent cohérents avec now() de la base
    clock = t0;
    watch = new IncidentWatch({ db: h.db, notifier: h.services.notifier, now: () => new Date(clock) });
    await h.db.query("INSERT INTO accounts (id, mode, wallet_address) VALUES ($1, 'live', $2)", [`live:${WALLET}`, WALLET]);
  });
  afterEach(async () => h.close());

  /** Pose l'état d'un composant à l'instant simulé (status_since = changement d'état). */
  async function state(component: string, status: "ok" | "degraded" | "error", details: Record<string, unknown> = {}) {
    await setHealth(h.db, component, status, details);
    await h.db.query("UPDATE component_health SET status_since = $2, updated_at = $2 WHERE component = $1", [component, new Date(clock)]);
  }
  const bad = async () => {
    await state("polymarket_positions", "degraded", { last_error: { kind: "rate_limited", http_status: 429 } });
    await state("live_snapshot", "error", { job_error: true });
  };
  const good = async () => {
    await state("polymarket_positions", "ok");
    await state("live_snapshot", "ok");
    await h.db.query("INSERT INTO portfolio_snapshots (account_id, as_of, cash, positions_value, equity, complete) VALUES ($1, $2, 1, 1, 2, true)", [`live:${WALLET}`, new Date(clock)]);
  };
  const outbox = async () => (await h.db.query<{ text: string; dedupe_key: string }>("SELECT text, dedupe_key FROM telegram_outbox ORDER BY id")).rows;
  const tick = async (ms: number) => {
    clock += ms;
    return watch.check();
  };

  it("deux composants en échec = UN incident ; aucune alerte avant 3 min continues ; une seule alerte ensuite", async () => {
    await good();
    await bad();
    expect(await watch.check()).toBe("opened");
    expect(await tick(2 * MIN)).toBe("none");
    expect(await outbox()).toHaveLength(0);
    expect(await tick(ALERT_AFTER_MS - 2 * MIN)).toBe("alerted");
    for (let i = 0; i < 5; i++) expect(await tick(MIN)).toBe("none");
    const msgs = await outbox();
    expect(msgs).toHaveLength(1);
    expect(msgs[0]!.text).toMatch(/^ALERTE positions Polymarket : lecture impossible depuis 3 min \(rate_limited HTTP 429\)/);
    // L'alerte dit explicitement qu'elle n'interdit rien et que la décision suit /status, pas le message de rétablissement.
    expect(msgs[0]!.text).toContain("Cet incident concerne la NOTIFICATION : il n'interdit aucune opération.");
    expect(msgs[0]!.text).toContain("possibles de nouveau dès la prochaine lecture réussie, sans attendre de message");
    expect(msgs[0]!.text).toContain("il confirme la stabilité et ne conditionne rien");
    expect(msgs[0]!.text).not.toMatch(/sont à suspendre/);
    const ev = await h.db.query("SELECT payload FROM event_outbox WHERE type = 'system.degraded'");
    expect(ev.rows).toHaveLength(1);
    expect(ev.rows[0].payload.data).toMatchObject({ component: "positions_polymarket", notification_only: true, affects_operations: false });
  });

  it("échec bref (< 3 min) puis rétablissement : aucune notification, incident clos sans message après confirmation", async () => {
    await good();
    await bad();
    await watch.check();
    clock += 2 * MIN;
    await good();
    expect(await watch.check()).toBe("none");
    expect(await tick(CONFIRM_MS)).toBe("closed_silently");
    expect(await outbox()).toHaveLength(0);
    const inc = (await h.db.query("SELECT closed_at, alerted_at, recovery_notified FROM incidents")).rows[0];
    expect(inc).toMatchObject({ alerted_at: null, recovery_notified: false });
    expect(inc.closed_at).not.toBeNull();
  });

  it("récidives regroupées : rappel au plus toutes les 30 min, UN seul rétablissement après 15 min sans échec", async () => {
    await good();
    await bad();
    await watch.check();
    expect(await tick(ALERT_AFTER_MS)).toBe("alerted");
    // Rétabli 5 min, puis nouvel échec : même incident (récidive), pas de nouvelle alerte ni de rétablissement.
    clock += 2 * MIN;
    await good();
    await tick(0);
    clock += 5 * MIN;
    await bad();
    expect(await tick(0)).toBe("none");
    expect(await tick(10 * MIN)).toBe("none");
    expect(await tick(REMINDER_EVERY_MS - 17 * MIN)).toBe("reminded"); // 30 min après l'alerte
    expect(await tick(10 * MIN)).toBe("none");
    clock += MIN;
    await good();
    expect(await tick(0)).toBe("none");
    // Le silence se mesure depuis la dernière observation d'échec (1 min avant le retour à « ok »).
    expect(await tick(CONFIRM_MS - 2 * MIN)).toBe("none"); // confirmation en cours
    expect(await tick(MIN)).toBe("recovered");
    expect(await tick(30 * MIN)).toBe("none");
    const msgs = await outbox();
    expect(msgs.map((m) => m.dedupe_key.replace(/:\d+:/, ":N:"))).toEqual(["incident:N:alert", "incident:N:reminder:1", "incident:N:recovered"]);
    expect(msgs[1]!.text).toMatch(/^RAPPEL positions Polymarket : incident ouvert depuis .* 2 épisode\(s\)/);
    expect(msgs[2]!.text).toMatch(/^Rétabli \(confirmé\) : positions Polymarket lues normalement depuis 15 min\. .* 2 épisode\(s\)/);
    expect(msgs[2]!.text).toContain("Ce message confirme seulement la stabilité");
    const inc = (await h.db.query("SELECT episodes, reminders, recovery_notified FROM incidents")).rows[0];
    expect(inc).toMatchObject({ episodes: 2, reminders: 1, recovery_notified: true });
  });

  it("rétablissement non confirmé sans instantané réussi depuis le dernier échec", async () => {
    await good();
    await bad();
    await watch.check();
    await tick(ALERT_AFTER_MS);
    clock += MIN;
    await state("polymarket_positions", "ok");
    await state("live_snapshot", "ok"); // états ok mais aucun instantané écrit depuis
    expect(await tick(CONFIRM_MS + MIN)).toBe("none");
    await good();
    expect(await tick(0)).toBe("recovered");
  });

  it("déduplication persistante : nouveau processus (redémarrage du worker) sans double alerte", async () => {
    await good();
    await bad();
    await watch.check();
    await tick(ALERT_AFTER_MS);
    watch = new IncidentWatch({ db: h.db, notifier: h.services.notifier, now: () => new Date(clock) });
    expect(await tick(MIN)).toBe("none");
    expect(await outbox()).toHaveLength(1);
  });

  it("alerte envoyée par l'ancien mécanisme (par composant) : reprise dans l'incident, un seul rétablissement plus tard", async () => {
    await good();
    await bad();
    await h.db.query("UPDATE component_health SET alerted_status = status WHERE component = ANY($1)", [POSITIONS_FAMILY.components]);
    await watch.check();
    expect((await h.db.query("SELECT COUNT(*)::int AS n FROM component_health WHERE alerted_status IS NOT NULL")).rows[0].n).toBe(0);
    expect(await tick(ALERT_AFTER_MS)).toBe("none"); // déjà alerté
    clock += MIN;
    await good();
    await tick(0);
    expect(await tick(CONFIRM_MS)).toBe("recovered");
    expect((await outbox()).map((m) => m.text.split(" ")[0])).toEqual(["Rétabli"]);
  });

  it("autres composants : alertes distinctes inchangées ; les composants de la famille ne passent plus par l'alerte par composant", async () => {
    const health = new HealthWatch({ db: h.db, notifier: h.services.notifier, graceSeconds: 60, excludeComponents: POSITIONS_FAMILY.components });
    await setHealth(h.db, "polymarket_positions", "degraded", {});
    await setHealth(h.db, "reconciler", "error", {});
    await h.db.query("UPDATE component_health SET status_since = now() - interval '10 minutes'");
    expect(await health.check()).toEqual({ alerted: 1, recovered: 0 });
    expect((await outbox())[0]!.text).toContain("« reconciler »");
    // États réels toujours exposés par l'API.
    const { token } = await import("../helpers/scenario.js").then((m) => m.paperSetup(h));
    const st = (await h.app.inject({ method: "GET", url: "/v1/status", headers: { authorization: `Bearer ${token}` } })).json();
    expect(st.components.find((c: { component: string }) => c.component === "polymarket_positions").status).toBe("degraded");
  });
});
