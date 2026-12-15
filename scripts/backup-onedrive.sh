#!/usr/bin/env bash
#
# Sauvegarde chiffrée des bases BlueGenji vers le stockage distant.
#
# Le nom du fichier est historique (le cron de production l'appelle ainsi) : le
# stockage est celui du remote rclone configuré, quel que soit son fournisseur.
#
# Couvre les deux bases — le SQLite du bot et le MySQL du site — puis, si
# UPLOADS_DIR est renseigné, les images téléversées du site (miroir incrémental,
# hors archive : voir sync-uploads-onedrive.sh). Le résultat est
# déposé dans un fichier de statut que le bot relit pour son rapport hebdomadaire
# (voir src/backup/backupStatus.ts) : le script reste ainsi indépendant du bot,
# et une sauvegarde continue même si le process Discord est arrêté.
#
# Configuration : scripts/backup-onedrive.env (voir .env.example du même nom).

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CONFIG_FILE="${BACKUP_CONFIG:-$SCRIPT_DIR/backup-onedrive.env}"

# Attente du verrou d'exécution et statut passés par l'environnement (le bot
# passe 0 et le statut qu'il relira) : gardés avant la configuration, qui ne
# doit ni faire attendre le bot ni lui faire relire un autre statut.
LOCK_WAIT_FROM_ENV="${BACKUP_LOCK_WAIT_S-}"
STATUS_FILE_FROM_ENV="${STATUS_FILE-}"
if [[ -f "$CONFIG_FILE" ]]; then
  # shellcheck disable=SC1090
  source "$CONFIG_FILE"
fi
[[ -n "$LOCK_WAIT_FROM_ENV" ]] && BACKUP_LOCK_WAIT_S="$LOCK_WAIT_FROM_ENV"
[[ -n "$STATUS_FILE_FROM_ENV" ]] && STATUS_FILE="$STATUS_FILE_FROM_ENV"
# shellcheck source=rclone-backend.sh
source "$SCRIPT_DIR/rclone-backend.sh"

# Repli aligné sur celui du bot (`src/bdd/Bdd.ts`) : un chemin de secours qui
# désigne une autre base que celle qui tourne sauvegarderait le mauvais
# fichier sans rien signaler. L'ancien pointait vers `/home/pi/...`, chemin
# en dur d'une ancienne installation : le bot et le site tournent toujours sur
# un Raspberry Pi (à Caen), mais rien ne garantit ce chemin-là.
: "${BDD_PATH:=./data/database.sqlite}"
: "${RCLONE_REMOTE:=onedrive}" # défaut historique ; la configuration le fixe
: "${REMOTE_DIR:=BlueGenji/backups}"
: "${AGE_RECIPIENTS_FILE:=$SCRIPT_DIR/backup-recipients.txt}"
# 30 jours : c'est la durée que la politique de confidentialité du site annonce
# (`BACKUP_RETENTION_DAYS`, appbluegenji `lib/shared/account-deletion-journal.ts`).
# La changer ici sans la changer là-bas rendrait la page fausse.
: "${RETENTION_DAYS:=30}"
: "${STATUS_FILE:=/var/lib/bluegenji/backup-status.json}"
# Historique des statuts, une ligne JSON par exécution : le rapport du lundi y
# relit les échecs depuis le précédent, que le dernier statut écraserait (deux
# sauvegardes par semaine).
: "${STATUS_HISTORY_FILE:=${STATUS_FILE%.json}-history.jsonl}"
: "${MYSQL_DEFAULTS_FILE:=}"
: "${DB_DATABASE:=}"
: "${UPLOADS_DIR:=}"
# Attente du verrou d'exécution, en secondes (voir plus bas) : le cron attend
# qu'une sauvegarde lancée par `/backup-now` finisse ; le bot passe 0, et la
# valeur de l'environnement l'emporte sur celle de la configuration.
: "${BACKUP_LOCK_WAIT_S:=1800}"
[[ "$BACKUP_LOCK_WAIT_S" =~ ^[0-9]+$ ]] || BACKUP_LOCK_WAIT_S=1800
# Code de sortie d'une exécution qui n'a pas obtenu le verrou (EX_TEMPFAIL) :
# rien n'a été fait, aucun statut n'est écrit. `BUSY_EXIT_CODE` du bot.
BUSY_EXIT_CODE=75

