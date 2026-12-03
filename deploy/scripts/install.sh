#!/usr/bin/env bash
# Installation ou mise à jour de DTrader sur l'hôte. Idempotent : chaque étape détecte l'état existant.
#  1. commit exact : le dépôt est placé sur le SHA demandé (vérifié) AVANT toute autre action ;
#  2. hôte : setup-host.sh (Docker officiel vérifié, outils, commande dtr, swap, pare-feu en préservant SSH) ;
#  3. configuration non secrète : deploy/.env (domaine, URL publique ; valeurs fictives « <…> » neutralisées) ;
#  4. secrets techniques générés sans affichage (init-secrets.sh) ;
#  5. déploiement : build arm64/amd64, sauvegarde si configurée, migration, démarrage, test de fumée ;
#  6. HTTPS vérifié avec la validation NORMALE du certificat (jamais curl -k), 401 sans jeton, sondes ;
#  7. résumé et inventaire des valeurs manquantes (aucun secret affiché).
# Usage : sudo deploy/scripts/install.sh --commit <sha40> --domain <domaine> [--swap 2G] [--no-firewall]
set -euo pipefail
orig_args=("$@")
commit=""; domain=""; swap=""; firewall=1
while [ $# -gt 0 ]; do
  case "$1" in
    --commit) commit="${2:?}"; shift 2 ;;
    --domain) domain="${2:?}"; shift 2 ;;
    --swap) swap="${2:?}"; shift 2 ;;
    --no-firewall) firewall=0; shift ;;
    *) echo "Option inconnue : $1" >&2; exit 2 ;;
  esac
done
die() { echo "ÉCHEC : $*" >&2; exit 1; }
[ "$(id -u)" = "0" ] || die "à lancer avec sudo"
[[ "$commit" =~ ^[0-9a-f]{40}$ ]] || die "--commit : SHA complet (40 caractères hexadécimaux) requis"
[[ "$domain" =~ ^[a-z0-9.-]+\.[a-z]{2,}$|^localhost$ ]] || die "--domain invalide"
deploy_dir="$(cd "$(dirname "$0")/.." && pwd)"
repo="$(dirname "$deploy_dir")"
svc_user="$(stat -c %U "$repo")"
[ "$svc_user" != "root" ] || die "le dépôt doit appartenir au compte de service (dtrader), pas à root"
as_svc() { sudo -u "$svc_user" -H "$@"; }
step() { printf '\n== %s\n' "$*"; }

step "1/7 Commit"
head="$(as_svc git -C "$repo" rev-parse HEAD)"
if [ "$head" != "$commit" ]; then
  [ -z "${DTRADER_INSTALL_REEXEC:-}" ] || die "HEAD ($head) différent du commit demandé après bascule"
  [ -z "$(as_svc git -C "$repo" status --porcelain --untracked-files=no)" ] || die "fichiers suivis modifiés dans $repo"
  as_svc git -C "$repo" fetch --quiet origin
  as_svc git -C "$repo" cat-file -e "${commit}^{commit}" 2>/dev/null || die "commit $commit introuvable sur origin"
  as_svc git -C "$repo" checkout --quiet --detach "$commit"
  echo "Dépôt placé sur $commit : relance du script depuis cette version vérifiée"
  export DTRADER_INSTALL_REEXEC=1
  exec "$deploy_dir/scripts/install.sh" "${orig_args[@]}"
fi
echo "Commit vérifié : $commit — $(as_svc git -C "$repo" log -1 --format=%s)"

step "2/7 Hôte"
host_args=()
[ -n "$swap" ] && host_args+=(--swap "$swap")
[ "$firewall" = "1" ] && host_args+=(--firewall)
"$deploy_dir/scripts/setup-host.sh" "${host_args[@]}"

step "3/7 Configuration non secrète"
cd "$deploy_dir"
"$deploy_dir/scripts/set-env.sh" DTRADER_DOMAIN="$domain" PUBLIC_BASE_URL="https://$domain" COMPOSE_PROFILES=caddy >/dev/null
for k in $(grep -E '^[A-Z_]+=<' .env | cut -d= -f1); do
  "$deploy_dir/scripts/set-env.sh" "$k=" >/dev/null
  echo "$k : valeur d'exemple neutralisée (à renseigner plus tard)"
done
echo "deploy/.env : domaine $domain"

step "4/7 Secrets techniques"
"$deploy_dir/scripts/init-secrets.sh"

step "5/7 Déploiement"
backup_flag=""
if [ ! -s "${BACKUP_AGE_RECIPIENTS_FILE:-/etc/dtrader/backup-recipients.txt}" ]; then
  backup_flag="--skip-backup"
  echo "ATTENTION : sauvegardes non configurées (clé publique age absente) : déploiement sans sauvegarde préalable"
fi
as_svc "$deploy_dir/scripts/deploy.sh" "$commit" $backup_flag

step "6/7 HTTPS (validation normale du certificat)"
https_ok=0
for _ in $(seq 1 36); do
  if curl -fsS --max-time 10 -o /dev/null "https://$domain/health/live" 2>/dev/null; then https_ok=1; break; fi
  sleep 5
done
if [ "$https_ok" = "1" ]; then
  cert="$(echo | openssl s_client -connect "$domain:443" -servername "$domain" 2>/dev/null | openssl x509 -noout -issuer -enddate 2>/dev/null | tr '\n' ' ')"
  ping_code="$(curl -s -o /dev/null -w '%{http_code}' --max-time 10 "https://$domain/v1/ping")"
  worker_code="$(curl -s -o /dev/null -w '%{http_code}' --max-time 10 "https://$domain/health/worker")"
  echo "HTTPS valide : $cert"
  echo "GET /v1/ping sans jeton : $ping_code (401 attendu) | /health/worker : $worker_code"
else
  echo "HTTPS non validé après 3 minutes : vérifier DNS, ports 80/443 (pare-feu Hetzner) et « dtr docker compose logs caddy »"
fi

step "7/7 Résumé"
as_svc docker compose ps --format '{{.Service}} : {{.Status}}'
as_svc docker compose exec -T api node dist/cli/config-check.js || true
echo "Commit déployé : $commit | URL : https://$domain | mode initial : read_only (inchangé si déjà configuré)"
# Succès complet seulement si TOUS les critères obligatoires passent (jamais de succès partiel annoncé).
if [ "$https_ok" != "1" ] || [ "${ping_code:-}" != "401" ] || [ "${worker_code:-}" != "200" ]; then
  echo "INSTALLATION INCOMPLÈTE : HTTPS=${https_ok} ping_sans_jeton=${ping_code:-n/a} (401 attendu) worker=${worker_code:-n/a} (200 attendu)" >&2
  exit 1
fi
echo "Installation complète : tous les critères obligatoires sont satisfaits."
