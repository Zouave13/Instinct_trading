import { describe, expect, it } from "vitest";
import { normalizePosition } from "../../src/polymarket/sdk-adapter.js";
import type { UpstreamPosition } from "../../src/polymarket/types.js";
import {
  carriesMarketRisk,
  classifyPosition,
  ConditionLookupCache,
  decodePositionsCursor,
  encodePositionsCursor,
  inView,
  paginate,
  presentLivePosition
} from "../../src/services/positions.js";

/** Ligne telle que renvoyée par le SDK 0.21.0 (camelCase), d'après la réponse publique réelle du 2026-12-04. */
const SDK_ROW = {
  wallet: "0x5325bfa20b2faa4907093090b65d340c6ef11aa9",
  assetId: "45261427927597753948969942484970824173439588002616542194846930375736155382059",
  tokenId: "45261427927597753948969942484970824173439588002616542194846930375736155382059",
  conditionId: "0xa203cc908da0d417590e01f89fb651a335650d6b797da76ac28726d5f8c7610b",
  currentSize: "10.7526",
  avgPrice: "0.9299",
  entryCostUsdc: "9.9999",
  entryFeesUsdc: "0.035",
  totalCostUsdc: "10.0349",
  currentPrice: "0.9575",
  currentValue: "10.2956",
  realizedPnl: "0",
  unrealizedPnl: "0.2956",
  totalPnl: "0.2956",
  status: "OPEN",
  redeemable: false,
  mergeable: false,
  negativeRisk: true,
  title: "Will François Hollande win the 2027 French presidential election?",
  slug: "will-franois-hollande-win-the-2027-french-presidential-election",
  eventId: "79987",
  eventSlug: "next-french-presidential-election",
  outcome: "No",
  outcomeIndex: 1,
  endDate: "2027-04-19"
};

const emptyMeta = { byAsset: new Map(), byCondition: new Map() };

describe("positions : classement par statut, jamais par le prix", () => {
  it("OPEN à prix nul reste ouverte ; résolue à valeur positive = à réclamer ; résolue à valeur 0 = perdue", () => {
    expect(classifyPosition({ status: "OPEN", current_value: "0" })).toBe("ouverte");
    expect(classifyPosition({ status: "OPEN", current_value: null })).toBe("ouverte");
    expect(classifyPosition({ status: "REDEEMABLE", current_value: "7.5" })).toBe("resolue_a_reclamer");
    expect(classifyPosition({ status: "REDEEMABLE", current_value: "0" })).toBe("resolue_perdue");
    expect(classifyPosition({ status: "REDEEMABLE", current_value: null })).toBe("resolue_valeur_inconnue");
    expect(classifyPosition({ status: "CLOSED", current_value: "0" })).toBe("fermee");
  });

  it("statut absent, nouveau ou illisible -> statut inconnu (jamais rangé arbitrairement), et compté comme risqué", () => {
    for (const status of [null, "", "PENDING_SETTLEMENT", "open"]) {
      const c = classifyPosition({ status, current_value: "3" });
      expect(c).toBe("statut_inconnu");
      expect(carriesMarketRisk(c)).toBe(true);
      expect(inView("ouvertes", c)).toBe(true); // visible dans la vue par défaut, signalée
    }
    expect(carriesMarketRisk("ouverte")).toBe(true);
    expect(carriesMarketRisk("resolue_perdue")).toBe(false);
    expect(carriesMarketRisk("resolue_a_reclamer")).toBe(false);
  });

  it("vues : ouvertes, résolues, à réclamer, toutes", () => {
    expect(inView("ouvertes", "resolue_perdue")).toBe(false);
    expect(inView("resolues", "resolue_perdue")).toBe(true);
    expect(inView("resolues", "ouverte")).toBe(false);
    expect(inView("a_reclamer", "resolue_a_reclamer")).toBe(true);
    expect(inView("a_reclamer", "resolue_valeur_inconnue")).toBe(true); // à vérifier, pas masquée
    expect(inView("a_reclamer", "resolue_perdue")).toBe(false);
    for (const c of ["ouverte", "resolue_perdue", "statut_inconnu", "fermee"] as const) expect(inView("toutes", c)).toBe(true);
  });
});

