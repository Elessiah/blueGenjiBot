# `/backup-now` — mécanique interne

Partie publique : `doc/backup-onedrive.md`, « Sauvegarde à la demande ». Ici, le détail et le pourquoi (jamais dans `doc/`, servi sur `/bot/docs`).

## Lancement (`src/backup/backupNow.ts`)

- Script : `<cwd du bot>/scripts/backup-onedrive.sh`, configuration `BACKUP_ONEDRIVE_ENV` / `BACKUP_CONFIG` / `scripts/backup-onedrive.env`, passée par `BACKUP_CONFIG`.
- `spawn` sans shell, argv vide, `detached` (groupe de processus), env = `commandEnv()` (PATH figé, `RCLONE_*`) + `BACKUP_CONFIG`, `STATUS_FILE`, `BACKUP_LOCK_WAIT_S=0`. stdout/stderr → pm2 seulement (`[backup-now]`, lignes et volume bornés).
- **Chemin du statut** : le `STATUS_FILE` passé par l'environnement l'emporte sur celui de la configuration (gardé avant le `source`, comme `BACKUP_LOCK_WAIT_S`) : le script écrit toujours le statut que le bot relira. Pour choisir ce chemin, le bot lit le `STATUS_FILE` de la configuration (celui du cron, donc du marqueur `.running`) (`parseEnvFile`, `resolveScriptPath`) ; sinon `BACKUP_STATUS_PATH`, sinon `/var/lib/bluegenji/backup-status.json`. Un écart avec `BACKUP_STATUS_PATH`, ou une valeur non résoluble, est signalé dans pm2. Sans cela, chaque sauvegarde finirait « sans statut » et l'exclusion avec `/restore-backup` lirait le mauvais marqueur.
- Statut accepté seulement s'il est daté d'après le lancement (à la seconde) et différent de celui relu avant le départ.

## Exclusions

- Verrou en mémoire `operationLock.ts` (`backup` / `restore`), pris de façon synchrone.
- Marqueur du cron `<statut>.running` (PID vivant), relu au départ de `/backup-now` et deux fois par `/restore-backup` (à la réservation, puis juste avant d'écraser la base ; un marqueur illisible au second contrôle annule sans parler d'échec).
- **Verrou d'exécution du script** : `flock` sur le dossier du script (fd 7). Pas sur le script lui-même : un déploiement le réécrit (nouvel inode), et une exécution lancée ensuite prendrait un autre verrou que celle qui tourne encore (puis effacerait son dossier de travail). Le marqueur et l'historique verrouillent leur propre dossier ; si c'est celui du script (`STATUS_FILE` dans `scripts/`), `run_lock_covers` (même `%d:%i`) saute ce second verrou, déjà tenu par fd 7 — un autre descripteur l'attendrait. Tenu jusqu'à la sortie du dernier processus de l'exécution. Le cron attend jusqu'à `BACKUP_LOCK_WAIT_S` (1800 s) ; le bot passe 0 par l'environnement (gardé avant le `source` de la configuration, il l'emporte) → sortie `75` (`BUSY_EXIT_CODE`) sans statut, issue `busy`, quota rendu.
- Restauration et cron : la base est remplacée **atomiquement** (`replaceFileAtomically` : copie dans un temporaire voisin aux droits de la base, puis `rename`). Un `sqlite3 .backup` qui partirait pendant la restauration lit l'ancienne base entière ou la nouvelle entière.

## Quota, délai

- Quota 10 min en mémoire, réservé avant toute attente, rendu sur refus (script absent, cron en cours), échec de lancement et `busy`. Justification : commande au seul propriétaire, processus unique. Un redémarrage du bot arrête aussi la sauvegarde (pm2 tue l'arbre de processus, `detached` n'y change rien) : rien ne survit au redémarrage, il n'y a donc rien à rattraper.
- Délai 20 min : `SIGTERM` au groupe (le `trap EXIT` retire la ligne du marqueur), `SIGKILL` 10 s après, exécution rendue en échec 10 s plus tard même sans `close`. Le PID d'un script toujours vivant ensuite est gardé : tant qu'il tourne, un nouveau `/backup-now` est refusé comme « déjà en cours » (et le PID va dans pm2). Ce refus est `stuck` (texte dédié : aucun résultat ne viendra). Le PID n'est tenu pour le script que si `/proc/<pid>/cmdline` nomme `backup-onedrive.sh` (`isBackupScriptAlive`) : un PID recyclé par un autre processus ne bloque plus `/backup-now` ; sans `/proc` lisible, le seul test de vie. Chaque rappel de minuteur a sa propre garde.
- Dossier de travail `$TMPDIR/bluegenji-backup.XXXXXXXXXX` : il porte les bases en clair jusqu'à la création du tar (effacées aussitôt après), le tar en clair jusqu'au chiffrement, et seul le `trap EXIT` l'efface. `/restore-backup` : `bluegenji-restore-*` de ce compte effacés au démarrage du bot et avant chaque restauration (`restoreTempDirs.ts`). Après un `SIGKILL` (délai, pm2, OOM), l'exécution suivante efface ceux de son compte, verrou d'exécution tenu (aucune autre exécution vivante) ; sans `flock`, rien.
- Envoi `rclone copyto` vers `….tar.age.uploading` puis `rclone moveto` côté serveur, tous deux avec `provider_delete_flags` (sur OneDrive, la copie remplacée irait sinon en corbeille ou en version, au-delà des 30 jours) : un arrêt en plein envoi ne tronque jamais l'archive du jour. Le statut porte `archiveSent` : `true` archive en place, `false` rien de remplacé, `null` renommage échoué (rclone efface la destination **puis** déplace : l'archive du jour a pu disparaître, la nouvelle reste en `.uploading`). Un échec après l'envoi répond « c'est désormais l'archive du jour », `null`, un arrêt forcé ou un statut absent « a pu être remplacée ou effacée ». Le provisoire est purgé par les deux purges (`--include "bluegenji-*.tar.age.uploading"`), il n'est vu ni par `/restore-backup` ni par `/backup-check` (motifs ancrés).

## Réponse Discord

Différée et éphémère ; au-delà de 14 min (jeton de 15 min) ou si la modification échoue, message privé au propriétaire. Journal Discord anonyme ; pm2 nomme le compte.
