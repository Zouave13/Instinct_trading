#!/usr/bin/env bash
# Inventaire du serveur en LECTURE SEULE (aucune modification, aucun redémarrage).
# À exécuter sur le serveur avant toute installation ; joindre la sortie (sans secret) au suivi.
# Usage : preflight.sh [domaine]   (ex. preflight.sh dtrader.exemple.fr : vérifie que le DNS pointe ici)
set -uo pipefail
domain="${1:-}"
section() { printf '\n=== %s ===\n' "$1"; }

section "Système"
. /etc/os-release 2>/dev/null && echo "OS : ${PRETTY_NAME:-inconnu}"
echo "Noyau : $(uname -r) | Architecture : $(uname -m)"
echo "CPU : $(nproc) | Mémoire : $(free -h 2>/dev/null | awk '/^Mem:/{print $2" total, "$7" disponible"}')"
df -h / /var/lib/docker 2>/dev/null | sed 1d | awk '{print "Disque " $6 " : " $4 " libres sur " $2}'
echo "Horloge : $(timedatectl show -p NTPSynchronized --value 2>/dev/null | sed 's/yes/synchronisée (NTP)/;s/no/NON synchronisée/')"
echo "Fuseau système : $(timedatectl show -p Timezone --value 2>/dev/null || cat /etc/timezone 2>/dev/null)"
# Cible validée : Ubuntu 24.04 LTS, amd64 (x86_64) ou arm64 (aarch64, ex. Hetzner CAX11).
if [ "${ID:-}" != "ubuntu" ] || [ "${VERSION_ID:-}" != "24.04" ]; then echo "ATTENTION : système cible de la procédure = Ubuntu 24.04 LTS (détecté : ${PRETTY_NAME:-inconnu})"; fi
case "$(uname -m)" in x86_64|aarch64) echo "Architecture prise en charge (images amd64/arm64)";; *) echo "ATTENTION : architecture $(uname -m) non prise en charge";; esac
mem_mb=$(awk '/^MemTotal:/{print int($2/1024)}' /proc/meminfo 2>/dev/null || echo 0)
[ "${mem_mb:-0}" -ge 1800 ] || echo "ATTENTION : mémoire ${mem_mb} Mo (2 Go minimum conseillés, 4 Go recommandés)"
disk_gb=$(df -BG --output=avail / 2>/dev/null | tail -1 | tr -dc '0-9')
[ "${disk_gb:-0}" -ge 10 ] || echo "ATTENTION : ${disk_gb:-?} Go libres sur / (10 Go minimum conseillés)"
swapon --show 2>/dev/null | grep -q . && echo "Swap : présent" || echo "Swap : absent (facultatif : voir docs/deploiement.md)"

section "Localisation réelle (fournisseur)"
# Métadonnées Hetzner Cloud (absentes sur un serveur dédié) : zone de disponibilité et région.
az=$(curl -fsS --max-time 2 http://169.254.169.254/hetzner/v1/metadata/availability-zone 2>/dev/null || true)
rg=$(curl -fsS --max-time 2 http://169.254.169.254/hetzner/v1/metadata/region 2>/dev/null || true)
if [ -n "$az" ]; then
  echo "Hetzner Cloud : zone=$az région=$rg"
  case "$az" in
    fsn1*|nbg1*) echo "=> Allemagne (DE) : close-only Polymarket (frontend et API) => aucun achat possible depuis ce serveur";;
    hel1*) echo "=> Finlande (FI)";;
    ash*) echo "=> États-Unis, Virginie (US)";;
    hil*) echo "=> États-Unis, Oregon (US)";;
    sin*) echo "=> Singapour (SG)";;
    *) echo "=> zone non reconnue : vérifier dans la console Hetzner";;
  esac
else
  echo "Pas de métadonnées Hetzner Cloud (serveur dédié ou autre fournisseur) : vérifier le datacenter dans la console Hetzner Robot."
fi
echo "Note : à notre connaissance Hetzner n'exploite pas de datacenter en Norvège ; une annonce « Norvège » doit être confirmée."

