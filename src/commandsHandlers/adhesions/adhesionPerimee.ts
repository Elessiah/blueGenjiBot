/**
 * Handler de commande signalant a un membre que son adhesion a l'association est perimee.
 *
 * Envoie un message prive independant du parcours automatique
 * `setupIntervalAdhesion` (voir `adhesion/checkIntervalleAdhesion.ts`) : c'est
 * le rappel manuel qu'un admin declenche pour un cas particulier, avec un
 * texte personnalisable, plutot que le message par defaut de l'echeance
 * programmee.
 *
 * Reservee au staff (`requireStaff`, comme `/adhesion-valide`) : ouverte a
 * tous, elle laissait n'importe quel membre faire ecrire au nom du bot un
 * texte libre a n'importe qui (hameconnage). Meme autorise, un auteur est
 * borne par le quota partage des messages prives du staff
 * (`check/staffDmQuota.ts`) : {@link ADHESION_EXPIRED_DM_LIMIT} messages
 * remis par heure (un message non remis rend son usage) et un plafond
 * d'essais qui, lui, ne se rend pas.
 */

import { safeUser } from "../../safe/safeUser.js";
import { safeReply } from "../../safe/safeReply.js";
import { ADHESION_EXPIRED_DM } from "../../notifications/dmLanguage.js";
import { requireStaff } from "../../check/requireStaff.js";
import { reserveStaffDm, STAFF_DM_LIMIT, STAFF_DM_QUOTA_TEXTS } from "../../check/staffDmQuota.js";
import { langOf, type Lang } from "../../tournament/staffMessageView.js";
import type { ChatInputCommandInteraction, Client } from "discord.js";

/** Messages privés remis qu'un même auteur peut faire partir par heure. */
export const ADHESION_EXPIRED_DM_LIMIT = STAFF_DM_LIMIT;

/** Réponses de la commande, dans les deux langues du bot. */
export const ADHESION_PERIMEE_TEXTS: Record<Lang, {
    noUser: string;
    sent: (mention: string) => string;
    failed: string;
    quota: (minutes: number) => string;
}> = {
    fr: {
        noUser: "Utilisateur non trouvé dans les options !",
        sent: (mention) => `Message d'adhésion périmée envoyé à ${mention} !`,
        failed: "Erreur lors de l'envoi du message à l'utilisateur.",
        quota: STAFF_DM_QUOTA_TEXTS.fr.sent,
    },
    en: {
        noUser: "User not found in the options!",
        sent: (mention) => `Expired membership message sent to ${mention}!`,
        failed: "Error while sending the message to the user.",
        quota: STAFF_DM_QUOTA_TEXTS.en.sent,
    },
};

/**
 * @param client Client Discord, transmis a `safeUser` pour l'envoi du DM.
 * @param interaction Interaction de la commande `/adhesion-perimee`.
 */
async function adhesionPerimee(client: Client,
                                interaction: ChatInputCommandInteraction): Promise<void> {
    if (!(await requireStaff(client, interaction, "adhesion-perimee")))
        return;
    const texts = ADHESION_PERIMEE_TEXTS[langOf(interaction.locale)];
    // Récupère l'utilisateur et le message depuis les options de la commande
    const user = interaction.options.getUser("user");
    let message = interaction.options.getString("message");

    if (!user) {
        await safeReply(interaction, texts.noUser, true);
        return;
    }

    const quota = reserveStaffDm(interaction.user.id);
    if (!quota.allowed) {
        await safeReply(interaction, quota.refusal(langOf(interaction.locale)), true);
        return;
    }

    if (!message) {
        message = ADHESION_EXPIRED_DM;
    }

    // `safeUser` ne lève pas : un message non remis se lit à son `null`, et
    // `safeUser` l'a déjà journalisé. `safeReply` ne lève pas non plus.
    const sent = await safeUser(client, user, undefined, [], message);
    if (sent) {
        await safeReply(interaction, texts.sent(user.toString()), true);
    } else {
        quota.release();
        await safeReply(interaction, texts.failed, true);
    }
}

export {adhesionPerimee};
