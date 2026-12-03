import { production } from "@polymarket/client";
import { encodeAbiParameters, encodePacked, getContractAddress, keccak256 } from "viem";

/**
 * Relation entre un signer et un wallet Polymarket, calculée HORS LIGNE comme le fait le SDK installé
 * (@polymarket/client 0.21.0) : adresses CREATE2 dérivées de l'adresse du propriétaire via les fabriques
 * officielles (production.walletDerivation). Aucun appel réseau, aucune clé : uniquement des adresses publiques.
 *
 * Le SDK classe tout wallet qui n'est NI le signer, NI un wallet dérivé du signer, comme « session key sur un
 * Deposit Wallet » : une mauvaise clé configurée pour un Proxy serait donc prise pour une session key. Cette
 * vérification permet de le détecter AVANT toute activation (et SdkTrading refuse un type différent du déclaré).
 */
type Derivation = {
  proxyFactory: `0x${string}`;
  proxyImplementation: `0x${string}`;
  safeFactory: `0x${string}`;
  safeInitCodeHash: `0x${string}`;
};

export const WALLET_DERIVATION = (production as unknown as { walletDerivation: Derivation }).walletDerivation;

// Code d'initialisation du proxy Polymarket (gabarit du SDK 0.21.0 : fabrique puis implémentation insérées).
const PROXY_INIT_TEMPLATE =
  "3d3d606380380380913d393d73%s5af4602a57600080fd5b602d8060366000396000f3363d3d373d3d3d363d73%s5af43d82803e903d91602b57fd5bf352e831dd00000000000000000000000000000000000000000000000000000000000000200000000000000000000000000000000000000000000000000000000000000000";

export function deriveProxyWallet(owner: `0x${string}`, d: Derivation = WALLET_DERIVATION): `0x${string}` {
  const init = PROXY_INIT_TEMPLATE.replace("%s", d.proxyFactory.slice(2).toLowerCase()).replace("%s", d.proxyImplementation.slice(2).toLowerCase());
  return getContractAddress({
    opcode: "CREATE2",
    from: d.proxyFactory,
    salt: keccak256(encodePacked(["address"], [owner])),
    bytecodeHash: keccak256(`0x${init}`)
  });
}

export function deriveSafeWallet(owner: `0x${string}`, d: Derivation = WALLET_DERIVATION): `0x${string}` {
  return getContractAddress({
    opcode: "CREATE2",
    from: d.safeFactory,
    salt: keccak256(encodeAbiParameters([{ type: "address" }], [owner])),
    bytecodeHash: d.safeInitCodeHash
  });
}

export type SignerWalletRelation = "EOA" | "OWNER_POLY_PROXY" | "OWNER_GNOSIS_SAFE" | "AUTRE_SESSION_KEY_OU_DEPOSIT_WALLET";

/** Relation constatée hors ligne (le cas Deposit Wallet propriétaire n'est pas dérivé ici). */
export function signerWalletRelation(signer: string, wallet: string): SignerWalletRelation {
  const s = signer.toLowerCase() as `0x${string}`;
  const w = wallet.toLowerCase();
  if (s === w) return "EOA";
  if (deriveProxyWallet(s).toLowerCase() === w) return "OWNER_POLY_PROXY";
  if (deriveSafeWallet(s).toLowerCase() === w) return "OWNER_GNOSIS_SAFE";
  return "AUTRE_SESSION_KEY_OU_DEPOSIT_WALLET";
}
