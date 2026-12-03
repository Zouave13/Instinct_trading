import type { GeoblockResult } from "../polymarket/types.js";

/**
 * Juridictions restreintes publiées par Polymarket (docs.polymarket.com/api-reference/geoblock,
 * consultée le 2026-12-03). Liste figée dans le code : toute mise à jour doit être relue et versionnée.
 *
 * Politique DTrader (conservatrice, sans contournement) :
 *  - « blocked »            : live impossible (aucun ordre).
 *  - « close_only »         : live limité à la réduction de positions (SELL) ; aucun BUY.
 *  - « frontend_close_only » : l'API n'est pas restreinte selon la doc, mais le site l'est ; DTrader applique
 *                              la même règle que close_only (pas d'achat) pour ne pas servir de contournement.
 */
export const BLOCKED = new Set(["IR", "SY", "CU", "KP", "UA-43", "UA-14", "UA-09"]);
export const CLOSE_ONLY = new Set([
  "AR", "AU", "BY", "BE", "BI", "BR", "CA-BC", "CA-ON", "CA-AB", "CA-QC", "CF", "CD", "ET", "FR", "DE", "IQ", "IT", "LB", "LY",
  "MM", "NZ", "NI", "KP", "PL", "RU", "SG", "SO", "SK", "SI", "SS", "SD", "TW", "TH", "GB", "US", "UM", "VE", "YE", "ZW"
]);
export const FRONTEND_CLOSE_ONLY = new Set(["IE", "JP", "MT", "NL", "KR"]);

export type JurisdictionStatus = "blocked" | "close_only" | "frontend_close_only" | "not_listed" | "unknown";

export function jurisdictionStatus(code: string | null | undefined): JurisdictionStatus {
  if (!code) return "unknown";
  const c = code.toUpperCase();
  const country = c.split("-")[0]!;
  if (BLOCKED.has(c) || BLOCKED.has(country)) return "blocked";
  if (CLOSE_ONLY.has(c) || CLOSE_ONLY.has(country)) return "close_only";
  if (FRONTEND_CLOSE_ONLY.has(c) || FRONTEND_CLOSE_ONLY.has(country)) return "frontend_close_only";
  return "not_listed";
}

export type LivePrerequisites = {
  liveAllowedByEnv: boolean;
  eligibilityAttested: boolean;
  declaredCountry: string | null;
  tradingConfigured: boolean;
  signerKind: "session_key" | "owner_eoa" | null;
  geoblock: GeoblockResult | null;
  closedOnlyMode: boolean | null;
  /** Expiration déclarée de la session key (ISO), null si non renseignée. */
  sessionKeyExpiresAt?: string | null;
  now?: Date;
};

/** Jours restants avant l'expiration d'une session key en deçà desquels une alerte est émise. */
export const SESSION_KEY_WARN_DAYS = 14;

export type LiveGateResult = {
  can_activate: boolean;
  buy_allowed: boolean;
  sell_allowed: boolean;
  declared_jurisdiction_status: JurisdictionStatus;
  /** Juridiction du SERVEUR (pays/région de son IP selon le geoblock) : un ordre part de cette IP. */
  server_jurisdiction_status: JurisdictionStatus;
  server_geoblock: { blocked: boolean | null; country: string | null; region: string | null; checked_at: string | null };
  blocking_reasons: string[];
  warnings: string[];
};

/**
 * Évalue les prérequis du mode live. Un résultat geoblock favorable depuis le SERVEUR ne prouve pas
 * l'éligibilité de l'UTILISATEUR : la déclaration du pays de résidence et l'attestation sont exigées en plus.
 */
export function evaluateLiveGate(p: LivePrerequisites): LiveGateResult {
  const reasons: string[] = [];
  const warnings: string[] = [];
  const declared = jurisdictionStatus(p.declaredCountry);
  if (!p.liveAllowedByEnv) reasons.push("DTRADER_LIVE_ALLOWED n'est pas activé sur le serveur");
  if (!p.eligibilityAttested) reasons.push("ELIGIBILITY_ATTESTED absent : l'utilisateur n'a pas attesté son éligibilité");
  if (declared === "unknown") reasons.push("ELIGIBILITY_DECLARED_COUNTRY absent : pays de résidence non déclaré");
  if (declared === "blocked") reasons.push("Pays de résidence déclaré bloqué par Polymarket");
  if (!p.tradingConfigured) reasons.push("Signer Polymarket non configuré (wallet + fichier de clé)");
  if (p.signerKind === "owner_eoa") warnings.push("Le signer est la clé du propriétaire : une session key (sans pouvoir de retrait) est recommandée");
  if (!p.geoblock || p.geoblock.blocked === null) reasons.push("Vérification geoblock du serveur indisponible");
  else if (p.geoblock.blocked) reasons.push("Le serveur est géobloqué par Polymarket (aucun contournement)");
  if (p.signerKind === "session_key") {
    const exp = p.sessionKeyExpiresAt ? Date.parse(p.sessionKeyExpiresAt) : NaN;
    const now = (p.now ?? new Date()).getTime();
    if (Number.isNaN(exp)) warnings.push("Expiration de la session key non renseignée (POLYMARKET_SESSION_KEY_EXPIRES_AT) : non surveillée");
    else if (exp <= now) reasons.push("Session key expirée : en autoriser une nouvelle (docs/compte-polymarket.md)");
    else if (exp - now < SESSION_KEY_WARN_DAYS * 86_400_000) warnings.push(`Session key expirant dans moins de ${SESSION_KEY_WARN_DAYS} jours (${new Date(exp).toISOString()})`);
  }
  if (p.closedOnlyMode === true) warnings.push("Compte en mode close-only côté Polymarket : seuls les SELL sont possibles");
  if (p.closedOnlyMode === null && p.tradingConfigured) warnings.push("Statut close-only du compte inconnu");

  // Localisation du serveur : les ordres partent de son IP. Polymarket applique le close-only « frontend ET API »
  // à l'IP d'origine (ex. un serveur en Allemagne) : aucun achat possible depuis ce serveur, quel que soit le pays
  // de résidence. Le close-only « frontend seulement » ne restreint pas l'API (documentation geoblock).
  const g = p.geoblock;
  const serverCode = g?.country ? (g.region ? `${g.country}-${g.region}` : g.country) : null;
  const server = jurisdictionStatus(serverCode);
  if (server === "blocked") reasons.push(`Serveur situé dans une juridiction bloquée par Polymarket (${serverCode})`);
  const serverBuyBlocked = server === "close_only";
  if (serverBuyBlocked) warnings.push(`Serveur situé en ${serverCode} (close-only Polymarket, frontend et API) : achats (BUY) impossibles depuis ce serveur`);

  const canActivate = reasons.length === 0;
  const declaredBuyBlocked = declared === "close_only" || declared === "frontend_close_only";
  if (declaredBuyBlocked) warnings.push(`Pays déclaré en restriction « ${declared} » : achats (BUY) interdits, réduction de positions uniquement`);
  return {
    can_activate: canActivate,
    buy_allowed: canActivate && !declaredBuyBlocked && !serverBuyBlocked && p.closedOnlyMode === false,
    sell_allowed: canActivate,
    declared_jurisdiction_status: declared,
    server_jurisdiction_status: server,
    server_geoblock: {
      blocked: p.geoblock?.blocked ?? null,
      country: p.geoblock?.country ?? null,
      region: p.geoblock?.region ?? null,
      checked_at: p.geoblock?.checked_at ?? null
    },
    blocking_reasons: reasons,
    warnings
  };
}
