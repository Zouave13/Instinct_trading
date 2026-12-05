import type { Queryable } from "../persistence/db.js";
import type { UpstreamErrorInfo } from "../polymarket/port.js";
import { POSITIONS_SNAPSHOT_MAX_AGE_SECONDS } from "../risk/engine.js";
import { openIncident } from "../workers/incidents.js";
import type { ReadReference } from "./positions-reader.js";
import { READ_POLICIES, referenceOf } from "./positions-reader.js";

/**
 * Fraîcheur UTILISABLE des positions Polymarket, opération par opération. Une donnée ancienne n'est jamais présentée
 * comme fraîche, une position manquante n'est jamais comptée pour zéro, et chaque opération a sa règle :
 *  - lecture informative : dernière lecture servie avec son âge ; au-delà du cache court et en échec, marquée PÉRIMÉE
 *    (15 min au plus), puis indisponible ;
 *  - décision de portefeuille (Instinct) : lecture complète de moins de DECISION_MAX_AGE_SECONDS, sans échec en cours
 *    et sans exécution DTrader depuis la lecture ; sinon décision à SUSPENDRE ;
 *  - achat : ne dépend des positions que si une limite d'exposition est active (instantané complet de moins de 15 min,
 *    sinon refus 503 donnees_perimees) ; cash et ordres ouverts relus en direct dans tous les cas ;
 *  - vente : parts détenues relues EN DIRECT au CLOB à chaque vente (refus si illisibles) ; la Data API n'intervient pas ;
 *  - suivi : instantanés datés de la lecture ; les trous restent visibles (rapports, /v1/status).
 */
export const DECISION_MAX_AGE_SECONDS = 360;

export type PositionsDataState = "fraiche" | "perimee" | "indisponible" | "non_configure";

export async function positionsDataStatus(q: Queryable, wallet: string | null, opts: { exposureLimitActive: boolean; nowMs?: number }) {
  const nowMs = opts.nowMs ?? Date.now();
  if (!wallet) {
    return { state: "non_configure" as PositionsDataState, usage: usage(null, opts.exposureLimitActive, null, null), incident: null };
  }
  const key = wallet.toLowerCase();
  const st = (
    await q.query<{
      fetched_at: Date | null; complete: boolean | null; consecutive_failures: number; backoff_until: Date | null; last_error: UpstreamErrorInfo | null;
      last_error_at: Date | null; state_version: string; fetched_attempt_id: string | null;
    }>(
      `SELECT fetched_at, complete, consecutive_failures, backoff_until, last_error, last_error_at, state_version, fetched_attempt_id
         FROM positions_read_state WHERE wallet = $1`,
      [key]
    )
  ).rows[0];
  const snap = (
    await q.query<{ as_of: Date; listing_complete: boolean | null }>(
      `SELECT as_of, COALESCE((details->>'listing_complete')::boolean, complete) AS listing_complete
         FROM portfolio_snapshots WHERE account_id = $1 ORDER BY as_of DESC LIMIT 1`,
      [`live:${key}`]
    )
  ).rows[0];
  const fillsSince = st?.fetched_at
    ? Number((await q.query<{ n: string }>("SELECT COUNT(*) AS n FROM fills WHERE account_id = $1 AND matched_at > $2", [`live:${key}`, st.fetched_at])).rows[0]!.n)
    : 0;
  const ageSeconds = st?.fetched_at ? Math.max(0, Math.round((nowMs - st.fetched_at.getTime()) / 1000)) : null;
  const failing = (st?.consecutive_failures ?? 0) > 0;
  const state: PositionsDataState =
    ageSeconds === null || ageSeconds > READ_POLICIES.display.staleFallbackMs / 1000
      ? "indisponible"
      : ageSeconds <= DECISION_MAX_AGE_SECONDS && !failing && st?.complete === true
        ? "fraiche"
        : "perimee";
  // Même évaluation que GET /v1/positions, sur la même référence commune (version de l'état partagé).
  const decision = evaluateDecision(referenceOf(st), fillsSince, nowMs);
  const snapAge = snap ? Math.max(0, Math.round((nowMs - snap.as_of.getTime()) / 1000)) : null;
  return {
    state,
    last_read_at: st?.fetched_at ? st.fetched_at.toISOString() : null,
    age_seconds: ageSeconds,
    complete: st?.complete ?? null,
    consecutive_failures: st?.consecutive_failures ?? 0,
    last_error: failing ? (st?.last_error ?? null) : null,
    backoff_until: st?.backoff_until && st.backoff_until.getTime() > nowMs ? st.backoff_until.toISOString() : null,
    dtrader_fills_since_read: fillsSince,
    last_snapshot_at: snap ? snap.as_of.toISOString() : null,
    snapshot_age_seconds: snapAge,
    snapshot_complete: snap ? snap.listing_complete === true : null,
    incident: await openIncident(q),
    reference: decision.inputs,
    decision,
    usage: usage(decision, opts.exposureLimitActive, snapAge, snap ? snap.listing_complete === true : null)
  };
}

