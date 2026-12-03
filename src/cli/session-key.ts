import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { readSecretFile } from "../config/config.js";

/**
 * Session key Polymarket (signer de trading sans pouvoir de retrait).
 *   session-key generate : génère une clé ; la clé privée part sur la SORTIE STANDARD, qui doit être redirigée
 *                          (refus si c'est un terminal) ; seule l'ADRESSE publique est affichée (sortie d'erreur).
 *   session-key address  : affiche l'adresse publique de la clé configurée (POLYMARKET_SIGNER_KEY_FILE).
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
  } else {
    throw new Error("commande : generate | address");
  }
} catch (err) {
  console.error(err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
}
