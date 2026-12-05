import type { Logger } from "../observability/logger.js";
import type { Db, Queryable } from "../persistence/db.js";
import { lockKey, withTransaction } from "../persistence/db.js";
import type { MarketDataPort, UpstreamErrorInfo } from "../polymarket/port.js";
import { isTransientUpstream, UpstreamUnavailableError } from "../polymarket/port.js";
import type { PositionListing, UpstreamPosition } from "../polymarket/types.js";
import { setHealth } from "../workers/health.js";

/**
 * Lectures des positions Polymarket (Data API) COORDONNÉES entre l'API et le worker, par wallet :
 *  - une seule lecture à la fois : mutualisation dans le processus (promesse partagée) et sérialisation entre
 *    processus (verrou consultatif PostgreSQL) ; un appel qui attendait reçoit la lecture faite pendant son attente ;
 *  - cache court PARTAGÉ (table positions_read_state) : chaque réponse porte origine, horodatage, âge, complétude et
 *    « stale » ; une lecture ancienne n'est jamais présentée comme fraîche ;
 *  - après un échec passager (limite de débit, délai, transport, HTTP 5xx) : pause de backoff COMMUNE, bornée, avec
 *    jitter, au moins égale au Retry-After ; aucune requête n'est envoyée pendant la pause, par aucun processus ;
 *  - aucun réessai du SDK (retries: 0 dans l'adaptateur) : un seul niveau de réessai, celui-ci.
 * Santé : composant « polymarket_positions » (degraded/error tant que l'échec dure ; alerte si durable).
 */
export type ReadPolicy = {
  /** Usage (journalisé avec chaque requête). */
  name: "display" | "snapshot" | "probe";
  /** Âge maximal d'une lecture partagée réutilisée sans nouvel appel (ms). */
  maxAgeMs: number;
  /** Polymarket indisponible ou en pause : âge maximal d'une lecture servie PÉRIMÉE, marquée stale (0 = jamais). */
  staleFallbackMs: number;
  /** Attente maximale cumulée d'une pause partagée avant d'essayer (0 = aucune attente). */
  waitBackoffMs: number;
  /** Nombre maximal de requêtes envoyées par cet appel. */
  maxAttempts: number;
};

/**
 * UNE seule règle de reprise : après un échec passager, la prochaine requête (de qui que ce soit) a lieu à la fin de la
 * pause commune ; chaque appel envoie au plus UNE requête et n'attend pas. Le worker planifie un instantané de reprise
 * à la fin de la pause (voir scheduler.ts) ; la pause croît de 7,5-15 s jusqu'à 5 min au plus (cadence normale).
 */
export const READ_POLICIES = {
  /** Affichage (API, Telegram, CLI) : cache 15 s ; sinon une requête au plus, sans attente ; en échec, dernière
   *  lecture de moins de 15 min servie PÉRIMÉE (stale: true, âge et cause), sinon erreur classée. */
  display: { name: "display", maxAgeMs: 15_000, staleFallbackMs: 15 * 60_000, waitBackoffMs: 0, maxAttempts: 1 },
  /** Instantané du worker : lecture de moins de 30 s, JAMAIS périmée ; une requête au plus (hors pause commune). */
  snapshot: { name: "snapshot", maxAgeMs: 30_000, staleFallbackMs: 0, waitBackoffMs: 0, maxAttempts: 1 },
  /** Diagnostic manuel : une requête réelle (hors pause partagée), jamais de cache ni de donnée périmée. */
  probe: { name: "probe", maxAgeMs: 0, staleFallbackMs: 0, waitBackoffMs: 0, maxAttempts: 1 }
} as const satisfies Record<string, ReadPolicy>;

export type PositionsRead = {
  listing: PositionListing;
  /** live : lue pour cet appel (ou par l'appel concurrent qu'il a rejoint) ; cache : lecture partagée antérieure. */
  origin: "live" | "cache";
  /** Horodatage de la lecture Polymarket (jamais l'heure de la réponse). */
  fetched_at: string;
  age_seconds: number;
  /** true : lecture plus ancienne que le cache court, servie parce que Polymarket est indisponible. */
  stale: boolean;
  complete: boolean;
  /** Cause de l'indisponibilité quand stale = true. */
  last_error: UpstreamErrorInfo | null;
  /** Fin de la pause partagée en cours (aucune requête avant). */
  backoff_until: string | null;
  /** Référence commune (état partagé) dont cette réponse est issue : même référence => même évaluation. */
  reference: ReadReference;
};

