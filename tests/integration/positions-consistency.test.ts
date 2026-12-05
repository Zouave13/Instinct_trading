import { afterEach, describe, expect, it } from "vitest";
import { UpstreamUnavailableError } from "../../src/polymarket/port.js";
import type { PositionListing, UpstreamPosition } from "../../src/polymarket/types.js";
import { READ_POLICIES } from "../../src/services/positions-reader.js";
import type { Harness } from "../helpers/harness.js";
import { makeHarness } from "../helpers/harness.js";
import { auth, paperSetup } from "../helpers/scenario.js";

const WALLET = "0x" + "4".repeat(40);
const POS: UpstreamPosition = {
  asset_id: "4526", condition_id: null, event_id: null, size: "10", avg_price: "0.93", current_price: "0.95", current_value: "9.5", entry_cost: "9.3",
  entry_fees: "0.03", total_cost: "9.33", unrealized_pnl: "0.17", realized_pnl: "0", total_pnl: "0.17", total_size: "10", status: "OPEN", redeemable: false,
  mergeable: false, neg_risk: false, title: "Fixture", slug: "fixture", event_slug: null, outcome: "No", outcome_index: 1, end_date: null
};
const err429 = () =>
  new UpstreamUnavailableError("Lecture Polymarket impossible (positions)", {
    upstream: { kind: "rate_limited", http_status: 429, retry_after_seconds: null, sdk_error: "RateLimitError" }, operation: "positions"
  });

type Decision = { usable: boolean; reason_codes: string[]; inputs: { state_version: number; read_attempt_id: number | null; dtrader_fills_since_read: number } };
type Observed = { route: "status" | "positions"; request_id: string; decision: Decision; stale?: boolean };