export type ReasonCode = "aucune_lecture" | "lecture_trop_ancienne" | "echec_en_cours" | "liste_incomplete" | "executions_depuis_lecture";

/**
 * Évaluation UNIQUE de l'utilisabilité des positions pour une décision de portefeuille, utilisée à l'identique par
 * /v1/status et /v1/positions. Mêmes entrées (référence commune + exécutions DTrader depuis la lecture) et même
 * instant => même résultat. Le résultat dépend du temps (âge) : evaluated_at et valid_until le rendent explicite.
 */
export function evaluateDecision(ref: ReadReference, fillsSince: number, nowMs = Date.now()) {
  const fetchedMs = ref.fetched_at ? Date.parse(ref.fetched_at) : null;
  const ageSeconds = fetchedMs === null ? null : Math.max(0, Math.floor((nowMs - fetchedMs) / 1000));
  const codes: ReasonCode[] = [];
  const reasons: string[] = [];
  if (ageSeconds === null) {
    codes.push("aucune_lecture");
    reasons.push("aucune lecture réussie des positions");
  } else if (ageSeconds > DECISION_MAX_AGE_SECONDS) {
    codes.push("lecture_trop_ancienne");
    reasons.push(`lecture âgée de ${ageSeconds} s (maximum ${DECISION_MAX_AGE_SECONDS} s)`);
  }
  if (ref.consecutive_failures > 0) {
    codes.push("echec_en_cours");
    reasons.push(
      `échec de lecture en cours : ${ref.consecutive_failures} échec(s) depuis la dernière lecture réussie` +
        (ref.last_error_at ? ` (dernier à ${ref.last_error_at.slice(11, 19)} UTC)` : "")
    );
  }
  if (ref.complete === false) {
    codes.push("liste_incomplete");
    reasons.push("liste des positions incomplète");
  }
  if (fillsSince > 0) {
    codes.push("executions_depuis_lecture");
    reasons.push(`${fillsSince} exécution(s) DTrader depuis la lecture`);
  }
  const usable = codes.length === 0;
  return {
    usable,
    reason_codes: codes,
    reasons,
    max_age_seconds: DECISION_MAX_AGE_SECONDS,
    evaluated_at: new Date(nowMs).toISOString(),
    /** Évaluation positive valable au plus jusqu'à cette heure, et seulement tant qu'aucun état plus récent ne la contredit. */
    valid_until: usable && fetchedMs !== null ? new Date(fetchedMs + DECISION_MAX_AGE_SECONDS * 1000).toISOString() : null,
    inputs: { ...ref, age_seconds: ageSeconds, dtrader_fills_since_read: fillsSince }
  };
}

export type DecisionEvaluation = ReturnType<typeof evaluateDecision>;

function usage(decision: DecisionEvaluation | null, exposureLimitActive: boolean, snapAge: number | null, snapComplete: boolean | null) {
  const buyOk = !exposureLimitActive || (snapAge !== null && snapAge <= POSITIONS_SNAPSHOT_MAX_AGE_SECONDS && snapComplete === true);
  return {
    lecture_informative: {
      regle: "toujours servie avec son âge (as_of, read.age_seconds) ; en échec, marquée stale (15 min au plus) puis 502",
      autorisee: decision !== null
    },
    decision_portefeuille: {
      regle: `lecture complète de moins de ${DECISION_MAX_AGE_SECONDS} s, sans échec en cours ni exécution DTrader depuis la lecture ; sinon SUSPENDRE`,
      autorisee: decision?.usable ?? false,
      raisons: decision?.reasons ?? ["wallet non configuré"],
      codes: decision?.reason_codes ?? []
    },
    achat: {
      depend_des_positions: exposureLimitActive,
      regle: exposureLimitActive
        ? `limite d'exposition active : instantané complet de moins de ${POSITIONS_SNAPSHOT_MAX_AGE_SECONDS} s requis (sinon 503 donnees_perimees) ; cash et ordres ouverts relus en direct`
        : "plafonds d'exposition désactivés : ne dépend pas des positions ; cash et ordres ouverts relus en direct",
      autorise_par_les_positions: buyOk
    },
    vente: {
      depend_des_positions: false,
      regle: "parts détenues relues en direct au CLOB à chaque vente ; refus si illisibles (la Data API n'intervient pas)"
    },
    suivi: {
      regle: "instantanés datés de la lecture des positions ; les interruptions restent visibles (admin.js bilan, rapports horaires)"
    }
  };
}
