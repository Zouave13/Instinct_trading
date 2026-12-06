import type { Db, DbClient } from "../persistence/db.js";
import { lockKey, withTransaction } from "../persistence/db.js";
import type { Notifier } from "../services/notifier.js";

/**
 * Incidents regroupés pour les notifications HUMAINES (Telegram). Une famille réunit des composants de santé liés à
 * une même cause (ex. lecture des positions : « polymarket_positions » et « live_snapshot »). Les états réels des
 * composants restent exposés tels quels par l'API (/v1/status) ; seules les notifications sont regroupées :
 *  - alerte après ALERT_AFTER d'état dégradé CONTINU (un échec isolé rétabli plus vite ne notifie personne) ;
 *  - rappel au plus toutes les REMINDER_EVERY tant que l'état reste dégradé ;
 *  - récidives regroupées : un nouvel échec avant la confirmation du rétablissement prolonge le même incident ;
 *  - un seul rétablissement, après CONFIRM sans aucun état dégradé ET un instantané réussi depuis le dernier échec,
 *    envoyé seulement si une alerte avait été envoyée ;
 *  - déduplication persistante (table incidents + clés de l'outbox Telegram), y compris après redémarrage.
 * Les incidents financiers ou de sécurité (ordres incertains, verrou, règlements…) gardent leurs alertes distinctes.
 */
export type IncidentFamily = { family: string; components: string[]; label: string };

export const POSITIONS_FAMILY: IncidentFamily = {
  family: "positions_polymarket",
  components: ["polymarket_positions", "live_snapshot"],
  label: "positions Polymarket"
};
export const ALERT_AFTER_MS = 3 * 60_000;
export const REMINDER_EVERY_MS = 30 * 60_000;
export const CONFIRM_MS = 15 * 60_000;

const BAD = new Set(["degraded", "error"]);

type IncidentRow = {
  id: string;
  opened_at: Date;
  bad_since: Date | null;
  last_bad_at: Date;
  episodes: number;
  alerted_at: Date | null;
  last_reminder_at: Date | null;
  reminders: number;
};

export type IncidentAction = "none" | "opened" | "alerted" | "reminded" | "recovered" | "closed_silently";

const hhmm = (d: Date) => d.toISOString().slice(11, 19);
const minutes = (ms: number) => (ms < 120_000 ? `${Math.max(0, Math.round(ms / 1000))} s` : `${Math.round(ms / 60_000)} min`);

export class IncidentWatch {
  private readonly now: () => Date;
  constructor(private readonly deps: { db: Db; notifier: Notifier; family?: IncidentFamily; now?: () => Date }) {
    this.now = deps.now ?? (() => new Date());
  }

  private get fam(): IncidentFamily {
    return this.deps.family ?? POSITIONS_FAMILY;
  }

