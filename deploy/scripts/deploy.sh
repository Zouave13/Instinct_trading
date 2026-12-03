#!/usr/bin/env bash
# Mise à jour contrôlée de DTrader vers une révision Git donnée (tag ou commit), sans toucher aux autres services.
# Étapes : vérifications -> build -> sauvegarde -> migration explicite -> redémarrage api/worker -> test de fumée.
# Rollback : relancer ce script avec la révision précédente (voir deploy/.deploy-history). Si la version annulée
# avait appliqué une migration, restaurer la sauvegarde prise juste avant (docs/runbooks.md).
# Usage : deploy/scripts/deploy.sh <révision> [--skip-backup]
set -euo pipefail
cd "$(dirname "$0")/.."
rev="${1:?révision Git requise (tag ou commit)}"
skip_backup="${2:-}"
[ -f .env ] || { echo "deploy/.env manquant (copier .env.example)" >&2; exit 1; }
[ -s secrets/database_url ] || { echo "Secrets absents : exécuter deploy/scripts/init-secrets.sh" >&2; exit 1; }
if [ -n "$(git status --porcelain --untracked-files=no)" ]; then echo "Arbre Git modifié : abandon." >&2; exit 1; fi
prev="$(git rev-parse HEAD)"
git fetch --tags origin
git checkout --detach "$rev"
sha="$(git rev-parse --short=12 HEAD)"
export DTRADER_IMAGE_TAG="$sha"
# Image étiquetée par le commit : si elle existe déjà (relance après un échec ultérieur), elle est réutilisée.
if docker image inspect "dtrader:$sha" >/dev/null 2>&1; then
  echo "Image dtrader:$sha déjà construite pour ce commit : réutilisée"
else
  docker compose build api
fi
docker compose up -d postgres
if docker compose exec -T postgres psql -U dtrader -d dtrader -Atc "SELECT to_regclass('public.schema_migrations') IS NOT NULL" 2>/dev/null | grep -q t; then
  if [ "$skip_backup" != "--skip-backup" ]; then scripts/backup.sh; fi
fi
docker compose --profile tools run --rm migrate
# Démarre/recrée les services du projet « dtrader » uniquement (profil caddy si COMPOSE_PROFILES=caddy dans .env).
docker compose up -d
# L'étiquette de l'image en service est enregistrée dans .env : toute commande « docker compose » ultérieure
# (dtr, set-env.sh, sauvegardes) utilise ainsi l'image déployée, jamais une image « local » ni une reconstruction.
if grep -q '^DTRADER_IMAGE_TAG=' .env; then sed -i "s/^DTRADER_IMAGE_TAG=.*/DTRADER_IMAGE_TAG=$sha/" .env; else echo "DTRADER_IMAGE_TAG=$sha" >> .env; fi
scripts/smoke-test.sh
echo "$(date -u +%FT%TZ) $prev -> $(git rev-parse HEAD) image=dtrader:$sha" >> .deploy-history
echo "Déployé : $sha (précédent : $prev)"