/**
 * Référence commune de lecture : version de l'état partagé (incrémentée à chaque lecture réussie ou échec), requête
 * dont les données sont servies, et échecs survenus depuis. /v1/status et /v1/positions l'exposent toutes deux.
 */
export type ReadReference = {
  state_version: number;
  read_attempt_id: number | null;
  fetched_at: string | null;
  complete: boolean | null;
  consecutive_failures: number;
  last_error_at: string | null;
  backoff_until: string | null;
};

/** Base de 15 s (pause de 7,5 à 15 s au 1er échec) : sur le serveur, deux 429 à 3-5 s d'écart, puis un succès
 *  22 s après un 429 ; une base plus courte consommait un essai dans la même fenêtre de limitation. */
export const BACKOFF_BASE_MS = 15_000;
/** Plafond = cadence normale de l'instantané : un refus durable ne produit pas plus d'une requête par 5 min. */
export const BACKOFF_MAX_MS = 300_000;
/** Un Retry-After est toujours respecté, dans la limite d'une heure (valeur aberrante bornée). */
export const RETRY_AFTER_MAX_MS = 3_600_000;
const LOCK_TIMEOUT = "25s";
const HEALTH = "polymarket_positions";

/** Backoff exponentiel borné avec jitter (moitié fixe, moitié aléatoire), jamais inférieur au Retry-After. */
export function computeBackoffMs(failures: number, retryAfterSeconds: number | null, random: () => number = Math.random): number {
  const exp = Math.min(BACKOFF_BASE_MS * 2 ** Math.max(0, failures - 1), BACKOFF_MAX_MS);
  const jittered = Math.round(exp / 2 + random() * (exp / 2));
  const retryAfter = retryAfterSeconds !== null && retryAfterSeconds > 0 ? retryAfterSeconds * 1000 : 0;
  return Math.min(Math.max(jittered, retryAfter), RETRY_AFTER_MAX_MS);
}

type StateRow = {
  fetched_at: Date | null;
  positions: UpstreamPosition[] | null;
  complete: boolean | null;
  pages: number | null;
  consecutive_failures: number;
  backoff_until: Date | null;
  last_error: UpstreamErrorInfo | null;
  last_error_at: Date | null;
  state_version: string | number;
  fetched_attempt_id: string | number | null;
};

/** Référence commune construite depuis une ligne d'état partagé. */
export function referenceOf(st: Pick<StateRow, "fetched_at" | "complete" | "consecutive_failures" | "last_error_at" | "backoff_until" | "state_version" | "fetched_attempt_id"> | null | undefined): ReadReference {
  return {
    state_version: Number(st?.state_version ?? 0),
    read_attempt_id: st?.fetched_attempt_id !== null && st?.fetched_attempt_id !== undefined ? Number(st.fetched_attempt_id) : null,
    fetched_at: st?.fetched_at ? st.fetched_at.toISOString() : null,
    complete: st?.complete ?? null,
    consecutive_failures: st?.consecutive_failures ?? 0,
    last_error_at: st?.last_error_at ? st.last_error_at.toISOString() : null,
    backoff_until: st?.backoff_until ? st.backoff_until.toISOString() : null
  };
}

type FetchOutcome =
  | { kind: "ok"; read: PositionsRead; recovered: number }
  | { kind: "joined"; read: PositionsRead }
  | { kind: "backoff" }
  | { kind: "error"; err: unknown; transient: boolean; failures: number; backoffUntil: Date | null };

const COUNTERS = new Set(["served_cache_total", "served_stale_total", "skipped_backoff_total"]);

/** Pause posée par un autre processus pendant l'attente du verrou : aucune requête envoyée par cet appel. */
class SharedBackoffActive extends Error {}

