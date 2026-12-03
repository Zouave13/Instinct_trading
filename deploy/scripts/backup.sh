#!/usr/bin/env bash
# Sauvegarde chiffrée de la base DTrader : pg_dump (format custom) chiffré avec age vers une clé PUBLIQUE.
# La clé privée de déchiffrement n'est PAS sur le serveur (la conserver hors ligne).
# Variables : BACKUP_AGE_RECIPIENTS_FILE (défaut /etc/dtrader/backup-recipients.txt),
#             BACKUP_DIR (défaut deploy/backups), BACKUP_RETENTION_DAYS (défaut 14),
#             BACKUP_REMOTE (optionnel, cible rsync/ssh hors serveur, ex. u123@u123.your-storagebox.de:dtrader/).
set -euo pipefail
cd "$(dirname "$0")/.."
RECIPIENTS="${BACKUP_AGE_RECIPIENTS_FILE:-/etc/dtrader/backup-recipients.txt}"
DIR="${BACKUP_DIR:-backups}"
RETENTION="${BACKUP_RETENTION_DAYS:-14}"
[ -s "$RECIPIENTS" ] || { echo "Fichier de destinataires age introuvable : $RECIPIENTS" >&2; exit 1; }
command -v age >/dev/null || { echo "age requis (apt install age)" >&2; exit 1; }
# Fichiers CHIFFRÉS lisibles par le groupe du dossier (setgid) : l'administrateur peut les copier hors du serveur
# sans sudo ; sans la clé privée (absente du serveur), ils sont inexploitables.
umask 027
mkdir -p "$DIR"
ts="$(date -u +%Y%m%dT%H%M%SZ)"
out="$DIR/dtrader-$ts.dump.age"
# Configuration NON secrète (.env : aucune valeur secrète, seulement des chemins et paramètres), chiffrée aussi.
age --encrypt -R "$RECIPIENTS" -o "$DIR/dtrader-$ts.env.age" .env
docker compose exec -T postgres pg_dump -U dtrader -d dtrader --format=custom --no-owner \
  | age --encrypt -R "$RECIPIENTS" -o "$out.partial"
# Contrôle : une archive vide ou tronquée est refusée.
[ "$(stat -c %s "$out.partial")" -gt 1024 ] || { rm -f "$out.partial"; echo "Sauvegarde anormalement petite : échec" >&2; exit 1; }
mv "$out.partial" "$out"
# Sommes de contrôle sur les NOMS de fichiers : vérifiables après copie ailleurs (sha256sum -c / shasum -a 256 -c).
(cd "$DIR" && sha256sum "dtrader-$ts.dump.age" "dtrader-$ts.env.age") > "$out.sha256"
echo "Sauvegarde : $out"
find "$DIR" -name 'dtrader-*.age*' -type f -mtime +"$RETENTION" -delete
date -u +%FT%TZ > "$DIR/.last-success"
if [ -n "${BACKUP_REMOTE:-}" ]; then
  rsync -a --chmod=F600 "$out" "$out.sha256" "$BACKUP_REMOTE"
  echo "Copie hors serveur : $BACKUP_REMOTE"
fi
