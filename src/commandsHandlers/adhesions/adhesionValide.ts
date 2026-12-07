/**
 * Handler de commande validant l'adhesion d'un membre a l'association.
 *
 * Fait deux choses dans le meme appel : previenir le membre par DM (avec
 * eventuellement son attestation d'adhesion en piece jointe) et programmer le
 * rappel de peremption via `setupIntervalAdhesion` — une adhesion validee sans
 * date de peremption enregistree ne serait jamais relancee.
 */

import { Attachment, AttachmentBuilder, ChatInputCommandInteraction, Client, GuildMember, MessageFlags } from "discord.js";
import { safeReply } from "../../safe/safeReply.js";
import { safeUser } from "../../safe/safeUser.js";
import { ADHESION_EXPIRED_REMINDER_DM, ADHESION_VALID_DM } from "../../notifications/dmLanguage.js";
import { setupIntervalAdhesion } from "../../adhesion/setupIntervalAdhesion.js";
import { requireStaff } from "../../check/requireStaff.js";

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
    if (!user) {
        await safeReply(interaction, "Membre non trouvé");
        return;
    }
    const strDatePeremption: string = interaction.options.getString("date-peremption", true);
    const [day, month, year] = strDatePeremption.split("/");
    const datePeremption = new Date(`${year}-${month}-${day}T00:00:00Z`);
    const adhesion: Attachment | null = interaction.options.getAttachment("adhesion");
    let messageValide: string | null = interaction.options.getString("message-valide");
    if (!messageValide) {
        messageValide = ADHESION_VALID_DM;
    }
    let messagePerimee: string | null = interaction.options.getString("message-perimee");
    if (!messagePerimee) {
        messagePerimee = ADHESION_EXPIRED_REMINDER_DM;
    }

    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    if (await safeUser(client, user.user, undefined, adhesion ? [new AttachmentBuilder(adhesion.url)] : undefined, messageValide)) {
        await interaction.followUp({ content: user.user.globalName + " a été prévenu avec succès !", flags: MessageFlags.Ephemeral });
    } else {
        await interaction.followUp({ content: "Erreur lors de l'envoi du message à " + user.user.globalName + " ! Essaie de nouveau s'il te plait.", flags: MessageFlags.Ephemeral });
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