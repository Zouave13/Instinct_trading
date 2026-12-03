#!/usr/bin/env bash
# Diagnostic compact de DTrader, SANS secret (aucun dump de .env ni de docker inspect complet) :
# versions (HEAD, image attendue, images en service), services, santé, files, ordres incertains, disque,
# sauvegardes, erreurs récentes (message et composant seulement, journaux déjà caviardés).
# Usage : dtr scripts/diag.sh   (ou sudo, depuis deploy/)
set -uo pipefail
cd "$(dirname "$0")/.." || exit 1
section() { printf '\n== %s\n' "$1"; }
img() { docker inspect -f '{{.Config.Image}}' "dtrader-$1-1" 2>/dev/null || echo "absent"; }

section "Versions"
echo "HEAD du dépôt        : $(git rev-parse --short=12 HEAD 2>/dev/null || echo '?') ($(git log -1 --format=%cs 2>/dev/null || echo '?'))"
echo "Image attendue (.env): dtrader:$(grep -E '^DTRADER_IMAGE_TAG=' .env 2>/dev/null | cut -d= -f2 || echo '?')"
echo "Images en service    : api=$(img api) worker=$(img worker)"
[ -f .deploy-state ] && echo "Dernière tentative   : $(cat .deploy-state)"
[ -f .deploy-history ] && echo "Dernier déploiement  : $(tail -n 1 .deploy-history)"

section "Services"
docker compose ps --format '{{.Service}} : {{.Status}}' 2>/dev/null || echo "docker compose indisponible"

section "Application (santé, files, ordres)"
docker compose exec -T api node dist/cli/admin.js diag 2>/dev/null || echo "API indisponible : diagnostic applicatif impossible"

section "Disque"
df -h / | tail -n 1 | awk '{print "Racine : " $4 " libres sur " $2 " (" $5 " utilisé)"}'
docker system df --format '{{.Type}} : {{.Size}} (récupérable {{.Reclaimable}})' 2>/dev/null

section "Sauvegardes"
bdir="${BACKUP_DIR:-/var/backups/dtrader}"
if [ -d "$bdir" ]; then
  last="$(cat "$bdir/.last-success" 2>/dev/null || echo 'jamais')"
  echo "Dossier $bdir : $(find "$bdir" -name '*.dump.age' 2>/dev/null | wc -l) sauvegarde(s) ; dernier succès : $last"
else
  echo "Aucune sauvegarde configurée (sudo deploy/scripts/backup-setup.sh)"
fi
command -v systemctl >/dev/null && echo "Timer : $(systemctl is-active dtrader-backup.timer 2>/dev/null || echo inactif)"

section "Erreurs des 60 dernières minutes (api, worker)"
docker compose logs --since 60m --no-log-prefix api worker 2>/dev/null \
  | grep -E '"level":(50|60)' \
  | sed -E 's/.*"component":"([^"]*)".*"msg":"([^"]{0,160})".*/\1 : \2/' \
  | sort | uniq -c | sort -rn | head -n 10
echo "(fin)"
