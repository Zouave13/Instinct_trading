// Export nommé présent à la fois dans decimal.mjs (exécution ESM) et dans decimal.d.ts.
import { Decimal as DecimalJs } from "decimal.js";

/** Instance Decimal isolée (précision élevée, arrondi explicite uniquement là où il est voulu). */
export const D = DecimalJs.clone({ precision: 50, rounding: DecimalJs.ROUND_HALF_EVEN, toExpNeg: -30, toExpPos: 40 });
export type Dec = InstanceType<typeof D>;

const DECIMAL_RE = /^(?:0|[1-9]\d{0,19})(?:\.\d{1,18})?$/;

/** Vrai si la chaîne est un décimal positif ou nul sans exposant, sans signe, sans espaces. */
export function isDecimalString(s: unknown): s is string {
  return typeof s === "string" && DECIMAL_RE.test(s);
}

export function dec(s: string | number | Dec): Dec {
  return new D(s);
}

/** Forme canonique : pas de zéros superflus ("0.50" -> "0.5", "10.0" -> "10"). */
export function canonical(s: string | Dec): string {
  const d = typeof s === "string" ? new D(s) : s;
  return d.toFixed();
}

/** Vrai si value est un multiple exact de step (aucun arrondi silencieux). */
export function isMultipleOf(value: Dec, step: Dec): boolean {
  if (step.lte(0)) return false;
  return value.mod(step).eq(0);
}

/** Nombre de décimales d'une valeur. */
export function decimalPlaces(value: Dec): number {
  return value.decimalPlaces();
}

export function minDec(a: Dec, b: Dec): Dec {
  return a.lt(b) ? a : b;
}

export function maxDec(a: Dec, b: Dec): Dec {
  return a.gt(b) ? a : b;
}

/** Convertit un montant en unités de base (ex. pUSD 6 décimales) en chaîne décimale. */
export function fromBaseUnits(base: string, decimals: number): string {
  if (!/^\d+$/.test(base)) throw new Error("Montant en unités de base invalide");
  return new D(base).div(new D(10).pow(decimals)).toFixed();
}

/**
 * Frais taker documentés par Polymarket : fee = C × rate × (p × (1 − p))^exponent.
 * Retourne les frais par part. Les makers ne paient pas de frais (documentation « Fees »).
 */
export function takerFeePerShare(price: Dec, rate: Dec, exponent: number): Dec {
  const base = price.mul(new D(1).minus(price));
  return rate.mul(base.pow(exponent));
}
