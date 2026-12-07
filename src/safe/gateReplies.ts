/**
 * Réponses de la garde d'entrée des commandes (`main.ts`), dans les deux
 * langues du bot : un membre exclu du relais, une commande inconnue.
 */

import type { Lang } from "../tournament/staffMessageView.js";

/** Refus opposé à un membre exclu du relais, quelle que soit la commande. */
export const BANNED_REPLY: Record<Lang, string> = {
    fr: "Les membres exclus ne peuvent pas utiliser les commandes ! Contacte `elessiah` pour tout problème de modération !",
    en: "Banned members cannot use commands ! Contact `elessiah` for any moderation problem !",
};

/** Réponse à une commande que le bot ne connaît pas (déclaration périmée côté Discord). */
export const UNKNOWN_COMMAND_REPLY: Record<Lang, string> = {
    fr: "Commande introuvable.",
    en: "Command not found",
};