export class PositionsReader {
  private readonly inflight = new Map<string, Promise<PositionsRead>>();
  private readonly now: () => number;
  private readonly random: () => number;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(
    private readonly deps: {
      db: Db;
      market: MarketDataPort;
      logger: Logger;
      /** Processus appelant (api, worker, cli), journalisé avec chaque requête. */
      component?: string;
      now?: () => number;
      random?: () => number;
      sleep?: (ms: number) => Promise<void>;
    }
  ) {
    this.now = deps.now ?? Date.now;
    this.random = deps.random ?? Math.random;
    this.sleep = deps.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  }

  async read(wallet: string, policy: ReadPolicy): Promise<PositionsRead> {
    const key = wallet.toLowerCase();
    let attempts = 0;
    let waited = 0;
    let lastErr: unknown = null;
    for (;;) {
      const st = await loadState(this.deps.db, key);
      const now = this.now();
      if (st?.fetched_at && st.positions && now - st.fetched_at.getTime() <= policy.maxAgeMs) {
        await this.bump(key, "served_cache_total");
        return fromState(st, "cache", false, now, null, null);
      }
      const remaining = st?.backoff_until ? st.backoff_until.getTime() - now : 0;
      if (remaining > 0) {
        // Pause partagée : attendre seulement si la politique le permet (worker), jamais au-delà de son budget.
        const pause = remaining + Math.floor(this.random() * 1000); // jitter : API et worker ne repartent pas ensemble
        if (attempts < policy.maxAttempts && waited + pause <= policy.waitBackoffMs) {
          waited += pause;
          await this.sleep(pause);
          continue;
        }
        if (attempts === 0) await this.bump(key, "skipped_backoff_total");
        return this.fallback(key, st, policy, lastErr, now);
      }
      if (attempts >= policy.maxAttempts) return this.fallback(key, st, policy, lastErr, now);
      attempts++;
      try {
        return await this.fetchShared(key, wallet, policy.name);
      } catch (err) {
        if (err instanceof SharedBackoffActive) {
          attempts--; // aucune requête envoyée : la boucle relit l'état (attente ou repli)
          continue;
        }
        if (!isTransientUpstream(err)) throw err; // échec non passager : remonte tel quel, sans réessai
        lastErr = err;
      }
    }
  }

  /** Lecture servie depuis le dernier état partagé (périmée, explicitement) ou erreur classée. */
  private async fallback(key: string, st: StateRow | null, policy: ReadPolicy, lastErr: unknown, now: number): Promise<PositionsRead> {
    const info = (lastErr instanceof UpstreamUnavailableError ? lastErr.upstream : null) ?? st?.last_error ?? null;
    const backoffUntil = st?.backoff_until && st.backoff_until.getTime() > now ? st.backoff_until : null;
    if (policy.staleFallbackMs > 0 && st?.fetched_at && st.positions && now - st.fetched_at.getTime() <= policy.staleFallbackMs) {
      await this.bump(key, "served_stale_total");
      return fromState(st, "cache", true, now, info, backoffUntil);
    }
    const retryIn = backoffUntil ? Math.max(1, Math.ceil((backoffUntil.getTime() - now) / 1000)) : (info?.retry_after_seconds ?? null);
    throw new UpstreamUnavailableError(
      backoffUntil && !lastErr
        ? "Lecture Polymarket impossible (positions) : pause partagée après un échec passager, aucune requête envoyée"
        : "Lecture Polymarket impossible (positions)",
      {
        ...(lastErr ? { cause: lastErr } : {}),
        upstream: { ...(info ?? { kind: "unknown", http_status: null, sdk_error: null }), retry_after_seconds: retryIn },
        operation: "positions"
      }
    );
  }

  /** Une seule lecture en vol par wallet dans ce processus ; les appels concurrents la partagent. */
  private fetchShared(key: string, wallet: string, purpose: ReadPolicy["name"]): Promise<PositionsRead> {
    let p = this.inflight.get(key);
    if (!p) {
      p = this.fetchLocked(key, wallet, purpose).finally(() => this.inflight.delete(key));
      this.inflight.set(key, p);
    }
    return p;
  }

