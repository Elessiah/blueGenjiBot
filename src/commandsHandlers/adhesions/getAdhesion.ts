import {type ChatInputCommandInteraction, type Client, GuildMember, type Role, type TextChannel} from "discord.js";
import {checkPermissions} from "../../check/checkPermissions.js";
import {safeFollowUp} from "../../safe/safeFollowUp.js";
import {safeReply} from "../../safe/safeReply.js";
import {sendAdhesion} from "../../adhesion/sendAdhesion.js";
import {setupIntervalAdhesion} from "../../adhesion/setupIntervalAdhesion.js";
import {nextTransmissionAfter} from "../../adhesion/nextTransmission.js";
import {collectRecipients, isEveryoneRole, MAX_ADHESION_DMS, readAdhesionRoleMembers} from "../../adhesion/adhesionRecipients.js";
import {logAdhesionError} from "../../adhesion/adhesionLog.js";
import {EVERYONE_REFUSED_NOTICE, recipientCapNotice, roleUnreadableNotice} from "../../adhesion/adhesionNotices.js";
import {reserveStaffDm, type StaffDmReservation} from "../../check/staffDmQuota.js";
import {langOf, type Lang} from "../../tournament/staffMessageView.js";

/** Réponses de la commande, dans les deux langues du bot. */
export const GET_ADHESION_TEXTS: Record<Lang, {
    notOnGuild: string;
    sending: string;
    noIntervalPermission: string;
    sent: string;
    failed: string;
}> = {
    fr: {
        notOnGuild: "Impossible d'envoyer des adhésions si vous n'êtes pas sur un serveur ! Réessayer sur un serveur",
        sending: "Envoi des adhésions en cours...",
        noIntervalPermission: "Vous n'avez pas les permissions pour définir un intervalle",
        sent: "Envoi réussi !",
        failed: "Échec de l'envoi !",
    },
    en: {
        notOnGuild: "Membership papers can only be sent from a server! Try again on a server",
        sending: "Sending the membership papers...",
        noIntervalPermission: "You do not have the permissions to set an interval",
        sent: "Sent successfully!",
        failed: "Sending failed!",
    },
};

/** Ajouté à un refus prononcé à la création d'un rappel. */
const REMINDER_NOT_SAVED = " Aucun rappel n'a été enregistré.";

/** Ajouté à un refus quand un salon était aussi demandé : il n'a rien reçu. */
const CHANNEL_NOT_SERVED = " Rien n'est parti, pas même dans le salon demandé : relancez la commande sans ce rôle.";

/**
 * Récupère et envoie les fichiers d'adhésion configurés.
 *
 * Un texte d'accompagnement (`message`) envoyé par le staff en message privé
 * à un membre ou à un rôle passe par le quota partagé des messages privés du
 * staff (`check/staffDmQuota.ts`) : un envoi compte pour un, le nombre de
 * destinataires d'un rôle restant borné par `MAX_ADHESION_DMS`.
 * @param client Client Discord utilisé pour les appels API.
 * @param interaction Interaction utilisateur en cours.
 */
async function getAdhesion(client: Client,
                           interaction: ChatInputCommandInteraction): Promise<void> {
    const texts = GET_ADHESION_TEXTS[langOf(interaction.locale)];
    if (!interaction.guild) {
        await safeReply(interaction, texts.notOnGuild);
        return;
    }
    await safeReply(interaction, texts.sending, true);
    const message: string | null = interaction.options.getString("message");
    const channel: TextChannel | null = interaction.options.getChannel("channel");
    const member: GuildMember | null = interaction.options.getMember("membre") as GuildMember | null;
    const role: Role | null = interaction.options.getRole("role") as Role | null;
    const interval: string | null = interaction.options.getString("interval");
    let intInterval: number = 0;
    if (interval != null) {
        intInterval = Number.parseInt(interval, 10);
    }
    const memberPermMissing = !(await checkPermissions(interaction));
    if (memberPermMissing && intInterval > 0) {
        await safeFollowUp(
            interaction,
            texts.noIntervalPermission,
            true,
            []
        );
        return;
    }
    // Sans permission, rien ne part vers le rôle : l'auteur reçoit sa copie.
    let roleMembers: GuildMember[] | null = null;
    if (!memberPermMissing && role !== null) {
        const check = await checkRole(client, interaction, role, member, intInterval, channel !== null);
        if (check === REFUSED) return;
        roleMembers = check;
    }
    // Sans permission, l'auteur ne reçoit que sa propre copie : pas de quota.
    const quota = !memberPermMissing && message && (member !== null || role !== null)
        ? reserveStaffDm(interaction.user.id)
        : null;
    if (quota && !quota.allowed) {
        await safeFollowUp(interaction, quota.refusal(langOf(interaction.locale)), true, []);
        return;
    }
    const refusals: string[] = [];
    const delivered = await sendCountingQuota(
        () => sendAdhesion(client, message, {channel, member, role}, memberPermMissing, interaction.user, {refusals, roleMembers}),
        quota, role !== null);
    await safeFollowUp(interaction, delivered ? texts.sent : [texts.failed, ...refusals].join("\n"), true, []);
    if (intInterval > 0) {
        const nextTransmission: Date = nextTransmissionAfter(new Date(), intInterval);
        await setupIntervalAdhesion(
            client,
            interaction,
            { message, channel, member, role },
            { intInterval, nextTransmission }
        );
    }
}

