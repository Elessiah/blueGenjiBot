/**
 * Message de l'erreur levée par `getBddInstance()` pendant qu'une restauration
 * remplace le fichier de la base. Dans son propre module : `safe/processGuards`
 * le reconnaît pour ne pas journaliser une erreur attendue, sans importer
 * SQLite.
 */
export const BDD_RESTORING_ERROR = 'database restore in progress';

/**
 * @param error Valeur capturée.
 * @returns `true` si c'est le refus d'ouvrir la base pendant une restauration.
 */
export function isBddRestoringError(error: unknown): boolean {
    return error instanceof Error && error.message === BDD_RESTORING_ERROR;
}
