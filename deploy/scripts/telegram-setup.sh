#!/usr/bin/env bash
# Configuration du bot Telegram réel, sans jamais afficher le token (lu dans deploy/secrets/telegram_bot_token).
#  1. sans argument : affiche from.id / chat.id / type des derniers messages reçus par le bot (avant webhook) ;
#  2. --user-id N --chat-id M : vérifie qu'un message PRIVÉ de N existe dans M, écrit la configuration non
#     secrète (set-env.sh), recrée api/worker, enregistre le webhook avec son secret et le menu des commandes.
# Prérequis : token saisi avec « sudo deploy/scripts/set-secret.sh telegram_bot_token », puis /start envoyé au bot.
# Usage : sudo deploy/scripts/telegram-setup.sh [--user-id N --chat-id M]
set -euo pipefail
cd "$(dirname "$0")/.."
[ "$(id -u)" = "0" ] || { echo "À lancer avec sudo." >&2; exit 1; }
user_id=""; chat_id=""
while [ $# -gt 0 ]; do
  case "$1" in
    --user-id) user_id="${2:?}"; shift 2 ;;
    --chat-id) chat_id="${2:?}"; shift 2 ;;
    *) echo "Option inconnue : $1" >&2; exit 2 ;;
  esac
done
[ -s secrets/telegram_bot_token ] || { echo "Token absent : sudo deploy/scripts/set-secret.sh telegram_bot_token" >&2; exit 1; }
owner_uid="$(stat -c %u .)"
as_svc() { sudo -u "#$owner_uid" -H "$@"; }

ids_json="$(as_svc docker compose run --rm --no-deps -T -e TELEGRAM_BOT_TOKEN_FILE=/run/secrets/telegram_bot_token api node dist/cli/telegram.js ids 2>/dev/null || true)"
if [ -z "$user_id" ]; then
  if [ -n "$ids_json" ]; then echo "$ids_json"; else as_svc docker compose exec -T api node dist/cli/telegram.js info; fi
  exit 0
fi
[[ "$user_id" =~ ^[0-9]{1,20}$ && "$chat_id" =~ ^-?[0-9]{1,20}$ ]] || { echo "IDs numériques attendus" >&2; exit 2; }

if [ -n "$ids_json" ]; then
  match="$(echo "$ids_json" | jq --arg u "$user_id" --arg c "$chat_id" '[.messages[] | select(.user_id == $u and .chat_id == $c and .chat_type == "private" and .is_bot == false)] | length')"
  [ "${match:-0}" -gt 0 ] || { echo "Aucun message privé de l'utilisateur $user_id dans le chat $chat_id : envoyer /start au bot puis relancer." >&2; exit 1; }
  echo "Identifiants confirmés par un message réel : user_id=$user_id chat_id=$chat_id (chat privé)"
else
  echo "Lecture des messages impossible (webhook déjà actif ?) : configuration avec les IDs fournis."
fi

scripts/set-env.sh TELEGRAM_MODE=webhook TELEGRAM_ALLOWED_USER_IDS="$user_id" TELEGRAM_ALLOWED_CHAT_IDS="$chat_id" \
  TELEGRAM_ALERT_CHAT_ID="$chat_id" TELEGRAM_BOT_TOKEN_FILE=/run/secrets/telegram_bot_token \
  TELEGRAM_WEBHOOK_SECRET_FILE=/run/secrets/telegram_webhook_secret >/dev/null
as_svc docker compose run --rm --no-deps -T api node dist/cli/config-check.js >/dev/null
# Ordre sans faux incident : 1) l'API sert la route du webhook, 2) le webhook est enregistré chez Telegram,
# 3) le worker (qui contrôle le webhook) redémarre seulement ensuite.
as_svc docker compose up -d --force-recreate api >/dev/null
for _ in $(seq 1 30); do
  [ "$(docker inspect -f '{{.State.Health.Status}}' dtrader-api-1 2>/dev/null)" = "healthy" ] && break
  sleep 2
done
as_svc docker compose exec -T api node dist/cli/telegram.js set-webhook
as_svc docker compose up -d --force-recreate worker >/dev/null
echo "Bot actif. Envoyer /status au bot : la réponse doit arriver en quelques secondes."
