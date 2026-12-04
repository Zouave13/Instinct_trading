import { createLogger } from "../observability/logger.js";
import { UpstreamUnavailableError } from "../polymarket/port.js";
import { SdkMarketData } from "../polymarket/sdk-adapter.js";
import { sanitizeError } from "../security/redact.js";

/**
 * Diagnostic de lecture des positions (Data API v2), en LECTURE SEULE :
 *  - même classe d'adaptateur, mêmes paramètres (pages de 500) et mêmes délais que le worker ;
 *  - aucun signer, aucune signature, aucune transaction, aucune base de données ;
 *  - essais espacés et bornés (1 à 5, intervalle de 5 à 60 s) ;
 *  - en cas d'échec : cause classée (kind, http_status…) et UNE requête HTTP brute vers la même URL publique pour
 *    relever son statut réel et ses en-têtes de limitation (liste blanche), sans aucun autre en-tête ni corps.
 * Usage : node dist/cli/positions-probe.js [essais=3] [intervalle_s=20]
 */
const attempts = Math.min(Math.max(Number(process.argv[2] ?? 3) || 3, 1), 5);
const intervalS = Math.min(Math.max(Number(process.argv[3] ?? 20) || 20, 5), 60);
const wallet = process.env.POLYMARKET_WALLET_ADDRESS ?? "";
if (!/^0x[0-9a-fA-F]{40}$/.test(wallet)) {
  console.error("POLYMARKET_WALLET_ADDRESS absente ou invalide");
  process.exit(2);
}
const market = new SdkMarketData(createLogger("silent", "positions-probe"));
const RAW_URL = `https://data-api.polymarket.com/v2/positions?user=${wallet}&limit=500`;
const SAFE_HEADERS = /^(retry-after|x-ratelimit-[a-z-]+|ratelimit[a-z-]*|cf-ray|cf-cache-status|x-cache|server)$/i;

async function rawCheck() {
  const t = Date.now();
  try {
    const r = await fetch(RAW_URL, { signal: AbortSignal.timeout(10_000), redirect: "error" });
    const body = await r.text();
    const headers = Object.fromEntries([...r.headers].filter(([k]) => SAFE_HEADERS.test(k)));
    return { http_status: r.status, ms: Date.now() - t, bytes: body.length, headers };
  } catch (err) {
    return { http_status: null, ms: Date.now() - t, error: err instanceof Error ? `${err.name}: ${err.message}`.slice(0, 200) : "erreur" };
  }
}

const results: { ok: boolean; kind: string | null }[] = [];
for (let i = 1; i <= attempts; i++) {
  const started = new Date().toISOString();
  const t = Date.now();
  try {
    const listing = await market.getPositions(wallet);
    const statuses: Record<string, number> = {};
    for (const p of listing.positions) statuses[p.status ?? "inconnu"] = (statuses[p.status ?? "inconnu"] ?? 0) + 1;
    process.stdout.write(`${JSON.stringify({ essai: i, debut: started, ok: true, ms: Date.now() - t, lignes: listing.positions.length, complete: listing.complete, pages: listing.pages, statuts: statuses })}\n`);
    results.push({ ok: true, kind: null });
  } catch (err) {
    const ms = Date.now() - t;
    const upstream = err instanceof UpstreamUnavailableError ? err.upstream : null;
    const raw = await rawCheck();
    process.stdout.write(`${JSON.stringify({ essai: i, debut: started, ok: false, ms, upstream, erreur: err instanceof Error ? sanitizeError(err) : String(err), requete_brute: raw })}\n`);
    results.push({ ok: false, kind: upstream?.kind ?? "inconnu" });
  }
  if (i < attempts) await new Promise((r) => setTimeout(r, intervalS * 1000));
}
const failures = results.filter((r) => !r.ok);
process.stdout.write(
  `${JSON.stringify({ synthese: { essais: attempts, intervalle_s: intervalS, reussis: attempts - failures.length, echecs: failures.length, causes: failures.map((f) => f.kind) } })}\n`
);
process.exitCode = failures.length ? 1 : 0;
