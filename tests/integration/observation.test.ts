import { afterEach, describe, expect, it } from "vitest";
import { UpstreamUnavailableError } from "../../src/polymarket/port.js";
import { autonomousPolicy, getActiveRiskConfig, saveRiskConfig } from "../../src/risk/config.js";
import { readsReport, supportDossier, writeHourlyReports } from "../../src/services/observation.js";
import { DECISION_MAX_AGE_SECONDS } from "../../src/services/positions-freshness.js";
import { READ_POLICIES } from "../../src/services/positions-reader.js";
import type { Harness } from "../helpers/harness.js";
import { makeHarness } from "../helpers/harness.js";
import { auth, expirePositionsReads, paperSetup } from "../helpers/scenario.js";

const WALLET = "0x" + "9".repeat(40);
const ACC = `live:${WALLET}`;

describe("bilan des lectures depuis les données persistantes (aucune requête Polymarket)", () => {
  let h: Harness;
  afterEach(async () => h?.close());

  async function seed(T: number) {
    await h.db.query("INSERT INTO accounts (id, mode, wallet_address) VALUES ($1, 'live', $2)", [ACC, WALLET]);
    const snapAt = [0, 300, 600, 900, 1200, 1800, 2100, 2400, 2700, 3000, 3300]; // cycle de 1500 s manqué
    for (const s of snapAt) {
      await h.db.query("INSERT INTO portfolio_snapshots (account_id, as_of, cash, positions_value, equity, complete) VALUES ($1, $2, 1, 1, 2, true)", [ACC, new Date(T + s * 1000)]);
      await h.db.query(
        "INSERT INTO positions_read_attempts (at, duration_ms, purpose, component, outcome, http_status, pages, positions_count, complete) VALUES ($1, 250, 'snapshot', 'worker', 'ok', 200, 1, 23, true)",
        [new Date(T + s * 1000)]
      );
    }
    for (const s of [1500, 1512, 1535]) {
      await h.db.query(
        "INSERT INTO positions_read_attempts (at, duration_ms, purpose, component, outcome, http_status, diagnostic) VALUES ($1, 90, 'snapshot', 'worker', 'rate_limited', 429, $2)",
        [new Date(T + s * 1000), JSON.stringify({ http_status: 429, "cf-ray": `ray${s}-HEL`, "x-cache": "Error from cloudfront", "x-amz-cf-pop": "HEL50-P1", body_bytes: 0 })]
      );
    }
    // Notifications de l'ancien mécanisme (par composant) : 2 alertes et 2 rétablissements pour un seul épisode.
    for (const k of ["health:polymarket_positions:degraded:a", "health:live_snapshot:error:a", "health:polymarket_positions:recovered:a", "health:live_snapshot:recovered:a"]) {
      await h.db.query("INSERT INTO telegram_outbox (chat_id, text, dedupe_key, status, created_at) VALUES (111, 'x', $1, 'sent', $2)", [k, new Date(T + 1600_000)]);
    }
  }

  it("taux de réussite, charge réelle (vs limite documentée), interruptions, âge maximal, disponibilité, notifications", async () => {
    h = await makeHarness({ env: { TELEGRAM_ALERT_CHAT_ID: "111", POLYMARKET_WALLET_ADDRESS: WALLET } });
    const T = Math.floor(Date.now() / 3_600_000) * 3_600_000 - 5 * 3_600_000;
    await seed(T);
    const r = await readsReport(h.db, new Date(T), new Date(T + 3_600_000));
    expect(r.requetes).toMatchObject({ total: 14, reussies: 11, refusees_429: 3, autres_echecs: 0, taux_reussite: 78.6, par_heure: 14, max_sur_10_s: 1 });
    expect(r.requetes.limite_documentee).toMatchObject({ requests: 200, window_seconds: 10 });
    expect(r.requetes.echecs_recents[0]!.diagnostic).toMatchObject({ "cf-ray": "ray1535-HEL", "x-cache": "Error from cloudfront" });
    expect(r.instantanes).toMatchObject({ attendus: 12, ecrits: 11, interruptions: 1, plus_longue_interruption_s: 600, age_max_donnees_s: 600 });
    expect(r.disponibilite.pourcentage).toBe(93.3); // 3360 s sur 3600 avec des données de moins de 360 s
    expect(r.notifications).toEqual([
      { kind: "alerte_par_composant", status: "sent", n: 2 },
      { kind: "retablissement_par_composant", status: "sent", n: 2 }
    ]);
  });

  it("rapport horaire automatique : rattrapage des 24 dernières heures, idempotent ; dossier support sans adresse complète", async () => {
    h = await makeHarness({ env: { TELEGRAM_ALERT_CHAT_ID: "111", POLYMARKET_WALLET_ADDRESS: WALLET } });
    const T = Math.floor(Date.now() / 3_600_000) * 3_600_000 - 5 * 3_600_000;
    await seed(T);
    expect(await writeHourlyReports(h.db)).toBe(24);
    expect(await writeHourlyReports(h.db)).toBe(0);
    const rep = (await h.db.query("SELECT data FROM observation_reports WHERE period_start = $1", [new Date(T)])).rows[0].data;
    expect(rep.requetes.refusees_429).toBe(3);
    const dossier = await supportDossier(h.db, new Date(T), new Date(T + 3_600_000), WALLET);
    expect(dossier).toContain("Rien n'a été envoyé");
    expect(dossier).toContain("cf-ray=ray1500-HEL x-cache=Error from cloudfront x-amz-cf-pop=HEL50-P1");
    expect(dossier).toContain("200 requêtes / 10 s par IP");
    expect(dossier).not.toContain(WALLET);
  });
});

