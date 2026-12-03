#!/usr/bin/env bash
# Préparation de l'hôte Ubuntu 24.04 LTS (amd64 ou arm64) pour DTrader. Idempotent. À lancer avec sudo.
#  - paquets : age, jq, rsync, git, curl, ca-certificates, gnupg ;
#  - Docker Engine + plugins Compose/Buildx depuis le dépôt OFFICIEL Docker, clé de signature vérifiée par
#    son empreinte avant tout usage ; Docker déjà installé : rien n'est réinstallé ;
#  - utilisateur de service « dtrader » ajouté au groupe docker (s'il existe) ;
#  - swap facultatif : --swap 2G (aucun swap créé sans cette option ; aucun swap existant modifié).
# Ne modifie ni SSH, ni le pare-feu (étapes avec point de contrôle, docs/deploiement.md), ni d'autres services.
# Usage : sudo deploy/scripts/setup-host.sh [--swap 2G]
set -euo pipefail

# Empreinte publiée de la clé « Docker Release (CE deb) » (vérifiée le 2026-12-03).
DOCKER_GPG_FPR="9DC858229FC7DD38854AE2D88D81803C0EBFCD88"
KEYRING=/etc/apt/keyrings/docker.asc
SOURCES=/etc/apt/sources.list.d/docker.list

swap_size=""
while [ $# -gt 0 ]; do
  case "$1" in
    --swap) swap_size="${2:?taille requise, ex. 2G}"; shift 2 ;;
    *) echo "Option inconnue : $1" >&2; exit 2 ;;
  esac
done
[[ -z "$swap_size" || "$swap_size" =~ ^[1-8]G$ ]] || { echo "Taille de swap attendue : 1G à 8G" >&2; exit 2; }
[ "$(id -u)" = "0" ] || { echo "À lancer avec sudo." >&2; exit 1; }
. /etc/os-release
[ "${ID:-}" = "ubuntu" ] || { echo "Système non pris en charge : ${PRETTY_NAME:-inconnu} (Ubuntu 24.04 attendu)" >&2; exit 1; }
[ "${VERSION_ID:-}" = "24.04" ] || echo "ATTENTION : procédure validée sur Ubuntu 24.04 (détecté : $PRETTY_NAME)"
arch="$(dpkg --print-architecture)"
case "$arch" in amd64|arm64) ;; *) echo "Architecture non prise en charge : $arch" >&2; exit 1 ;; esac
export DEBIAN_FRONTEND=noninteractive

echo "== Paquets de base"
apt-get update -qq
apt-get install -y -qq ca-certificates curl gnupg age jq rsync git >/dev/null
echo "OK : $(age --version 2>/dev/null | head -1 || echo 'age ?') | $(jq --version)"

echo "== Docker"
if command -v docker >/dev/null 2>&1; then
  echo "Docker déjà présent : non réinstallé ($(docker --version))"
else
  install -m 0755 -d /etc/apt/keyrings
  tmp="$(mktemp)"
  curl -fsSL https://download.docker.com/linux/ubuntu/gpg -o "$tmp"
  fpr="$(gpg --show-keys --with-colons "$tmp" 2>/dev/null | awk -F: '/^fpr/{print $10; exit}')"
  if [ "$fpr" != "$DOCKER_GPG_FPR" ]; then
    rm -f "$tmp"
    echo "Empreinte de la clé Docker inattendue ($fpr) : arrêt, rien n'est installé." >&2
    exit 1
  fi
  install -m 0644 "$tmp" "$KEYRING"
  rm -f "$tmp"
  echo "Clé Docker vérifiée : $fpr"
  echo "deb [arch=$arch signed-by=$KEYRING] https://download.docker.com/linux/ubuntu ${UBUNTU_CODENAME:-$VERSION_CODENAME} stable" > "$SOURCES"
  apt-get update -qq
  apt-get install -y -qq docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin >/dev/null
fi
if [ -d /run/systemd/system ]; then
  systemctl enable --now containerd.service docker.service >/dev/null 2>&1 || systemctl enable --now docker.service
  echo "Service docker : $(systemctl is-active docker)"
fi
echo "OK : $(docker --version) | $(docker compose version)"

echo "== Utilisateur de service"
if id dtrader >/dev/null 2>&1; then
  usermod -aG docker dtrader
  echo "dtrader : groupes $(id -nG dtrader)"
else
  echo "Utilisateur dtrader absent (créé à l'étape de récupération du dépôt) : groupe docker non attribué"
fi

echo "== Swap"
if swapon --show 2>/dev/null | grep -q .; then
  echo "Swap déjà présent : non modifié"
elif [ -n "$swap_size" ]; then
  if [ -e /swapfile ]; then echo "/swapfile existe déjà sans être actif : vérifier manuellement" >&2; exit 1; fi
  fallocate -l "$swap_size" /swapfile
  chmod 600 /swapfile
  mkswap /swapfile >/dev/null
  swapon /swapfile
  grep -q '^/swapfile ' /etc/fstab || echo '/swapfile none swap sw 0 0' >> /etc/fstab
  echo "Swap $swap_size activé (/swapfile, persistant)"
else
  echo "Aucun swap (option --swap non demandée)"
fi

echo "== Terminé. SSH et pare-feu non modifiés."
