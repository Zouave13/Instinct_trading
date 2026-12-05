import { loadConfig } from "../config/config.js";
import { createLogger } from "../observability/logger.js";
import { createPool } from "../persistence/db.js";
import { UpstreamUnavailableError } from "../polymarket/port.js";
import { SdkMarketData } from "../polymarket/sdk-adapter.js";
import { sanitizeError } from "../security/redact.js";
import { PositionsReader, READ_POLICIES, readStateSummary } from "../services/positions-reader.js";

/**
 * Diagnostic MANUEL de lecture des positions (Data API v2), en lecture seule :
 *  - même adaptateur, mêmes paramètres (pages de 500, aucun réessai du SDK) et mêmes délais que le worker ;
 *  - passe par le lecteur COORDONNÉ : respecte la pause de backoff partagée avec l'API et le worker (aucune requête
 *    pendant une pause), et un échec pose cette pause pour tous ;
 *  - aucun signer, aucune signature, aucune transaction ; essais bornés (1 à 5) et espacés (15 à 60 s) ;
 *  - requête brute de comparaison UNIQUEMENT avec --brut (une requête de plus ; jamais automatique).
 * Usage : node dist/cli/positions-probe.js [essais=1] [intervalle_s=30] [--brut]
 */
const args = process.argv.slice(2).filter((a) => a !== "--brut");
const raw = process.argv.includes("--brut");
const attempts = Math.min(Math.max(Number(args[0] ?? 1) || 1, 1), 5);
const intervalS = Math.min(Math.max(Number(args[1] ?? 30) || 30, 15), 60);
const config = loadConfig();
const wallet = config.POLYMARKET_WALLET_ADDRESS ?? "";
if (!/^0x[0-9a-fA-F]{40}$/.test(wallet)) {
  console.error("POLYMARKET_WALLET_ADDRESS absente ou invalide");
  process.exit(2);
}
const logger = createLogger("silent", "positions-probe");
const db = createPool(config.DATABASE_URL, 2);
const reader = new PositionsReader({ db, market: new SdkMarketData(logger), logger, component: "cli" });
const RAW_URL = `https://data-api.polymarket.com/v2/positions?user=${wallet}&limit=500`;
const SAFE_HEADERS = /^(retry-after|x-ratelimit-[a-z-]+|ratelimit[a-z-]*|cf-ray|cf-cache-status|x-cache|server)$/i;

async function rawCheck() {
  const t = Date.now();
  try {
    const r = await fetch(RAW_URL, { signal: AbortSignal.timeout(10_000), redirect: "error" });
    const body = await r.text();
    return { http_status: r.status, ms: Date.now() - t, bytes: body.length, headers: Object.fromEntries([...r.headers].filter(([k]) => SAFE_HEADERS.test(k))) };
  } catch (err) {
    return { http_status: null, ms: Date.now() - t, error: err instanceof Error ? `${err.name}: ${err.message}`.slice(0, 200) : "erreur" };
  }
}

const results: { ok: boolean; kind: string | null; sent: boolean }[] = [];
try {
  for (let i = 1; i <= attempts; i++) {
    const started = new Date().toISOString();
    const before = (await readStateSummary(db))[0] as { attempts_total?: string } | undefined;
    const t = Date.now();
    try {
      const r = await reader.read(wallet, READ_POLICIES.probe);
      const statuses: Record<string, number> = {};
      for (const p of r.listing.positions) statuses[p.status ?? "inconnu"] = (statuses[p.status ?? "inconnu"] ?? 0) + 1;
      process.stdout.write(
        `${JSON.stringify({ essai: i, debut: started, ok: true, ms: Date.now() - t, origine: r.origin, lu_a: r.fetched_at, lignes: r.listing.positions.length, complete: r.complete, pages: r.listing.pages, statuts: statuses })}\n`
      );
      results.push({ ok: true, kind: null, sent: r.origin === "live" });
    } catch (err) {
      const after = (await readStateSummary(db))[0] as { attempts_total?: string; backoff_until?: Date | null } | undefined;
      const sent = Number(after?.attempts_total ?? 0) > Number(before?.attempts_total ?? 0);
      const upstream = err instanceof UpstreamUnavailableError ? err.upstream : null;
      const line: Record<string, unknown> = {
        essai: i, debut: started, ok: false, ms: Date.now() - t, requete_envoyee: sent, upstream,
        pause_partagee_jusqua: after?.backoff_until ?? null, erreur: err instanceof Error ? sanitizeError(err) : String(err)
      };
      if (raw && sent) line.requete_brute = await rawCheck();
      process.stdout.write(`${JSON.stringify(line)}\n`);
      results.push({ ok: false, kind: upstream?.kind ?? "inconnu", sent });
    }
    if (i < attempts) await new Promise((r) => setTimeout(r, intervalS * 1000));
  }
  const failures = results.filter((r) => !r.ok);
  process.stdout.write(
    `${JSON.stringify({
      synthese: {
        essais: attempts, intervalle_s: intervalS, reussis: attempts - failures.length, echecs: failures.length,
        requetes_envoyees: results.filter((r) => r.sent).length, causes: failures.map((f) => f.kind)
      },
      etat_partage: (await readStateSummary(db)).map((r) => ({ ...r, wallet: undefined }))
    })}\n`
  );
  process.exitCode = failures.length ? 1 : 0;
} finally {
  await db.end();
}
