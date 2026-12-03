import type { AppConfig } from "../config/config.js";
import type { MarketDataPort, TradingPort } from "../polymarket/port.js";
import type { GeoblockResult } from "../polymarket/types.js";
import { evaluateLiveGate } from "../risk/eligibility.js";
import type { LiveGateResult } from "../risk/eligibility.js";

const GEO_TTL_MS = 60 * 60 * 1000;
const GEO_FAILURE_TTL_MS = 60 * 1000;
const CLOSED_ONLY_TTL_MS = 10 * 60 * 1000;

/** Évaluation (avec cache court) des prérequis du live : configuration, déclaration, geoblock serveur, close-only. */
export class LiveGateService {
  private geo: { at: number; value: GeoblockResult } | null = null;
  private closedOnly: { at: number; value: boolean | null } | null = null;

  constructor(
    private readonly config: AppConfig,
    private readonly market: MarketDataPort,
    private readonly trading: TradingPort | null
  ) {}

  async geoblock(force = false): Promise<GeoblockResult> {
    // Résultat valide : 1 h. Échec : 60 s (le live reste bloqué ; évite de multiplier les appels sortants
    // à chaque /status pendant une indisponibilité).
    const ttl = this.geo?.value.blocked === null ? GEO_FAILURE_TTL_MS : GEO_TTL_MS;
    if (!force && this.geo && Date.now() - this.geo.at < ttl) return this.geo.value;
    const value = await this.market.checkGeoblock();
    this.geo = { at: Date.now(), value };
    return value;
  }

  private async closedOnlyMode(): Promise<boolean | null> {
    if (!this.trading) return null;
    if (this.closedOnly && Date.now() - this.closedOnly.at < CLOSED_ONLY_TTL_MS) return this.closedOnly.value;
    let value: boolean | null;
    try {
      value = await this.trading.fetchClosedOnlyMode();
    } catch {
      value = null;
    }
    this.closedOnly = { at: Date.now(), value };
    return value;
  }

  async evaluate(force = false): Promise<LiveGateResult> {
    const [geo, closedOnly] = await Promise.all([this.geoblock(force), this.closedOnlyMode()]);
    return evaluateLiveGate({
      liveAllowedByEnv: this.config.DTRADER_LIVE_ALLOWED,
      eligibilityAttested: this.config.ELIGIBILITY_ATTESTED,
      declaredCountry: this.config.ELIGIBILITY_DECLARED_COUNTRY ?? null,
      tradingConfigured: this.trading !== null,
      signerKind: this.trading?.signerKind ?? null,
      geoblock: geo,
      closedOnlyMode: closedOnly,
      sessionKeyExpiresAt: this.config.POLYMARKET_SESSION_KEY_EXPIRES_AT ?? null
    });
  }
}
