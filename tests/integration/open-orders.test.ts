import { afterEach, describe, expect, it } from "vitest";
import { DTraderError } from "../../src/domain/errors.js";
import { ensureTelegramPrincipal } from "../../src/security/principals.js";
import { TelegramCommands } from "../../src/telegram/commands.js";
import type { FakeTrading } from "../helpers/fake-polymarket.js";
import type { Harness } from "../helpers/harness.js";
import { makeHarness } from "../helpers/harness.js";
import { auth, discover, liveSnapshot, orderBody, paperSetup } from "../helpers/scenario.js";

const LIVE_ENV = { DTRADER_LIVE_ALLOWED: "true", ELIGIBILITY_ATTESTED: "true", ELIGIBILITY_DECLARED_COUNTRY: "NO" };
const ext = (asset: string, price = "0.40", size = "20") => ({
  order_id: "0x" + asset.padStart(64, "e"), condition_id: null, asset_id: asset, side: "buy" as const, price, original_size: size, size_matched: "0",
  status: "live", order_type: "GTC", created_at: null, expires_at: null, signer_address: null, maker_address: null
});
// Vues telles que les produit l'adaptateur pour un Proxy Wallet avec signer propriétaire (tests/unit/open-orders.test.ts).
const PROXY_COMPLETE = { method: "listOpenOrders" as const, scope: "credentials" as const, complete: true, api_keys: 1, limits: [] };
const PROXY_PARTIAL = {
  method: "listOpenOrders" as const, scope: "credentials" as const, complete: false, api_keys: 2,
  limits: ["2 identifiant(s) API sur ce compte : les ordres passés avec un autre identifiant (site, autre outil) ne sont pas visibles par DTrader"]
};

describe("solde live et ordres ouverts selon le périmètre réel (faux CLOB, aucun fonds réel)", () => {
  let h: Harness;
  let t: FakeTrading;
  let token: string;
  afterEach(async () => h?.close());

  async function setup() {
    h = await makeHarness({ env: LIVE_ENV, withTrading: true });
    t = h.trading!;
    token = (await paperSetup(h, { mode: "live" })).token;
    t.collateralBase = "69680880"; // 69.68088 pUSD
    t.externalOpen = [ext("9999")]; // BUY 20 @ 0.40 passé hors DTrader : 8 pUSD engagés
    await liveSnapshot(h);
  }
  const balance = async () => (await h.app.inject({ method: "GET", url: "/v1/balance?account=live", headers: auth(token) })).json();
  async function telegram(text: string) {
    const principal = await ensureTelegramPrincipal(h.db);
    const cmd = new TelegramCommands({ db: h.db, services: h.services, principal, allowedUserIds: ["1"], allowedChatIds: ["1"] });
    return (await cmd.handle({ updateId: Math.floor(Math.random() * 1e9), chatId: "1", userId: "1", text, chatType: "private" }))!;
  }

  it("Proxy Wallet, vue complète (un seul identifiant API) : engagement et disponible certains", async () => {
    await setup();
    t.openOrdersView = PROXY_COMPLETE;
    const b = await balance();
    expect(b).toMatchObject({ collateral: "69.68088", committed_by_external_orders: "8", external_open_orders: 1, available: "61.68088", available_certainty: "certain", status: "ok" });
    expect(b.open_orders_view).toMatchObject({ method: "listOpenOrders", scope: "credentials", complete: true, api_keys: 1 });
    const tg = await telegram("/balance live");
    expect(tg).toContain("[COMPTE RÉEL] Solde pUSD : 69.68088");
    expect(tg).toContain("Disponible : 61.68088");
    expect(tg).toContain("Périmètre : listOpenOrders (ordres passés avec les identifiants API de DTrader) ; 1 identifiant(s) API sur le compte");
    expect(tg).not.toContain("bloquées");
  });

  it("vue partielle : disponible = majorant non garanti (jamais certain), soumission refusée sans POST", async () => {
    await setup();
    t.openOrdersView = PROXY_PARTIAL;
    const b = await balance();
    expect(b.available).toBeNull();
    expect(b).toMatchObject({ available_upper_bound: "61.68088", available_certainty: "majorant", committed_by_external_orders: "8", status: "degraded" });
    const tg = await telegram("/balance live");
    expect(tg).toContain("Ordres hors DTrader : au moins 8 engagés (1 ordre(s) visibles) - vue PARTIELLE");
    expect(tg).toContain("Disponible : au plus 61.68088 (NON garanti : vue partielle des ordres ouverts)");
    expect(tg).toContain("Limite : 2 identifiant(s) API sur ce compte");
    expect(tg).toContain("Nouvelles soumissions live : bloquées");
    const r = await h.app.inject({ method: "POST", url: "/v1/order", headers: auth(token), payload: orderBody(await discover(h, token)) });
    expect(r.statusCode).toBe(409);
    expect(r.json().error.code).toBe("vue_ordres_incomplete");
    expect(r.json().error.details.limits[0]).toMatch(/identifiant/);
    expect(t.postCalls).toBe(0);
  });

  it("méthode non prise en charge par le SDK : erreur normalisée (API et Telegram), engagement et disponible inconnus, soumission refusée", async () => {
    await setup();
    t.listOpenOrdersForRisk = async () => {
      throw new DTraderError("operation_non_supportee", "Lecture Polymarket non prise en charge (wallet_open_orders) : Wallet-wide orders require a Deposit Wallet.");
    };
    const b = await balance();
    expect(b).toMatchObject({ committed_by_external_orders: null, available: null, available_upper_bound: null, available_certainty: "inconnu", status: "degraded" });
    expect(b.open_orders_error).toMatchObject({ code: "operation_non_supportee" });
    expect(b.collateral).toBe("69.68088"); // le cash reste lisible et affiché
    const tg = await telegram("/balance live");
    expect(tg).toContain("Ordres hors DTrader : INCONNUS (operation_non_supportee");
    expect(tg).toContain("Disponible : INCONNU");
    expect(tg).not.toMatch(/Erreur interne/);
    const r = await h.app.inject({ method: "POST", url: "/v1/order", headers: auth(token), payload: orderBody(await discover(h, token)) });
    expect(r.statusCode).toBe(422);
    expect(r.json().error.code).toBe("operation_non_supportee");
    expect(t.postCalls).toBe(0);
  });

  it("Deposit Wallet (vue wallet-wide) : comportement inchangé, soumission possible", async () => {
    await setup();
    t.collateralBase = "1000000000";
    const b = await balance();
    expect(b).toMatchObject({ available_certainty: "certain", status: "ok" });
    expect(b.open_orders_view).toMatchObject({ method: "listWalletOpenOrders", scope: "wallet", complete: true });
    const r = await h.app.inject({ method: "POST", url: "/v1/order", headers: auth(token), payload: orderBody(await discover(h, token)) });
    expect(r.statusCode).toBe(201);
    expect(t.postCalls).toBe(1);
  });
});
