import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { readSecretFile } from "../config/config.js";
import { signerWalletRelation } from "../polymarket/wallet-derivation.js";

/**
 * Session key Polymarket (signer de trading sans pouvoir de retrait).
 *   session-key generate : génère une clé ; la clé privée part sur la SORTIE STANDARD, qui doit être redirigée
 *                          (refus si c'est un terminal) ; seule l'ADRESSE publique est affichée (sortie d'erreur).
 *   session-key address  : affiche l'adresse publique de la clé configurée (POLYMARKET_SIGNER_KEY_FILE).
 *   session-key relation [adresse_signer] : relation HORS LIGNE entre le signer (adresse donnée, ou clé
 *                          configurée) et POLYMARKET_WALLET_ADDRESS : EOA, propriétaire du Proxy, propriétaire du
 *                          Safe, ou autre (que le SDK traiterait comme une session key). Aucun appel réseau.
 * La clé privée n'est jamais affichée. L'autorisation (authorizeSessionKey) est faite par le PROPRIÉTAIRE du
 * Deposit Wallet, hors de ce serveur, avec l'adresse publique uniquement (docs/compte-polymarket.md).
 */
const cmd = process.argv[2];
try {
  if (cmd === "generate") {
    if (process.stdout.isTTY) throw new Error("Refus : la sortie standard est un terminal. Rediriger vers le fichier secret (voir docs/compte-polymarket.md).");
    const key = generatePrivateKey();
    const address = privateKeyToAccount(key).address;
    process.stdout.write(key);
    process.stderr.write(`${JSON.stringify({ session_key_address: address, note: "clé privée écrite sur la sortie redirigée, jamais affichée" })}\n`);
  } else if (cmd === "address") {
    const file = process.env.POLYMARKET_SIGNER_KEY_FILE;
    if (!file) throw new Error("POLYMARKET_SIGNER_KEY_FILE non configuré");
    const raw = readSecretFile(file, "POLYMARKET_SIGNER_KEY_FILE");
    if (!/^0x[0-9a-fA-F]{64}$/.test(raw)) throw new Error("Format de clé inattendu dans le fichier (0x + 64 hex)");
    console.log(JSON.stringify({ session_key_address: privateKeyToAccount(raw as `0x${string}`).address }));
  } else if (cmd === "relation") {
    const wallet = process.env.POLYMARKET_WALLET_ADDRESS;
    if (!wallet || !/^0x[0-9a-fA-F]{40}$/.test(wallet)) throw new Error("POLYMARKET_WALLET_ADDRESS non configurée");
    let signer = process.argv[3];
    if (!signer) {
      const file = process.env.POLYMARKET_SIGNER_KEY_FILE;
      if (!file) throw new Error("Donner une adresse de signer ou configurer POLYMARKET_SIGNER_KEY_FILE");
      const raw = readSecretFile(file, "POLYMARKET_SIGNER_KEY_FILE");
      if (!/^0x[0-9a-fA-F]{64}$/.test(raw)) throw new Error("Format de clé inattendu dans le fichier (0x + 64 hex)");
      signer = privateKeyToAccount(raw as `0x${string}`).address;
    }
    if (!/^0x[0-9a-fA-F]{40}$/.test(signer)) throw new Error("Adresse de signer invalide");
    const relation = signerWalletRelation(signer, wallet);
    const kind = relation === "AUTRE_SESSION_KEY_OU_DEPOSIT_WALLET" ? "session_key (si autorisée sur un Deposit Wallet)" : "owner_eoa";
    console.log(JSON.stringify({ signer, wallet, relation, signer_kind_attendu: kind }));
  } else {
    throw new Error("commande : generate | address | relation");
  }
} catch (err) {
  console.error(err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
}
