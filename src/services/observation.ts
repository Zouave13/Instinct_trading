import { readFile } from "node:fs/promises";
import path from "node:path";
import type { Queryable } from "../persistence/db.js";
import { DECISION_MAX_AGE_SECONDS } from "./positions-freshness.js";

/**
 * Bilan des lectures de positions Polymarket sur une fenêtre, calculé UNIQUEMENT depuis les données persistantes
 * (journal des requêtes, instantanés, incidents, outbox Telegram) : aucune requête Polymarket. Ne contient que des
 * FAITS mesurés ; les hypothèses sont rédigées à part (docs/suivi.md, dossier support).
 */
export const SNAPSHOT_INTERVAL_SECONDS = 300;
/** Écart entre deux instantanés au-delà duquel un cycle a été manqué (5 min + marge de planification). */
export const MISSED_CYCLE_GAP_SECONDS = 330;
/** Limite officielle documentée pour GET /v2/positions (par IP, docs.polymarket.com, page « Rate limits »). */
export const DOCUMENTED_LIMIT = { requests: 200, window_seconds: 10, source: "https://docs.polymarket.com/quickstart/introduction/rate-limits" };

const iso = (d: Date | null | undefined) => (d ? d.toISOString() : null);

export async function readsReport(q: Queryable, from: Date, to: Date) {
  const windowSeconds = Math.max(1, Math.round((to.getTime() - from.getTime()) / 1000));

  // 1. Requêtes réellement envoyées (journal).
  const att = (
    await q.query<{ n: number; ok: number; rl: number; first: Date | null; last: Date | null; avg_ms: number | null; max_ms: number | null }>(
      `SELECT COUNT(*)::int AS n, COUNT(*) FILTER (WHERE outcome = 'ok')::int AS ok, COUNT(*) FILTER (WHERE outcome = 'rate_limited')::int AS rl,
              MIN(at) AS first, MAX(at) AS last, ROUND(AVG(duration_ms))::int AS avg_ms, MAX(duration_ms) AS max_ms
         FROM positions_read_attempts WHERE at >= $1 AND at < $2`,
      [from, to]
    )
  ).rows[0]!;
  const byOutcome = (
    await q.query<{ outcome: string; http_status: number | null; n: number }>(
      `SELECT outcome, http_status, COUNT(*)::int AS n FROM positions_read_attempts WHERE at >= $1 AND at < $2 GROUP BY 1, 2 ORDER BY 3 DESC`,
      [from, to]
    )
  ).rows;
  const byCaller = (
    await q.query<{ component: string; purpose: string; n: number; failed: number }>(
      `SELECT component, purpose, COUNT(*)::int AS n, COUNT(*) FILTER (WHERE outcome <> 'ok')::int AS failed
         FROM positions_read_attempts WHERE at >= $1 AND at < $2 GROUP BY 1, 2 ORDER BY 3 DESC`,
      [from, to]
    )
  ).rows;
  const peak = (
    await q.query<{ max10: number | null }>(
      `SELECT MAX(c)::int AS max10 FROM (
         SELECT COUNT(*) OVER (ORDER BY at RANGE BETWEEN interval '10 seconds' PRECEDING AND CURRENT ROW) AS c
           FROM positions_read_attempts WHERE at >= $1 AND at < $2) s`,
      [from, to]
    )
  ).rows[0]!;
  const failures = (
    await q.query<{ at: Date; outcome: string; http_status: number | null; component: string; purpose: string; diagnostic: Record<string, unknown> | null }>(
      `SELECT at, outcome, http_status, component, purpose, diagnostic FROM positions_read_attempts
        WHERE at >= $1 AND at < $2 AND outcome <> 'ok' ORDER BY at DESC LIMIT 50`,
      [from, to]
    )
  ).rows;
  const journalSince = (await q.query<{ first: Date | null }>("SELECT MIN(at) AS first FROM positions_read_attempts")).rows[0]!.first;

  // 2. Instantanés : cadence, interruptions, âge maximal et disponibilité de données fraîches.
  const snaps = (
    await q.query<{ as_of: Date }>(
      `SELECT as_of FROM portfolio_snapshots WHERE account_id LIKE 'live:%' AND as_of >= $1::timestamptz - interval '30 minutes' AND as_of < $2 ORDER BY as_of`,
      [from, to]
    )
  ).rows.map((r) => r.as_of.getTime());
  const okReads = (
    await q.query<{ at: Date }>("SELECT at FROM positions_read_attempts WHERE outcome = 'ok' AND at >= $1::timestamptz - interval '30 minutes' AND at < $2", [from, to])
  ).rows.map((r) => r.at.getTime());
  const goodTimes = [...new Set([...snaps, ...okReads])].sort((a, b) => a - b);
  const interruptions: { from: string; to: string | null; seconds: number }[] = [];
  let maxGap = 0;
  let freshMs = 0;
  const f = from.getTime();
  const t = to.getTime();
  const snapsInWindow = snaps.filter((x) => x >= f);
  for (let i = 0; i < snaps.length; i++) {
    const cur = snaps[i]!;
    const next = snaps[i + 1] ?? t;
    const gap = (next - cur) / 1000;
    if (next > f && gap > MISSED_CYCLE_GAP_SECONDS) {
      interruptions.push({ from: new Date(cur).toISOString(), to: snaps[i + 1] !== undefined ? new Date(next).toISOString() : null, seconds: Math.round(gap) });
    }
    if (next > f) maxGap = Math.max(maxGap, gap);
  }
  for (let i = 0; i < goodTimes.length; i++) {
    const start = Math.max(goodTimes[i]!, f);
    const end = Math.min(goodTimes[i + 1] ?? t, goodTimes[i]! + DECISION_MAX_AGE_SECONDS * 1000, t);
    if (end > start) freshMs += end - start;
  }
  const expectedCycles = Math.floor(windowSeconds / SNAPSHOT_INTERVAL_SECONDS);

  // 3. Notifications humaines liées aux positions (outbox Telegram, dédupliquée).
  const notifs = (
    await q.query<{ kind: string; status: string; n: number }>(
      `SELECT CASE
                WHEN dedupe_key LIKE 'incident:%:alert' THEN 'alerte_incident'
                WHEN dedupe_key LIKE 'incident:%:reminder:%' THEN 'rappel_incident'
                WHEN dedupe_key LIKE 'incident:%:recovered' THEN 'retablissement_incident'
                WHEN dedupe_key LIKE 'health:%:recovered:%' THEN 'retablissement_par_composant'
                ELSE 'alerte_par_composant' END AS kind, status, COUNT(*)::int AS n
         FROM telegram_outbox
        WHERE created_at >= $1 AND created_at < $2
          AND (dedupe_key LIKE 'health:polymarket_positions:%' OR dedupe_key LIKE 'health:live_snapshot:%' OR dedupe_key LIKE 'incident:%')
        GROUP BY 1, 2 ORDER BY 1, 2`,
      [from, to]
    )
  ).rows;
  const incidents = (
    await q.query<{ id: string; opened_at: Date; closed_at: Date | null; alerted_at: Date | null; episodes: number; reminders: number; details: Record<string, unknown> }>(
      `SELECT id, opened_at, closed_at, alerted_at, episodes, reminders, details FROM incidents
        WHERE opened_at < $2 AND (closed_at IS NULL OR closed_at >= $1) ORDER BY opened_at`,
      [from, to]
    )
  ).rows;
  const counters = (await q.query("SELECT attempts_total, failures_total, rate_limited_total, counters_since FROM positions_read_state LIMIT 1")).rows[0] ?? null;

  return {
    fenetre: { debut: from.toISOString(), fin: to.toISOString(), heures: Math.round((windowSeconds / 3600) * 10) / 10 },
    requetes: {
      journal_disponible_depuis: iso(journalSince),
      total: att.n,
      reussies: att.ok,
      refusees_429: att.rl,
      autres_echecs: att.n - att.ok - att.rl,
      taux_reussite: att.n ? Math.round((att.ok / att.n) * 1000) / 10 : null,
      par_resultat: byOutcome,
      par_appelant: byCaller,
      par_heure: Math.round((att.n / (windowSeconds / 3600)) * 10) / 10,
      max_sur_10_s: peak.max10 ?? 0,
      limite_documentee: DOCUMENTED_LIMIT,
      duree_ms: { moyenne: att.avg_ms, max: att.max_ms },
      premiere: iso(att.first),
      derniere: iso(att.last),
      echecs_recents: failures.map((x) => ({ at: x.at.toISOString(), resultat: x.outcome, http: x.http_status, appelant: `${x.component}/${x.purpose}`, diagnostic: x.diagnostic }))
    },
    instantanes: {
      attendus: expectedCycles,
      ecrits: snapsInWindow.length,
      taux_cycles_reussis: expectedCycles ? Math.min(100, Math.round((snapsInWindow.length / expectedCycles) * 1000) / 10) : null,
      interruptions: interruptions.length,
      duree_totale_interruptions_s: interruptions.reduce((a, x) => a + x.seconds, 0),
      plus_longue_interruption_s: interruptions.reduce((a, x) => Math.max(a, x.seconds), 0),
      age_max_donnees_s: Math.round(maxGap),
      detail_interruptions: interruptions.slice(-30)
    },
    disponibilite: {
      definition: `part du temps où une lecture réussie de moins de ${DECISION_MAX_AGE_SECONDS} s existait (données utilisables pour une décision)`,
      pourcentage: Math.round((freshMs / (windowSeconds * 1000)) * 1000) / 10
    },
    notifications: notifs,
    incidents: incidents.map((x) => ({
      id: x.id, ouvert: x.opened_at.toISOString(), clos: iso(x.closed_at), alerte: iso(x.alerted_at), episodes: x.episodes, rappels: x.reminders, resume: x.details.summary ?? null
    })),
    compteurs_cumules: counters
  };
}

