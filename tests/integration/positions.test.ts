import { afterEach, describe, expect, it } from "vitest";
import type { UpstreamPosition } from "../../src/polymarket/types.js";
import { collectExposure } from "../../src/services/ledger.js";
import { ensureTelegramPrincipal } from "../../src/security/principals.js";
import { TelegramCommands } from "../../src/telegram/commands.js";
import { Reconciler } from "../../src/workers/reconciler.js";
import { fixtureMarket } from "../helpers/fake-polymarket.js";
import type { Harness } from "../helpers/harness.js";
import { makeHarness, makePrincipal } from "../helpers/harness.js";
import { auth, discover, expirePositionsReads, orderBody, paperSetup, permissiveConfig } from "../helpers/scenario.js";

const WALLET = "0x5325bfa20b2faa4907093090b65d340c6ef11aa9";
const cond = (n: number) => "0x" + n.toString(16).padStart(64, "0");

function pos(over: Partial<UpstreamPosition> & { asset_id: string }): UpstreamPosition {
  return {
    condition_id: null, event_id: null, size: "5", avg_price: "0.8", current_price: "0", current_value: "0", entry_cost: "4", entry_fees: "0.02",
    total_cost: "4.02", unrealized_pnl: "-4.02", realized_pnl: "0", total_pnl: "-4.02", status: "REDEEMABLE", redeemable: true, mergeable: false,
    neg_risk: false, title: "Marché résolu fixture", slug: "fixture-resolu", event_slug: null, outcome: "No", outcome_index: 1, end_date: null,
    ...over,
    total_size: over.total_size !== undefined ? over.total_size : (over.size ?? "5")
  };
}

// Reproduction des lignes publiques réelles du 2026-12-04 (2 ouvertes, 21 résolues perdues), plus 3 cas limites.
const HOLLANDE = pos({
  asset_id: "45261427927597753948969942484970824173439588002616542194846930375736155382059",
  condition_id: "0xa203cc908da0d417590e01f89fb651a335650d6b797da76ac28726d5f8c7610b",
  event_id: "79987", size: "10.7526", avg_price: "0.9299", current_price: "0.9575", current_value: "10.2956",
  entry_cost: "9.9999", entry_fees: "0.035", total_cost: "10.0349", unrealized_pnl: "0.2956", total_pnl: "0.2956",
  status: "OPEN", redeemable: false, title: "Will François Hollande win the 2027 French presidential election?",
  slug: "will-franois-hollande-win-the-2027-french-presidential-election"
});
const TALARICO = pos({
  asset_id: "777001", condition_id: cond(2), event_id: "80001", size: "7.7922", avg_price: "0.7699", current_price: "0.7695", current_value: "5.9961",
  entry_cost: "5.9999", entry_fees: "0.0138", total_cost: "6.0137", unrealized_pnl: "-0.0038", total_pnl: "-0.0038", status: "OPEN", redeemable: false,
  title: "Will James Talarico be TIME Person of the Year 2026?", slug: "will-james-talarico-be-time-person-of-the-year-2026"
});
const OPEN_ZERO = pos({ asset_id: "777002", condition_id: cond(3), status: "OPEN", redeemable: false, current_price: "0", current_value: "0", title: "Ouverte à prix nul" });
const UNKNOWN = pos({ asset_id: "777003", condition_id: cond(4), status: null, title: "Statut illisible", total_cost: null, entry_cost: null });
const WINNER = pos({ asset_id: "777004", condition_id: cond(5), current_price: "1", current_value: "4.2", size: "4.2", title: "Résolue gagnante" });
const LOST = Array.from({ length: 21 }, (_, i) => pos({ asset_id: `8880${i}`, condition_id: cond(100 + i), title: `Résolue perdue ${i}`, total_cost: "30" }));
const ALL = [HOLLANDE, TALARICO, OPEN_ZERO, UNKNOWN, WINNER, ...LOST];

