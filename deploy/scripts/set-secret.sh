#!/usr/bin/env bash
# Enregistre un secret saisi au clavier (sans écho, hors historique du shell) dans deploy/secrets/<nom>.
# Usage : sudo deploy/scripts/set-secret.sh telegram_bot_token|polymarket_signer_key|callback_secret|telegram_webhook_secret
# Ne jamais passer un secret en argument de commande, dans une URL ou dans un chat.
set -euo pipefail
cd "$(dirname "$0")/.."
name="${1:-}"
case "$name" in
  telegram_bot_token|polymarket_signer_key|callback_secret|telegram_webhook_secret) ;;
  *) echo "Usage : $0 telegram_bot_token|polymarket_signer_key|callback_secret|telegram_webhook_secret" >&2; exit 2 ;;
esac
umask 077
if [ ! -d secrets ]; then
  mkdir -p secrets
  if [ "$(id -u)" = "0" ]; then chown "$(stat -c %u:%g .)" secrets; fi
fi
IFS= read -r -s -p "Valeur de $name (saisie masquée) : " value
echo
if [ -z "$value" ]; then echo "Valeur vide : rien n'est modifié." >&2; exit 1; fi
case "$name" in
  telegram_bot_token)
    [[ "$value" =~ ^[0-9]{6,12}:[A-Za-z0-9_-]{30,64}$ ]] || { echo "Format de token de bot inattendu : refusé." >&2; exit 1; } ;;
  polymarket_signer_key)
    [[ "$value" =~ ^0x[0-9a-fA-F]{64}$ ]] || { echo "Format attendu : 0x suivi de 64 caractères hexadécimaux." >&2; exit 1; } ;;
  callback_secret|telegram_webhook_secret)
    [[ "$value" =~ ^[A-Za-z0-9_-]{32,256}$ ]] || { echo "32 à 256 caractères [A-Za-z0-9_-] requis." >&2; exit 1; } ;;
esac
tmp="secrets/.$name.tmp"
printf '%s' "$value" > "$tmp"
unset value
chmod 600 "$tmp"
if [ "$(id -u)" = "0" ]; then chown 10001:10001 "$tmp"; fi
mv -f "$tmp" "secrets/$name"
echo "Enregistré : deploy/secrets/$name (600). Redémarrer les services concernés : docker compose up -d --force-recreate api worker"
