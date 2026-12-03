#!/usr/bin/env bash
# Modifie des valeurs NON secrètes de deploy/.env (créé depuis .env.example s'il manque), avec contrôle des noms
# et des formats. Les secrets ne passent JAMAIS par ici : set-secret.sh / init-secrets.sh.
# Usage : sudo deploy/scripts/set-env.sh CLE=VALEUR [CLE=VALEUR ...] [--apply]
#   --apply : valide la configuration complète (config-check) puis recrée api et worker.
set -euo pipefail
cd "$(dirname "$0")/.."
[ "$(id -u)" = "0" ] || { echo "À lancer avec sudo." >&2; exit 1; }

# Variables réellement lues par DTrader (src/config/config.ts) ou par Compose (docker-compose.yml).
ALLOWED="DTRADER_DOMAIN PUBLIC_BASE_URL COMPOSE_PROFILES DTRADER_LOCAL_PORT TRUST_PROXY LOG_LEVEL
API_RATE_LIMIT_PER_MINUTE API_BODY_LIMIT_BYTES DISCOVERY_TTL_SECONDS REPORT_TIMEZONE
TELEGRAM_MODE TELEGRAM_ALLOWED_USER_IDS TELEGRAM_ALLOWED_CHAT_IDS TELEGRAM_ALERT_CHAT_ID TELEGRAM_BOT_TOKEN_FILE TELEGRAM_WEBHOOK_SECRET_FILE
CALLBACK_URL CALLBACK_SECRET_FILE
POLYMARKET_WALLET_ADDRESS POLYMARKET_SIGNER_KIND POLYMARKET_SIGNER_KEY_FILE POLYMARKET_SESSION_KEY_EXPIRES_AT POLYMARKET_BUILDER_CODE
DTRADER_LIVE_ALLOWED ELIGIBILITY_DECLARED_COUNTRY ELIGIBILITY_ATTESTED
WORKER_RECONCILE_INTERVAL_SECONDS WORKER_PRICE_SAMPLE_INTERVAL_SECONDS UNKNOWN_ORDER_ALERT_AFTER_SECONDS"

apply=0
pairs=()
for a in "$@"; do
  if [ "$a" = "--apply" ]; then apply=1; else pairs+=("$a"); fi
done
[ ${#pairs[@]} -gt 0 ] || [ "$apply" = "1" ] || { echo "Usage : $0 CLE=VALEUR [...] [--apply]" >&2; exit 2; }

check() {
  local k="$1" v="$2"
  case " $(echo "$ALLOWED" | tr '\n' ' ') " in *" $k "*) ;; *) echo "Variable inconnue ou non modifiable ici : $k" >&2; return 1 ;; esac
  [[ "$v" =~ ^[A-Za-z0-9_.,:/@+-]*$ ]] || { echo "$k : caractères non autorisés (pas d'espace ni de guillemet)" >&2; return 1; }
  case "$k" in
    TELEGRAM_BOT_TOKEN_FILE) [[ -z "$v" || "$v" = /run/secrets/telegram_bot_token ]] ;;
    TELEGRAM_WEBHOOK_SECRET_FILE) [[ -z "$v" || "$v" = /run/secrets/telegram_webhook_secret ]] ;;
    CALLBACK_SECRET_FILE) [[ -z "$v" || "$v" = /run/secrets/callback_secret ]] ;;
    POLYMARKET_SIGNER_KEY_FILE) [[ -z "$v" || "$v" = /run/secrets/polymarket_signer_key ]] ;;
    TELEGRAM_MODE) [[ "$v" = webhook || "$v" = disabled ]] ;;
    TELEGRAM_ALLOWED_USER_IDS|TELEGRAM_ALLOWED_CHAT_IDS) [[ "$v" =~ ^(-?[0-9]{1,20})(,-?[0-9]{1,20})*$ ]] ;;
    TELEGRAM_ALERT_CHAT_ID) [[ -z "$v" || "$v" =~ ^-?[0-9]{1,20}$ ]] ;;
    POLYMARKET_WALLET_ADDRESS) [[ -z "$v" || "$v" =~ ^0x[0-9a-fA-F]{40}$ ]] ;;
    POLYMARKET_SIGNER_KIND) [[ "$v" = session_key || "$v" = owner_eoa ]] ;;
    DTRADER_LIVE_ALLOWED|ELIGIBILITY_ATTESTED|TRUST_PROXY) [[ "$v" = true || "$v" = false ]] ;;
    ELIGIBILITY_DECLARED_COUNTRY) [[ -z "$v" || "$v" =~ ^[A-Z]{2}(-[A-Z0-9]{1,3})?$ ]] ;;
    DTRADER_DOMAIN) [[ "$v" =~ ^[a-z0-9.-]+\.[a-z]{2,}$|^localhost$ ]] ;;
    PUBLIC_BASE_URL|CALLBACK_URL) [[ -z "$v" || "$v" =~ ^https://[a-z0-9.-]+(/[A-Za-z0-9._/-]*)?$ ]] ;;
    *) true ;;
  esac || { echo "$k : valeur invalide" >&2; return 1; }
}

for p in "${pairs[@]}"; do
  [[ "$p" == *=* ]] || { echo "Format attendu CLE=VALEUR : $p" >&2; exit 2; }
  check "${p%%=*}" "${p#*=}" || exit 1
done

umask 077
if [ ! -f .env ]; then cp .env.example .env; echo "deploy/.env créé depuis .env.example"; fi
for p in "${pairs[@]}"; do
  k="${p%%=*}"; v="${p#*=}"
  tmp="$(mktemp .env.XXXXXX)"
  # Remplace la ligne active ou commentée « CLE= » (première occurrence), sinon ajoute en fin de fichier.
  awk -v k="$k" -v v="$v" 'BEGIN{done=0} { if (!done && ($0 ~ "^"k"=" || $0 ~ "^# *"k"=")) { print k"="v; done=1 } else print } END{ if (!done) print k"="v }' .env > "$tmp"
  mv "$tmp" .env
  echo "$k=$v"
done
chmod 600 .env
owner="$(stat -c %u:%g .)"
chown "$owner" .env

if [ "$apply" = "1" ]; then
  sudo -u "#${owner%%:*}" -H docker compose run --rm --no-deps -T api node dist/cli/config-check.js
  sudo -u "#${owner%%:*}" -H docker compose up -d --force-recreate api worker
fi