/** Dossier de diagnostic pour le support Polymarket (texte), à relire et à envoyer SEULEMENT avec l'accord de l'utilisateur. */
export async function supportDossier(q: Queryable, from: Date, to: Date, wallet: string | null): Promise<string> {
  const r = await readsReport(q, from, to);
  let sdk = "inconnue";
  try {
    sdk = (JSON.parse(await readFile(path.join(process.cwd(), "node_modules/@polymarket/client/package.json"), "utf8")) as { version: string }).version;
  } catch {
    // version non lisible : laissée « inconnue »
  }
  const fails = r.requetes.echecs_recents.filter((x) => x.resultat === "rate_limited").slice(0, 20);
  const st = (
    await q.query<{ n: number | null; pages: number | null }>(
      "SELECT jsonb_array_length(COALESCE(positions, '[]'::jsonb)) AS n, pages FROM positions_read_state WHERE wallet = $1",
      [(wallet ?? "").toLowerCase()]
    )
  ).rows[0];
  const shortWallet = wallet ? `${wallet.slice(0, 6)}…${wallet.slice(-4)}` : "non configuré";
  return [
    "# Brouillon de dossier : HTTP 429 sur GET /v2/positions (Data API)",
    "",
    "Brouillon généré par DTrader, à relire. Rien n'a été envoyé.",
    "",
    "## Contexte",
    `- Client : @polymarket/client ${sdk} (Node.js), sans réessai SDK (retries: 0) ; une seule lecture à la fois par wallet.`,
    `- Requête : GET https://data-api.polymarket.com/v2/positions?user=<wallet>&limit=500 (wallet ${shortWallet}, ${st?.n ?? "?"} positions, ${st?.pages ?? "?"} page(s)).`,
    "- Adresse complète du wallet et IP du serveur : à ajouter seulement si vous l'acceptez.",
    `- Limite documentée : ${DOCUMENTED_LIMIT.requests} requêtes / ${DOCUMENTED_LIMIT.window_seconds} s par IP pour /v2/positions (${DOCUMENTED_LIMIT.source}).`,
    "",
    `## Mesures (${r.fenetre.debut} → ${r.fenetre.fin}, ${r.fenetre.heures} h)`,
    `- Requêtes envoyées : ${r.requetes.total} (${r.requetes.par_heure} par heure ; au plus ${r.requetes.max_sur_10_s} sur 10 s).`,
    `- Refus HTTP 429 : ${r.requetes.refusees_429} ; autres échecs : ${r.requetes.autres_echecs} ; taux de réussite : ${r.requetes.taux_reussite ?? "n/d"} %.`,
    `- Disponibilité de données de moins de ${DECISION_MAX_AGE_SECONDS} s : ${r.disponibilite.pourcentage} % du temps ; plus longue interruption : ${r.instantanes.plus_longue_interruption_s} s.`,
    "",
    "## Écart avec la documentation",
    "- Documenté (v2) : un 429 porte un corps JSON (error, code, retryable, trace_id), un en-tête Retry-After et x-trace-id.",
    `- Observé (voir en-têtes ci-dessous) : corps vide, pas de Retry-After, x-cache « Error from cloudfront » ; cadence mesurée : ${r.requetes.par_heure} requêtes par heure.`,
    "",
    "## Refus 429 récents (UTC, en-têtes de diagnostic)",
    ...(fails.length
      ? fails.map((x) => {
          const d = (x.diagnostic ?? {}) as Record<string, unknown>;
          return `- ${x.at} : cf-ray=${d["cf-ray"] ?? "?"} x-cache=${d["x-cache"] ?? "?"} x-amz-cf-pop=${d["x-amz-cf-pop"] ?? "?"} x-amz-cf-id=${d["x-amz-cf-id"] ?? "?"} x-trace-id=${d["x-trace-id"] ?? "absent"} retry-after=${d["retry-after"] ?? "absent"} content-length=${d.body_bytes ?? "?"}`;
        })
      : ["- aucun dans la fenêtre"]),
    "",
    "## Questions",
    "1. Ces 429 (CloudFront, sans Retry-After) relèvent-ils d'une limite par client autre que celle documentée, ou d'une protection de capacité ?",
    "2. Quelle cadence de lecture des positions d'un wallet recommandez-vous, et quel délai respecter sans Retry-After ?",
    "3. La taille de page (limit=500, maximum 1000) entre-t-elle dans la notion de « requête lourde » ?"
  ].join("\n");
}

/**
 * Rapports horaires (heures complètes) enregistrés en base ; rattrape les heures manquantes des dernières 24 h
 * (y compris avant le journal des requêtes : instantanés, incidents et notifications restent mesurés). Idempotent.
 */
export async function writeHourlyReports(q: Queryable, nowMs = Date.now()): Promise<number> {
  const end = Math.floor(nowMs / 3_600_000) * 3_600_000;
  let written = 0;
  for (let i = 24; i >= 1; i--) {
    const start = new Date(end - i * 3_600_000);
    const exists = await q.query("SELECT 1 FROM observation_reports WHERE kind = 'positions_reads' AND period_start = $1", [start]);
    if (exists.rowCount) continue;
    const stop = new Date(start.getTime() + 3_600_000);
    const data = await readsReport(q, start, stop);
    const r = await q.query(
      `INSERT INTO observation_reports (kind, period_start, period_end, data) VALUES ('positions_reads', $1, $2, $3) ON CONFLICT (kind, period_start) DO NOTHING`,
      [start, stop, JSON.stringify(data)]
    );
    written += r.rowCount ?? 0;
  }
  return written;
}