# Une seule exécution à la fois, cron et `/backup-now` confondus : deux
# exécutions simultanées enverraient la même archive du jour en même temps,
# et l'une pourrait relire le statut de l'autre. Verrou pris sur le dossier du
# script (le même pour le cron et le bot), sans fichier de verrou à côté — pas
# sur le script : un déploiement le réécrit (nouveau fichier), et une exécution
# lancée ensuite prendrait un autre verrou que celle qui tourne encore. Un
# `STATUS_FILE` rangé dans ce même dossier ne bloque pas le marqueur ni
# l'historique : leur verrou, alors le même, est déjà tenu (`run_lock_covers`).
# Tenu jusqu'à la sortie — par les enfants aussi (`rclone`, `age`) : il ne se
# libère qu'une fois le dernier processus de l'exécution parti. Avant le
# dossier de travail et le marqueur : une exécution refusée ne laisse rien.
# Sans `flock` (machine incomplète), l'exécution part quand même.
RUN_LOCKED=0
RUN_LOCK_ID=""
# Vrai si le dossier `$1` est celui du verrou d'exécution, déjà tenu : le
# reverrouiller par un autre descripteur attendrait ce verrou-là, jamais rendu.
run_lock_covers() {
  [[ "$RUN_LOCKED" == 1 && -n "$RUN_LOCK_ID" ]] \
    && [[ "$(stat -L -c '%d:%i' -- "$1" 2>/dev/null || true)" == "$RUN_LOCK_ID" ]]
}
if command -v flock >/dev/null 2>&1; then
  exec 7<"$SCRIPT_DIR"
  if (( BACKUP_LOCK_WAIT_S == 0 )); then
    flock -n 7 || { echo "[backup] une autre sauvegarde est en cours : rien n'est lancé." >&2; exit "$BUSY_EXIT_CODE"; }
  else
    flock -w "$BACKUP_LOCK_WAIT_S" 7 \
      || { echo "[backup] une autre sauvegarde tient le verrou depuis plus de $BACKUP_LOCK_WAIT_S s : rien n'est lancé." >&2; exit "$BUSY_EXIT_CODE"; }
  fi
  RUN_LOCKED=1
  RUN_LOCK_ID="$(stat -L -c '%d:%i' -- "$SCRIPT_DIR" 2>/dev/null || true)"
else
  echo "[backup] flock absent : exécutions simultanées non exclues." >&2
fi

# Dossier de travail à nom reconnaissable : il porte les bases **en clair**
# (snapshot SQLite, dump MySQL) jusqu'au chiffrement, et seul le `trap EXIT`
# l'efface. Une exécution tuée sans repasser par sa sortie (`SIGKILL` du délai
# de `/backup-now`, redémarrage du bot, manque de mémoire) le laisserait : la
# suivante efface ceux de ce compte, verrou d'exécution tenu — donc aucune
# autre exécution vivante. Sans `flock`, rien n'est effacé (une exécution
# simultanée pourrait s'en servir encore).
WORK_PARENT="${TMPDIR:-/tmp}"
WORK_PREFIX="bluegenji-backup."
if (( RUN_LOCKED == 1 )); then
  find "$WORK_PARENT" -mindepth 1 -maxdepth 1 -type d -name "${WORK_PREFIX}*" -user "$(id -u)" \
    -exec rm -rf -- {} + 2>/dev/null \
    || echo "[backup] dossiers de travail d'exécutions interrompues non effacés." >&2
fi

