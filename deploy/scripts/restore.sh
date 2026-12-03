#!/usr/bin/env bash
# Restauration d'une sauvegarde chiffrée.
#   Vérification (par défaut, NON destructive) : restaure dans une base temporaire « dtrader_restore_check »,
#   affiche des comptages, puis supprime cette base.
#   Remplacement (--replace) : arrête api/worker, recrée la base dtrader, restaure ; les services sont
#   ensuite redémarrés MANUELLEMENT après contrôle (mode read_only conseillé, voir docs/runbooks.md).
# Usage : restore.sh <fichier.dump.age> <fichier-identité-age> [--replace]
#         restore.sh <fichier.dump> --plain [--replace]   (dump déjà déchiffré sur le poste de l'administrateur :
#                                                          la clé privée ne vient jamais sur le serveur)
set -euo pipefail
cd "$(dirname "$0")/.."
file="${1:?fichier .dump.age (ou .dump avec --plain) requis}"
identity="${2:?fichier identite age (cle privee) ou --plain requis}"
mode="${3:-check}"
if [ -f "$file.sha256" ]; then (cd "$(dirname "$file")" && sha256sum -c --ignore-missing "$(basename "$file").sha256"); fi
dump_stream() { if [ "$identity" = "--plain" ]; then cat "$file"; else age --decrypt -i "$identity" "$file"; fi; }
psql_admin() { docker compose exec -T postgres psql -v ON_ERROR_STOP=1 -U dtrader -d postgres "$@"; }

if [ "$mode" = "--replace" ]; then
  read -r -p "Remplacer la base de production dtrader ? Taper REMPLACER : " ok
  [ "$ok" = "REMPLACER" ] || { echo "Abandon."; exit 1; }
  docker compose stop api worker
  psql_admin -c "DROP DATABASE IF EXISTS dtrader WITH (FORCE);" -c "CREATE DATABASE dtrader OWNER dtrader;"
  dump_stream | docker compose exec -T postgres pg_restore -U dtrader -d dtrader --no-owner --exit-on-error
  # Une sauvegarde ancienne ignore les ordres et exécutions postérieurs : aucun retour automatique au live.
  # Mode read_only + pause imposés ; reprise seulement après réconciliation avec Polymarket et décision explicite.
  docker compose exec -T postgres psql -v ON_ERROR_STOP=1 -U dtrader -d dtrader -c \
    "UPDATE system_state SET mode = 'read_only', paused = true, paused_reason = 'restauration : réconcilier avec Polymarket avant toute reprise', updated_by = 'restore.sh', updated_at = now();"
  echo "Restauré en read_only + pause. Vérifier puis : docker compose --profile tools run --rm migrate && docker compose up -d api worker"
  echo "Avant toute reprise : réconcilier les ordres et exécutions postérieurs à la sauvegarde (docs/runbooks.md §12)."
  exit 0
fi

db=dtrader_restore_check
psql_admin -c "DROP DATABASE IF EXISTS $db;" -c "CREATE DATABASE $db OWNER dtrader;"
dump_stream | docker compose exec -T postgres pg_restore -U dtrader -d "$db" --no-owner --exit-on-error
docker compose exec -T postgres psql -U dtrader -d "$db" -At -c \
  "SELECT 'migrations=' || (SELECT string_agg(version, ',' ORDER BY version) FROM schema_migrations)
   UNION ALL SELECT 'orders=' || count(*) FROM orders
   UNION ALL SELECT 'fills=' || count(*) FROM fills
   UNION ALL SELECT 'audit_log=' || count(*) FROM audit_log
   UNION ALL SELECT 'risk_config_versions=' || count(*) FROM trading_config_versions;"
psql_admin -c "DROP DATABASE $db;"
echo "Vérification de restauration OK (base temporaire supprimée)."