describe("fraîcheur utilisable par opération (/v1/status, /v1/positions)", () => {
  let h: Harness;
  afterEach(async () => h?.close());

  it("fraîche => décision possible ; échec en cours => SUSPENDRE ; > 15 min => indisponible ; exécution DTrader depuis la lecture => SUSPENDRE", async () => {
    h = await makeHarness({ env: { POLYMARKET_WALLET_ADDRESS: WALLET } });
    const { token } = await paperSetup(h);
    await saveRiskConfig(h.db, autonomousPolicy((await getActiveRiskConfig(h.db)).config), "test", "politique autonome");
    const status = async () => (await h.app.inject({ method: "GET", url: "/v1/status", headers: auth(token) })).json().positions_data;
    expect((await status()).state).toBe("indisponible");
    const pos = (await h.app.inject({ method: "GET", url: "/v1/positions?account=live", headers: auth(token) })).json();
    expect(pos.decision).toMatchObject({ usable: true, max_age_seconds: DECISION_MAX_AGE_SECONDS, reasons: [], reason_codes: [] });
    expect(pos.decision.inputs.state_version).toBe(1);
    expect((await status()).decision).toMatchObject({ usable: true, inputs: { state_version: 1, read_attempt_id: pos.decision.inputs.read_attempt_id } });
    let p = await status();
    expect(p).toMatchObject({ state: "fraiche", consecutive_failures: 0, incident: null });
    expect(p.usage.decision_portefeuille).toMatchObject({ autorisee: true, raisons: [] });
    expect(p.usage.achat).toMatchObject({ depend_des_positions: false, autorise_par_les_positions: true });
    expect(p.usage.vente.depend_des_positions).toBe(false);

    // Échec en cours (429) : lecture servie PÉRIMÉE à l'affichage, décisions à suspendre.
    await h.db.query("UPDATE positions_read_state SET fetched_at = now() - interval '2 minutes'");
    h.market.positionsError = new UpstreamUnavailableError("Lecture Polymarket impossible (positions)", {
      upstream: { kind: "rate_limited", http_status: 429, retry_after_seconds: null, sdk_error: "RateLimitError" }, operation: "positions"
    });
    const stale = (await h.app.inject({ method: "GET", url: "/v1/positions?account=live", headers: auth(token) })).json();
    expect(stale.stale).toBe(true);
    expect(stale.decision.usable).toBe(false);
    expect(stale.decision.reason_codes).toEqual(["echec_en_cours"]);
    p = await status();
    expect(p).toMatchObject({ state: "perimee", consecutive_failures: 1, last_error: { kind: "rate_limited", http_status: 429 } });
    expect(p.usage.decision_portefeuille.autorisee).toBe(false);
    expect(p.backoff_until).not.toBeNull();

    // Plus de 15 min sans lecture réussie : indisponible (jamais une liste vide comptée pour zéro).
    await h.db.query("UPDATE positions_read_state SET fetched_at = now() - interval '20 minutes', backoff_until = now() + interval '1 minute'");
    expect((await status()).state).toBe("indisponible");
    const r = await h.app.inject({ method: "GET", url: "/v1/positions?account=live", headers: auth(token) });
    expect(r.statusCode).toBe(502);

    // Lecture fraîche mais exécution DTrader postérieure : positions possiblement changées => suspendre.
    h.market.positionsError = null;
    await expirePositionsReads(h);
    await h.services.positionsReader.read(WALLET, READ_POLICIES.display);
    await h.db.query("INSERT INTO accounts (id, mode, wallet_address) VALUES ($1, 'live', $2) ON CONFLICT DO NOTHING", [`live:${WALLET}`, WALLET]);
    await h.db.query(
      `INSERT INTO fills (account_id, fill_id, order_id, asset_id, side, price, quantity, settlement_status, matched_at, source)
       VALUES ($1, 't1', '0xabc', '1', 'buy', 0.5, 2, 'matched', now(), 'clob_rest')`,
      [`live:${WALLET}`]
    );
    const after = await status();
    expect(after).toMatchObject({ state: "fraiche", dtrader_fills_since_read: 1 });
    expect(after.usage.decision_portefeuille.autorisee).toBe(false);
    expect(after.usage.decision_portefeuille.raisons).toEqual(["1 exécution(s) DTrader depuis la lecture"]);
  });
});
