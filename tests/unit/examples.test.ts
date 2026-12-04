import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { signCallback } from "../../src/security/hmac.js";
import { RiskConfigSchema, summarizePolicy } from "../../src/risk/config.js";
// @ts-expect-error -- exemple JavaScript autonome destiné à Instinct (sans déclarations de types)
import { verifyDtraderCallback } from "../../examples/verify-callback.mjs";

describe("exemples fournis à Instinct et à l'administrateur", () => {
  it("verify-callback.mjs accepte une signature produite par DTrader et refuse rejeu, falsification, retard", () => {
    const secret = "s".repeat(64);
    const eventId = "6f1c7b8e-2d9a-4c1e-9f3a-1b2c3d4e5f60";
    const body = JSON.stringify({ event_id: eventId, type: "order.updated", occurred_at: "2026-12-03T12:00:00.000Z", data: {} });
    const ts = Math.floor(Date.now() / 1000);
    const headers = { "x-dtrader-event-id": eventId, "x-dtrader-timestamp": String(ts), "x-dtrader-signature": signCallback(secret, ts, eventId, body) };
    const seen = new Set<string>();
    expect(verifyDtraderCallback({ secret, headers, rawBody: body, seen }).ok).toBe(true);
    expect(verifyDtraderCallback({ secret, headers, rawBody: body, seen }).reason).toBe("replay");
    expect(verifyDtraderCallback({ secret, headers, rawBody: body.replace("order", "fill"), seen: new Set() }).reason).toBe("bad_signature");
    expect(verifyDtraderCallback({ secret, headers, rawBody: body, seen: new Set(), nowSeconds: ts + 301 }).reason).toBe("stale");
  });

  it("risk-config.example.json (schéma v2) est valide et correspond à la politique autonome", () => {
    const raw = readFileSync(new URL("../../examples/risk-config.example.json", import.meta.url), "utf8");
    const parsed = RiskConfigSchema.safeParse(JSON.parse(raw));
    expect(parsed.success).toBe(true);
    expect(summarizePolicy(parsed.data!).text).toBe(
      "Tous marchés éligibles ; stratégies dynamiques ; totalité du capital disponible ; pas de plafond métier personnalisé ; pas de stop-loss automatique."
    );
  });
});
