#!/usr/bin/env bash
#
# Miroir chiffré des images téléversées du site, et de son journal des
# suppressions, vers le stockage distant (nom de fichier historique, appelé
# ainsi par le cron de production ; le fournisseur est celui du remote rclone).
#
# Couvre `public/uploads` d'appbluegenji : avatars, logos d'équipe, logos de
# partenaires, photos de bénévoles, illustrations de tournoi. Ces fichiers ne
# sont ni dans le dump MySQL (la base ne garde que leur chemin) ni dans l'archive
# chiffrée : sans eux, une base restaurée pointe vers des images disparues.
#
# Pourquoi un script à part, et pas une étape de l'archive (dimanche et mardi) :
#   - `rclone sync` n'envoie que ce qui a changé, donc le script peut tourner
#     souvent (cron horaire) — une image téléversée lundi n'attend pas la
#     sauvegarde du mardi soir pour sa première copie, et chaque passage ne coûte presque rien ;
#   - archiver le dossier entier à chaque sauvegarde dupliquerait les mêmes fichiers
#     pendant toute la rétention.
#
# **Un miroir, pas un historique** : un fichier supprimé du site l'est aussi du
# stockage distant au passage suivant, et définitivement. Sur OneDrive, les
# options `--onedrive-hard-delete` (sans détour par la corbeille, qui le
# garderait encore 30 jours) et `--onedrive-no-versions` (sans quoi un fichier
# réécrit garde ses anciennes versions) ne sont passées que si le remote y mène
# (`provider_delete_flags`) ; sur Nextcloud/WebDAV, corbeille et versions se
# coupent côté serveur (doc/backup-onedrive.md). C'est ce qui rend effective la
# suppression d'un avatar ou d'un compte. Contrepartie assumée : une image supprimée par erreur ne se récupère
# pas ici, et un dump ancien restauré peut désigner des images parties.
#
# **Chiffré** : un avatar est une donnée personnelle — masqué ou non sur le site —
# et le fournisseur du stockage ne doit pas pouvoir le lire. Le remote des
# images doit donc être un remote `crypt` ; le script refuse d'envoyer en clair,
# sans exception ni réglage pour passer outre.
#
# Les **logos masqués** après un signalement (data/quarantine du site) partent
# aussi, en miroir : hors ligne sur le site, ils doivent pouvoir être rétablis si
# la contestation aboutit, même après la perte de la machine.
#
# Le **journal des suppressions** du site (data/account-deletions.jsonl, une
# ligne par compte supprimé) part avec, sur le même remote : c'est lui qui
# permet de rejouer les suppressions après la restauration d'une archive, y
# compris quand la machine elle-même a été perdue (`npm run replay:deletions`
# côté site).
#
# Appelé seul par cron, ou par backup-onedrive.sh, qui en reporte l'échec dans
# le statut hebdomadaire. Code de sortie non nul sur tout échec.
#
# Configuration : scripts/backup-onedrive.env (même fichier que la sauvegarde).

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CONFIG_FILE="${BACKUP_CONFIG:-$SCRIPT_DIR/backup-onedrive.env}"

if [[ -f "$CONFIG_FILE" ]]; then
  # shellcheck disable=SC1090
  source "$CONFIG_FILE"
fi
# shellcheck source=rclone-backend.sh
source "$SCRIPT_DIR/rclone-backend.sh"

: "${RCLONE_REMOTE:=onedrive}" # défaut historique ; la configuration le fixe
: "${UPLOADS_RCLONE_REMOTE:=$RCLONE_REMOTE}"
: "${UPLOADS_DIR:=}"
: "${UPLOADS_REMOTE_DIR:=uploads}"
: "${DELETION_JOURNAL_REMOTE_DIR:=deletions}"
: "${QUARANTINE_REMOTE_DIR:=quarantine}"
: "${UPLOADS_LOCK_FILE:=/tmp/bluegenji-uploads-sync.lock}"
# Mêmes défauts que backup-onedrive.sh : la purge horaire des archives en dépend.
: "${REMOTE_DIR:=BlueGenji/backups}"
: "${RETENTION_DAYS:=30}"

log() { echo "[uploads] $*"; }
die() { echo "[uploads] ÉCHEC : $*" >&2; exit 1; }

