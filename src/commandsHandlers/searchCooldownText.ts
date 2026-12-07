/**
 * Texte du refus de `/scrim` et `/recrute` quand leur auteur a déjà publié une
 * recherche dans la fenêtre du quota (`check/searchCooldown.ts`).
 *
 * Module pur.
 */

import type { Lang } from "../tournament/staffMessageView.js";
import { SEARCH_COOLDOWN_MINUTES } from "../check/searchCooldown.js";

/**
 * @param lang Langue du client Discord de l'auteur.
 * @param retryAfterMinutes Minutes avant la prochaine publication possible (≥ 1).
 * @returns Le refus, dans la langue demandée.
 */
export function searchCooldownRefusal(lang: Lang, retryAfterMinutes: number): string {
    const wait = Math.max(1, Math.ceil(retryAfterMinutes));
    if (lang === "en") {
        return `You can publish one search every ${SEARCH_COOLDOWN_MINUTES} minutes: try again in ${wait} minute${wait > 1 ? "s" : ""}.`;
    }
    return `Une recherche toutes les ${SEARCH_COOLDOWN_MINUTES} minutes : réessaie dans ${wait} minute${wait > 1 ? "s" : ""}.`;
}
