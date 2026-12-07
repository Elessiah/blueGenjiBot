/**
 * Handler de commande validant l'adhesion d'un membre a l'association.
 *
 * Fait deux choses dans le meme appel : previenir le membre par DM (avec
 * eventuellement son attestation d'adhesion en piece jointe) et programmer le
 * rappel de peremption via `setupIntervalAdhesion` — une adhesion validee sans
 * date de peremption enregistree ne serait jamais relancee.
 *
 * Un texte personnalise (`message-valide` ou `message-perimee`) ou une piece
 * jointe (`adhesion`) fait envoyer au nom du bot un contenu libre : l'envoi
 * passe par le quota partage des envois du staff (`check/staffDmQuota.ts`),
 * comme `/adhesion-perimee`. Les textes par defaut sans piece jointe n'y sont
 * pas soumis (validation en serie d'une saison).
 */

import { Attachment, AttachmentBuilder, ChatInputCommandInteraction, Client, GuildMember, MessageFlags } from "discord.js";
import { safeReply } from "../../safe/safeReply.js";
import { safeUser } from "../../safe/safeUser.js";
import { ADHESION_EXPIRED_REMINDER_DM, ADHESION_VALID_DM } from "../../notifications/dmLanguage.js";
import { setupIntervalAdhesion } from "../../adhesion/setupIntervalAdhesion.js";
import { requireStaff } from "../../check/requireStaff.js";
import { reserveStaffDm } from "../../check/staffDmQuota.js";
import { langOf, type Lang } from "../../tournament/staffMessageView.js";

/** Réponses de la commande, dans les deux langues du bot. */
export const ADHESION_VALIDE_TEXTS: Record<Lang, {
    noMember: string;
    sent: (name: string) => string;
    failed: (name: string) => string;
}> = {
    fr: {
        noMember: "Membre non trouvé",
        sent: (name) => `${name} a été prévenu avec succès !`,
        failed: (name) => `Erreur lors de l'envoi du message à ${name} ! Essaie de nouveau s'il te plait.`,
    },
    en: {
        noMember: "Member not found",
        sent: (name) => `${name} has been notified!`,
        failed: (name) => `Error while sending the message to ${name}! Please try again.`,
    },
};

/**
 * @param client Client Discord.
 * @param interaction Interaction de la commande : options `user`, `date-peremption` (format `jj/mm/aaaa`), `adhesion` (piece jointe optionnelle), `message-valide` et `message-perimee` (textes optionnels).
 */
async function adhesionValide(client: Client, interaction: ChatInputCommandInteraction): Promise<void> {
    const user: GuildMember | null = interaction.options.getMember("user") as GuildMember | null;
    // Le refus répond (`requireStaff`) : un retour muet laissait Discord
    // afficher « L'application ne répond plus » au membre refusé.
    if (!(await requireStaff(client, interaction, "adhesion-valide")))
        return;
    const texts = ADHESION_VALIDE_TEXTS[langOf(interaction.locale)];
    if (!user) {
        await safeReply(interaction, texts.noMember);
        return;
    }
    const strDatePeremption: string = interaction.options.getString("date-peremption", true);
    const [day, month, year] = strDatePeremption.split("/");
    const datePeremption = new Date(`${year}-${month}-${day}T00:00:00Z`);
    const adhesion: Attachment | null = interaction.options.getAttachment("adhesion");
    let messageValide: string | null = interaction.options.getString("message-valide");
    let messagePerimee: string | null = interaction.options.getString("message-perimee");
    // Une pièce jointe est un contenu choisi par l'auteur, comme un texte :
    // sans quota, un compte détourné faisait partir sans borne, au nom du
    // bot, le fichier de son choix (avec le texte par défaut).
    const quota = messageValide || messagePerimee || adhesion ? reserveStaffDm(interaction.user.id) : null;
    if (quota && !quota.allowed) {
        await safeReply(interaction, quota.refusal(langOf(interaction.locale)), true);
        return;
    }
    if (!messageValide) {
        messageValide = ADHESION_VALID_DM;
    }
    if (!messagePerimee) {
        messagePerimee = ADHESION_EXPIRED_REMINDER_DM;
    }

    let delivered = false;
    try {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        delivered = Boolean(await safeUser(client, user.user, undefined, adhesion ? [new AttachmentBuilder(adhesion.url)] : undefined, messageValide));
    } finally {
        // Rien n'est parti (message privé fermé, interaction expirée, erreur) :
        // l'usage du quota est rendu, l'essai reste compté.
        if (!delivered) quota?.release();
    }
    if (delivered) {
        await interaction.followUp({ content: texts.sent(user.user.globalName ?? user.user.username), flags: MessageFlags.Ephemeral });
    } else {
        await interaction.followUp({ content: texts.failed(user.user.globalName ?? user.user.username), flags: MessageFlags.Ephemeral });
        return;
    }

    await setupIntervalAdhesion(
        client,
        interaction,
        { message: messagePerimee, channel: null, member: user, role: null },
        { intInterval: 0, nextTransmission: datePeremption, iteration: 1 }
    );
}

export {adhesionValide};