describe("positions : normalisation et métadonnées", () => {
  it("ligne réelle du SDK : titre, événement, coûts hors frais / frais compris, P&L conservés", () => {
    const p = normalizePosition(SDK_ROW)!;
    expect(p).toMatchObject({
      title: SDK_ROW.title,
      event_id: "79987",
      condition_id: SDK_ROW.conditionId,
      size: "10.7526",
      entry_cost: "9.9999",
      entry_fees: "0.035",
      total_cost: "10.0349",
      total_pnl: "0.2956",
      status: "OPEN",
      outcome: "No"
    });
  });

  it("cache local vide : le titre et l'outcome publiés sont affichés, jamais remplacés par null", () => {
    const v = presentLivePosition(normalizePosition(SDK_ROW)!, emptyMeta);
    expect(v.question).toBe(SDK_ROW.title);
    expect(v.outcome_label).toBe("No");
    expect(v.market_id).toBeNull(); // non publié par le Data API : non inventé
    expect(v.event_id).toBe("79987");
    expect(v.shares).toBe("10.7526");
    expect(v.invested_usd).toBe("10.0349");
    expect(v.metadata_source).toEqual({ question: "data_api", market_id: null, event_id: "data_api" });
  });

  it("métadonnée amont valide prioritaire ; asset_meta ne fait que compléter (par asset ou par condition_id)", () => {
    const p = normalizePosition(SDK_ROW)!;
    const meta = { asset_id: p.asset_id, asset_type: "token_id", market_id: "679028", event_id: "79987", outcome_label: "Autre libellé", question: "Autre question", condition_id: p.condition_id };
    const v = presentLivePosition(p, { byAsset: new Map([[p.asset_id, meta]]), byCondition: new Map() });
    expect(v.question).toBe(SDK_ROW.title);
    expect(v.outcome_label).toBe("No");
    expect(v.market_id).toBe("679028");
    const noTitle: UpstreamPosition = { ...p, title: null, outcome: null };
    const v2 = presentLivePosition(noTitle, { byAsset: new Map(), byCondition: new Map([[p.condition_id!.toLowerCase(), meta]]) });
    expect(v2.question).toBe("Autre question");
    expect(v2.market_id).toBe("679028");
    expect(v2.outcome_label).toBeNull(); // l'outcome d'un AUTRE asset du marché n'est pas recopié
  });

  it("champs absents : null (affichés n/d), jamais 0", () => {
    const p = normalizePosition({ assetId: "123", currentSize: "5" })!;
    expect(p.current_price).toBeNull();
    expect(p.current_value).toBeNull();
    expect(p.total_cost).toBeNull();
    expect(p.status).toBeNull();
    expect(classifyPosition(p)).toBe("statut_inconnu");
  });
});

describe("positions : pagination et cache borné", () => {
  it("pagination par curseur lié à la vue", () => {
    const items = Array.from({ length: 23 }, (_, i) => i);
    const p1 = paginate(items, 0, 10, "toutes");
    expect(p1.page).toHaveLength(10);
    const p2 = paginate(items, decodePositionsCursor(p1.next_cursor!, "toutes"), 10, "toutes");
    const p3 = paginate(items, decodePositionsCursor(p2.next_cursor!, "toutes"), 10, "toutes");
    expect([...p1.page, ...p2.page, ...p3.page]).toEqual(items);
    expect(p3.next_cursor).toBeNull();
    expect(() => decodePositionsCursor(p1.next_cursor!, "ouvertes")).toThrow(/cursor invalide/);
    expect(() => decodePositionsCursor("pas-un-curseur", "toutes")).toThrow(/cursor invalide/);
    expect(() => decodePositionsCursor(encodePositionsCursor({ o: -1, v: "toutes" }), "toutes")).toThrow();
  });

  it("cache négatif : borné en taille et en durée", () => {
    const c = new ConditionLookupCache(3, 1000);
    for (const k of ["0xA", "0xB", "0xC", "0xD"]) c.remember(k, 0);
    expect(c.size).toBe(3);
    expect(c.isFresh("0xa", 10)).toBe(false); // évincé (le plus ancien)
    expect(c.isFresh("0xd", 10)).toBe(true);
    expect(c.isFresh("0xd", 5000)).toBe(false); // expiré
  });
});