describe("cohérence /v1/status et /v1/positions pendant un 429 puis la récupération", () => {
  let h: Harness;
  let token: string;
  let calls = 0;
  const script: (Error | "ok")[] = [];
  afterEach(async () => h?.close());

  async function setup() {
    h = await makeHarness({ env: { POLYMARKET_WALLET_ADDRESS: WALLET } });
    token = (await paperSetup(h)).token;
    calls = 0;
    script.length = 0;
    // Faux Data API scripté, avec un délai pour que les requêtes se chevauchent réellement.
    h.market.getPositions = async (): Promise<PositionListing> => {
      calls++;
      await new Promise((r) => setTimeout(r, 150));
      const next = script.shift() ?? "ok";
      if (next instanceof Error) throw next;
      return { positions: [POS], complete: true, pages: 1 };
    };
  }
  const status = async (): Promise<Observed> => {
    const r = await h.app.inject({ method: "GET", url: "/v1/status", headers: auth(token) });
    const b = r.json();
    return { route: "status", request_id: b.request_id, decision: b.positions_data.decision };
  };
  const positions = async (): Promise<Observed> => {
    const r = await h.app.inject({ method: "GET", url: "/v1/positions?account=live", headers: auth(token) });
    const b = r.json();
    expect(r.statusCode).toBe(200);
    return { route: "positions", request_id: b.request_id, decision: b.decision, stale: b.stale };
  };
  /** Invariant : même référence commune (version d'état + exécutions depuis la lecture) => même décision et mêmes motifs. */
  function assertConsistent(all: Observed[]) {
    const byRef = new Map<string, Observed[]>();
    for (const o of all) {
      const k = `${o.decision.inputs.state_version}/${o.decision.inputs.dtrader_fills_since_read}`;
      byRef.set(k, [...(byRef.get(k) ?? []), o]);
    }
    for (const group of byRef.values()) {
      const first = group[0]!;
      for (const o of group) {
        expect({ ref: o.decision.inputs.state_version, usable: o.decision.usable, codes: o.decision.reason_codes }).toEqual({
          ref: first.decision.inputs.state_version, usable: first.decision.usable, codes: first.decision.reason_codes
        });
      }
    }
    expect(new Set(all.map((o) => o.request_id)).size).toBe(all.length); // chaque réponse traçable
  }

  it("séquence observée par Instinct : transitions légitimes, ordonnées par la référence commune", async () => {
    await setup();
    await positions(); // lecture initiale (v1)
    await h.db.query("UPDATE positions_read_state SET fetched_at = now() - interval '100 seconds'"); // dernière lecture du worker il y a 100 s
    const s1 = await status();
    expect(s1.decision).toMatchObject({ usable: true, reason_codes: [] });
    // /v1/positions déclenche une lecture (cache court dépassé) : 429 => dernière lecture servie périmée, état v+1.
    script.push(err429());
    const p1 = await positions();
    expect(p1).toMatchObject({ stale: true, decision: { usable: false, reason_codes: ["echec_en_cours"] } });
    expect(p1.decision.inputs.state_version).toBe(s1.decision.inputs.state_version + 1);
    const s2 = await status(); // même état que p1 => même décision
    expect(s2.decision).toMatchObject({ usable: false, reason_codes: ["echec_en_cours"], inputs: { state_version: p1.decision.inputs.state_version } });
    // Fin de la pause commune ; /v1/status et /v1/positions EN MÊME TEMPS pendant la lecture de reprise (qui réussit).
    await h.db.query("UPDATE positions_read_state SET backoff_until = now() - interval '1 second'");
    const [s3, p2] = await Promise.all([status(), positions()]);
    expect(p2.decision).toMatchObject({ usable: true, reason_codes: [] });
    expect(p2.decision.inputs.state_version).toBe(p1.decision.inputs.state_version + 1);
    // Le /v1/status concurrent a pu voir l'état précédent (false) : c'est une transition, identifiée par sa version.
    expect(s3.decision.inputs.state_version).toBeLessThanOrEqual(p2.decision.inputs.state_version);
    if (s3.decision.inputs.state_version < p2.decision.inputs.state_version) expect(s3.decision.usable).toBe(false);
    const s4 = await status();
    expect(s4.decision).toMatchObject({ usable: true, inputs: { state_version: p2.decision.inputs.state_version, read_attempt_id: p2.decision.inputs.read_attempt_id } });
    assertConsistent([s1, p1, s2, s3, p2, s4]);
    expect(calls).toBe(3);
  });

  it("échec survenu APRÈS une lecture fraîche (servie par le cache court) : /v1/positions et /v1/status refusent tous deux (défaut de 6653f10)", async () => {
    await setup();
    await positions(); // lecture fraîche, âge 0
    script.push(err429());
    await expect(h.services.positionsReader.read(WALLET, READ_POLICIES.probe)).rejects.toBeInstanceOf(UpstreamUnavailableError); // autre processus
    const p = await positions(); // cache de moins de 15 s : pas de requête, pas de repli
    const s = await status();
    expect(p.stale).toBe(false);
    expect(p.decision).toMatchObject({ usable: false, reason_codes: ["echec_en_cours"] }); // 6653f10 répondait true ici
    expect(s.decision).toMatchObject({ usable: false, reason_codes: ["echec_en_cours"] });
    expect(p.decision.inputs.state_version).toBe(s.decision.inputs.state_version);
    expect(calls).toBe(2);
  });

  it("rafales concurrentes pendant le 429 puis la récupération : une requête Polymarket par phase, invariant respecté", async () => {
    await setup();
    await positions();
    await h.db.query("UPDATE positions_read_state SET fetched_at = now() - interval '100 seconds'");
    const all: Observed[] = [];
    script.push(err429());
    all.push(...(await Promise.all([positions(), status(), positions(), status(), positions(), status()])));
    expect(calls).toBe(2); // lecture initiale + UNE seule requête (refusée) pour toute la rafale
    await h.db.query("UPDATE positions_read_state SET backoff_until = now() - interval '1 second'");
    all.push(...(await Promise.all([status(), positions(), status(), positions(), status(), positions()])));
    expect(calls).toBe(3); // une seule requête de reprise (réussie)
    all.push(await status(), await positions());
    assertConsistent(all);
    // Une décision positive n'est jamais portée par un état avec un échec en cours.
    for (const o of all) if (o.decision.usable) expect(o.decision.reason_codes).toEqual([]);
    const last = all.at(-1)!;
    expect(last.decision).toMatchObject({ usable: true });
    expect(all.filter((o) => o.decision.inputs.state_version === last.decision.inputs.state_version).every((o) => o.decision.usable)).toBe(true);
  });
});
