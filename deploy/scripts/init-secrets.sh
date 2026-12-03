#!/usr/bin/env bash
# Crée les fichiers secrets de DTrader (idempotent : n'écrase jamais un fichier existant non vide).
#  - génère : mot de passe PostgreSQL, URL de base, secret du webhook Telegram, secret HMAC des callbacks ;
#  - crée VIDES (à remplir avec set-secret.sh) : token du bot Telegram, clé du signer Polymarket.
# Aucun secret n'est affiché. Fichiers : chmod 600, propriétaire 10001 (utilisateur des conteneurs).
set -euo pipefail
cd "$(dirname "$0")/.."
umask 077
mkdir -p secrets
chmod 700 secrets

gen() {
  local f="secrets/$1"
  if [ -s "$f" ]; then echo "conservé : $f"; return; fi
  openssl rand -hex 32 | tr -d '\n' > "$f"
  echo "généré  : $f"
}

gen db_password
if [ ! -s secrets/database_url ]; then
  printf 'postgres://dtrader:%s@postgres:5432/dtrader' "$(cat secrets/db_password)" > secrets/database_url
  echo "généré  : secrets/database_url"
else
  echo "conservé : secrets/database_url"
fi
gen telegram_webhook_secret
gen callback_secret
for f in telegram_bot_token polymarket_signer_key; do
  if [ ! -e "secrets/$f" ]; then : > "secrets/$f"; echo "créé vide : secrets/$f (à remplir avec deploy/scripts/set-secret.sh $f)"; fi
done

chmod 600 secrets/*
if [ "$(id -u)" = "0" ]; then
  chown 10001:10001 secrets/*
  # Le dossier appartient au propriétaire de deploy/ (utilisateur de service) : il peut vérifier la présence
  # des fichiers sans pouvoir les lire (fichiers 600 appartenant à l'utilisateur des conteneurs).
  chown "$(stat -c %u:%g .)" secrets
else
  echo "ATTENTION : exécuter « sudo chown 10001:10001 deploy/secrets/* » (lecture par les conteneurs non-root)."
fi
echo "OK. Aucun secret n'a été affiché."