section "Adresses et DNS"
pub4=$(curl -fsS --max-time 2 http://169.254.169.254/hetzner/v1/metadata/public-ipv4 2>/dev/null || true)
echo "IPv4 publique (métadonnées) : ${pub4:-inconnue}"
ip -6 addr show scope global 2>/dev/null | grep -q inet6 && echo "IPv6 globale : configurée" || echo "IPv6 globale : absente"
if [ -n "$domain" ]; then
  a=$(getent ahostsv4 "$domain" 2>/dev/null | awk '{print $1}' | sort -u | tr '\n' ' ')
  aaaa=$(getent ahostsv6 "$domain" 2>/dev/null | awk '$1 ~ /:/ && $1 !~ /^::ffff:/ {print $1}' | sort -u | tr '\n' ' ')
  echo "DNS $domain : A=${a:-aucun} AAAA=${aaaa:-aucun}"
  if [ -n "$pub4" ] && echo " $a " | grep -q " $pub4 "; then echo "=> l'enregistrement A pointe vers ce serveur"; else echo "ATTENTION : l'enregistrement A ne pointe pas (encore) vers ce serveur"; fi
  [ -z "$aaaa" ] || echo "ATTENTION : un enregistrement AAAA existe : il doit pointer vers CE serveur, sinon le certificat HTTPS peut échouer"
fi

section "Geoblock Polymarket vu depuis ce serveur (indicatif, ne prouve pas l'éligibilité de l'utilisateur)"
curl -fsS --max-time 10 https://polymarket.com/api/geoblock 2>/dev/null | sed -E 's/"ip":"[^"]*"/"ip":"<masqué>"/' || echo "indisponible"
echo

section "Docker"
docker --version 2>/dev/null || echo "Docker absent"
docker compose version 2>/dev/null || echo "Docker Compose v2 absent"
echo "Conteneurs existants (à préserver) :"
docker ps --format '  {{.Names}}  {{.Image}}  {{.Ports}}' 2>/dev/null || true
echo "Projets Compose existants :"
docker compose ls 2>/dev/null || true

section "Ports en écoute (80/443 déjà utilisés => ne pas activer le profil caddy)"
ss -ltnpH 2>/dev/null | awk '{print "  " $4 "  " $6}' | sort -u
for p in 80 443 18080; do
  if ss -ltnH "( sport = :$p )" 2>/dev/null | grep -q .; then echo "Port $p : OCCUPÉ"; else echo "Port $p : libre"; fi
done

section "Pare-feu"
if command -v ufw >/dev/null; then ufw status verbose 2>/dev/null || echo "ufw : droits insuffisants (sudo)"; else echo "ufw absent"; fi
command -v nft >/dev/null && echo "nftables : $(nft list tables 2>/dev/null | wc -l) table(s)"
echo "Rappel : Docker publie ses ports en contournant ufw ; DTrader ne publie que 80/443 (caddy) et 127.0.0.1:18080."

section "SSH"
sshd -T 2>/dev/null | grep -Ei '^(permitrootlogin|passwordauthentication|kbdinteractiveauthentication|pubkeyauthentication|port) ' || echo "sshd -T nécessite sudo"
# Nombre et type des clés autorisées (jamais leur contenu ni leur commentaire).
for f in /root/.ssh/authorized_keys /home/*/.ssh/authorized_keys; do
  [ -r "$f" ] && echo "Clés autorisées $f : $(grep -cE '^(ssh-|ecdsa-|sk-)' "$f") ($(awk '/^(ssh-|ecdsa-|sk-)/{print $1}' "$f" | sort | uniq -c | xargs))"
done
echo "Utilisateurs du groupe sudo : $(getent group sudo | cut -d: -f4)"

section "Mises à jour"
uu=$(systemctl is-enabled unattended-upgrades 2>/dev/null); echo "unattended-upgrades : ${uu:-absent}"
[ -f /var/run/reboot-required ] && echo "Redémarrage requis par des mises à jour : OUI" || echo "Redémarrage requis par des mises à jour : non"
echo "Paquets à mettre à jour : $(apt list --upgradable 2>/dev/null | grep -c upgradable)"

section "Outils requis"
for t in git openssl age curl jq rsync python3; do printf '  %-8s %s\n' "$t" "$(command -v $t >/dev/null && echo présent || echo ABSENT)"; done
