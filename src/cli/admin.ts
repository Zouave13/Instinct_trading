import { randomUUID } from "node:crypto";
import { bootstrap } from "../bootstrap.js";
import { loadConfig } from "../config/config.js";
import { DTraderError } from "../domain/errors.js";
import type { Db } from "../persistence/db.js";
import { createPool } from "../persistence/db.js";
import { autonomousPolicy, summarizePolicy } from "../risk/config.js";
import { createPrincipal, findPrincipalByName } from "../security/principals.js";
import type { Principal } from "../security/principals.js";
import type { Actor } from "../services/order-service.js";
import type { PositionView } from "../services/positions.js";
import { readsReport, supportDossier } from "../services/observation.js";
import { readStateSummary } from "../services/positions-reader.js";
import { POSITION_VIEWS } from "../services/positions.js";

/**
 * Administration locale par SSH (aucun token admin à créer, stocker ou coller) : mêmes services et mêmes
 * contrôles que l'API /v1/admin, avec un principal interne « cli-admin » sans token HTTP.
 *   status | live-gate | diag | positions [vue] | policy [show | autonome --confirm APPLIQUER-POLITIQUE-AUTONOME]
 *   Observation (base seule, aucune requête externe) : lectures | bilan [heures=24] | rapports [heures=24] | dossier-support [heures=24]
 *   risk-get | risk-set [commentaire] (JSON v2 sur l'entrée standard)
 *   mode <read_only|paper|live> [--confirm ACTIVER-LIVE] | pause [raison] | resume | resolve-unknown <order_uuid>
 * Exemple : dtr docker compose exec -T api node dist/cli/admin.js risk-set "limites initiales" < risk.json
 */
async function cliPrincipal(db: Parameters<typeof findPrincipalByName>[0]): Promise<Principal> {
  const existing = await findPrincipalByName(db, "cli-admin");
  if (existing) return existing;
  return (await createPrincipal(db, { name: "cli-admin", kind: "operator", scopes: ["read", "cancel", "admin"], withToken: false })).principal;
}

type ReportData = Awaited<ReturnType<typeof readsReport>>;

/** Rapport horaire en une ligne : requêtes, refus, cycles, interruptions, âge maximal, disponibilité, notifications. */
function compactReport(start: Date, d: ReportData): string {
  const notif = d.notifications.reduce((a, n) => a + n.n, 0);
  return [
    start.toISOString().slice(0, 13) + "h UTC",
    `requêtes ${d.requetes.total} (ok ${d.requetes.reussies}, 429 ${d.requetes.refusees_429}, autres ${d.requetes.autres_echecs})`,
    `instantanés ${d.instantanes.ecrits}/${d.instantanes.attendus}`,
    `interruptions ${d.instantanes.interruptions} (max ${d.instantanes.plus_longue_interruption_s} s)`,
    `âge max ${d.instantanes.age_max_donnees_s} s`,
    `dispo ${d.disponibilite.pourcentage} %`,
    `notifications ${notif}`
  ].join(" | ");
}

/** État partagé des lectures de positions, sans l'adresse complète du wallet ni la liste des positions. */
function compactReadState(r: Record<string, unknown>) {
  const { wallet, ...rest } = r;
  return { wallet: typeof wallet === "string" ? `${wallet.slice(0, 6)}…${wallet.slice(-4)}` : null, ...rest };
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const c of process.stdin) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

/**
 * Observation PASSIVE des lectures de positions : base de données seulement (aucun client Polymarket, aucun signer,
 * aucune requête externe) ; état partagé API/worker, santé et derniers instantanés (datés de la lecture).
 */
async function lectures(db: Db) {
  return {
    maintenant: new Date().toISOString(),
    etat_partage: (await readStateSummary(db)).map(compactReadState),
    // Dernières requêtes réelles (journal) : pour comparer une réponse d'API (read_attempt_id) à la requête qui l'a produite.
    dernieres_requetes: (
      await db.query(
        `SELECT id, at, duration_ms, purpose, component, outcome, http_status, positions_count, diagnostic->>'cf-ray' AS cf_ray
           FROM positions_read_attempts ORDER BY id DESC LIMIT 20`
      )
    ).rows,
    sante: (
      await db.query(
        `SELECT component, status, status_since, updated_at, details FROM component_health
          WHERE component IN ('live_snapshot', 'polymarket_positions') ORDER BY component`
      )
    ).rows,
    instantanes: (
      await db.query(
        `SELECT as_of, details->>'written_at' AS ecrit_a, complete, details->'positions_read' AS lecture, (details->>'positions')::int AS positions
           FROM portfolio_snapshots WHERE account_id LIKE 'live:%' ORDER BY id DESC LIMIT 6`
      )
    ).rows
  };
}