  private async fetchLocked(key: string, wallet: string, purpose: ReadPolicy["name"]): Promise<PositionsRead> {
    const { db, market, logger } = this.deps;
    const requestedAt = this.now();
    let outcome: FetchOutcome;
    try {
      outcome = await withTransaction(db, async (c): Promise<FetchOutcome> => {
        await c.query(`SET LOCAL lock_timeout = '${LOCK_TIMEOUT}'`);
        await lockKey(c, `positions-read:${key}`); // sérialise API et worker
        const st = await loadState(c, key);
        const now = this.now();
        // Lue par un autre processus pendant l'attente du verrou : réutilisée, pas de seconde requête.
        if (st?.fetched_at && st.positions && st.fetched_at.getTime() >= requestedAt) return { kind: "joined", read: fromState(st, "live", false, now, null, null) };
        if (st?.backoff_until && st.backoff_until.getTime() > now) return { kind: "backoff" };
        await c.query(
          `INSERT INTO positions_read_state (wallet, last_attempt_at, attempts_total) VALUES ($1, $2, 1)
           ON CONFLICT (wallet) DO UPDATE SET last_attempt_at = EXCLUDED.last_attempt_at, attempts_total = positions_read_state.attempts_total + 1`,
          [key, new Date(now)]
        );
        const journal = (row: { outcome: string; http_status: number | null; pages?: number; count?: number; complete?: boolean; diagnostic?: unknown }) =>
          c.query<{ id: string }>(
            `INSERT INTO positions_read_attempts (at, duration_ms, purpose, component, outcome, http_status, pages, positions_count, complete, diagnostic)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id`,
            [
              new Date(now), Math.max(0, this.now() - now), purpose, this.deps.component ?? "inconnu", row.outcome, row.http_status,
              row.pages ?? null, row.count ?? null, row.complete ?? null, row.diagnostic ? JSON.stringify(row.diagnostic) : null
            ]
          );
        try {
          const listing = await market.getPositions(wallet);
          const attemptId = (await journal({ outcome: "ok", http_status: 200, pages: listing.pages, count: listing.positions.length, complete: listing.complete })).rows[0]!.id;
          const fetchedAt = new Date(this.now());
          const updated = await c.query<StateRow>(
            `UPDATE positions_read_state SET fetched_at = $2, positions = $3, complete = $4, pages = $5, consecutive_failures = 0, backoff_until = NULL,
                    state_version = state_version + 1, fetched_attempt_id = $6
              WHERE wallet = $1
              RETURNING fetched_at, complete, consecutive_failures, last_error_at, backoff_until, state_version, fetched_attempt_id`,
            [key, fetchedAt, JSON.stringify(listing.positions), listing.complete, listing.pages, attemptId]
          );
          const read: PositionsRead = {
            listing, origin: "live", fetched_at: fetchedAt.toISOString(), age_seconds: 0, stale: false, complete: listing.complete, last_error: null, backoff_until: null,
            reference: referenceOf(updated.rows[0])
          };
          return { kind: "ok", read, recovered: st?.consecutive_failures ?? 0 };
        } catch (err) {
          const transient = isTransientUpstream(err);
          const info = err instanceof UpstreamUnavailableError ? err.upstream : null;
          await journal({
            outcome: info?.kind ?? "unknown", http_status: info?.http_status ?? null,
            diagnostic: err instanceof UpstreamUnavailableError ? err.diagnostic : null
          });
          const failures = transient ? (st?.consecutive_failures ?? 0) + 1 : (st?.consecutive_failures ?? 0);
          const backoffUntil = transient ? new Date(this.now() + computeBackoffMs(failures, info?.retry_after_seconds ?? null, this.random)) : null;
          await c.query(
            `UPDATE positions_read_state SET consecutive_failures = $2, backoff_until = $3, last_error = $4, last_error_at = $5,
                    failures_total = failures_total + 1, rate_limited_total = rate_limited_total + $6, state_version = state_version + 1
              WHERE wallet = $1`,
            [key, failures, backoffUntil, JSON.stringify(info ?? { kind: "unknown", http_status: null, retry_after_seconds: null, sdk_error: null }), new Date(this.now()), info?.kind === "rate_limited" ? 1 : 0]
          );
          return { kind: "error", err, transient, failures, backoffUntil };
        }
      });
    } catch (err) {
      // Verrou non obtenu à temps (lecture concurrente anormalement longue) : traité comme un délai dépassé.
      if ((err as { code?: string }).code === "55P03") {
        throw new UpstreamUnavailableError("Lecture Polymarket impossible (positions) : lecture concurrente trop longue", {
          cause: err, upstream: { kind: "timeout", http_status: null, retry_after_seconds: null, sdk_error: null }, operation: "positions"
        });
      }
      throw err;
    }
    switch (outcome.kind) {
      case "ok":
        if (outcome.recovered > 0) logger.info({ after_failures: outcome.recovered }, "positions : lecture Polymarket rétablie");
        await setHealth(db, HEALTH, "ok", { fetched_at: outcome.read.fetched_at, complete: outcome.read.complete }).catch(() => undefined);
        return outcome.read;
      case "joined":
        return outcome.read;
      case "backoff":
        // Pause posée par un autre processus pendant l'attente : la boucle de read() décide (attente ou repli).
        throw new SharedBackoffActive("pause partagée en cours");
      case "error": {
        const info = outcome.err instanceof UpstreamUnavailableError ? outcome.err.upstream : null;
        logger.warn(
          { err: outcome.err, consecutive_failures: outcome.failures, backoff_until: outcome.backoffUntil?.toISOString() ?? null },
          outcome.transient ? "positions : échec passager de la lecture Polymarket, pause partagée" : "positions : échec de la lecture Polymarket"
        );
        await setHealth(db, HEALTH, outcome.transient ? "degraded" : "error", {
          last_error: info, consecutive_failures: outcome.failures, backoff_until: outcome.backoffUntil?.toISOString() ?? null
        }).catch(() => undefined);
        throw outcome.err;
      }
    }
  }

