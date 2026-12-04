import { RateLimitError, TransportError } from "@polymarket/client";
import { describe, expect, it } from "vitest";
import { DTraderError } from "../../src/domain/errors.js";
import type { UpstreamUnavailableError } from "../../src/polymarket/port.js";
import { wrapRead } from "../../src/polymarket/sdk-adapter.js";
import { registerSecret } from "../../src/security/redact.js";
import { capturingLogger } from "../helpers/harness.js";

// Valeurs de TEST uniquement (aucune n'est un vrai secret). Le logger est le VRAI logger de DTrader (createLogger),
// avec son hook de masquage et ses sérialiseurs ; seule la destination (un tableau) diffère de la production.
const TEST_SECRET = "test-secret-0123456789abcdef";
const TEST_BEARER = "Bearer abc.def-ghi";
registerSecret(TEST_SECRET);

/** Erreur du SDK enrichie comme le serait une erreur réelle : objets requête/réponse, en-têtes, corps. */
function sdkRateLimit(): RateLimitError {
  const e = new RateLimitError(`Too many requests (key ${TEST_SECRET}, ${TEST_BEARER})`, { retryAfter: 7 });
  Object.assign(e, {
    request: { url: `https://data-api.polymarket.com/v2/positions?token=${TEST_SECRET}`, headers: { authorization: TEST_BEARER } },
    response: { status: 429, headers: { "set-cookie": "session=topsecretcookie" }, body: `{"secret":"${TEST_SECRET}"}` }
  });
  return e;
}

function wrapped(cause: unknown, what: string): UpstreamUnavailableError {
  try {
    wrapRead(cause, what);
  } catch (e) {
    return e as UpstreamUnavailableError;
  }
  throw new Error("wrapRead aurait dû lever");
}

/** Dernière ligne JSON écrite par le logger (objet non typé, comme r.json() dans les tests d'API). */
function lastLine(logs: string[]) {
  return JSON.parse(logs[logs.length - 1]!);
}

describe("journalisation des erreurs amont avec le VRAI logger (sortie JSON)", () => {
  it("logger.error({ err, job: 'live_snapshot' }) : classification amont, opération et cause conservées ; secrets masqués ; aucun objet requête/réponse", () => {
    const { logger, logs } = capturingLogger();
    const err = wrapped(sdkRateLimit(), "positions"); // même chemin que SdkMarketData.getPositions
    logger.error({ err, job: "live_snapshot" }, "tâche périodique en échec");
    const raw = logs[logs.length - 1]!;
    const line = lastLine(logs);
    expect(line).toMatchObject({ level: 50, job: "live_snapshot", msg: "tâche périodique en échec" });
    expect(line.err).toMatchObject({
      type: "UpstreamUnavailableError",
      message: "Lecture Polymarket impossible (positions)",
      operation: "positions",
      upstream: { kind: "rate_limited", http_status: 429, retry_after_seconds: 7, sdk_error: "RateLimitError" }
    });
    expect(line.err.cause.type).toBe("RateLimitError");
    expect(line.err.cause.message).toBe("Too many requests (key [REDACTED], Bearer [REDACTED])");
    expect(line.err.cause.stack).toContain("RateLimitError");
    // Aucun secret, aucun objet requête/réponse ni en-tête du SDK, nulle part dans la ligne (pile comprise).
    for (const forbidden of [TEST_SECRET, "abc.def-ghi", "topsecretcookie", '"request"', '"response"', '"headers"', "set-cookie", "authorization"]) {
      expect(raw).not.toContain(forbidden);
    }
  });

  it("erreur DTrader de l'API (502) : détails amont gardés, autres détails écartés, cause amont sérialisée", () => {
    const { logger, logs } = capturingLogger();
    const upstream = wrapped(sdkRateLimit(), "positions");
    const err = new DTraderError("upstream_indisponible", "Positions Polymarket indisponibles", {
      cause: upstream,
      details: { upstream: upstream.upstream, body: { secret: TEST_SECRET }, order: { note: TEST_SECRET } }
    });
    logger.error({ err, code: err.code }, "erreur DTrader"); // forme utilisée par le gestionnaire d'erreurs Fastify
    const raw = logs[logs.length - 1]!;
    const line = lastLine(logs);
    expect(line.code).toBe("upstream_indisponible");
    expect(line.err).toMatchObject({ type: "DTraderError", code: "upstream_indisponible", status: 502, retryable: true });
    expect(line.err.details).toEqual({ upstream: { kind: "rate_limited", http_status: 429, retry_after_seconds: 7, sdk_error: "RateLimitError" } });
    expect(line.err.cause).toMatchObject({ type: "UpstreamUnavailableError", operation: "positions", cause: { type: "RateLimitError" } });
    expect(raw).not.toContain(TEST_SECRET);
    expect(raw).not.toContain('"order"');
  });

  it("causes bornées : profondeur limitée, message tronqué, cause non-Error jamais recopiée, erreurs agrégées limitées", () => {
    const { logger, logs } = capturingLogger();
    let chain: Error = new Error(`racine ${TEST_SECRET}`);
    for (let i = 1; i <= 8; i++) chain = new Error(`niveau ${i}`, { cause: chain });
    logger.error({ err: chain, job: "x" }, "chaîne");
    const deep = lastLine(logs).err;
    expect(deep.message).toBe("niveau 8");
    expect(deep.cause.cause.cause.cause.cause.message).toBe("niveau 3"); // 6 niveaux au plus
    expect(deep.cause.cause.cause.cause.cause.cause).toBe("[cause tronquée]");
    expect(logs[logs.length - 1]).not.toContain(TEST_SECRET);

    logger.error({ err: new Error("x".repeat(5000), { cause: { headers: { authorization: TEST_BEARER }, token: TEST_SECRET } }) }, "long");
    const long = lastLine(logs).err;
    expect(long.message).toHaveLength(1000);
    expect(long.cause).toBe("[cause non-Error]");
    expect(logs[logs.length - 1]).not.toContain("abc.def-ghi");

    // Échec de connexion typique de fetch (undici) : TypeError -> AggregateError -> erreurs système avec code.
    const sys = (code: string) => Object.assign(new Error(`connect ${code} 104.18.0.1:443`), { code, syscall: "connect" });
    const agg = Object.assign(new AggregateError([sys("ECONNREFUSED"), sys("ETIMEDOUT"), sys("ENETUNREACH"), sys("EHOSTUNREACH")], ""), { code: "ETIMEDOUT" });
    const transport = new TransportError("fetch failed", { cause: new TypeError("fetch failed", { cause: agg }) });
    logger.error({ err: wrapped(transport, "positions"), job: "live_snapshot" }, "transport");
    const t = lastLine(logs).err;
    expect(t.upstream).toMatchObject({ kind: "transport", sdk_error: "TransportError" });
    const a = t.cause.cause.cause;
    expect(a).toMatchObject({ type: "AggregateError", code: "ETIMEDOUT" });
    expect(a.errors).toHaveLength(3);
    expect(a.errors[0]).toMatchObject({ code: "ECONNREFUSED", syscall: "connect" });
  });

  it("erreur passée seule (logger.warn(err)) : même liste blanche, secrets masqués", () => {
    const { logger, logs } = capturingLogger();
    logger.warn(wrapped(sdkRateLimit(), "balance"), "seule");
    const raw = logs[logs.length - 1]!;
    expect(lastLine(logs)).toMatchObject({ operation: "balance", upstream: { kind: "rate_limited" } });
    expect(raw).not.toContain(TEST_SECRET);
    expect(raw).not.toContain('"response"');
  });
});
