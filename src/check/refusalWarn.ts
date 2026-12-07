/**
 * Ligne pm2 d'un refus de commande, au plus une par compte et par commande
 * toutes les {@link REFUSAL_WARN_COOLDOWN_MS} : le journal garde qui a essayé,
 * mais un script qui martèle une commande gardée n'y écrit plus sans borne.
 *
 * Le couple (commande, compte) est tenu par un quota en mémoire
 * (`rateLimit.ts`) : il est oublié, par une minuterie, une fois le délai
 * écoulé — l'identifiant d'un compte refusé n'est donc pas gardé en mémoire
 * au-delà d'une minute, même s'il ne revient pas (avant, il restait jusqu'au
 * redémarrage du bot).
 */

import { createRateLimiter, type RateLimiter } from "./rateLimit.js";

/** Délai minimal entre deux lignes pm2 pour un même compte et une même commande. */
export const REFUSAL_WARN_COOLDOWN_MS = 60 * 1000;

/** Dernière ligne écrite, par `commande:compte`, oubliée après le délai. */
let lastWarn: RateLimiter = createRateLimiter(1, REFUSAL_WARN_COOLDOWN_MS);

/**
 * Écrit `line` dans pm2 sauf si le même couple vient d'y être écrit.
 * @param command Nom de la commande.
 * @param userId Identifiant Discord du compte refusé.
 * @param line Ligne à écrire.
 * @param now Instant présent, en millisecondes (défaut : maintenant).
 * @returns `true` si la ligne a été écrite.
 */
export function warnRefusalOnce(command: string, userId: string, line: string, now: number = Date.now()): boolean {
    if (!lastWarn.take(`${command}:${userId}`, now).allowed) {
        return false;
    }
    console.warn(line);
    return true;
}

/** @returns Nombre de couples (commande, compte) encore tenus en mémoire (tests). */
export function trackedRefusalCount(): number {
    return lastWarn.size();
}

/** Remet à zéro la limite (tests seulement). */
export function resetRefusalWarnForTests(): void {
    lastWarn = createRateLimiter(1, REFUSAL_WARN_COOLDOWN_MS);
}
