import type { Logger } from "../observability/logger.js";
import type { Db } from "../persistence/db.js";
import { clearJobError, setJobError } from "./health.js";

export type JobOptions = {
  /** Exécuter au démarrage (après startDelayMs si fourni). */
  runAtStart?: boolean;
  /** Démarrage différé (ms) : pas de rafale de lectures au démarrage. */
  startDelayMs?: number;
  /**
   * Après un échec : délai avant UNE exécution de reprise (null = attendre le cycle normal). La reprise n'est planifiée
   * que si elle tombe avant le prochain cycle normal ; une seule reprise en attente à la fois par tâche.
   */
  recoveryDelayMs?: (err: unknown) => Promise<number | null>;
};

/** Marge sous laquelle une reprise est inutile : le cycle normal arrive de toute façon. */
export const RECOVERY_MARGIN_MS = 5_000;

type Timers = {
  setInterval: (fn: () => void, ms: number) => unknown;
  setTimeout: (fn: () => void, ms: number) => unknown;
  clear: (t: unknown) => void;
  now: () => number;
};

const realTimers: Timers = {
  setInterval: (fn, ms) => setInterval(fn, ms),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clear: (t) => clearTimeout(t as NodeJS.Timeout),
  now: Date.now
};

/**
 * Tâches périodiques du worker : une exécution à la fois par tâche (jamais de chevauchement), santé « error » en
 * échec et levée au succès suivant, reprise optionnelle à un instant choisi par la tâche (fin de pause commune).
 */
export class JobScheduler {
  readonly running = new Set<Promise<unknown>>();
  private readonly handles = new Set<unknown>();
  private stopped = false;
  private readonly t: Timers;

  constructor(private readonly deps: { db: Db; logger: Logger; timers?: Timers }) {
    this.t = deps.timers ?? realTimers;
  }

  every(name: string, seconds: number, fn: () => Promise<unknown>, opts: JobOptions = {}): void {
    const intervalMs = seconds * 1000;
    const anchor = this.t.now();
    const nextRegularAt = () => anchor + Math.ceil((this.t.now() - anchor + 1) / intervalMs) * intervalMs;
    let busy = false;
    let failed = false;
    let recovery: unknown = null;

    const run = (kind: "regular" | "recovery") => {
      if (this.stopped || busy) return;
      if (kind === "regular" && recovery !== null) {
        this.t.clear(recovery); // le cycle normal remplace une reprise en attente
        this.handles.delete(recovery);
        recovery = null;
      }
      busy = true;
      const p = fn()
        .then(async () => {
          if (failed) {
            failed = false;
            await clearJobError(this.deps.db, name).catch(() => undefined);
          }
        })
        .catch(async (err) => {
          failed = true;
          this.deps.logger.error({ err, job: name, run: kind }, "tâche périodique en échec");
          await setJobError(this.deps.db, name).catch(() => undefined);
          if (!opts.recoveryDelayMs || this.stopped || recovery !== null) return;
          const delay = await opts.recoveryDelayMs(err).catch(() => null);
          if (delay === null || this.stopped) return;
          if (this.t.now() + delay >= nextRegularAt() - RECOVERY_MARGIN_MS) return; // le cycle normal s'en charge
          const h = this.t.setTimeout(() => {
            this.handles.delete(h);
            recovery = null;
            run("recovery");
          }, delay);
          this.handles.add(h);
          recovery = h;
          this.deps.logger.info({ job: name, recovery_in_ms: delay }, "reprise planifiée à la fin de la pause commune");
        })
        .finally(() => {
          busy = false;
          this.running.delete(p);
        });
      this.running.add(p);
    };

    this.handles.add(this.t.setInterval(() => run("regular"), intervalMs));
    if (opts.runAtStart ?? true) {
      if (opts.startDelayMs && opts.startDelayMs > 0) this.handles.add(this.t.setTimeout(() => run("regular"), opts.startDelayMs));
      else run("regular");
    }
  }

  stop(): void {
    this.stopped = true;
    for (const h of this.handles) this.t.clear(h);
    this.handles.clear();
  }
}