# Un nombre de jours, au moins 1 : 0 ou une valeur négative donnerait un seuil
# négatif à la purge, qui effacerait alors toutes les archives.
[[ "$RETENTION_DAYS" =~ ^[1-9][0-9]*$ ]] || die "RETENTION_DAYS invalide ($RETENTION_DAYS) : un nombre de jours, au moins 1"
# Marge des purges sous la borne : voir « Rétention des archives » ci-dessous.
PURGE_MARGIN_HOURS=3

for binary in rclone flock; do
  command -v "$binary" >/dev/null 2>&1 || die "binaire manquant : $binary"
done
# Preuve que la configuration a été lue : sans elle, la purge ci-dessous
# tournerait sur des valeurs par défaut (remote, dossier, durée) qui ne sont
# peut-être pas celles de la machine.
[[ -n "$UPLOADS_DIR" ]] || die "UPLOADS_DIR non renseigné dans $CONFIG_FILE"

# Le cron horaire et la sauvegarde (dimanche et mardi, 23 h 49) peuvent se croiser : deux `sync`
# simultanés vers le même dossier se marcheraient dessus. On attend le premier
# (il ne dure que quelques secondes en régime normal) plutôt que d'abandonner,
# sinon la sauvegarde annoncerait un échec qui n'en est pas un.
exec 9>"$UPLOADS_LOCK_FILE"
flock -w 600 9 || die "une autre synchronisation tient le verrou depuis plus de 10 min"

# --- Rétention des archives ----------------------------------------------------
# La purge de backup-onedrive.sh ne tourne que le dimanche et le mardi : une
# archive créée un dimanche y a 28 jours au huitième passage, à peu près 30 au
# neuvième (gardée ou non selon la durée du transfert), 35 au dixième — au-delà
# des RETENTION_DAYS que le site annonce. Refaite ici chaque heure, avec un
# seuil de PURGE_MARGIN_HOURS (3) heures sous la borne (RETENTION_DAYS × 24 − 3
# heures), une archive part entre 29 j 21 h et 29 j 22 h d'âge — même quand la
# sauvegarde échoue avant sa purge. La marge couvre un passage qui attend le
# verrou : une sauvegarde du dimanche de plus de 28 min tient le verrou au
# passage de 0 h 17, et sa propre purge ne vient qu'après le transfert ; avec
# une heure seulement, l'archive d'il y a 30 jours dépassait la borne de
# quelques minutes. Un passage manqué (serveur arrêté) se rattrape au suivant. Elle
# passe **avant** les contrôles du miroir des images (dossier, chiffrement,
# dossier vide) : elle ne touche que les archives, et un miroir refusé ne doit pas
# prolonger la conservation annoncée. Un échec de purge ne fait pas échouer la
# synchronisation.
mapfile -t ARCHIVE_DELETE_FLAGS < <(provider_delete_flags "$RCLONE_REMOTE")
rclone delete "$RCLONE_REMOTE:$REMOTE_DIR" \
  --min-age "$((RETENTION_DAYS * 24 - PURGE_MARGIN_HOURS))h" --include "bluegenji-*.tar.age" \
  --include "bluegenji-*.tar.age.uploading" \
  "${ARCHIVE_DELETE_FLAGS[@]}" \
  || echo "[uploads] purge des anciennes archives incomplète." >&2

[[ -d "$UPLOADS_DIR" ]] || die "dossier des images introuvable ($UPLOADS_DIR)"

# Le journal vit à côté de l'app : <app>/public/uploads → <app>/data/…, sauf
# réglage explicite (qui doit alors suivre ACCOUNT_DELETION_JOURNAL_PATH du site).
: "${DELETION_JOURNAL_PATH:=$(dirname "$(dirname "${UPLOADS_DIR%/}")")/data/account-deletions.jsonl}"
# Même règle pour la quarantaine des logos : <app>/data/quarantine.
: "${QUARANTINE_DIR:=$(dirname "$(dirname "${UPLOADS_DIR%/}")")/data/quarantine}"

# --- Chiffrement ---------------------------------------------------------------
# `rclone listremotes --long` rend « nom: type » ; seul un remote `crypt` chiffre.
REMOTE_TYPE="$(rclone listremotes --long 2>/dev/null \
  | awk -v name="$UPLOADS_RCLONE_REMOTE:" '$1 == name { print $2 }')"
