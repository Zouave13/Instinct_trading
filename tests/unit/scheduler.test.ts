import { describe, expect, it } from "vitest";
import type { Db } from "../../src/persistence/db.js";
import { JobScheduler, RECOVERY_MARGIN_MS } from "../../src/workers/scheduler.js";
import { capturingLogger } from "../helpers/harness.js";

/** Horloge manuelle : setInterval/setTimeout exécutés seulement par advance() (aucune attente réelle). */
class ManualTimers {
  now = 0;
  private seq = 0;
  private items = new Map<number, { at: number; fn: () => void; every: number | null }>();
  setInterval = (fn: () => void, ms: number) => this.add(fn, ms, ms);
  setTimeout = (fn: () => void, ms: number) => this.add(fn, ms, null);
  clear = (id: unknown) => void this.items.delete(id as number);
  pending(): number {
    return [...this.items.values()].filter((i) => i.every === null).length;
  }
  private add(fn: () => void, ms: number, every: number | null) {
    const id = ++this.seq;
    this.items.set(id, { at: this.now + ms, fn, every });
    return id;
  }
  async advance(ms: number, settle: () => Promise<void>) {
    const target = this.now + ms;
    for (;;) {
      const next = [...this.items.entries()].filter(([, i]) => i.at <= target).sort((a, b) => a[1].at - b[1].at)[0];
      if (!next) break;
      const [id, item] = next;
      this.now = item.at;
      if (item.every) item.at += item.every;
      else this.items.delete(id);
      item.fn();
      await settle();
    }
    this.now = target;
  }
}

const db = { query: async () => ({ rows: [], rowCount: 0 }) } as unknown as Db;

function setup() {
  const timers = new ManualTimers();
  const { logger, logs } = capturingLogger();
  const s = new JobScheduler({ db, logger, timers: { ...timers, setInterval: timers.setInterval, setTimeout: timers.setTimeout, clear: timers.clear, now: () => timers.now } });
  const settle = async () => {
    for (let i = 0; i < 20; i++) {
      await Promise.allSettled([...s.running]);
      await new Promise((r) => setImmediate(r));
    }
  };
  return { timers, s, settle, logs };
}

describe("planificateur du worker : reprise à l'instant choisi par la tâche, jamais en rafale", () => {
  it("échec puis reprise unique au délai demandé (fin de pause commune), avant le cycle normal ; succès => plus de reprise", async () => {
    const { timers, s, settle } = setup();
    const runs: number[] = [];
    let fail = 1;
    s.every("live_snapshot", 300, async () => {
      runs.push(timers.now);
      if (fail-- > 0) throw new Error("429");
    }, { recoveryDelayMs: async () => 12_000 });
    await settle();
    expect(runs).toEqual([0]);
    expect(timers.pending()).toBe(1); // une seule reprise en attente
    await timers.advance(11_999, settle);
    expect(runs).toEqual([0]);
    await timers.advance(1, settle);
    expect(runs).toEqual([0, 12_000]);
    expect(timers.pending()).toBe(0);
    await timers.advance(300_000, settle);
    expect(runs).toEqual([0, 12_000, 300_000]); // retour à la cadence normale
  });

  it("reprise inutile si elle tombe dans la marge du cycle normal ; aucune reprise si la tâche n'en demande pas (échec non passager)", async () => {
    const { timers, s, settle } = setup();
    const a: number[] = [];
    s.every("a", 300, async () => {
      a.push(timers.now);
      throw new Error("x");
    }, { recoveryDelayMs: async () => 300_000 - RECOVERY_MARGIN_MS });
    const b: number[] = [];
    s.every("b", 300, async () => {
      b.push(timers.now);
      throw new Error("y");
    }, { recoveryDelayMs: async () => null });
    await settle();
    expect(timers.pending()).toBe(0);
    await timers.advance(300_000, settle);
    expect(a).toEqual([0, 300_000]);
    expect(b).toEqual([0, 300_000]);
  });

  it("reprises successives bornées par le cycle normal ; exécution jamais en double (tâche occupée)", async () => {
    const { timers, s, settle } = setup();
    const runs: number[] = [];
    const delays = [10_000, 20_000, 40_000, 80_000, 160_000];
    let k = 0;
    s.every("live_snapshot", 300, async () => {
      runs.push(timers.now);
      throw new Error("429");
    }, { recoveryDelayMs: async () => delays[k++] ?? 300_000 });
    await settle();
    await timers.advance(299_000, settle);
    // 0, +10 s, +20 s, +40 s, +80 s (=150 s) ; la reprise suivante (+160 s => 310 s) dépasse le cycle : non planifiée.
    expect(runs).toEqual([0, 10_000, 30_000, 70_000, 150_000]);
    expect(timers.pending()).toBe(0);
  });

  it("démarrage différé et arrêt : aucune exécution après stop()", async () => {
    const { timers, s, settle } = setup();
    const runs: number[] = [];
    s.every("x", 60, async () => void runs.push(timers.now), { startDelayMs: 25_000 });
    await settle();
    expect(runs).toEqual([]);
    await timers.advance(25_000, settle);
    expect(runs).toEqual([25_000]);
    s.stop();
    await timers.advance(600_000, settle);
    expect(runs).toEqual([25_000]);
  });
});