  async check(): Promise<IncidentAction> {
    const fam = this.fam;
    return withTransaction(this.deps.db, async (c) => {
      await lockKey(c, `incident:${fam.family}`);
      const now = this.now();
      const comps = (
        await c.query<{ component: string; status: string; status_since: Date; alerted_status: string | null; details: Record<string, unknown> }>(
          "SELECT component, status, status_since, alerted_status, details FROM component_health WHERE component = ANY($1) FOR UPDATE",
          [fam.components]
        )
      ).rows;
      const bad = comps.filter((x) => BAD.has(x.status));
      let inc = (await c.query<IncidentRow>("SELECT * FROM incidents WHERE family = $1 AND closed_at IS NULL FOR UPDATE", [fam.family])).rows[0] ?? null;

      // Alerte déjà envoyée par l'ancien mécanisme (un message par composant) : reprise dans l'incident, pour qu'un
      // seul rétablissement soit envoyé plus tard ; l'ancien marqueur est levé.
      const legacy = comps.filter((x) => x.alerted_status !== null);
      if (legacy.length > 0) {
        const since = new Date(Math.min(...legacy.map((x) => x.status_since.getTime())));
        if (!inc) {
          inc = await insertIncident(c, fam.family, since, bad.length ? since : null, now, { legacy_alert: legacy.map((x) => x.component) });
        }
        await c.query("UPDATE incidents SET alerted_at = COALESCE(alerted_at, $2), last_reminder_at = COALESCE(last_reminder_at, $2) WHERE id = $1", [inc.id, since]);
        inc.alerted_at ??= since;
        inc.last_reminder_at ??= since;
        await c.query("UPDATE component_health SET alerted_status = NULL WHERE component = ANY($1)", [legacy.map((x) => x.component)]);
      }

      if (bad.length > 0) {
        const badSince = new Date(Math.min(...bad.map((x) => x.status_since.getTime())));
        let action: IncidentAction = "none";
        if (!inc) {
          inc = await insertIncident(c, fam.family, badSince, badSince, now, {});
          action = "opened";
        } else if (inc.bad_since === null) {
          // Récidive avant confirmation du rétablissement : même incident, nouvel épisode.
          const start = badSince.getTime() > inc.last_bad_at.getTime() ? badSince : now;
          await c.query("UPDATE incidents SET bad_since = $2, episodes = episodes + 1 WHERE id = $1", [inc.id, start]);
          inc.bad_since = start;
          inc.episodes += 1;
        }
        await c.query("UPDATE incidents SET last_bad_at = $2 WHERE id = $1", [inc.id, now]);
        const continuous = now.getTime() - inc.bad_since!.getTime();
        if (!inc.alerted_at && continuous >= ALERT_AFTER_MS) {
          const text = await this.alertText(c, inc, now, bad);
          await this.deps.notifier.emit(
            c,
            "system.degraded",
            {
              component: fam.family, status: "degraded", since: inc.bad_since!.toISOString(), episodes: inc.episodes,
              // Incident de NOTIFICATION : il n'interdit aucune opération ; l'autorisation de décision est structurée ailleurs.
              notification_only: true, affects_operations: false, decision_source: "GET /v1/status → positions_data.decision"
            },
            `incident:${inc.id}:event`
          );
          await this.deps.notifier.telegram(c, text, `incident:${inc.id}:alert`, { priority: "alerte" });
          await c.query("UPDATE incidents SET alerted_at = $2, last_reminder_at = $2 WHERE id = $1", [inc.id, now]);
          return "alerted";
        }
        if (inc.alerted_at && now.getTime() - (inc.last_reminder_at ?? inc.alerted_at).getTime() >= REMINDER_EVERY_MS) {
          const n = inc.reminders + 1;
          await this.deps.notifier.telegram(c, await this.reminderText(c, inc, now, bad), `incident:${inc.id}:reminder:${n}`, { priority: "alerte" });
          await c.query("UPDATE incidents SET last_reminder_at = $2, reminders = $3 WHERE id = $1", [inc.id, now, n]);
          return "reminded";
        }
        return action;
      }

      if (!inc) return "none";
      if (inc.bad_since !== null) {
        await c.query("UPDATE incidents SET bad_since = NULL WHERE id = $1", [inc.id]);
        inc.bad_since = null;
      }
      // Rétablissement confirmé : aucun état dégradé depuis CONFIRM et un instantané réussi depuis le dernier échec.
      if (now.getTime() - inc.last_bad_at.getTime() < CONFIRM_MS) return "none";
      const snap = await c.query<{ as_of: Date }>(
        "SELECT as_of FROM portfolio_snapshots WHERE account_id LIKE 'live:%' AND as_of > $1 ORDER BY as_of LIMIT 1",
        [inc.last_bad_at]
      );
      if (snap.rowCount === 0) return "none";
      const firstGood = snap.rows[0]!.as_of;
      const summary = await this.summary(c, inc, now);
      await c.query("UPDATE incidents SET closed_at = $2, recovery_notified = $3, details = details || $4 WHERE id = $1", [
        inc.id, now, inc.alerted_at !== null, JSON.stringify({ summary })
      ]);
      if (!inc.alerted_at) return "closed_silently";
      await this.deps.notifier.telegram(
        c,
        `Rétabli (confirmé) : ${fam.label} lues normalement depuis ${minutes(now.getTime() - inc.last_bad_at.getTime())}. ` +
          `Incident ${hhmm(inc.opened_at)}–${hhmm(inc.last_bad_at)} UTC (${minutes(inc.last_bad_at.getTime() - inc.opened_at.getTime())}), ` +
          `${inc.episodes} épisode(s), ${summary.failed_requests} requête(s) refusée(s) sur ${summary.requests}, ` +
          `âge maximal des données ${summary.max_data_age_seconds !== null ? minutes(summary.max_data_age_seconds * 1000) : "inconnu"}. ` +
          `Ce message confirme seulement la stabilité : les lectures avaient repris dès ${hhmm(firstGood)} UTC, et les décisions dès que /status l'indiquait.`,
        `incident:${inc.id}:recovered`,
        { priority: "alerte" }
      );
      return "recovered";
    });
  }

  /** Chiffres de l'incident depuis les données persistantes (journal des requêtes et instantanés). */
  private async summary(c: DbClient, inc: IncidentRow, now: Date) {
    const att = (
      await c.query<{ n: number; failed: number; kinds: string[] | null }>(
        `SELECT COUNT(*)::int AS n, COUNT(*) FILTER (WHERE outcome <> 'ok')::int AS failed,
                array_agg(DISTINCT outcome || COALESCE(' ' || http_status, '')) FILTER (WHERE outcome <> 'ok') AS kinds
           FROM positions_read_attempts WHERE at >= $1 AND at <= $2`,
        [inc.opened_at, now]
      )
    ).rows[0]!;
    // Âge maximal des données = plus grand écart entre deux instantanés réussis autour de l'incident.
    const gap = (
      await c.query<{ max_gap: number | null }>(
        `SELECT MAX(EXTRACT(EPOCH FROM as_of - prev))::int AS max_gap FROM (
           SELECT as_of, LAG(as_of) OVER (ORDER BY as_of) AS prev FROM portfolio_snapshots
            WHERE account_id LIKE 'live:%' AND as_of >= $1::timestamptz - interval '15 minutes' AND as_of <= $2) s`,
        [inc.opened_at, now]
      )
    ).rows[0]!;
    return { requests: att.n, failed_requests: att.failed, failure_kinds: att.kinds ?? [], max_data_age_seconds: gap.max_gap };
  }

