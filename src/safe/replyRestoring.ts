import type { ChatInputCommandInteraction } from "discord.js";
import { safeReply } from "./safeReply.js";
import { safeFollowUp } from "./safeFollowUp.js";
import { langOf, type Lang } from "../tournament/staffMessageView.js";

/** Réponse d'une commande interrompue par une restauration de la base, par langue. */
export const RESTORING_REPLY: Record<Lang, string> = {
    fr: "Service momentanément indisponible (restauration en cours) : réessaie dans quelques minutes.",
    en: "Service temporarily unavailable (restore in progress): please try again in a few minutes.",
};

/**
 * Commande non lancée faute de pouvoir lire la liste des exclusions (base
 * verrouillée par la sauvegarde ou fermée par une restauration), par langue.
 */
export const UNAVAILABLE_REPLY: Record<Lang, string> = {
    fr: "Service momentanément indisponible : réessaie dans un instant.",
    en: "Service temporarily unavailable, please try again in a moment.",
};

/**
 * Répond à une commande que la restauration de la base a interrompue
 * (`getBddInstance()` refuse d'ouvrir le fichier pendant la copie), sans
 * jamais lever : en complétant la réponse différée, ou par un message de
 * suivi éphémère si la commande avait déjà répondu (modifier sa réponse
 * remplacerait le message de la commande, public le cas échéant, par l'avis). Sans elle, l'erreur, muette au journal, laissait la commande sans
 * réponse (« L'application ne répond plus »).
 * @param interaction Commande interrompue.
 */
export async function replyRestoring(interaction: ChatInputCommandInteraction): Promise<void> {
    try {
        const content = RESTORING_REPLY[langOf(interaction.locale)];
        if (interaction.replied) {
            await safeFollowUp(interaction, content, true, []);
        } else {
            await safeReply(interaction, content, true, interaction.deferred);
        }
    } catch {
        // Interaction expirée : rien à faire.
    }
}
