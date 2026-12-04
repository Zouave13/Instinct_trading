/**
 * Codes d'erreur stables du contrat DTrader. Le message est explicite, sans détail sensible.
 * Le statut HTTP associé est fixé ici pour que l'API et Telegram restent cohérents.
 */
export const ERROR_CODES = {
  auth_invalide: { status: 401, retryable: false },
  acces_interdit: { status: 403, retryable: false },
  requete_invalide: { status: 400, retryable: false },
  token_invalide: { status: 400, retryable: false },
  asset_invalide: { status: 400, retryable: false },
  asset_non_decouvert: { status: 422, retryable: false },
  discovery_expiree: { status: 422, retryable: false },
  decision_expiree: { status: 422, retryable: false },
  marche_non_autorise: { status: 403, retryable: false },
  marche_ferme: { status: 409, retryable: false },
  fonds_insuffisants: { status: 422, retryable: false },
  allowance_insuffisante: { status: 422, retryable: false },
  position_insuffisante: { status: 422, retryable: false },
  limite_depassee: { status: 422, retryable: false },
  prix_invalide: { status: 422, retryable: false },
  quantite_invalide: { status: 422, retryable: false },
  donnees_perimees: { status: 503, retryable: true },
  trading_suspendu: { status: 423, retryable: false },
  idempotence_conflict: { status: 409, retryable: false },
  ordre_introuvable: { status: 404, retryable: false },
  marche_introuvable: { status: 404, retryable: false },
  etat_incompatible: { status: 409, retryable: false },
  restriction_geographique: { status: 451, retryable: false },
  upstream_indisponible: { status: 502, retryable: true },
  /** Lecture refusée par le SDK pour ce type de compte ou ce paramètre (aucun appel effectué). */
  operation_non_supportee: { status: 422, retryable: false },
  /** Données nécessaires au contrôle du risque incomplètes (ex. ordres ouverts du compte non vérifiables en totalité). */
  vue_ordres_incomplete: { status: 409, retryable: false },
  soumission_indeterminee: { status: 202, retryable: false },
  rate_limited: { status: 429, retryable: true },
  erreur_interne: { status: 500, retryable: false }
} as const;

export type ErrorCode = keyof typeof ERROR_CODES;

export class DTraderError extends Error {
  readonly code: ErrorCode;
  readonly status: number;
  readonly retryable: boolean;
  readonly details: Record<string, unknown> | undefined;

  constructor(code: ErrorCode, message: string, opts?: { retryable?: boolean; details?: Record<string, unknown>; cause?: unknown }) {
    super(message, opts?.cause !== undefined ? { cause: opts.cause } : undefined);
    this.name = "DTraderError";
    this.code = code;
    this.status = ERROR_CODES[code].status;
    this.retryable = opts?.retryable ?? ERROR_CODES[code].retryable;
    this.details = opts?.details;
  }
}

export type ErrorBody = {
  error: {
    code: ErrorCode;
    message: string;
    retryable: boolean;
    request_id: string;
    details?: Record<string, unknown>;
  };
};

export function errorBody(err: DTraderError, requestId: string): ErrorBody {
  return {
    error: {
      code: err.code,
      message: err.message,
      retryable: err.retryable,
      request_id: requestId,
      ...(err.details ? { details: err.details } : {})
    }
  };
}
