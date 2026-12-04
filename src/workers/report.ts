import type { Db } from "../persistence/db.js";
import type { Services } from "../services/services.js";
import { fmtNum } from "../telegram/format.js";

/**
 * Rapport (midi ou à la demande). Toujours étiqueté PAPER / LIVE ; valeurs indisponibles = « n/d ».
 * Fuseau : REPORT_TIMEZONE explicitement configuré.
 */
export async function buildReport(db: Db, s: Services, periodKey: string | null): Promise<string> {
  const st = await s.status();
  const tz = s.config.REPORT_TIMEZONE ?? "UTC";
  const now = new Intl.DateTimeFormat("fr-FR", { timeZone: tz, dateStyle: "full", timeStyle: "short" }).format(new Date());
  const lines: string[] = [`Rapport DTrader${periodKey ? ` (${periodKey})` : ""} - ${now} [${tz}]`, `Mode : ${st.mode}${st.paused ? " (PAUSE)" : ""}`];
  try {
    const b = await s.accounts.balance(undefined);
    lines.push(`${b.simulated ? "[PAPER] " : "[COMPTE RÉEL] "}Solde ${fmtNum(b.collateral)} | réservé ${fmtNum(b.reserved_by_open_orders)} | dispo ${fmtNum(b.available)}${b.stale ? " (périmé)" : ""}`);
  } catch {
    lines.push("Solde : indisponible");
  }
  const acc = await s.accounts.resolveAccount(undefined);
  if (acc.id) {
    const { rows } = await db.query<{ first: string | null; last: string | null; complete: boolean | null }>(
      `WITH today AS (SELECT equity, as_of, complete FROM portfolio_snapshots WHERE account_id = $1 AND (as_of AT TIME ZONE $2)::date = (now() AT TIME ZONE $2)::date)
       SELECT (SELECT equity FROM today ORDER BY as_of ASC LIMIT 1) AS first, (SELECT equity FROM today ORDER BY as_of DESC LIMIT 1) AS last,
              (SELECT bool_and(complete) FROM today) AS complete`,
      [acc.id, tz]
    );
    const r = rows[0]!;
    lines.push(r.first && r.last ? `Valeur portefeuille : début ${r.first} -> actuel ${r.last}${r.complete ? "" : " (partiel)"}` : "Valeur portefeuille : n/d (pas d'instantané aujourd'hui)");
    const o = await db.query<{ state: string; n: string }>(`SELECT state, COUNT(*) AS n FROM orders WHERE account_id = $1 AND created_at > now() - interval '24 hours' GROUP BY state ORDER BY state`, [acc.id]);
    lines.push(`Ordres 24 h : ${o.rows.map((x) => `${x.state} ${x.n}`).join(", ") || "aucun"}`);
    const f = await db.query<{ n: string; failed: string }>(`SELECT COUNT(*) AS n, COUNT(*) FILTER (WHERE settlement_status = 'failed') AS failed FROM fills WHERE account_id = $1 AND matched_at > now() - interval '24 hours'`, [acc.id]);
    lines.push(`Exécutions 24 h : ${f.rows[0]!.n}${Number(f.rows[0]!.failed) > 0 ? ` (dont ${f.rows[0]!.failed} règlement(s) ÉCHOUÉ(S))` : ""}`);
  }
  lines.push(`Ordres incertains : ${st.unknown_orders}`);
  const comps = st.components as { component: string; status: string }[];
  const bad = comps.filter((c) => c.status !== "ok" && c.status !== "disabled");
  lines.push(bad.length ? `Composants dégradés : ${bad.map((c) => `${c.component}=${c.status}`).join(", ")}` : "Composants : OK");
  lines.push(`Config risque v${st.risk_config_version}`);
  return lines.join("\n");
}

/** Rapport de midi : déclenché une seule fois par jour local (clé persistante, dédoublonnée). */
export async function maybeSendNoonReport(db: Db, s: Services, now = new Date()): Promise<"sent" | "not_due" | "already_sent" | "not_configured"> {
  const tz = s.config.REPORT_TIMEZONE;
  if (!tz) return "not_configured";
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", hourCycle: "h23" }).formatToParts(now).map((p) => [p.type, p.value]));
  if (Number(parts.hour) < 12) return "not_due";
  const periodKey = `${parts.year}-${parts.month}-${parts.day}`;
  const ins = await db.query(`INSERT INTO scheduled_runs (job, period_key) VALUES ('noon_report', $1) ON CONFLICT DO NOTHING`, [periodKey]);
  if (ins.rowCount === 0) return "already_sent";
  try {
    const text = await buildReport(db, s, periodKey);
    await s.notifier.telegram(db, text, `noon_report:${periodKey}`);
    await db.query(`UPDATE scheduled_runs SET status = 'done', finished_at = now() WHERE job = 'noon_report' AND period_key = $1`, [periodKey]);
    return "sent";
  } catch (err) {
    await db.query(`UPDATE scheduled_runs SET status = 'failed', finished_at = now(), details = $2 WHERE job = 'noon_report' AND period_key = $1`, [periodKey, JSON.stringify({ error: err instanceof Error ? err.name : "erreur" })]);
    throw err;
  }
}
