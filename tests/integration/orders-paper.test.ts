import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { fixtureBook, fixtureMarket } from "../helpers/fake-polymarket.js";
import type { Harness } from "../helpers/harness.js";
import { makeHarness, makePrincipal } from "../helpers/harness.js";
import { auth, discover, orderBody, paperSetup, permissiveConfig } from "../helpers/scenario.js";

describe("ordres paper : idempotence, provenance, risque", () => {
  let h: Harness;
  let token: string;
  beforeEach(async () => {
    h = await makeHarness();
    token = (await paperSetup(h)).token;
  });
  afterEach(async () => h.close());

  const post = (body: unknown, t = token) => h.app.inject({ method: "POST", url: "/v1/order", headers: auth(t), payload: body as object });

  it("20 requêtes identiques concurrentes -> une seule intention, une seule soumission", async () => {
    const ref = await discover(h, token);
    const body = orderBody(ref, { client_order_id: "cid-concurrent-01" });
    const results = await Promise.all(Array.from({ length: 20 }, () => post(body)));
    const statuses = results.map((r) => r.statusCode);
    expect(statuses.every((s) => [200, 201, 202].includes(s))).toBe(true);
    expect(statuses.filter((s) => s === 201)).toHaveLength(1);
    const uuids = new Set(results.map((r) => r.json().order.order_uuid));
    expect(uuids.size).toBe(1);
    const { rows } = await h.db.query("SELECT COUNT(*)::int AS n FROM orders");
    expect(rows[0].n).toBe(1);
    const ev = await h.db.query("SELECT COUNT(*)::int AS n FROM order_events WHERE to_state = 'open'");
    expect(ev.rows[0].n).toBe(1);
  });

  it("même client_order_id, contenu différent -> 409 idempotence_conflict ; nouveau discovery_ref -> même opération", async () => {
    const ref = await discover(h, token);
    const body = orderBody(ref, { client_order_id: "cid-conflict-001" });
    const first = await post(body);
    expect(first.statusCode).toBe(201);
    const conflict = await post({ ...body, quantity: "11" });
    expect(conflict.statusCode).toBe(409);
    expect(conflict.json().error.code).toBe("idempotence_conflict");
    const ref2 = await discover(h, token);
    const replay = await post({ ...body, discovery_ref: ref2 });
    expect(replay.statusCode).toBe(200);
    expect(replay.json().idempotent_replay).toBe(true);
    expect(replay.json().order.order_uuid).toBe(first.json().order.order_uuid);
    const { rows } = await h.db.query("SELECT COUNT(*)::int AS n FROM orders");
    expect(rows[0].n).toBe(1);
  });

  it("provenance : ref d'un autre principal, ref inconnue, asset non présenté, ref expirée", async () => {
    const other = await makePrincipal(h, "autre", "agent", ["read", "trade"]);
    const refOther = await discover(h, other.token);
    let r = await post(orderBody(refOther));
    expect(r.json().error.code).toBe("asset_non_decouvert");
    r = await post(orderBody("disc_" + "z".repeat(24)));
    expect(r.json().error.code).toBe("asset_non_decouvert");
    const ref = await discover(h, token);
    r = await post(orderBody(ref, { asset_id: "9999" }));
    expect(r.json().error.code).toBe("asset_non_decouvert");
    await h.db.query("UPDATE discovery_refs SET expires_at = now() - interval '1 second' WHERE ref = $1", [ref]);
    r = await post(orderBody(ref));
    expect(r.statusCode).toBe(422);
    expect(r.json().error.code).toBe("discovery_expiree");
  });

  it("asset_type incohérent et rattachement modifié sont refusés", async () => {
    const ref = await discover(h, token);
    let r = await post(orderBody(ref, { asset_type: "token_id" }));
    expect(r.json().error.code).toBe("asset_invalide");
    // Le marché change de version entre découverte et soumission : mapping invalide.
    h.market.addMarket(fixtureMarket({ version: "v1" }));
    r = await post(orderBody(ref));
    expect(r.json().error.code).toBe("asset_invalide");
  });

  it("validation sans arrondi : tick, décimales, minimum, bornes, format", async () => {
    const ref = await discover(h, token);
    const cases: [Record<string, unknown>, string][] = [
      [{ limit_price: "0.455" }, "prix_invalide"],
      [{ limit_price: "1" }, "prix_invalide"],
      [{ limit_price: "0" }, "prix_invalide"],
      [{ limit_price: "1e-1" }, "prix_invalide"],
      [{ limit_price: 0.45 }, "requete_invalide"],
      [{ quantity: "10.001" }, "quantite_invalide"],
      [{ quantity: "4" }, "quantite_invalide"],
      [{ quantity: "-5" }, "quantite_invalide"],
      [{ time_in_force: "GTD" }, "requete_invalide"],
      [{ order_type: "market" }, "requete_invalide"]
    ];
    for (const [patch, code] of cases) {
      const r = await post(orderBody(ref, patch));
      expect(r.json().error.code, JSON.stringify(patch)).toBe(code);
    }
  });

  it("whitelist, stratégie, limite par ordre, fonds insuffisants", async () => {
    const ref = await discover(h, token);
    let r = await post(orderBody(ref, { strategy_id: "inventee" }));
    expect(r.json().error.code).toBe("limite_depassee");
    expect(r.json().error.details.rule).toBe("strategy_not_allowed");
    r = await post(orderBody(ref, { quantity: "200", limit_price: "0.40" }));
    expect(r.json().error.details.rule).toBe("max_order_notional");
    await permissiveConfig(h, (c) => (c.markets = { mode: "whitelist", market_ids: [], event_ids: [] }));
    r = await post(orderBody(ref));
    expect(r.json().error.code).toBe("marche_non_autorise");
    await permissiveConfig(h, (c) => {
      c.limits.max_order_notional = "1000";
      c.limits.max_market_exposure = c.limits.max_event_exposure = c.limits.max_total_exposure = "1000";
    });
    r = await post(orderBody(ref, { quantity: "300", limit_price: "0.45" }));
    expect(r.json().error.code).toBe("fonds_insuffisants");
    const ev = await h.db.query("SELECT COUNT(*)::int AS n FROM event_outbox WHERE type = 'risk.triggered'");
    expect(ev.rows[0].n).toBeGreaterThanOrEqual(3);
  });

  it("réservation atomique : ordres concurrents distincts ne dépassent pas le cash", async () => {
    const ref = await discover(h, token);
    await permissiveConfig(h, (c) => (c.limits.max_market_exposure = c.limits.max_event_exposure = c.limits.max_total_exposure = "1000"));
    // cash 100 ; chaque ordre réserve 0.45 × 50 = 22.5 -> au plus 4 ordres acceptés.
    const results = await Promise.all(
      Array.from({ length: 8 }, (_, i) => post(orderBody(ref, { client_order_id: `cid-atomic-${i}0000`, quantity: "50", limit_price: "0.45" })))
    );
    const ok = results.filter((r) => r.statusCode === 201);
    const refused = results.filter((r) => r.statusCode !== 201);
    expect(ok).toHaveLength(4);
    expect(refused.every((r) => r.json().error.code === "fonds_insuffisants")).toBe(true);
    const { rows } = await h.db.query("SELECT COALESCE(SUM(reserved_cash),0)::text AS s FROM orders WHERE state = 'open'");
    expect(rows[0].s).toBe("90.0000000000");
  });

  it("vente à découvert interdite ; vente de parts réservées interdite (oversell)", async () => {
    const ref = await discover(h, token);
    let r = await post(orderBody(ref, { side: "sell", limit_price: "0.60", quantity: "10" }));
    expect(r.json().error.code).toBe("position_insuffisante");
    // Achat marketable : 10 parts exécutées à 0.52.
    r = await post(orderBody(ref, { limit_price: "0.52", quantity: "10" }));
    expect(r.statusCode).toBe(201);
    expect(r.json().order.state).toBe("filled");
    r = await post(orderBody(ref, { side: "sell", limit_price: "0.60", quantity: "6" }));
    expect(r.statusCode).toBe(201);
    r = await post(orderBody(ref, { side: "sell", limit_price: "0.60", quantity: "5" }));
    expect(r.json().error.code).toBe("position_insuffisante");
  });

  it("modèle paper : exécution partielle contre la liquidité affichée, toucher la limite n'est pas un fill", async () => {
    const ref = await discover(h, token);
    // asks : 50 @ 0.52, 100 @ 0.53 ; BUY 60 @ 0.52 -> 50 exécutées, 10 au repos.
    await permissiveConfig(h, (c) => (c.limits.max_order_notional = "100"));
    const r = await post(orderBody(ref, { limit_price: "0.52", quantity: "60" }));
    expect(r.statusCode).toBe(201);
    let o = r.json().order;
    expect(o.state).toBe("partially_filled");
    expect(o.filled_quantity).toBe("50");
    expect(o.simulated).toBe(true);
    // Un ask qui TOUCHE la limite (0.52) ne produit pas de fill pour l'ordre au repos.
    h.market.books.set("1111", fixtureBook("1111", [["0.48", "100"]], [["0.52", "500"]]));
    const { PaperEngine } = await import("../../src/workers/paper-engine.js");
    const engine = new PaperEngine(h.db, h.market, h.services.notifier, h.logger);
    await engine.tick();
    o = (await h.app.inject({ method: "GET", url: `/v1/order/${o.order_uuid}`, headers: auth(token) })).json().order;
    expect(o.filled_quantity).toBe("50");
    // Un ask strictement sous la limite (trade-through) exécute le reliquat au prix limite.
    h.market.books.set("1111", fixtureBook("1111", [["0.48", "100"]], [["0.51", "500"]]));
    await engine.tick();
    await engine.tick(); // même carnet : pas de double fill
    o = (await h.app.inject({ method: "GET", url: `/v1/order/${o.order_uuid}`, headers: auth(token) })).json().order;
    expect(o.state).toBe("filled");
    expect(o.filled_quantity).toBe("60");
    expect(o.reserved_cash).toBe("0");
  });

  it("partiel puis annulation : la réservation du reliquat est libérée, les fills restent", async () => {
    const ref = await discover(h, token);
    await permissiveConfig(h, (c) => (c.limits.max_order_notional = "100"));
    const r = await post(orderBody(ref, { limit_price: "0.52", quantity: "60" }));
    const o = r.json().order;
    expect(o.reserved_cash).toBe("5.2");
    const c = await h.app.inject({ method: "POST", url: "/v1/cancel", headers: auth(token), payload: { order_id: o.order_uuid } });
    expect(c.statusCode).toBe(200);
    expect(c.json().order.state).toBe("cancelled");
    expect(c.json().order.filled_quantity).toBe("50");
    expect(c.json().order.reserved_cash).toBe("0");
    const again = await h.app.inject({ method: "POST", url: "/v1/cancel", headers: auth(token), payload: { client_order_id: o.client_order_id } });
    expect(again.json().cancel).toBe("already_cancelled");
    const fills = (await h.app.inject({ method: "GET", url: "/v1/fills", headers: auth(token) })).json();
    expect(fills.fills).toHaveLength(1);
    expect(fills.fills[0].settlement_status).toBe("simulated");
    expect(fills.simulated).toBe(true);
  });

  it("carnet vide, carnet périmé, marché fermé", async () => {
    const ref = await discover(h, token);
    h.market.books.set("1111", null);
    let r = await post(orderBody(ref));
    expect(r.json().error.code).toBe("donnees_perimees");
    h.market.books.set("1111", fixtureBook("1111", [["0.48", "100"]], [["0.52", "50"]], 600_000));
    r = await post(orderBody(ref));
    expect(r.json().error.code).toBe("donnees_perimees");
    expect(r.json().error.details.rule).toBe("book_freshness");
    h.market.books.set("1111", fixtureBook("1111", [], [["0.52", "50"]]));
    r = await post(orderBody(ref));
    expect(r.json().error.details.rule).toBe("spread");
    h.market.addMarket(fixtureMarket({ status: { active: true, closed: true, archived: false, accepting_orders: false, enable_order_book: true } }));
    r = await post(orderBody(ref));
    expect(r.json().error.code).toBe("marche_ferme");
  });

  it("pause : nouveaux ordres refusés, consultation et rejeu possibles ; reprise", async () => {
    const ref = await discover(h, token);
    const body = orderBody(ref, { client_order_id: "cid-pause-00001" });
    expect((await post(body)).statusCode).toBe(201);
    const admin = await makePrincipal(h, "admin", "operator", ["read", "trade", "cancel", "admin"]);
    await h.app.inject({ method: "POST", url: "/v1/admin/pause", headers: auth(admin.token), payload: { reason: "test" } });
    expect((await post(orderBody(ref))).json().error.code).toBe("trading_suspendu");
    expect((await post(body)).statusCode).toBe(200);
    const open = await h.db.query("SELECT COUNT(*)::int AS n FROM orders WHERE state = 'open'");
    expect(open.rows[0].n).toBe(1); // la pause n'annule rien
    await h.app.inject({ method: "POST", url: "/v1/admin/resume", headers: auth(admin.token), payload: {} });
    expect((await post(orderBody(ref))).statusCode).toBe(201);
  });

  it("decision_valid_until : décision échue refusée sans enregistrement ; rejeu d'un ordre déjà reçu toujours servi", async () => {
    const ref = await discover(h, token);
    const past = new Date(Date.now() - 1000).toISOString();
    const expired = await post(orderBody(ref, { client_order_id: "cid-expired-001", decision_valid_until: past }));
    expect(expired.statusCode).toBe(422);
    expect(expired.json().error.code).toBe("decision_expiree");
    const none = await h.db.query("SELECT COUNT(*)::int AS n FROM orders WHERE client_order_id = 'cid-expired-001'");
    expect(none.rows[0].n).toBe(0);
    // Accepté tant que valide ; le rejeu après l'échéance renvoie le même ordre (le champ est hors hash).
    const body = orderBody(ref, { client_order_id: "cid-valid-0001", decision_valid_until: new Date(Date.now() + 60_000).toISOString() });
    const ok = await post(body);
    expect(ok.statusCode).toBe(201);
    const replay = await post({ ...body, decision_valid_until: past });
    expect(replay.statusCode).toBe(200);
    expect(replay.json().order.order_uuid).toBe(ok.json().order.order_uuid);
  });

  it("rejeu d'un ordre rejeté : même erreur, même opération", async () => {
    const ref = await discover(h, token);
    const body = orderBody(ref, { client_order_id: "cid-rejected-01", strategy_id: "inconnue" });
    const a = await post(body);
    const b = await post(body);
    expect(a.json().error.code).toBe("limite_depassee");
    expect(b.json().error.code).toBe("limite_depassee");
    expect(b.json().error.details.idempotent_replay).toBe(true);
  });
});

