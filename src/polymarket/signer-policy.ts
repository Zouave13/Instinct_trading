import { production } from "@polymarket/client";

/**
 * Politique de signature de DTrader : la clé configurée (clé propriétaire d'un Proxy Wallet ou session key) ne signe
 * QUE ce dont DTrader a besoin, quel que soit le code appelant (DTrader, SDK, dépendance) :
 *  - « ClobAuth » (domaine ClobAuthDomain, Polygon) pour l'authentification CLOB, au nom de l'adresse du signer ;
 *  - « Order » sur un contrat d'échange officiel, avec maker = wallet configuré et signer = adresse de la clé ;
 *  - « TypedDataSign » (ordre enveloppé ERC-1271) uniquement pour une session key de Deposit Wallet, même contrôle.
 * Tout le reste est refusé : signMessage (le SDK l'utilise pour les transactions sans gas d'un Proxy Wallet, donc les
 * transferts et retraits), Batch (Deposit Wallet), SafeTx, Withdraw, CreateProxy, Op, et tout type inconnu.
 */
export const POLYGON_CHAIN_ID = 137;
// Contrats d'échange de l'environnement de production du SDK épinglé (le type public n'expose pas `contracts`).
const contracts = ((production as unknown as { contracts?: Record<string, unknown> }).contracts ?? {}) as Record<string, unknown>;
export const ORDER_EXCHANGES: ReadonlySet<string> = new Set(
  [contracts.standardExchange, contracts.negRiskExchange, contracts.exchangeV3]
    .filter((a): a is string => typeof a === "string" && /^0x[0-9a-fA-F]{40}$/.test(a))
    .map((a) => a.toLowerCase())
); // vide si le SDK change de forme : tout ordre est alors refusé (fail-closed)

export class SignaturePolicyError extends Error {
  constructor(message: string) {
    super(`Signature refusée par DTrader : ${message}`);
    this.name = "SignaturePolicyError";
  }
}

type Payload = { domain?: Record<string, unknown>; message?: Record<string, unknown>; primaryType?: unknown };
const lower = (v: unknown) => (typeof v === "string" ? v.toLowerCase() : "");

export function assertAllowedTypedData(payload: Payload, ctx: { wallet: string; signer: string; signerKind: "session_key" | "owner_eoa" }): void {
  const domain = payload.domain ?? {};
  const message = payload.message ?? {};
  const chainId = Number(domain.chainId);
  if (chainId !== POLYGON_CHAIN_ID) throw new SignaturePolicyError(`chainId ${String(domain.chainId)} (Polygon 137 attendu)`);
  const wallet = ctx.wallet.toLowerCase();
  const signer = ctx.signer.toLowerCase();
  switch (payload.primaryType) {
    case "ClobAuth":
      if (domain.name !== "ClobAuthDomain") throw new SignaturePolicyError("domaine d'authentification inattendu");
      if (lower(message.address) !== signer) throw new SignaturePolicyError("authentification pour une autre adresse");
      return;
    case "Order":
      if (!ORDER_EXCHANGES.has(lower(domain.verifyingContract))) throw new SignaturePolicyError("ordre pour un contrat qui n'est pas un échange officiel");
      if (lower(message.maker) !== wallet) throw new SignaturePolicyError("ordre dont le maker n'est pas le wallet configuré");
      if (lower(message.signer) !== signer) throw new SignaturePolicyError("ordre dont le signer n'est pas la clé configurée");
      return;
    case "TypedDataSign": {
      if (ctx.signerKind !== "session_key") throw new SignaturePolicyError("ordre ERC-1271 réservé à une session key de Deposit Wallet");
      if (!ORDER_EXCHANGES.has(lower(domain.verifyingContract))) throw new SignaturePolicyError("ordre pour un contrat qui n'est pas un échange officiel");
      const contents = (message.contents ?? {}) as Record<string, unknown>;
      if (lower(contents.maker) !== wallet || lower(message.verifyingContract) !== wallet) throw new SignaturePolicyError("ordre ERC-1271 pour un autre wallet");
      return;
    }
    default:
      throw new SignaturePolicyError(`type « ${String(payload.primaryType)} » non autorisé (DTrader ne signe que l'authentification CLOB et des ordres)`);
  }
}