  private async lastGood(c: DbClient): Promise<{ at: Date | null }> {
    const r = await c.query<{ as_of: Date }>("SELECT as_of FROM portfolio_snapshots WHERE account_id LIKE 'live:%' ORDER BY as_of DESC LIMIT 1");
    return { at: r.rows[0]?.as_of ?? null };
  }

  private cause(bad: { details: Record<string, unknown> }[]): string {
    for (const b of bad) {
      const e = b.details?.last_error as { kind?: string; http_status?: number | null } | undefined;
      if (e?.kind) return `${e.kind}${e.http_status ? ` HTTP ${e.http_status}` : ""}`;
    }
    return "cause non classée (voir /status)";
  }

  private async alertText(c: DbClient, inc: IncidentRow, now: Date, bad: { details: Record<string, unknown> }[]): Promise<string> {
    const s = await this.summary(c, inc, now);
    const last = await this.lastGood(c);
    return [
      `ALERTE ${this.fam.label} : lecture impossible depuis ${minutes(now.getTime() - inc.bad_since!.getTime())} (${this.cause(bad)}).`,
      `Dernière lecture réussie : ${last.at ? `${hhmm(last.at)} UTC (âge ${minutes(now.getTime() - last.at.getTime())})` : "aucune"}. ` +
        `${s.failed_requests} requête(s) refusée(s) sur ${s.requests} depuis ${hhmm(inc.opened_at)} UTC ; ${inc.episodes} épisode(s).`,
      "Cet incident concerne la NOTIFICATION : il n'interdit aucune opération. Décisions de portefeuille : selon /status " +
        "(positions_data.decision), possibles de nouveau dès la prochaine lecture réussie, sans attendre de message. " +
        "Achats et ventes : contrôles directs inchangés (cash, ordres ouverts, parts détenues relues au CLOB).",
      "Rappel au plus toutes les 30 min. Le message « Rétabli (confirmé) » arrive après 15 min sans échec : il confirme la stabilité et ne conditionne rien."
    ].join("\n");
  }

  private async reminderText(c: DbClient, inc: IncidentRow, now: Date, bad: { details: Record<string, unknown> }[]): Promise<string> {
    const s = await this.summary(c, inc, now);
    const last = await this.lastGood(c);
    return (
      `RAPPEL ${this.fam.label} : incident ouvert depuis ${hhmm(inc.opened_at)} UTC (${minutes(now.getTime() - inc.opened_at.getTime())}), ` +
      `toujours en échec (${this.cause(bad)}) ; ${inc.episodes} épisode(s), ${s.failed_requests} refus sur ${s.requests} requête(s). ` +
      `Dernière lecture réussie : ${last.at ? `${hhmm(last.at)} UTC` : "aucune"}. L'incident n'interdit rien : décision de portefeuille selon /status (positions_data.decision).`
    );
  }
}

async function insertIncident(c: DbClient, family: string, openedAt: Date, badSince: Date | null, now: Date, details: Record<string, unknown>): Promise<IncidentRow> {
  const prev = await c.query<{ closed_at: Date }>(
    "SELECT closed_at FROM incidents WHERE family = $1 AND closed_at > $2::timestamptz - interval '24 hours' ORDER BY closed_at DESC LIMIT 1",
    [family, now]
  );
  const { rows } = await c.query<IncidentRow>(
    `INSERT INTO incidents (family, opened_at, bad_since, last_bad_at, details) VALUES ($1, $2, $3, $4, $5) RETURNING *`,
    [family, openedAt, badSince, now, JSON.stringify({ ...details, previous_closed_at: prev.rows[0]?.closed_at ?? null })]
  );
  return rows[0]!;
}

/** Incident ouvert d'une famille (pour /v1/status), sans effet de bord. */
export async function openIncident(q: { query: Db["query"] }, family = POSITIONS_FAMILY.family) {
  const { rows } = await q.query<IncidentRow & { family: string }>("SELECT * FROM incidents WHERE family = $1 AND closed_at IS NULL", [family]);
  const r = rows[0];
  if (!r) return null;
  return {
    family: r.family,
    opened_at: r.opened_at.toISOString(),
    degraded_since: r.bad_since ? r.bad_since.toISOString() : null,
    last_degraded_at: r.last_bad_at.toISOString(),
    episodes: r.episodes,
    alerted: r.alerted_at !== null,
    recovery_confirmation:
      r.bad_since === null ? `stabilité en cours de confirmation pour la notification (${CONFIRM_MS / 60_000} min sans échec) ; sans effet sur les opérations` : null,
    /** Incident de notification humaine : n'interdit aucune opération (autorisation de décision : positions_data.decision). */
    notification_only: true,
    affects_operations: false
  };
}
