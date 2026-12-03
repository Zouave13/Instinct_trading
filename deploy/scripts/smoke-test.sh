#!/usr/bin/env bash
# Test de fumée local après déploiement (sans jeton, sans ordre). Critères OBLIGATOIRES, chacun bloquant :
#  1. API prête (/health/ready : base joignable) ;
#  2. GET /v1/ping sans jeton -> 401 avec un corps JSON d'erreur auth_invalide ;
#  3. worker sain : healthcheck Docker « healthy » ET /health/worker 200 (heartbeat < 120 s).
set -euo pipefail
cd "$(dirname "$0")/.."
port="$(grep -E '^DTRADER_LOCAL_PORT=' .env 2>/dev/null | cut -d= -f2-)"; port="${port:-18080}"
fail() { echo "ÉCHEC du test de fumée : $*" >&2; docker compose ps --format '{{.Service}} {{.Status}}' >&2 || true; exit 1; }

for _ in $(seq 1 30); do
  curl -fsS "http://127.0.0.1:$port/health/ready" >/dev/null 2>&1 && break
  sleep 2
done
curl -fsS "http://127.0.0.1:$port/health/ready" | grep -q '"ok"' || fail "API non prête"

body="$(curl -s -w '\n%{http_code}' "http://127.0.0.1:$port/v1/ping")"
code="${body##*$'\n'}"
[ "$code" = "401" ] || fail "GET /v1/ping sans jeton : $code (401 attendu)"
echo "${body%$'\n'*}" | grep -q '"code":"auth_invalide"' || fail "401 sans corps JSON auth_invalide"

# Le worker publie son heartbeat toutes les 30 s ; son healthcheck a un délai de démarrage de 60 s.
worker_ok=0
for _ in $(seq 1 45); do
  health="$(docker inspect -f '{{.State.Health.Status}}' dtrader-worker-1 2>/dev/null || echo absent)"
  wcode="$(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:$port/health/worker")"
  if [ "$health" = "healthy" ] && [ "$wcode" = "200" ]; then worker_ok=1; break; fi
  sleep 4
done
[ "$worker_ok" = "1" ] || fail "worker non sain (healthcheck=$health, /health/worker=$wcode)"

docker compose ps --format '{{.Service}} {{.Status}}'
echo "Test de fumée OK (API prête, 401 JSON, worker sain)"