/**
 * Lance l'envoi et rend l'usage du quota si personne n'a pu recevoir le texte.
 * Un envoi à un rôle qui échoue chez un seul membre (messages privés fermés)
 * est parti chez tous les autres : le rendre ouvrait le quota à 20 envois de
 * 50 messages par heure. Il reste donc compté.
 * @param send Envoi à lancer.
 * @param quota Réservation du quota, ou `null` sans quota.
 * @param toRole L'envoi vise un rôle.
 * @returns `true` si tout a été remis.
 */
async function sendCountingQuota(send: () => Promise<boolean>,
                                 quota: StaffDmReservation | null,
                                 toRole: boolean): Promise<boolean> {
    let delivered = false;
    try {
        delivered = await send();
    } finally {
        if (!delivered && !toRole && quota?.allowed) quota.release();
    }
    return delivered;
}

/** Rendu par {@link checkRole} quand la commande est refusée. */
const REFUSED = Symbol("refused");

/**
 * Refuse, avant tout envoi et avant d'enregistrer un rappel, un rôle que
 * l'envoi refuserait de toute façon : `@everyone`, et, pour un rappel, un rôle
 * au-delà de `MAX_ADHESION_DMS` messages privés (sinon le rappel serait
 * enregistré puis refusé à chaque échéance). Un envoi immédiat vérifie le
 * plafond à l'envoi même, sans seconde lecture ici ; pour un rappel, les
 * membres lus ici sont rendus pour que l'envoi ne les relise pas (une seconde
 * récupération pourrait être limitée par Discord).
 * @param client Client Discord utilisé pour le journal.
 * @param interaction Interaction en cours, qui reçoit le refus.
 * @param role Rôle visé.
 * @param member Membre désigné en même temps, ou `null`.
 * @param intInterval Intervalle du rappel demandé, `0` sans rappel.
 * @param withChannel Un salon était aussi demandé : le refus dit qu'il n'a
 *   rien reçu.
 * @returns `REFUSED` si l'envoi est refusé (l'auteur en est avisé), sinon les
 *   membres du rôle déjà lus, ou `null` s'ils restent à lire.
 */
async function checkRole(client: Client,
                           interaction: ChatInputCommandInteraction,
                           role: Role,
                           member: GuildMember | null,
                           intInterval: number,
                           withChannel: boolean): Promise<GuildMember[] | null | typeof REFUSED> {
    const channelNote = withChannel ? CHANNEL_NOT_SERVED : "";
    if (isEveryoneRole(role)) {
        await safeFollowUp(interaction, EVERYONE_REFUSED_NOTICE + channelNote, true, []);
        return REFUSED;
    }
    // Un intervalle illisible (`NaN`) n'est pas un rappel, pas plus que `0`.
    if (Number.isNaN(intInterval) || intInterval <= 0) return null;
    let members: GuildMember[];
    try {
        members = await readAdhesionRoleMembers(role.guild, role);
    } catch (err) {
        // Rôle illisible : le plafond ne peut pas être vérifié, le rappel
        // n'est pas enregistré.
        await logAdhesionError(client, "getAdhesion membres du rôle illisibles", err);
        await safeFollowUp(interaction, roleUnreadableNotice(role.name) + REMINDER_NOT_SAVED + channelNote, true, []);
        return REFUSED;
    }
    const {recipients, roleCount} = await collectRecipients(client, role, member, members);
    if (recipients.length <= MAX_ADHESION_DMS) return members;
    await safeFollowUp(interaction,
        recipientCapNotice(role.name, roleCount, recipients.length, MAX_ADHESION_DMS) + REMINDER_NOT_SAVED + channelNote,
        true, []);
    return REFUSED;
}

export {getAdhesion};