  private async bump(key: string, column: string): Promise<void> {
    if (!COUNTERS.has(column)) return;
    await this.deps.db.query(`UPDATE positions_read_state SET ${column} = ${column} + 1 WHERE wallet = $1`, [key]).catch(() => undefined);
  }
}

async function loadState(q: Queryable, key: string): Promise<StateRow | null> {
  const { rows } = await q.query<StateRow>(
    `SELECT fetched_at, positions, complete, pages, consecutive_failures, backoff_until, last_error, last_error_at, state_version, fetched_attempt_id
       FROM positions_read_state WHERE wallet = $1`,
    [key]
  );
  return rows[0] ?? null;
}

function fromState(st: StateRow, origin: "live" | "cache", stale: boolean, now: number, info: UpstreamErrorInfo | null, backoffUntil: Date | null): PositionsRead {
  const fetched = st.fetched_at!;
  return {
    listing: { positions: st.positions ?? [], complete: st.complete === true, pages: st.pages ?? 0 },
    origin,
    fetched_at: fetched.toISOString(),
    age_seconds: Math.max(0, Math.round((now - fetched.getTime()) / 1000)),
    stale,
    complete: st.complete === true,
    last_error: stale ? info : null,
    backoff_until: backoffUntil ? backoffUntil.toISOString() : null,
    reference: referenceOf(st)
  };
}

/** État partagé pour l'observation (CLI) : aucune requête Polymarket. */
export async function readStateSummary(q: Queryable): Promise<Record<string, unknown>[]> {
  const { rows } = await q.query(
    `SELECT wallet, state_version, fetched_attempt_id, fetched_at, ROUND(EXTRACT(EPOCH FROM now() - fetched_at))::int AS age_seconds, complete, pages,
            jsonb_array_length(COALESCE(positions, '[]'::jsonb)) AS positions_count, consecutive_failures, backoff_until,
            last_error, last_error_at, last_attempt_at, attempts_total, failures_total, rate_limited_total,
            served_cache_total, served_stale_total, skipped_backoff_total, counters_since
       FROM positions_read_state ORDER BY wallet`
  );
  return rows;
}

/** Fin de la pause commune en cours pour un wallet (null : aucune pause), pour planifier une reprise. */
export async function sharedBackoffUntil(q: Queryable, wallet: string): Promise<Date | null> {
  const { rows } = await q.query<{ backoff_until: Date | null }>("SELECT backoff_until FROM positions_read_state WHERE wallet = $1", [wallet.toLowerCase()]);
  return rows[0]?.backoff_until ?? null;
}
