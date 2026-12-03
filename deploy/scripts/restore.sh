#!/usr/bin/env bash
# Restauration d'une sauvegarde chiffrée.
#   Vérification (par défaut, NON destructive) : restaure dans une base temporaire « dtrader_restore_check »,
#   affiche des comptages, puis supprime cette base.
#   Remplacement (--replace) : arrête api/worker, recrée la base dtrader, restaure ; les services sont
#   ensuite redémarrés MANUELLEMENT après contrôle (mode read_only conseillé, voir docs/runbooks.md).
# Usage : restore.sh <fichier.dump.age> <fichier-identité-age> [--replace]
set -euo pipefail
cd "$(dirname "$0")/.."
file="${1:?fichier .dump.age requis}"
identity="${2:?fichier identite age (cle privee) requis}"
mode="${3:-check}"
[ -f "$file.sha256" ] && sha256sum -c "$file.sha256"
psql_admin() { docker compose exec -T postgres psql -v ON_ERROR_STOP=1 -U dtrader -d postgres "$@"; }

if [ "$mode" = "--replace" ]; then
  read -r -p "Remplacer la base de production dtrader ? Taper REMPLACER : " ok
  [ "$ok" = "REMPLACER" ] || { echo "Abandon."; exit 1; }
  docker compose stop api worker
  psql_admin -c "DROP DATABASE IF EXISTS dtrader WITH (FORCE);" -c "CREATE DATABASE dtrader OWNER dtrader;"
  age --decrypt -i "$identity" "$file" | docker compose exec -T postgres pg_restore -U dtrader -d dtrader --no-owner --exit-on-error
  echo "Restauré. Vérifier puis : docker compose --profile tools run --rm migrate && docker compose up -d api worker"
  exit 0
fi

db=dtrader_restore_check
psql_admin -c "DROP DATABASE IF EXISTS $db;" -c "CREATE DATABASE $db OWNER dtrader;"
age --decrypt -i "$identity" "$file" | docker compose exec -T postgres pg_restore -U dtrader -d "$db" --no-owner --exit-on-error
docker compose exec -T postgres psql -U dtrader -d "$db" -At -c \
  "SELECT 'migrations=' || (SELECT string_agg(version, ',' ORDER BY version) FROM schema_migrations)
   UNION ALL SELECT 'orders=' || count(*) FROM orders
   UNION ALL SELECT 'fills=' || count(*) FROM fills
   UNION ALL SELECT 'audit_log=' || count(*) FROM audit_log
   UNION ALL SELECT 'risk_config_versions=' || count(*) FROM trading_config_versions;"
psql_admin -c "DROP DATABASE $db;"
echo "Vérification de restauration OK (base temporaire supprimée)."