describe("positions live (lecture publique du wallet, faux Data API)", () => {
  let h: Harness;
  afterEach(async () => h?.close());

  async function setup() {
    h = await makeHarness({ env: { POLYMARKET_WALLET_ADDRESS: WALLET } });
    const { token } = await makePrincipal(h, "lecteur", "agent", ["read"]);
    h.market.positions = ALL;
    const get = async (qs = "") => h.app.inject({ method: "GET", url: `/v1/positions?account=live${qs}`, headers: auth(token) });
    return { get };
  }

  it("vue par défaut = ouvertes : statut OPEN (même à prix nul) + statut inconnu signalé ; titres amont avec cache vide", async () => {
    const { get } = await setup();
    const r = await get();
    expect(r.statusCode).toBe(200);
    const b = r.json();
    expect(b.view).toBe("ouvertes");
    expect(b.held_total).toBe(26);
    expect(b.counts).toMatchObject({ ouverte: 3, resolue_a_reclamer: 1, resolue_perdue: 21, statut_inconnu: 1 });
    expect(b.positions.map((p: { question: string }) => p.question)).toEqual([
      "Will François Hollande win the 2027 French presidential election?",
      "Will James Talarico be TIME Person of the Year 2026?",
      "Ouverte à prix nul",
      "Statut illisible"
    ]);
    const unknown = b.positions.find((p: { asset_id: string }) => p.asset_id === UNKNOWN.asset_id);
    expect(unknown).toMatchObject({ category: "statut_inconnu", status_label: "statut inconnu" });
    const zero = b.positions.find((p: { asset_id: string }) => p.asset_id === OPEN_ZERO.asset_id);
    expect(zero).toMatchObject({ category: "ouverte", current_price: "0" });
    const hol = b.positions[0];
    expect(hol).toMatchObject({ shares: "10.7526", invested_usd: "10.0349", outcome_label: "No", event_id: "79987" });
    expect(b.complete).toBe(true);
  });

  it("vues résolues, à réclamer, toutes ; pagination réelle sans doublon ni perte ; curseur d'une autre vue refusé", async () => {
    const { get } = await setup();
    expect((await get("&view=resolues")).json().total_in_view).toBe(22);
    const claim = (await get("&view=a_reclamer")).json();
    expect(claim.positions.map((p: { question: string }) => p.question)).toEqual(["Résolue gagnante"]);
    const seen: string[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const b: { positions: { asset_id: string }[]; next_cursor: string | null } = (await get(`&view=toutes&limit=10${cursor ? `&cursor=${cursor}` : ""}`)).json();
      seen.push(...b.positions.map((p: { asset_id: string }) => p.asset_id));
      cursor = b.next_cursor;
      pages++;
    } while (cursor);
    expect(pages).toBe(3);
    expect(new Set(seen).size).toBe(26);
    expect(seen.sort()).toEqual(ALL.map((p) => p.asset_id).sort());
    const first = (await get("&view=toutes&limit=10")).json();
    const wrong = await get(`&view=ouvertes&cursor=${first.next_cursor}`);
    expect(wrong.statusCode).toBe(400);
    expect((await get("&view=n_importe_quoi")).statusCode).toBe(400);
  });

  it("enrichissement officiel par condition_id : ID de marché complété, puis servi par asset_meta ; échecs mis en cache borné", async () => {
    const { get } = await setup();
    h.market.conditionMarkets = [
      fixtureMarket({ id: "679028", condition_id: HOLLANDE.condition_id, yes: "35420390481420086914303850503269939905315993511859334440549793606783994509563", no: HOLLANDE.asset_id, version: "v1", event_id: "79987", question: "Will François Hollande win the 2027 French presidential election?" })
    ];
    const b = (await get()).json();
    expect(b.positions[0].market_id).toBe("679028");
    expect(b.missing_market_id).toBe(25);
    expect(h.market.conditionLookups).toHaveLength(1);
    // 2e lecture : Hollande servi par asset_meta, les introuvables par le cache négatif : aucune nouvelle requête.
    const b2 = (await get()).json();
    expect(b2.positions[0].market_id).toBe("679028");
    expect(h.market.conditionLookups).toHaveLength(1);
  });

  it("Gamma indisponible : lecture servie quand même, titres amont conservés, identifiants manquants signalés", async () => {
    const { get } = await setup();
    h.market.failConditionLookups = true;
    const r = await get();
    expect(r.statusCode).toBe(200);
    const b = r.json();
    expect(b.enrichment.failed).toBe(true);
    expect(b.positions[0].question).toBe(HOLLANDE.title);
    expect(b.positions[0].market_id).toBeNull();
    expect(b.missing_market_id).toBe(26);
  });

  it("liste incomplète (pagination interrompue) : signalée, jamais présentée comme complète", async () => {
    const { get } = await setup();
    h.market.positionsComplete = false;
    const b = (await get()).json();
    expect(b.complete).toBe(false);
    expect(b.status).toBe("degraded");
    expect(b.incomplete_reason).toMatch(/partiels/);
  });

  it("Telegram /positions : question, outcome, parts, prix, valeur, investi, P&L, statut, référence ; pages et vues", async () => {
    await setup();
    h.market.conditionMarkets = [fixtureMarket({ id: "679028", condition_id: HOLLANDE.condition_id, no: HOLLANDE.asset_id, yes: "1", version: "v1" })];
    const principal = await ensureTelegramPrincipal(h.db);
    const cmd = new TelegramCommands({ db: h.db, services: h.services, principal, allowedUserIds: ["1"], allowedChatIds: ["1"] });
    const ask = async (text: string) => (await cmd.handle({ updateId: Math.floor(Math.random() * 1e9), chatId: "1", userId: "1", text, chatType: "private" }))!;
    const open = await ask("/positions live");
    expect(open).toMatch(/\[COMPTE RÉEL\] Positions ouvertes : 4 - page 1\/1/);
    expect(open).not.toContain("[LIVE]");
    expect(open).toMatch(/Détenues : 26 \(3 ouverte\(s\), 22 résolue\(s\) dont 1 à réclamer, 1 au statut inconnu\)/);
    expect(open).toContain("« Will François Hollande win the 2027 French presidential election? » - No");
    expect(open).toContain("10.7526 parts | prix moyen 0.9299 | prix actuel 0.9575");
    expect(open).toContain("Valeur 10.2956 $ | investi 10.0349 $ (dont frais 0.035 $)");
    expect(open).toContain("P&L publié +0.2956 $ (hors frais) | net calculé +0.2607 $ (frais compris)");
    expect(open).toContain("P&L publié -0.0038 $ (hors frais) | net calculé -0.0176 $ (frais compris)");
    expect(open).toContain("Net calculé = valeur - investi frais compris (DTrader)");
    expect(open).toContain("Statut : ouverte | marché 679028 | événement 79987");
    expect(open).toContain("Statut : statut inconnu (reçu : ?)");
    expect(open).toContain("Ouverte à prix nul");
    expect(open).not.toContain("marché ?");
    expect(open).toMatch(/ID marché inconnu \(slug will-james-talarico/);
    const all2 = await ask("/positions toutes 2");
    expect(all2).toMatch(/Positions détenues \(toutes\) : 26 - page 2\/4/);
    expect(all2).toMatch(/^9\. /m);
    expect(all2).toContain("Suite : /positions toutes 3");
    expect(await ask("/positions résolues")).toMatch(/Positions résolues : 22/);
    expect(await ask("/positions a_reclamer")).toContain("résolue, gagnante : à réclamer");
    expect(await ask("/positions n'importe")).toMatch(/^Usage : \/positions/);
    h.market.positionsComplete = false;
    await expirePositionsReads(h); // sinon : lecture partagée de moins de 15 s réutilisée (cache court)
    expect(await ask("/positions")).toMatch(/ATTENTION : liste incomplète/);
  });
});

describe("positions détenues et exposition au risque (live, faux CLOB)", () => {
  let h: Harness;
  afterEach(async () => h?.close());

  it("résolues exclues ; ouvertes et statut inconnu comptés ; position hors DTrader attribuée au marché par condition_id ; coût absent = borne haute", async () => {
    h = await makeHarness({ env: { DTRADER_LIVE_ALLOWED: "true", ELIGIBILITY_ATTESTED: "true", ELIGIBILITY_DECLARED_COUNTRY: "NO" }, withTrading: true });
    const { token } = await paperSetup(h, { mode: "live" });
    const accountId = `live:${h.trading!.walletAddress.toLowerCase()}`;
    const market500 = fixtureMarket(); // condition 0xabab…, assets 1111 / 2222
    // Position achetée sur le site (asset 2222 du marché 500, jamais découvert dans DTrader : pas d'asset_meta pour lui
    // avant découverte), une position au statut inconnu sans coût publié, et 21 positions résolues perdues.
    h.market.positions = [
      // Identifiant d'asset différent de ceux de la découverte (ex. token_id v1 contre position_id v2) : seul le
      // condition_id relie la position au marché.
      pos({ asset_id: "9992222", condition_id: market500.condition_id!.toUpperCase().replace("0X", "0x"), status: "OPEN", total_cost: "95", entry_cost: "94", event_id: "900", title: market500.question }),
      pos({ asset_id: "777003", condition_id: cond(4), status: null, total_cost: null, entry_cost: null, size: "12" }),
      ...LOST
    ];
    const rec = new Reconciler({ db: h.db, trading: h.trading!, market: h.market, notifier: h.services.notifier, logger: h.logger, unknownAlertAfterSeconds: 1 });
    h.market.failConditionLookups = true; // Gamma indisponible : aucun enrichissement possible
    await rec.snapshot();
    let exp = await collectExposure(h.db, accountId);
    expect(exp.positions).toEqual({ resolvedExcluded: 21, costUpperBound: 1, unattributed: 2 });
    // Total : 95 (ouverte) + 12 (statut inconnu, borne size × 1) ; les 21 × 30 des résolues ne comptent pas.
    expect(exp.total.toFixed()).toBe("107");
    expect(exp.byEvent.get("900")?.toFixed()).toBe("95");
    expect(exp.byMarket.get("500")).toBeUndefined();

    // Découverte du marché 500 (comme tout ordre l'exige) : la position hors DTrader est rattachée à ce marché
    // par son condition_id, sans appel amont pendant la validation de l'ordre.
    const ref = await discover(h, token);
    exp = await collectExposure(h.db, accountId);
    expect(exp.byMarket.get("500")?.toFixed()).toBe("95");
    // Plafond par marché 100 : 95 déjà détenus + 4,5 + frais réservés -> refus, aucun POST (exposition non masquée).
    await permissiveConfig(h, (c) => (c.limits.max_market_exposure = "99"));
    const r = await h.app.inject({ method: "POST", url: "/v1/order", headers: auth(token), payload: orderBody(ref) });
    expect(r.statusCode).toBe(422);
    expect(r.json().error.code).toBe("limite_depassee");
    expect(h.trading!.postCalls).toBe(0);
  });

  it("instantané : liste incomplète -> portefeuille marqué incomplet ; positions résolues hors surveillance de prix", async () => {
    h = await makeHarness({ env: { DTRADER_LIVE_ALLOWED: "true", ELIGIBILITY_ATTESTED: "true", ELIGIBILITY_DECLARED_COUNTRY: "NO" }, withTrading: true });
    await paperSetup(h, { mode: "live" });
    h.market.positions = [HOLLANDE, ...LOST.slice(0, 3)];
    h.market.positionsComplete = false;
    const rec = new Reconciler({ db: h.db, trading: h.trading!, market: h.market, notifier: h.services.notifier, logger: h.logger, unknownAlertAfterSeconds: 1 });
    await rec.snapshot();
    const { rows } = await h.db.query("SELECT complete, details->>'listing_complete' AS lc FROM portfolio_snapshots ORDER BY as_of DESC LIMIT 1");
    expect(rows[0]).toEqual({ complete: false, lc: "false" });
    const { PriceAlerts } = await import("../../src/workers/price-alerts.js");
    const watched = await new PriceAlerts({ db: h.db, market: h.market, notifier: h.services.notifier, logger: h.logger }).watchedAssets();
    expect(watched).toContain(HOLLANDE.asset_id);
    for (const l of LOST.slice(0, 3)) expect(watched).not.toContain(l.asset_id);
  });
});