STAMP="$(date +%Y-%m-%d)"
WORK_DIR="$(mktemp -d "$WORK_PARENT/${WORK_PREFIX}XXXXXXXXXX")"
ARCHIVE="$WORK_DIR/bluegenji-$STAMP.tar"
# Marqueur de sauvegarde en cours, à côté du statut (`runningMarkerPath` du bot) :
# le rapport du lundi 4 h ne prend pas une sauvegarde du dimanche soir encore en
# cours pour une sauvegarde manquée. Une ligne par exécution en cours (date ISO de
# son départ, puis son PID), ajoutée au départ et retirée à la sortie, quelle
# qu'elle soit, sous verrou : deux exécutions qui se chevauchent (lancement manuel
# pendant le cron), dans un ordre ou dans l'autre, ne retirent jamais que leur
# propre ligne — le fichier disparaît avec la dernière. Une exécution tuée sans
# repasser par sa sortie (manque de mémoire, redémarrage) laisse sa ligne : la
# suivante l'efface en ajoutant la sienne, et le bot l'ignore (PID mort). Le verrou
# est pris sur le dossier du marqueur, sans fichier de verrou à côté ; sans `flock`
# (machine incomplète), l'écriture reste tentée.
RUNNING_FILE="$STATUS_FILE.running"
RUNNING_LINE="$(date --iso-8601=seconds) $$"
with_running_lock() {
  (
    if command -v flock >/dev/null 2>&1 && ! run_lock_covers "$(dirname "$RUNNING_FILE")"; then
      flock -w 10 9 || exit 1
    fi
    "$@"
  ) 9<"$(dirname "$RUNNING_FILE")"
}
# Une ligne dont le PID ne tourne plus (ni `/proc/<pid>`, ni `kill -0`) est effacée ;
# une ligne sans PID (script antérieur) ne vit que douze heures (`RUNNING_MAX_AGE_MS`
# du bot), une ligne illisible est effacée.
RUNNING_MAX_AGE_S=$((12 * 60 * 60))
running_line_alive() {
  local pid="${1##* }"
  if [[ "$pid" == "$1" ]]; then
    local started
    started="$(date -d "$1" +%s 2>/dev/null)" || return 1
    (( $(date +%s) - started < RUNNING_MAX_AGE_S ))
    return
  fi
  [[ "$pid" =~ ^[0-9]+$ ]] || return 1
  [[ -d "/proc/$pid" ]] || kill -0 "$pid" 2>/dev/null
}
# Fichier temporaire à côté de `$1`, créé par `mktemp` (nom imprévisible, jamais un
# lien suivi). Il reprend les droits et le groupe du fichier qu'il remplacera (réglés
# par l'exploitant pour que le bot, sous un autre compte, le lise), lus d'un seul
# `stat` qui ne suit pas les liens : un lien posé entre-temps n'en prête pas les siens.
# Sans fichier ordinaire existant, ou si son groupe ne peut pas être repris (le bot ne
# le lirait plus), ceux que l'umask lui donnerait. Le bot le relit après le `mv`.
sibling_tmp() {
  local tmp kind mode group
  tmp="$(mktemp "$1.tmp.XXXXXXXX")" || return 1
  IFS='|' read -r kind mode group < <(stat -c '%F|%a|%g' -- "$1" 2>/dev/null || true) || true
  if [[ "$kind" == "regular file" || "$kind" == "regular empty file" ]]     && chgrp "$group" "$tmp" 2>/dev/null; then
    chmod "$mode" "$tmp" || { rm -f "$tmp"; return 1; }
  else
    if [[ "$kind" == regular* ]]; then
      echo "[backup] groupe de $(basename "$1") non repris : droits par défaut." >&2
    fi
    chmod "$(printf '%o' $(( 0666 & ~0$(umask) )))" "$tmp" || { rm -f "$tmp"; return 1; }
  fi
  printf '%s' "$tmp"
}
# Le marqueur est toujours réécrit en entier dans un temporaire puis renommé : aucun
# `>` ni `>>` sur le marqueur lui-même, qui suivrait un lien posé à sa place.
add_running_line() {
  local tmp line
  tmp="$(sibling_tmp "$RUNNING_FILE")" || return 1
  if [[ -f "$RUNNING_FILE" && ! -L "$RUNNING_FILE" ]]; then
    while IFS= read -r line || [[ -n "$line" ]]; do
      [[ -z "$line" ]] && continue
      if running_line_alive "$line"; then printf '%s\n' "$line" >> "$tmp"; fi
    done < "$RUNNING_FILE"
  fi
  printf '%s\n' "$RUNNING_LINE" >> "$tmp"
  mv -f -T "$tmp" "$RUNNING_FILE"
}
remove_running_line() {
  if [[ ! -f "$RUNNING_FILE" || -L "$RUNNING_FILE" ]]; then rm -f "$RUNNING_FILE"; return 0; fi
  local tmp
  tmp="$(sibling_tmp "$RUNNING_FILE")" || return 1
  grep -vxF -- "$RUNNING_LINE" "$RUNNING_FILE" >> "$tmp" || true
  if [[ -s "$tmp" ]]; then
    mv -f -T "$tmp" "$RUNNING_FILE"
  else
    rm -f "$tmp" "$RUNNING_FILE"
  fi
}
release_running_marker() {
  with_running_lock remove_running_line 2>/dev/null || true
}
trap 'rm -rf "$WORK_DIR"; release_running_marker' EXIT
{ mkdir -p "$(dirname "$RUNNING_FILE")" && with_running_lock add_running_line; } 2>/dev/null \
  || echo "[backup] marqueur de sauvegarde en cours non écrit." >&2

