import type { ChatInputCommandInteraction } from "discord.js";
import { safeReply } from "./safeReply.js";
import { langOf, type Lang } from "../tournament/staffMessageView.js";

/** Réponse d'une commande interrompue par une restauration de la base, par langue. */
export const RESTORING_REPLY: Record<Lang, string> = {
    fr: "Service momentanément indisponible (restauration en cours) : réessaie dans quelques minutes.",
    en: "Service temporarily unavailable (restore in progress): please try again in a few minutes.",
};

/**
 * Répond à une commande que la restauration de la base a interrompue
 * (`getBddInstance()` refuse d'ouvrir le fichier pendant la copie), sans
 * jamais lever : en réponse tardive si la commande avait déjà répondu ou
 * différé. Sans elle, l'erreur, muette au journal, laissait la commande sans
 * réponse (« L'application ne répond plus »).
 * @param interaction Commande interrompue.
 */
export async function replyRestoring(interaction: ChatInputCommandInteraction): Promise<void> {
    try {
        await safeReply(interaction, RESTORING_REPLY[langOf(interaction.locale)], true,
            interaction.deferred || interaction.replied);
    } catch {
        // Interaction expirée : rien à faire.
    }
}
