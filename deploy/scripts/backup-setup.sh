#!/usr/bin/env bash
# Configure les sauvegardes chiffrées de DTrader, sans clé à générer ni service payant :
#  - destinataire age = clé(s) SSH ed25519 PUBLIQUE(S) de l'administrateur, déjà présentes sur le serveur
#    (~/.ssh/authorized_keys) : seule la clé privée correspondante, sur le poste de l'administrateur, peut
#    déchiffrer ; elle n'est jamais sur le serveur ;
#  - dossier /var/backups/dtrader (setgid, groupe de l'administrateur) : fichiers CHIFFRÉS lisibles par lui pour
#    être copiés hors du serveur sans sudo (copie hors serveur : voir docs/deploiement.md §8) ;
#  - timer systemd quotidien (03:17 UTC), puis une première sauvegarde immédiate.
# Usage : sudo deploy/scripts/backup-setup.sh [utilisateur_administrateur]   (défaut : utilisateur appelant sudo)
set -euo pipefail
cd "$(dirname "$0")/.."
[ "$(id -u)" = "0" ] || { echo "À lancer avec sudo." >&2; exit 1; }
admin="${1:-${SUDO_USER:-}}"
[ -n "$admin" ] && id "$admin" >/dev/null 2>&1 || { echo "Administrateur introuvable (argument ou sudo)" >&2; exit 1; }
home="$(getent passwd "$admin" | cut -d: -f6)"
keys="$home/.ssh/authorized_keys"
dir=/var/backups/dtrader
recipients=/etc/dtrader/backup-recipients.txt
command -v age >/dev/null || { echo "age requis (setup-host.sh l'installe)" >&2; exit 1; }

install -d -m 755 /etc/dtrader
tmp="$(mktemp)"
awk '$1 == "ssh-ed25519" {print $1 " " $2}' "$keys" > "$tmp" 2>/dev/null || true
if [ ! -s "$tmp" ]; then
  rm -f "$tmp"
  echo "Aucune clé ssh-ed25519 dans $keys : fournir une clé publique age dans $recipients (docs/deploiement.md §8)." >&2
  exit 1
fi
install -m 644 "$tmp" "$recipients"
rm -f "$tmp"
echo "Destinataire(s) de chiffrement : $(wc -l < "$recipients") clé(s) SSH ed25519 de $admin (clé privée : sur son poste uniquement)"

install -d -m 2750 -o dtrader -g "$(id -gn "$admin")" "$dir"
echo "Dossier des sauvegardes : $dir (fichiers chiffrés lisibles par le groupe $(id -gn "$admin"))"

deploy_dir="$(pwd)"
if [ -d /run/systemd/system ]; then
  sed "s#/opt/dtrader/Instinct_trading/deploy#$deploy_dir#g" systemd/dtrader-backup.service > /etc/systemd/system/dtrader-backup.service
  install -m 644 systemd/dtrader-backup.timer /etc/systemd/system/dtrader-backup.timer
  systemctl daemon-reload
  systemctl enable --now dtrader-backup.timer >/dev/null
  systemctl start dtrader-backup.service
  echo "Timer : $(systemctl show -p NextElapseUSecRealtime --value dtrader-backup.timer 2>/dev/null || echo actif)"
else
  echo "systemd absent : première sauvegarde lancée directement (aucun timer installé)"
  sudo -u dtrader -H env BACKUP_AGE_RECIPIENTS_FILE="$recipients" BACKUP_DIR="$dir" "$deploy_dir/scripts/backup.sh"
fi
echo "Dernières sauvegardes :"
ls -l "$dir" | tail -n 4
