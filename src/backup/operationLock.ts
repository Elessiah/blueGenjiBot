/**
 * Exclusion mutuelle, dans le processus du bot, des opérations lourdes sur les
 * sauvegardes : `/backup-now` (lancement du script) et `/restore-backup`
 * (remplacement de la base). Une restauration pendant une sauvegarde
 * archiverait une base à moitié remplacée ; une sauvegarde pendant une
 * restauration, l'inverse.
 *
 * Le verrou est en mémoire : il disparaît avec le processus, jamais périmé
 * après un redémarrage. Une sauvegarde du cron système, lancée hors du bot,
 * se voit par le marqueur du script (`readRunningSince`), pas par ce verrou.
 */

/** Opération en cours : sauvegarde lancée par `/backup-now`, ou restauration. */
export type BackupOperation = "backup" | "restore";

let active: BackupOperation | null = null;

/**
 * Prend le verrou, de façon synchrone (aucune attente entre le test et la
 * prise : deux commandes simultanées ne passent jamais toutes deux).
 * @param operation Opération qui demande le verrou.
 * @returns `null` si le verrou est pris ; sinon l'opération qui le tient déjà.
 */
export function tryBeginOperation(operation: BackupOperation): BackupOperation | null {
  if (active !== null) {
    return active;
  }
  active = operation;
  return null;
}

/**
 * Rend le verrou, seulement s'il est tenu par cette opération.
 * @param operation Opération qui le rend.
 */
export function endOperation(operation: BackupOperation): void {
  if (active === operation) {
    active = null;
  }
}

/** @returns L'opération en cours, ou `null`. */
export function currentOperation(): BackupOperation | null {
  return active;
}
