#!/usr/bin/env bash
# Mise à jour contrôlée de DTrader vers une révision Git donnée (tag ou commit), sans toucher aux autres services.
# Étapes : vérifications -> bascule sur le commit -> build -> sauvegarde -> migration -> redémarrage -> contrôles.
# Le succès n'est annoncé que si TOUS les critères obligatoires passent : API prête, 401 JSON sans jeton,
# worker sain (heartbeat), et images EN SERVICE (api, worker) = image du commit demandé.
# Diagnostic distinct : HEAD du dépôt, image en service avant, image construite, image en service après.
#
# Ce script se trouve dans le dépôt qu'il fait changer de version : tout est dans main(), entièrement lu par
# bash avant exécution, et après la bascule le script se relance dans sa NOUVELLE version (aucun mélange
# ancienne/nouvelle version pendant l'exécution).
# Rollback : relancer ce script avec la révision précédente (deploy/.deploy-history). Si la version annulée avait
# appliqué une migration, restaurer la sauvegarde prise juste avant (docs/runbooks.md).
# Usage : deploy/scripts/deploy.sh <révision> [--skip-backup]
set -euo pipefail

running_image() { docker inspect -f '{{.Config.Image}}' "dtrader-$1-1" 2>/dev/null || echo "aucun"; }
step=""
sha=""
on_exit() {
  local rc=$?
  if [ "$rc" -ne 0 ] && [ -n "$sha" ]; then report "ÉCHEC à l'étape « $step » (code $rc)"; fi
}

main() {
  cd "$(dirname "$0")/.."
  local rev="${1:?révision Git requise (tag ou commit)}"
  local skip_backup="${2:-}"
  [ -f .env ] || { echo "deploy/.env manquant (copier .env.example)" >&2; exit 1; }
  [ -s secrets/database_url ] || { echo "Secrets absents : exécuter deploy/scripts/init-secrets.sh" >&2; exit 1; }

  # Phase 1 (version actuelle du script) : état « avant », puis bascule et relance de la nouvelle version.
  if [ -z "${DTRADER_DEPLOY_PHASE2:-}" ]; then
    if [ -n "$(git status --porcelain --untracked-files=no)" ]; then echo "Arbre Git modifié : abandon." >&2; exit 1; fi
    export DEPLOY_PREV_HEAD DEPLOY_PREV_API DEPLOY_PREV_WORKER
    DEPLOY_PREV_HEAD="$(git rev-parse HEAD)"
    DEPLOY_PREV_API="$(running_image api)"
    DEPLOY_PREV_WORKER="$(running_image worker)"
    git fetch --tags origin
    git -c advice.detachedHead=false checkout --detach "$rev"
    export DTRADER_DEPLOY_PHASE2=1
    exec bash "$PWD/scripts/deploy.sh" "$@"
  fi

  # Phase 2 (version du commit demandé) : plus aucune modification du dépôt.
  # Variables globales (lues par le gestionnaire de sortie, y compris après un échec).
  step="contrôle du commit"
  sha="$(git rev-parse --short=12 HEAD)"
  [ "$(git rev-parse HEAD)" = "$(git rev-parse "$rev^{commit}")" ] || { echo "HEAD différent de $rev" >&2; exit 1; }
  export DTRADER_IMAGE_TAG="$sha"
  report() {
    echo "---- Déploiement : $1"
    echo "HEAD du dépôt avant        : ${DEPLOY_PREV_HEAD:-?}"
    echo "Image en service avant     : api=${DEPLOY_PREV_API:-?} worker=${DEPLOY_PREV_WORKER:-?}"
    echo "Commit demandé             : $(git rev-parse HEAD)"
    echo "Image construite/attendue  : dtrader:$sha"
    echo "Image en service maintenant: api=$(running_image api) worker=$(running_image worker)"
    printf '%s %s step=%s head_avant=%s api_avant=%s api_apres=%s\n' "$(date -u +%FT%TZ)" "$1" "$step" "${DEPLOY_PREV_HEAD:-?}" "${DEPLOY_PREV_API:-?}" "$(running_image api)" > .deploy-state
  }
  trap on_exit EXIT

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
    # Dossier des sauvegardes copiées hors serveur s'il est configuré (backup-setup.sh), sinon deploy/backups.
    if [ "$skip_backup" != "--skip-backup" ]; then
      if [ -d /var/backups/dtrader ] && [ -w /var/backups/dtrader ]; then BACKUP_DIR=/var/backups/dtrader scripts/backup.sh; else scripts/backup.sh; fi
    fi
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
  local svc
  for svc in api worker; do
    [ "$(running_image "$svc")" = "dtrader:$sha" ] || { echo "$svc ne tourne pas sur dtrader:$sha" >&2; exit 1; }
  done
  step="test de fumée"
  scripts/smoke-test.sh
  echo "$(date -u +%FT%TZ) ${DEPLOY_PREV_HEAD:-?} -> $(git rev-parse HEAD) image=dtrader:$sha (avant : api=${DEPLOY_PREV_API:-?})" >> .deploy-history
  report "OK"
  echo "Déployé : $sha"
}

main "$@"; exit $?
