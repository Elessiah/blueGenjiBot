/**
 * Garde des commandes réservées au propriétaire du bot (`OWNER_ID`) :
 * `/restore-backup`, `/backup-check`, `/backup-now`. Aucun rôle Discord ne
 * l'ouvre ; sans `OWNER_ID` défini, personne ne passe.
 *
 * Le refus part en éphémère, dans la langue du client Discord de l'auteur.
 */

import type { ChatInputCommandInteraction } from "discord.js";

import { safeReply } from "../safe/safeReply.js";
import { langOf, type Lang } from "../tournament/staffMessageView.js";

/** Refus d'une commande réservée au propriétaire, dans les deux langues du bot. */
export const OWNER_ONLY_REFUSAL: Record<Lang, string> = {
    fr: "❌ Commande réservée au propriétaire du bot.",
    en: "❌ Command reserved for the bot owner.",
};

/**
 * @param userId Identifiant Discord de l'auteur.
 * @param env Environnement (défaut : `process.env`).
 * @returns `true` seulement si `OWNER_ID` est défini et désigne ce compte.
 */
export function isBotOwner(userId: string, env: NodeJS.ProcessEnv = process.env): boolean {
    const ownerId = env.OWNER_ID?.trim();
    return Boolean(ownerId) && userId === ownerId;
}

/**
 * Laisse passer le propriétaire ; répond le refus à tout autre compte.
 * @param interaction Interaction de la commande.
 * @returns `true` si l'auteur est le propriétaire ; sinon `false`, le refus déjà répondu.
 */
export async function requireOwner(interaction: ChatInputCommandInteraction): Promise<boolean> {
    if (isBotOwner(interaction.user.id)) {
        return true;
    }
    await safeReply(interaction, OWNER_ONLY_REFUSAL[langOf(interaction.locale)]);
    return false;
}
