#!/usr/bin/env bash
# Mise à jour contrôlée de DTrader vers une révision Git donnée (tag ou commit), sans toucher aux autres services.
# Étapes : vérifications -> build -> sauvegarde -> migration explicite -> redémarrage api/worker -> contrôles.
# Le succès n'est annoncé que si TOUS les critères obligatoires passent : API prête, 401 JSON sans jeton,
# worker sain (heartbeat), et images EN SERVICE (api, worker) = image du commit demandé.
# Diagnostic distinct : HEAD du dépôt, image en service avant, image construite, image en service après.
# Rollback : relancer ce script avec la révision précédente (deploy/.deploy-history). Si la version annulée avait
# appliqué une migration, restaurer la sauvegarde prise juste avant (docs/runbooks.md).
# Usage : deploy/scripts/deploy.sh <révision> [--skip-backup]
set -euo pipefail
cd "$(dirname "$0")/.."
rev="${1:?révision Git requise (tag ou commit)}"
skip_backup="${2:-}"
[ -f .env ] || { echo "deploy/.env manquant (copier .env.example)" >&2; exit 1; }
[ -s secrets/database_url ] || { echo "Secrets absents : exécuter deploy/scripts/init-secrets.sh" >&2; exit 1; }
if [ -n "$(git status --porcelain --untracked-files=no)" ]; then echo "Arbre Git modifié : abandon." >&2; exit 1; fi

running_image() { docker inspect -f '{{.Config.Image}}' "dtrader-$1-1" 2>/dev/null || echo "aucun"; }
prev_head="$(git rev-parse HEAD)"
prev_api="$(running_image api)"
prev_worker="$(running_image worker)"
step="vérifications"
report() {
  local result="$1"
  echo "---- Déploiement : $result"
  echo "HEAD du dépôt avant        : $prev_head"
  echo "Image en service avant     : api=$prev_api worker=$prev_worker"
  echo "Commit demandé             : $(git rev-parse HEAD 2>/dev/null || echo '?')"
  echo "Image construite/attendue  : dtrader:${sha:-?}"
  echo "Image en service maintenant: api=$(running_image api) worker=$(running_image worker)"
  printf '%s %s step=%s head_avant=%s api_avant=%s api_apres=%s\n' "$(date -u +%FT%TZ)" "$result" "$step" "$prev_head" "$prev_api" "$(running_image api)" > .deploy-state
}
on_exit() {
  local rc=$?
  if [ "$rc" -ne 0 ]; then report "ÉCHEC à l'étape « $step » (code $rc)"; fi
}
trap on_exit EXIT

step="récupération du commit"
git fetch --tags origin
git checkout --detach "$rev"
sha="$(git rev-parse --short=12 HEAD)"
export DTRADER_IMAGE_TAG="$sha"
step="construction de l'image"
# Image étiquetée par le commit : si elle existe déjà (relance après un échec ultérieur), elle est réutilisée.
if docker image inspect "dtrader:$sha" >/dev/null 2>&1; then
  echo "Image dtrader:$sha déjà construite pour ce commit : réutilisée"
else
  docker compose build api
fi
step="base de données"
docker compose up -d --wait postgres
if docker compose exec -T postgres psql -U dtrader -d dtrader -Atc "SELECT to_regclass('public.schema_migrations') IS NOT NULL" 2>/dev/null | grep -q t; then
  step="sauvegarde"
  if [ "$skip_backup" != "--skip-backup" ]; then scripts/backup.sh; fi
fi
step="migration (les conteneurs en service n'ont pas encore changé)"
docker compose --profile tools run --rm migrate
step="redémarrage"
# Démarre/recrée les services du projet « dtrader » uniquement (profil caddy si COMPOSE_PROFILES=caddy dans .env).
docker compose up -d
# L'étiquette de l'image en service est enregistrée dans .env dès que les conteneurs ont été recréés : toute
# commande « docker compose » ultérieure (dtr, set-env.sh, sauvegardes) vise l'image réellement en service.
if grep -q '^DTRADER_IMAGE_TAG=' .env; then sed -i "s/^DTRADER_IMAGE_TAG=.*/DTRADER_IMAGE_TAG=$sha/" .env; else echo "DTRADER_IMAGE_TAG=$sha" >> .env; fi
step="contrôle des images en service"
for svc in api worker; do
  [ "$(running_image "$svc")" = "dtrader:$sha" ] || { echo "$svc ne tourne pas sur dtrader:$sha" >&2; exit 1; }
done
step="test de fumée"
scripts/smoke-test.sh
echo "$(date -u +%FT%TZ) $prev_head -> $(git rev-parse HEAD) image=dtrader:$sha (avant : api=$prev_api)" >> .deploy-history
report "OK"
echo "Déployé : $sha"
