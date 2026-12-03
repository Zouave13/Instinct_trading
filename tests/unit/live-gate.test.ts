import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { privateKeyToAccount } from "viem/accounts";
import { describe, expect, it } from "vitest";
import { evaluateLiveGate, jurisdictionStatus } from "../../src/risk/eligibility.js";
import type { LivePrerequisites } from "../../src/risk/eligibility.js";

const NOW = new Date("2026-12-03T12:00:00Z");
const base: LivePrerequisites = {
  liveAllowedByEnv: true,
  eligibilityAttested: true,
  declaredCountry: "NO",
  tradingConfigured: true,
  signerKind: "session_key",
  geoblock: { blocked: false, country: "NO", region: null, checked_at: NOW.toISOString() } as LivePrerequisites["geoblock"],
  closedOnlyMode: false,
  sessionKeyExpiresAt: "2027-05-01T00:00:00Z",
  now: NOW
};

describe("barrières du mode live", () => {
  it("tous les prérequis réunis : activable, achats et ventes permis", () => {
    const g = evaluateLiveGate(base);
    expect(g.can_activate).toBe(true);
    expect(g.buy_allowed).toBe(true);
    expect(g.blocking_reasons).toEqual([]);
  });

  it("chaque barrière manquante bloque ; un geoblock serveur favorable ne suffit pas", () => {
    expect(evaluateLiveGate({ ...base, liveAllowedByEnv: false }).can_activate).toBe(false);
    expect(evaluateLiveGate({ ...base, eligibilityAttested: false }).can_activate).toBe(false);
    expect(evaluateLiveGate({ ...base, declaredCountry: null }).can_activate).toBe(false);
    expect(evaluateLiveGate({ ...base, tradingConfigured: false }).can_activate).toBe(false);
    expect(evaluateLiveGate({ ...base, geoblock: null }).can_activate).toBe(false);
    expect(evaluateLiveGate({ ...base, geoblock: { ...base.geoblock!, blocked: true } }).can_activate).toBe(false);
    expect(evaluateLiveGate({ ...base, declaredCountry: "IR" }).can_activate).toBe(false);
  });

  it("pays déclaré en close-only (DE, FR, GB, US) : aucun achat, ventes seulement", () => {
    for (const c of ["DE", "FR", "GB", "US"]) {
      const g = evaluateLiveGate({ ...base, declaredCountry: c });
      expect(jurisdictionStatus(c)).toBe("close_only");
      expect(g.buy_allowed).toBe(false);
      expect(g.sell_allowed).toBe(true);
    }
    expect(evaluateLiveGate({ ...base, declaredCountry: "NL" }).buy_allowed).toBe(false); // frontend close-only
    expect(evaluateLiveGate({ ...base, closedOnlyMode: true }).buy_allowed).toBe(false);
    expect(evaluateLiveGate({ ...base, closedOnlyMode: null }).buy_allowed).toBe(false);
  });

  it("serveur dans un pays close-only (ex. Allemagne) : aucun achat quel que soit le pays de résidence", () => {
    const de = evaluateLiveGate({ ...base, geoblock: { ...base.geoblock!, blocked: false, country: "DE", region: "SN" } });
    expect(de.server_jurisdiction_status).toBe("close_only");
    expect(de.can_activate).toBe(true);
    expect(de.buy_allowed).toBe(false);
    expect(de.sell_allowed).toBe(true);
    expect(de.warnings.join()).toMatch(/DE-SN.*achats \(BUY\) impossibles/);
    const fi = evaluateLiveGate({ ...base, geoblock: { ...base.geoblock!, blocked: false, country: "FI", region: "18" } });
    expect(fi.server_jurisdiction_status).toBe("not_listed");
    expect(fi.buy_allowed).toBe(true);
    // Close-only « frontend seulement » : l'API n'est pas restreinte depuis cette IP.
    expect(evaluateLiveGate({ ...base, geoblock: { ...base.geoblock!, blocked: false, country: "NL", region: null } }).buy_allowed).toBe(true);
    // Juridiction bloquée même si l'indicateur « blocked » manquait.
    expect(evaluateLiveGate({ ...base, geoblock: { ...base.geoblock!, blocked: false, country: "IR", region: null } }).can_activate).toBe(false);
  });

  it("expiration de la session key : bloquante si dépassée, avertissement si proche ou inconnue", () => {
    expect(evaluateLiveGate({ ...base, sessionKeyExpiresAt: "2026-12-01T00:00:00Z" }).blocking_reasons.join()).toMatch(/expirée/);
    const soon = evaluateLiveGate({ ...base, sessionKeyExpiresAt: "2026-12-10T00:00:00Z" });
    expect(soon.can_activate).toBe(true);
    expect(soon.warnings.join()).toMatch(/moins de 14 jours/);
    expect(evaluateLiveGate({ ...base, sessionKeyExpiresAt: null }).warnings.join()).toMatch(/non renseignée/);
    expect(evaluateLiveGate({ ...base, signerKind: "owner_eoa", sessionKeyExpiresAt: null }).warnings.join()).not.toMatch(/non renseignée/);
  });
});

describe("outil session-key", () => {
  const cli = path.resolve("src/cli/session-key.ts");
  const tsx = path.resolve("node_modules/.bin/tsx");

  it("generate : clé privée uniquement sur la sortie redirigée, adresse publique sur la sortie d'erreur", () => {
    const r = spawnSync(tsx, [cli, "generate"], { encoding: "utf8" });
    expect(r.status).toBe(0);
    expect(r.stdout).toMatch(/^0x[0-9a-f]{64}$/);
    const info = JSON.parse(r.stderr.trim()) as { session_key_address: string };
    expect(info.session_key_address).toBe(privateKeyToAccount(r.stdout as `0x${string}`).address);
    expect(r.stderr).not.toContain(r.stdout.slice(2));
  });

  it("address : lit le fichier secret (600) et n'affiche que l'adresse ; refuse un fichier lisible par tous", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "dtr-sk-"));
    const file = path.join(dir, "key");
    const key = "0x" + "11".repeat(32);
    writeFileSync(file, key);
    chmodSync(file, 0o600);
    const out = execFileSync(tsx, [cli, "address"], { encoding: "utf8", env: { ...process.env, POLYMARKET_SIGNER_KEY_FILE: file } });
    expect(JSON.parse(out)).toEqual({ session_key_address: privateKeyToAccount(key as `0x${string}`).address });
    expect(out).not.toContain("1111111111");
    chmodSync(file, 0o644);
    const bad = spawnSync(tsx, [cli, "address"], { encoding: "utf8", env: { ...process.env, POLYMARKET_SIGNER_KEY_FILE: file } });
    expect(bad.status).toBe(1);
    expect(bad.stderr).toMatch(/lisible par tous/);
  });
});
