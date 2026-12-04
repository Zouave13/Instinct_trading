#!/usr/bin/env bash
# Vérification HORS LIGNE de la clé enregistrée dans deploy/secrets/polymarket_signer_key, AVANT toute activation :
# un conteneur jetable (les services en marche ne sont pas touchés, aucun appel réseau) calcule l'adresse publique
# de la clé et sa relation avec POLYMARKET_WALLET_ADDRESS (dérivation officielle Proxy / Safe du SDK).
# La clé n'est jamais affichée.
# Usage : sudo deploy/scripts/signer-check.sh           vérifier
#         sudo deploy/scripts/signer-check.sh --erase   effacer la clé enregistrée (fichier vidé)
set -euo pipefail
cd "$(dirname "$0")/.."
[ "$(id -u)" = "0" ] || { echo "À lancer avec sudo." >&2; exit 1; }
key=secrets/polymarket_signer_key
if [ "${1:-}" = "--erase" ]; then
  if [ -f "$key" ]; then
    size="$(stat -c %s "$key")"
    head -c "$size" /dev/zero > "$key" 2>/dev/null || true
    : > "$key"
  fi
  echo "Clé effacée ($key vidé). Les services ne l'utilisent pas tant que POLYMARKET_SIGNER_KEY_FILE n'est pas activé."
  exit 0
fi
[ -s "$key" ] || { echo "Aucune clé enregistrée : sudo $(pwd)/scripts/set-secret.sh polymarket_signer_key" >&2; exit 1; }
wallet="$(grep -E '^POLYMARKET_WALLET_ADDRESS=' .env | tail -n 1 | cut -d= -f2)"
[[ "$wallet" =~ ^0x[0-9a-fA-F]{40}$ ]] || { echo "POLYMARKET_WALLET_ADDRESS absente de deploy/.env" >&2; exit 1; }

out="$(docker compose run --rm --no-deps -T -e POLYMARKET_SIGNER_KEY_FILE=/run/secrets/polymarket_signer_key \
  -e POLYMARKET_WALLET_ADDRESS="$wallet" api node dist/cli/session-key.js relation 2>&1)" || { echo "Vérification impossible : $out" >&2; exit 1; }
signer="$(printf '%s' "$out" | sed -nE 's/.*"signer":"(0x[0-9a-fA-F]{40})".*/\1/p')"
relation="$(printf '%s' "$out" | sed -nE 's/.*"relation":"([A-Z_]+)".*/\1/p')"
echo "Wallet configuré : $wallet"
echo "Adresse de la clé : ${signer:-?} (adresse publique ; la clé n'est jamais affichée)"
case "$relation" in
  OWNER_POLY_PROXY)
    echo "RÉSULTAT : clé du PROPRIÉTAIRE de ce Proxy Wallet (signatures de type 1, POLY_PROXY)."
    echo "Compatible avec POLYMARKET_SIGNER_KIND=owner_eoa. Pouvoirs réels de cette clé : TOUT le compte (voir docs/compte-polymarket.md §5)." ;;
  OWNER_GNOSIS_SAFE)
    echo "RÉSULTAT : clé du propriétaire d'un Safe (type 2). Compatible avec POLYMARKET_SIGNER_KIND=owner_eoa ; pouvoirs : tout le compte." ;;
  EOA)
    echo "RÉSULTAT : la clé EST le wallet (EOA, type 0). Compatible avec POLYMARKET_SIGNER_KIND=owner_eoa ; pouvoirs : tout le compte." ;;
  AUTRE_SESSION_KEY_OU_DEPOSIT_WALLET)
    echo "RÉSULTAT : cette clé ne contrôle PAS $wallet (ni EOA, ni propriétaire du Proxy ou du Safe)."
    echo "Ne pas l'activer. Effacer : sudo $(pwd)/scripts/signer-check.sh --erase"
    exit 3 ;;
  *) echo "Réponse inattendue : $out" >&2; exit 1 ;;
esac
echo "Rien n'est activé par cette vérification (services inchangés, aucun ordre possible)."
