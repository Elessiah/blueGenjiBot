/**
 * Ligne pm2 d'un refus de commande, au plus une par compte et par commande
 * toutes les {@link REFUSAL_WARN_COOLDOWN_MS} : le journal garde qui a essayé,
 * mais un script qui martèle une commande gardée n'y écrit plus sans borne.
 *
 * La table est bornée : au-delà de {@link MAX_TRACKED}, les entrées échues
 * partent, puis les plus anciennes.
 */

/** Délai minimal entre deux lignes pm2 pour un même compte et une même commande. */
export const REFUSAL_WARN_COOLDOWN_MS = 60 * 1000;

/** Nombre maximal de couples (commande, compte) suivis. */
const MAX_TRACKED = 1000;

/** Dernière ligne écrite, par `commande:compte`. */
const lastWarn = new Map<string, number>();

/**
 * Écrit `line` dans pm2 sauf si le même couple vient d'y être écrit.
 * @param command Nom de la commande.
 * @param userId Identifiant Discord du compte refusé.
 * @param line Ligne à écrire.
 * @param now Instant présent, en millisecondes (défaut : maintenant).
 * @returns `true` si la ligne a été écrite.
 */
export function warnRefusalOnce(command: string, userId: string, line: string, now: number = Date.now()): boolean {
    const key = `${command}:${userId}`;
    const last = lastWarn.get(key);
    if (last !== undefined && now - last < REFUSAL_WARN_COOLDOWN_MS) {
        return false;
    }
    if (lastWarn.size >= MAX_TRACKED) {
        for (const [k, at] of lastWarn) {
            if (now - at >= REFUSAL_WARN_COOLDOWN_MS) {
                lastWarn.delete(k);
            }
        }
        for (const k of lastWarn.keys()) {
            if (lastWarn.size < MAX_TRACKED) {
                break;
            }
            lastWarn.delete(k);
        }
    }
    lastWarn.delete(key);
    lastWarn.set(key, now);
    console.warn(line);
    return true;
}

/** Remet à zéro la limite (tests seulement). */
export function resetRefusalWarnForTests(): void {
    lastWarn.clear();
}
