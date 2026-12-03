#!/usr/bin/env bash
# Test de la pile Compose RÉELLE, réservé à la CI (copie jetable du dépôt) : configuration de production avec
# Telegram ACTIVÉ (chemins des secrets applicatifs dans .env), migration dans le conteneur « migrate » qui ne
# monte que database_url, démarrage api/worker, santé, 401 sans jeton, puis seconde migration (mise à jour).
# Garde-fous : refuse de s'exécuter hors CI, si deploy/.env existe ou si un volume dtrader_pgdata existe déjà
# (il détruit sa propre pile à la fin).
# Usage (CI) : sudo CI=true DTRADER_IMAGE_TAG=<tag> deploy/scripts/ci-compose-test.sh
set -euo pipefail
cd "$(dirname "$0")/.."
[ "${CI:-}" = "true" ] || { echo "Réservé à la CI (CI=true)." >&2; exit 1; }
[ -n "${DTRADER_IMAGE_TAG:-}" ] || { echo "DTRADER_IMAGE_TAG requis" >&2; exit 2; }
[ ! -e .env ] || { echo "deploy/.env existe : refus (installation réelle ?)" >&2; exit 1; }
if docker volume inspect dtrader_pgdata >/dev/null 2>&1; then echo "Volume dtrader_pgdata existant : refus" >&2; exit 1; fi
[ "$(id -u)" = "0" ] || { echo "À lancer avec sudo (propriétaire 10001 des secrets)" >&2; exit 1; }

cleanup() { docker compose down -v --remove-orphans >/dev/null 2>&1 || true; rm -rf secrets .env; }
trap cleanup EXIT
umask 077
mkdir -p secrets
openssl rand -hex 32 | tr -d '\n' > secrets/db_password
printf 'postgres://dtrader:%s@postgres:5432/dtrader' "$(cat secrets/db_password)" > secrets/database_url
openssl rand -hex 32 | tr -d '\n' > secrets/telegram_webhook_secret
openssl rand -hex 32 | tr -d '\n' > secrets/callback_secret
printf '123456789:%s' "$(openssl rand -hex 20)" > secrets/telegram_bot_token
: > secrets/polymarket_signer_key
chmod 600 secrets/*
chown 10001:10001 secrets/*

# .env d'un serveur où Telegram a été activé (situation de la mise à jour du 2026-12-03), avec en plus les
# chemins du signer (fichier de clé VIDE : le live doit rester désactivé sans empêcher le démarrage) et des callbacks.
{
  echo "DTRADER_DOMAIN=ci.example.test"
  echo "PUBLIC_BASE_URL=https://ci.example.test"
  echo "COMPOSE_PROFILES="
  echo "DTRADER_LOCAL_PORT=18080"
  echo "TRUST_PROXY=true"
  echo "LOG_LEVEL=info"
  echo "REPORT_TIMEZONE=Europe/Oslo"
  echo "TELEGRAM_MODE=webhook"
  echo "TELEGRAM_ALLOWED_USER_IDS=1"
  echo "TELEGRAM_ALLOWED_CHAT_IDS=1"
  echo "TELEGRAM_ALERT_CHAT_ID=1"
  echo "TELEGRAM_BOT_TOKEN_FILE=/run/secrets/telegram_bot_token"
  echo "TELEGRAM_WEBHOOK_SECRET_FILE=/run/secrets/telegram_webhook_secret"
  # Chemins des secrets du signer et des callbacks déclarés eux aussi (même classe de bug que la migration).
  echo "POLYMARKET_WALLET_ADDRESS=0x5325bfa20b2faa4907093090b65d340c6ef11aa9"
  echo "POLYMARKET_SIGNER_KIND=owner_eoa"
  echo "POLYMARKET_SIGNER_KEY_FILE=/run/secrets/polymarket_signer_key"
  echo "CALLBACK_URL=https://callback.example.test/hook"
  echo "CALLBACK_SECRET_FILE=/run/secrets/callback_secret"
  echo "DTRADER_LIVE_ALLOWED=false"
  echo "DTRADER_IMAGE_TAG=$DTRADER_IMAGE_TAG"
} > .env

step() { printf '== %s\n' "$*"; }
step "PostgreSQL"
docker compose up -d --wait postgres >/dev/null
step "Migration initiale (conteneur migrate : database_url seul monté)"
docker compose --profile tools run --rm migrate
step "Démarrage api + worker"
docker compose up -d --wait api worker >/dev/null
curl -fsS http://127.0.0.1:18080/health/ready | grep -q '"ok"'
code="$(curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:18080/v1/ping)"
[ "$code" = "401" ] || { echo "GET /v1/ping sans jeton : $code (401 attendu)" >&2; exit 1; }
step "Mise à jour : seconde migration avec Telegram activé"
docker compose --profile tools run --rm migrate
step "Outils dans le conteneur api"
docker compose exec -T api node dist/cli/principal.js list >/dev/null
docker compose exec -T api node dist/cli/config-check.js >/dev/null
docker compose ps --format '{{.Service}} {{.Status}}'
echo "Pile Compose OK"
