#!/usr/bin/env bash
# Test de fumée local après déploiement : santé des conteneurs et de l'API (sans jeton, sans ordre).
set -euo pipefail
cd "$(dirname "$0")/.."
port="$(grep -E '^DTRADER_LOCAL_PORT=' .env 2>/dev/null | cut -d= -f2-)"; port="${port:-18080}"
for _ in $(seq 1 30); do
  if curl -fsS "http://127.0.0.1:$port/health/ready" >/dev/null 2>&1; then break; fi
  sleep 2
done
curl -fsS "http://127.0.0.1:$port/health/ready" | grep -q '"ok"' || { echo "API non prête" >&2; exit 1; }
# Sans jeton : 401 JSON attendu.
code="$(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:$port/v1/ping")"
[ "$code" = "401" ] || { echo "GET /v1/ping sans jeton : $code (401 attendu)" >&2; exit 1; }
docker compose ps --format '{{.Service}} {{.Status}}'
echo "Test de fumée OK"