# Chemin de l'historique écrit dans le statut : le bot relit celui-là au lieu de le
# recalculer. Un chemin qui casserait le JSON (guillemet, antislash, contrôle) n'y
# figure pas : le bot retombe alors sur son propre calcul, comme avant.
STATUS_HISTORY_JSON="$STATUS_HISTORY_FILE"
if [[ "$(printf '%s' "$STATUS_HISTORY_JSON" | tr -d '\000-\037\\"')" != "$STATUS_HISTORY_JSON" ]]; then
  STATUS_HISTORY_JSON=""
fi

# Le statut est écrit quoi qu'il arrive : une panne silencieuse est pire qu'une
# panne signalée, et c'est la seule trace que le bot saura relire.
STATUS_OK=false
STATUS_ERROR=""
STATUS_PARTS=""
STATUS_SIZE=0
# `true` une fois l'archive du jour mise en place sur le stockage (étape 4) :
# un échec ensuite (images, délai) a tout de même remplacé l'archive du jour,
# et le bot le dit. `null` (inconnu) si la mise en place elle-même échoue :
# le stockage a pu effacer l'archive du jour déjà présente avant d'y renommer
# la nouvelle (rclone efface la destination puis déplace), et le bot dit
# qu'elle a pu être remplacée ou effacée.
STATUS_ARCHIVE_SENT=false

# Lignes gardées dans l'historique : un peu plus de deux mois.
STATUS_HISTORY_LINES=20

# Statut écrit sans temporaire (dossier plein, ou fermé à ce compte), seulement si aucun
# autre compte ne peut écrire dans son dossier (ni groupe ni autres, `-perm /022`) : nul
# ne peut alors y poser un lien (vers une FIFO, un périphérique) entre la vérification
# et l'écriture. Dossier ouvert à ce compte : statut retiré puis recréé en exclusif
# (`set -C`). Dossier fermé : statut existant, ordinaire, réécrit en place. Sinon rien
# n'est écrit (et le dit). Jamais d'arrêt du script (`set -e`) : tout échec rend 1.
status_fallback() {
  local dir
  dir="$(dirname "$STATUS_FILE")"
  if [[ ! -d "$dir" || -L "$dir" ]] || [[ -n "$(find "$dir" -maxdepth 0 -perm /022 2>/dev/null)" ]]; then
    cat > /dev/null
    return 1
  fi
  if [[ -w "$dir" ]]; then
    rm -f -- "$STATUS_FILE" 2>/dev/null || { cat > /dev/null; return 1; }
    ( set -C; cat > "$STATUS_FILE" )
  elif [[ -f "$STATUS_FILE" && ! -L "$STATUS_FILE" && -w "$STATUS_FILE" ]]; then
    cat > "$STATUS_FILE"
  else
    cat > /dev/null
    return 1
  fi
}

write_status() {
  mkdir -p "$(dirname "$STATUS_FILE")" "$(dirname "$STATUS_HISTORY_FILE")" 2>/dev/null || true
  local now
  now="$(date --iso-8601=seconds)"
  # Écrit dans un temporaire `mktemp` puis renommé : jamais `>` sur le statut, qui
  # suivrait un lien posé à sa place, et le bot ne lit jamais un statut à moitié écrit.
  # Sans temporaire (dossier plein ou fermé) : `status_fallback`.
  local status_tmp
  status_tmp="$(sibling_tmp "$STATUS_FILE")" || status_tmp=""
  {
    cat <<JSON
{
  "date": "$now",
  "ok": $STATUS_OK,
  "remote": "$RCLONE_REMOTE:$REMOTE_DIR/bluegenji-$STAMP.tar.age",
  "sizeBytes": $STATUS_SIZE,
  "parts": "$STATUS_PARTS",
  "error": "$STATUS_ERROR",
  "archiveSent": ${STATUS_ARCHIVE_SENT:-false},
  "historyFile": "$STATUS_HISTORY_JSON"
}
JSON
  } | if [[ -n "$status_tmp" ]]; then
    cat > "$status_tmp" && mv -f -T "$status_tmp" "$STATUS_FILE" || { rm -f "$status_tmp"; false; }
  else
    status_fallback
  fi || echo "[backup] statut non écrit." >&2
  # Au mieux : un historique qui ne s'écrit pas ne fait pas échouer la sauvegarde.
  # L'ajout et l'élagage forment un tout sous verrou (pris sur le dossier de
  # l'historique, sans fichier de verrou à côté) : deux exécutions qui se
  # chevauchent (lancement manuel pendant le cron) ne perdent aucune ligne
  # d'échec. Sans `flock` (machine incomplète), l'écriture reste tentée.
  {
    (
      if command -v flock >/dev/null 2>&1 && ! run_lock_covers "$(dirname "$STATUS_HISTORY_FILE")"; then
        flock -w 30 8 || exit 1
      fi
      # Réécrit dans un temporaire `mktemp` puis renommé : jamais `>>` sur l'historique,
      # qui suivrait un lien posé à sa place.
      tmp="$(sibling_tmp "$STATUS_HISTORY_FILE")" || exit 1
      { if [[ -f "$STATUS_HISTORY_FILE" && ! -L "$STATUS_HISTORY_FILE" ]]; then
          tail -n "$((STATUS_HISTORY_LINES - 1))" "$STATUS_HISTORY_FILE"
        fi
        printf '{"date":"%s","ok":%s,"error":"%s"}\n' "$now" "$STATUS_OK" "$STATUS_ERROR"
      } >> "$tmp" && mv -f -T "$tmp" "$STATUS_HISTORY_FILE" || { rm -f "$tmp"; exit 1; }
    ) 8<"$(dirname "$STATUS_HISTORY_FILE")"
  } || echo "[backup] historique des statuts non écrit." >&2
}

# Texte d'erreur du statut, relu tel quel sur Discord (/backup-check, rapport
# du lundi) : un chemin absolu (en début de texte, après une espace, « ( », « = »
# ou un guillemet) n'y garde que son dernier élément (ni compte ni dossier
# d'installation) — le journal, lui, garde la cause complète. Seul le texte
# jusqu'à une espace est réduit : les chemins de la configuration n'en
# contiennent pas. Aucune cause ne cite un nom de remote : il ne va qu'au
# journal.
# Antislash, guillemet et caractères de contrôle (tabulation, retour chariot
# d'une sortie rclone) casseraient le JSON, et un JSON invalide ferait
# afficher au bot « aucune sauvegarde » au lieu de la vraie cause de l'échec
# — ou retirerait l'échec de l'historique relu par le rapport du lundi.
status_text() {
  printf '%s' "$1" | tr '\n\r\t' '   ' \
    | sed -E 's#(^|[ (='\''"])/([^ ()]*/)?([^/ ()]+)/?#\1\3#g' \
    | tr -d '\000-\037\\"'
}

fail() {
  STATUS_ERROR="$(status_text "$1")"
  # La cause part au journal d'abord : un statut impossible à écrire ne la tait pas.
  echo "[backup] ÉCHEC : $1" >&2
  write_status || true
  exit 1
}

# Un nombre de jours, au moins 1 : 0 ou une valeur négative donnerait un seuil
# négatif à la purge, qui effacerait alors toutes les archives.
[[ "$RETENTION_DAYS" =~ ^[1-9][0-9]*$ ]] || fail "RETENTION_DAYS invalide ($RETENTION_DAYS) : un nombre de jours, au moins 1"
# Marge des purges sous la borne, la même que sync-uploads-onedrive.sh.
PURGE_MARGIN_HOURS=3

# --- 0. Dépendances -----------------------------------------------------------
# Vérifiées avant tout travail : un binaire manquant doit produire un statut
# lisible, pas un `command not found` qui sort du script sans rien écrire.
for binary in sqlite3 tar age rclone; do
  command -v "$binary" >/dev/null 2>&1 || fail "binaire manquant : $binary"
done

# --- 0 bis. Chiffrement post-quantique ---------------------------------------
# L'archive porte le dump complet du site et part chez un tiers : chiffrée pour
# une clé classique (X25519), une copie prise aujourd'hui serait lisible demain
# par un ordinateur quantique. Seules les clés hybrides ML-KEM-768 + X25519
# d'age (`age1pq1…`, age 1.3.0 au moins) sont acceptées, sans exception : aucun
# réglage ne rouvre le chiffrement classique. Vérifié avant tout travail, pour
# qu'une mauvaise configuration laisse un statut lisible et rien en clair.
AGE_PQ_MIN_VERSION="1.3.0"

# `age --version` rend « v1.4.0 » (binaire officiel) ; une version illisible
# (paquet de distribution « (devel) », sortie vide) est refusée, comme une
# préversion (« v1.3.0-rc.1 ») : seul le format définitif des clés est sûr.
age_version_supports_pq() {
  local version="${1#v}"
  [[ "$version" =~ ^([0-9]+)\.([0-9]+)\.[0-9]+$ ]] || return 1
  local major=$((10#${BASH_REMATCH[1]})) minor=$((10#${BASH_REMATCH[2]}))
  (( major > 1 || (major == 1 && minor >= 3) ))
}

# Chaque ligne utile du fichier des destinataires doit être une clé `age1pq1…`
# (alphabet bech32) ; commentaires (`#`) et lignes vides sont ignorés, comme par
# age. Le refus cite le numéro de la ligne, jamais son contenu (le chemin du
# fichier ne va qu'au journal : voir status_text).
# Le fichier est lu **une seule fois** : copié dans le dossier de travail, la
# copie est validée puis c'est elle que `age` reçoit — une modification du
# fichier d'origine entre le contrôle et le chiffrement (minutes plus tard)
# ne peut donc pas faire chiffrer pour des clés que le contrôle n'a pas vues.
check_pq_recipients() {
  local line number=0 count=0
  while IFS= read -r line || [[ -n "$line" ]]; do
    number=$((number + 1))
    line="${line%$'\r'}"
    [[ -z "$line" || "$line" == "#"* ]] && continue
    [[ "$line" =~ ^age1pq1[02-9ac-hj-np-z]+$ ]] \
      || fail "destinataire non post-quantique ($AGE_RECIPIENTS_FILE, ligne $number) : seules les clés age1pq1 sont acceptées — voir doc/backup-onedrive.md"
    count=$((count + 1))
  done < "$PQ_RECIPIENTS_COPY"
  (( count > 0 )) || fail "aucune clé de chiffrement dans $AGE_RECIPIENTS_FILE"
}

AGE_VERSION="$(age --version 2>/dev/null | head -n 1 | tr -d '\r' | cut -c 1-40)" || AGE_VERSION=""
age_version_supports_pq "$AGE_VERSION" \
  || fail "age ${AGE_VERSION:-de version illisible} refusé : $AGE_PQ_MIN_VERSION au moins pour les clés post-quantiques — voir doc/backup-onedrive.md"
[[ -f "$AGE_RECIPIENTS_FILE" ]] || fail "clé de chiffrement absente ($AGE_RECIPIENTS_FILE)"
PQ_RECIPIENTS_COPY="$WORK_DIR/recipients.txt"
cp "$AGE_RECIPIENTS_FILE" "$PQ_RECIPIENTS_COPY" || fail "clé de chiffrement illisible ($AGE_RECIPIENTS_FILE)"
check_pq_recipients

# --- 1. Snapshot SQLite -------------------------------------------------------
# `.backup` (et non une copie fichier) : la base est lue pendant que le bot écrit.
[[ -f "$BDD_PATH" ]] || fail "base SQLite introuvable ($BDD_PATH)"
sqlite3 "$BDD_PATH" ".backup '$WORK_DIR/database.sqlite'" \
  || fail "snapshot SQLite impossible"
STATUS_PARTS="sqlite"

# --- 2. Dump MySQL du site ----------------------------------------------------
# Optionnel : sans identifiants configurés, la sauvegarde du bot part quand même.
if [[ -n "$MYSQL_DEFAULTS_FILE" && -n "$DB_DATABASE" ]]; then
  [[ -f "$MYSQL_DEFAULTS_FILE" ]] || fail "fichier d'identifiants MySQL introuvable ($MYSQL_DEFAULTS_FILE)"
  # --single-transaction : dump cohérent sans verrouiller le site en écriture.
  mysqldump --defaults-extra-file="$MYSQL_DEFAULTS_FILE" \
    --single-transaction --quick --routines --events \
    "$DB_DATABASE" > "$WORK_DIR/appbluegenji.sql" \
    || fail "mysqldump a échoué sur $DB_DATABASE"
  STATUS_PARTS="$STATUS_PARTS+mysql"
else
  echo "[backup] MySQL non configuré — seule la base du bot est sauvegardée."
fi

# --- 3. Archive + chiffrement -------------------------------------------------
CONTENTS=(database.sqlite)
[[ -f "$WORK_DIR/appbluegenji.sql" ]] && CONTENTS+=(appbluegenji.sql)
tar -cf "$ARCHIVE" -C "$WORK_DIR" "${CONTENTS[@]}" \
  || fail "création de l'archive impossible"
# Bases en clair effacées dès qu'elles sont dans l'archive : l'envoi et les
# images durent des minutes, et un arrêt brutal entre-temps ne les laisse pas.
rm -f "$WORK_DIR/database.sqlite" "$WORK_DIR/appbluegenji.sql"

# Destinataires post-quantiques et version d'age déjà vérifiés (0 bis).
age --encrypt --recipients-file "$PQ_RECIPIENTS_COPY" \
  --output "$ARCHIVE.age" "$ARCHIVE" \
  || fail "chiffrement age impossible"
rm -f "$ARCHIVE"

STATUS_SIZE="$(stat -c %s "$ARCHIVE.age")"

# --- 4. Envoi vers le stockage distant ---------------------------------------
# Envoyée sous un nom provisoire, puis renommée sur le stockage : une
# exécution interrompue en plein envoi (délai de `/backup-now`, coupure) ne
# laisse jamais une archive du jour tronquée à la place de la bonne — seul le
# provisoire reste, purgé avec les archives (étape 5). Le renommage est fait
# par le stockage (`moveto`, côté serveur), sans renvoyer l'archive.
# Suppression définitive (voir l'étape 5) **aussi** ici : sur OneDrive,
# `copyto` sur un provisoire resté là et `moveto` sur l'archive du jour déjà
# présente (cron puis `/backup-now`, ou deux `/backup-now` le même jour)
# effacent la copie remplacée — sans `--onedrive-hard-delete
# --onedrive-no-versions`, elle irait à la corbeille ou aux versions et
# survivrait aux 30 jours annoncés.
mapfile -t DELETE_FLAGS < <(provider_delete_flags "$RCLONE_REMOTE")
REMOTE_ARCHIVE="bluegenji-$STAMP.tar.age"
rclone copyto "$ARCHIVE.age" "$RCLONE_REMOTE:$REMOTE_DIR/$REMOTE_ARCHIVE.uploading" \
  --retries 3 --low-level-retries 10 \
  "${DELETE_FLAGS[@]}" \
  || { echo "[backup] destination : $RCLONE_REMOTE:$REMOTE_DIR" >&2; fail "envoi rclone de l'archive impossible"; }
rclone moveto "$RCLONE_REMOTE:$REMOTE_DIR/$REMOTE_ARCHIVE.uploading" "$RCLONE_REMOTE:$REMOTE_DIR/$REMOTE_ARCHIVE" \
  --retries 3 --low-level-retries 10 \
  "${DELETE_FLAGS[@]}" \
  || { STATUS_ARCHIVE_SENT=null; echo "[backup] destination : $RCLONE_REMOTE:$REMOTE_DIR" >&2; fail "mise en place de l'archive envoyée impossible"; }
STATUS_ARCHIVE_SENT=true

# --- 5. Rétention -------------------------------------------------------------
# Un échec de purge ne doit pas invalider une sauvegarde déjà envoyée.
# Suppression définitive : sur OneDrive, `--onedrive-hard-delete` évite la
# corbeille, qui garderait l'archive purgée 30 jours de plus — la durée annoncée
# serait fausse d'autant. Ailleurs (Nextcloud/WebDAV), aucune option n'y peut
# rien : corbeille et versions se coupent côté serveur (doc/backup-onedrive.md).
# Même seuil que la purge horaire (sync-uploads-onedrive.sh) : PURGE_MARGIN_HOURS
# heures sous RETENTION_DAYS jours, pour qu'aucune archive ne dépasse la durée
# annoncée, même quand un passage attend le verrou.
rclone delete "$RCLONE_REMOTE:$REMOTE_DIR" \
  --min-age "$((RETENTION_DAYS * 24 - PURGE_MARGIN_HOURS))h" --include "bluegenji-*.tar.age" \
  --include "bluegenji-*.tar.age.uploading" \
  "${DELETE_FLAGS[@]}" \
  || echo "[backup] purge des anciennes sauvegardes incomplète." >&2

# --- 6. Images du site --------------------------------------------------------
# Après l'archive, et non avant : une panne du stockage côté images ne doit pas
# priver la sauvegarde des bases. L'échec est tout de même porté
# au statut — le cron horaire qui fait le gros du travail n'a, lui, aucun autre
# moyen d'être remarqué que ce rapport du lundi.
if [[ -n "$UPLOADS_DIR" ]]; then
  UPLOADS_LOG="$WORK_DIR/uploads.log"
  if BACKUP_CONFIG="$CONFIG_FILE" "$SCRIPT_DIR/sync-uploads-onedrive.sh" >"$UPLOADS_LOG" 2>&1; then
    STATUS_PARTS="$STATUS_PARTS+images"
    cat "$UPLOADS_LOG"
  else
    cat "$UPLOADS_LOG" >&2
    fail "bases envoyées, mais images non synchronisées : $(grep -m1 'ÉCHEC' "$UPLOADS_LOG" | sed 's/^\[uploads\] ÉCHEC : //' || echo 'cause inconnue')"
  fi
else
  echo "[backup] UPLOADS_DIR non configuré — images du site non sauvegardées."
fi

STATUS_OK=true
write_status
# Une archive de quelques centaines de kilo-octets s'affichait « 0 Mo », ce qui
# se lit comme un échec alors que la sauvegarde est bonne.
if [[ "$STATUS_SIZE" -ge 1048576 ]]; then
  SIZE_TEXT="$((STATUS_SIZE / 1048576)) Mo"
else
  SIZE_TEXT="$((STATUS_SIZE / 1024)) Ko"
fi
echo "[backup] Sauvegarde $STATUS_PARTS envoyée ($SIZE_TEXT)."