const [cmd, ...rest] = process.argv.slice(2);
/** Commandes d'observation sur la base SEULE (aucun client Polymarket, aucun signer, aucune requête externe). */
const DB_ONLY = new Set(["lectures", "bilan", "rapports", "dossier-support"]);
if (cmd && DB_ONLY.has(cmd)) {
  const cfg = loadConfig();
  const db = createPool(cfg.DATABASE_URL, 1);
  try {
    const hours = Math.min(Math.max(Number(rest[0] ?? 24) || 24, 1), 24 * 30);
    const to = new Date();
    const from = new Date(to.getTime() - hours * 3_600_000);
    if (cmd === "lectures") process.stdout.write(`${JSON.stringify(await lectures(db), null, 2)}\n`);
    else if (cmd === "bilan") process.stdout.write(`${JSON.stringify(await readsReport(db, from, to), null, 2)}\n`);
    else if (cmd === "dossier-support") process.stdout.write(`${await supportDossier(db, from, to, cfg.POLYMARKET_WALLET_ADDRESS ?? null)}\n`);
    else {
      // Rapports horaires enregistrés par le worker : une ligne compacte par heure (la plus récente en dernier).
      const { rows } = await db.query<{ period_start: Date; data: ReportData }>(
        "SELECT period_start, data FROM observation_reports WHERE kind = 'positions_reads' ORDER BY period_start DESC LIMIT $1",
        [Math.min(hours, 24 * 30)]
      );
      for (const r of rows.reverse()) process.stdout.write(`${compactReport(r.period_start, r.data)}\n`);
      if (rows.length === 0) process.stdout.write("Aucun rapport horaire enregistré pour l'instant (le worker en écrit un par heure).\n");
    }
  } finally {
    await db.end();
  }
  process.exit(0);
}
// Sortie standard réservée au JSON de résultat : seuls les journaux d'erreur sont émis.
process.env.LOG_LEVEL = "error";
const rt = await bootstrap("cli");
try {
  const s = rt.services;
  const actor: Actor = { principal: await cliPrincipal(rt.db), channel: "api", requestId: `cli_${randomUUID()}`, label: "cli-admin" };
  let out: unknown;
  switch (cmd) {
    case "status":
      out = await s.status();
      break;
    case "live-gate":
      out = await s.liveGate.evaluate(true);
      break;
    case "diag": {
      // Diagnostic compact, sans secret : mode, santé des composants, files, ordres incertains.
      const q = async (sql: string) => (await rt.db.query(sql)).rows;
      const st = await s.status();
      // Vue des ordres ouverts du compte réel (lecture authentifiée seulement ; aucune écriture chez Polymarket).
      let account: unknown = null;
      try {
        const b = (await s.accounts.balance("live")) as Record<string, unknown>;
        const v = b.open_orders_view as { complete?: boolean; api_keys?: number | null; method?: string } | null | undefined;
        account = {
          status: b.status ?? null,
          collateral: b.collateral ?? null,
          available: b.available ?? null,
          available_certainty: b.available_certainty ?? null,
          open_orders: v ? { method: v.method, complete: v.complete, api_keys: v.api_keys } : (b.open_orders_error ?? null)
        };
      } catch (err) {
        account = { error: err instanceof DTraderError ? err.code : "erreur" };
      }
      out = {
        mode: st.mode,
        paused: st.paused,
        agent_suspension: (st as { agent_suspension?: unknown }).agent_suspension ?? null,
        policy: (st as { policy?: { version: number; summary: string; business_limits_active: string[]; technical: unknown } }).policy ?? null,
        eligibility: (st as { eligibility?: unknown }).eligibility ?? null,
        signer: { configured: (st as { polymarket?: { signer_configured?: boolean } }).polymarket?.signer_configured ?? null, kind: st.signer_kind ?? null },
        live_account: account,
        live_submission: st.live_submission,
        components: (await q(`SELECT component || ' : ' || status || ' (mis à jour il y a ' || round(EXTRACT(EPOCH FROM now() - updated_at))::int || ' s)' AS l
                                 FROM component_health ORDER BY component`)).map((r) => (r as { l: string }).l),
        queues: (await q(`SELECT
            (SELECT COUNT(*) FROM telegram_outbox WHERE status = 'pending')::int AS telegram_en_attente,
            (SELECT COUNT(*) FROM telegram_outbox WHERE status = 'pending' AND priority = 0)::int AS telegram_alertes_en_attente,
            (SELECT COUNT(*) FROM telegram_outbox WHERE status = 'failed')::int AS telegram_echecs,
            (SELECT COUNT(*) FROM telegram_updates WHERE status IN ('pending','processing'))::int AS updates_en_cours,
            (SELECT COUNT(*) FROM telegram_updates WHERE status = 'failed')::int AS updates_echecs,
            (SELECT COUNT(*) FROM event_outbox WHERE status = 'pending')::int AS evenements_en_attente,
            (SELECT COUNT(*) FROM event_outbox WHERE status = 'dead')::int AS evenements_file_morte`))[0],
        orders: (await q(`SELECT
            (SELECT COUNT(*) FROM orders WHERE state IN ('validated','submitting','unknown','open','partially_filled'))::int AS actifs,
            (SELECT COUNT(*) FROM orders WHERE state = 'unknown')::int AS incertains,
            (SELECT to_char(MIN(unknown_since), 'YYYY-MM-DD"T"HH24:MI:SS"Z"') FROM orders WHERE state = 'unknown') AS plus_ancien_incertain,
            (SELECT COUNT(*) FROM orders WHERE reconcile_state = 'divergent')::int AS divergents`))[0],
        database: (await q(`SELECT pg_size_pretty(pg_database_size(current_database())) AS taille`))[0],
        positions_reads: (await readStateSummary(rt.db)).map(compactReadState)
      };
      break;
    }
    case "positions": {
      // Lecture publique du wallet configuré (aucune clé) : compteurs par statut et lignes compactes.
      const view = (rest[0] ?? "ouvertes") as PositionView;
      if (!POSITION_VIEWS.includes(view)) throw new DTraderError("requete_invalide", `vue : ${POSITION_VIEWS.join(" | ")}`);
      const r = (await s.accounts.positions("live", { view, limit: 100 })) as Record<string, unknown> & { positions: Record<string, unknown>[] };
      out = {
        status: r.status ?? null,
        reason: r.reason ?? null,
        view,
        held_total: r.held_total ?? null,
        counts: r.counts ?? null,
        total_in_view: r.total_in_view ?? null,
        complete: r.complete ?? null,
        missing_market_id: r.missing_market_id ?? null,
        enrichment: r.enrichment ?? null,
        positions: r.positions.map(
          (p) => `${p.status_label} | ${String(p.question ?? "?").slice(0, 70)} - ${String(p.outcome_label ?? "?")} | ${String(p.shares)} parts | valeur ${String(p.current_value ?? "n/d")} $ | investi ${String(p.invested_usd ?? "n/d")} $ | marché ${String(p.market_id ?? "inconnu")}`
        ),
        more: r.next_cursor ? "plus de 100 lignes : voir /v1/positions avec cursor" : null
      };
      break;
    }
    case "policy": {
      // policy show | policy autonome --confirm APPLIQUER-POLITIQUE-AUTONOME
      const sub = rest[0] ?? "show";
      const active = await s.admin.getRiskConfig();
      if (sub === "show") {
        out = { version: active.version, created_by: active.created_by, created_at: active.created_at, comment: active.comment, stored_schema_version: active.stored_schema_version, summary: summarizePolicy(active.config), config: active.config };
        break;
      }
      if (sub !== "autonome") throw new DTraderError("requete_invalide", "policy show | policy autonome --confirm APPLIQUER-POLITIQUE-AUTONOME");
      const target = autonomousPolicy(active.config);
      const i = rest.indexOf("--confirm");
      if (rest[i + 1] !== "APPLIQUER-POLITIQUE-AUTONOME") {
        out = { applied: false, preview: summarizePolicy(target), config: target, how: "relancer avec --confirm APPLIQUER-POLITIQUE-AUTONOME" };
        break;
      }
      const comment = `Politique utilisateur du ${new Date().toISOString().slice(0, 10)} : tous marchés éligibles, stratégies dynamiques, totalité du capital disponible, aucun plafond métier personnalisé, aucun stop-loss automatique`;
      const saved = await s.admin.setRiskConfig(actor, target, comment);
      out = { applied: true, version: saved.version, summary: summarizePolicy(target), note: "Mode inchangé : l'activation du live reste une étape distincte." };
      break;
    }
    case "risk-get":
      out = await s.admin.getRiskConfig();
      break;
    case "risk-set": {
      const raw = await readStdin();
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        throw new DTraderError("requete_invalide", "JSON invalide sur l'entrée standard");
      }
      const config = parsed && typeof parsed === "object" && "config" in parsed ? (parsed as { config: unknown }).config : parsed;
      out = { ...(await s.admin.setRiskConfig(actor, config, rest.join(" ") || null)), active: await s.admin.getRiskConfig() };
      break;
    }
    case "mode": {
      const mode = rest[0];
      if (mode !== "read_only" && mode !== "paper" && mode !== "live") throw new DTraderError("requete_invalide", "mode : read_only | paper | live");
      const i = rest.indexOf("--confirm");
      out = await s.admin.setMode(actor, mode, i >= 0 ? rest[i + 1] : undefined);
      break;
    }
    case "pause":
      out = await s.admin.pause(actor, rest.join(" ") || "pause (cli)");
      break;
    case "resume":
      out = await s.admin.resume(actor);
      break;
    case "resolve-unknown":
      if (!rest[0]) throw new DTraderError("requete_invalide", "order_uuid requis");
      out = await s.admin.resolveUnknownAsAbsent(actor, rest[0]);
      break;
    default:
      throw new DTraderError("requete_invalide", "commande : status | live-gate | diag | positions | policy | risk-get | risk-set | mode | pause | resume | resolve-unknown");
  }
  console.log(JSON.stringify(out, null, 2));
} catch (err) {
  if (err instanceof DTraderError) console.error(JSON.stringify({ error: err.code, message: err.message, details: err.details ?? null }));
  else console.error(err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
} finally {
  await rt.db.end();
}