# Le nom du remote ne va qu'au journal : le texte du `die` remonte jusqu'au
# statut de la sauvegarde, relu sur Discord (/backup-check, rapport du lundi).
[[ -n "$REMOTE_TYPE" ]] \
  || { echo "[uploads] remote : $UPLOADS_RCLONE_REMOTE" >&2; die "remote rclone des images inconnu (UPLOADS_RCLONE_REMOTE)"; }
if [[ "$REMOTE_TYPE" != "crypt" ]]; then
  die "le remote des images n'est pas chiffré (type $REMOTE_TYPE) — voir doc/backup-onedrive.md"
fi

# Garde-fou du miroir : un dossier vide (chemin changé au redéploiement, disque
# non monté, `public/uploads` recréé par un build) ferait tout effacer du
# distant — et définitivement. Un site en service a toujours au moins une image.
if [[ -z "$(find "$UPLOADS_DIR" -type f -print -quit)" ]]; then
  die "aucun fichier dans $UPLOADS_DIR — synchronisation refusée, elle viderait la sauvegarde"
fi

# Options de suppression définitive du fournisseur réel (OneDrive seulement),
# lu à travers l'enveloppe `crypt`.
mapfile -t PROVIDER_FLAGS < <(provider_delete_flags "$UPLOADS_RCLONE_REMOTE")
DEST="$UPLOADS_RCLONE_REMOTE:$UPLOADS_REMOTE_DIR"

# --min-age 1m : le site écrit ses images sans renommage atomique, un fichier en
# cours d'écriture serait copié tronqué. Ignoré ce passage-ci, il part au suivant
# — et un fichier exclu par filtre n'est jamais supprimé du distant.
rclone sync "$UPLOADS_DIR" "$DEST" \
  --min-age 1m \
  "${PROVIDER_FLAGS[@]}" \
  --transfers 4 --retries 3 --low-level-retries 10 \
  || { echo "[uploads] destination : $DEST" >&2; die "synchronisation des images impossible"; }

# --- Logos en quarantaine -------------------------------------------------------
# Miroir lui aussi, et sans garde-fou de dossier **vide** : le site ne crée le
# dossier qu'au premier masquage, puis y retire les fichiers rétablis ou
# supprimés — un dossier vide est donc une quarantaine vide, et la copie
# distante doit l'être aussi.
#
# Un dossier **absent**, en revanche, ne dit rien : c'est l'état d'une machine
# reconstruite avant qu'on y ait recopié la quarantaine (voir « Restauration »
# dans doc/backup-onedrive.md). Le purger effacerait la seule copie des logos en
# attente de contestation au premier passage horaire — le cas même que cette
# sauvegarde existe pour couvrir. On n'y touche pas.
QUARANTINE_DEST="$UPLOADS_RCLONE_REMOTE:$QUARANTINE_REMOTE_DIR"
if [[ -d "$QUARANTINE_DIR" ]]; then
  rclone sync "$QUARANTINE_DIR" "$QUARANTINE_DEST" \
    --min-age 1m \
    "${PROVIDER_FLAGS[@]}" \
    --retries 3 --low-level-retries 10 \
    || { echo "[uploads] destination : $QUARANTINE_DEST" >&2; die "synchronisation des logos en quarantaine impossible"; }
fi

# --- Journal des suppressions --------------------------------------------------
# Miroir lui aussi : le site l'élague, la copie distante doit l'être avec lui.
# Pas de --min-age : le site l'écrit par renommage, jamais à moitié.
JOURNAL_DEST="$UPLOADS_RCLONE_REMOTE:$DELETION_JOURNAL_REMOTE_DIR/account-deletions.jsonl"
if [[ -f "$DELETION_JOURNAL_PATH" ]]; then
  rclone copyto "$DELETION_JOURNAL_PATH" "$JOURNAL_DEST" \
    "${PROVIDER_FLAGS[@]}" --retries 3 \
    || { echo "[uploads] destination : $JOURNAL_DEST" >&2; die "envoi du journal des suppressions impossible"; }
else
  # Aucune suppression consignée (ou journal retiré) : rien ne doit rester en face.
  rclone deletefile "$JOURNAL_DEST" "${PROVIDER_FLAGS[@]}" >/dev/null 2>&1 || true
fi

log "Images et journal des suppressions synchronisés vers $UPLOADS_RCLONE_REMOTE."