describe("événement inconnu (fetchMarket sans events)", () => {
  let h: Harness;
  let token: string;
  beforeEach(async () => {
    h = await makeHarness();
    token = (await paperSetup(h)).token;
  });
  afterEach(async () => h.close());

  it("limite par événement active + événement inconnu -> BUY refusé (fail-closed) ; événement connu par la recherche -> repris", async () => {
    const base = h.market.markets.get("500")!;
    h.market.addMarket({ ...base, event_id: null });
    // Découverte par le détail du marché uniquement : aucun événement connu.
    const d = (await h.app.inject({ method: "GET", url: "/v1/market/500", headers: auth(token) })).json();
    expect(d.market.event_id).toBeNull();
    const r = await h.app.inject({ method: "POST", url: "/v1/order", headers: auth(token), payload: orderBody(d.discovery_ref) });
    expect(r.statusCode).toBe(503);
    expect(r.json().error.code).toBe("donnees_perimees");
    // La recherche fournit l'événement (contexte d'événement) : il est conservé et réutilisé.
    h.market.addMarket(base);
    await h.app.inject({ method: "GET", url: "/v1/markets/search?query=" + encodeURIComponent(base.question!.slice(0, 6)), headers: auth(token) });
    h.market.addMarket({ ...base, event_id: null });
    const d2 = (await h.app.inject({ method: "GET", url: "/v1/market/500", headers: auth(token) })).json();
    expect(d2.market.event_id).toBe("900");
    const r2 = await h.app.inject({ method: "POST", url: "/v1/order", headers: auth(token), payload: orderBody(d2.discovery_ref) });
    expect(r2.statusCode).toBe(201);
    expect(r2.json().order.event_id).toBe("900");
  });
});
