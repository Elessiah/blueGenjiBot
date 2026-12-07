import {type ChatInputCommandInteraction, type Client, GuildMember, type Role, type TextChannel} from "discord.js";
import {checkPermissions} from "../../check/checkPermissions.js";
import {safeFollowUp} from "../../safe/safeFollowUp.js";
import {safeReply} from "../../safe/safeReply.js";
import {sendAdhesion} from "../../adhesion/sendAdhesion.js";
import {recurringReminderCapReached, recurringReminderCapText, setupIntervalAdhesion} from "../../adhesion/setupIntervalAdhesion.js";
import {nextTransmissionAfter} from "../../adhesion/nextTransmission.js";
import {collectRecipients, isEveryoneRole, MAX_ADHESION_DMS, readAdhesionRoleMembers} from "../../adhesion/adhesionRecipients.js";
import {logAdhesionError} from "../../adhesion/adhesionLog.js";
import {EVERYONE_REFUSED_NOTICES, recipientCapNotice, roleUnreadableNotice} from "../../adhesion/adhesionNotices.js";
import type {DmStats} from "../../adhesion/adhesionDelivery.js";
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

/** Ajouté à un refus prononcé à la création d'un rappel, par langue. */
const REMINDER_NOT_SAVED: Record<Lang, string> = {
    fr: " Aucun rappel n'a été enregistré.",
    en: " No reminder was saved.",
};

/** Ajouté au refus du plafond des rappels, vérifié avant tout envoi. */
const NOTHING_SENT: Record<Lang, string> = {
    fr: " Rien n'a été envoyé.",
    en: " Nothing was sent.",
};

/** Ajouté à un refus quand un salon était aussi demandé : il n'a rien reçu. */
const CHANNEL_NOT_SERVED: Record<Lang, string> = {
    fr: " Rien n'est parti, pas même dans le salon demandé : relancez la commande sans ce rôle.",
    en: " Nothing was sent, not even in the requested channel: run the command again without this role.",
};

/**
 * Récupère et envoie les fichiers d'adhésion configurés.
 *
 * Un envoi du staff en message privé à un membre ou à un rôle, avec ou sans
 * texte d'accompagnement (`message`), passe par le quota partagé des envois du
 * staff (`check/staffDmQuota.ts`) : un envoi compte pour un, le nombre de
 * destinataires d'un rôle restant borné par `MAX_ADHESION_DMS`. L'usage est
 * rendu si aucun message privé n'a été remis.
 * @param client Client Discord utilisé pour les appels API.
 * @param interaction Interaction utilisateur en cours.
 */
async function getAdhesion(client: Client,
                           interaction: ChatInputCommandInteraction): Promise<void> {
    const lang = langOf(interaction.locale);
    const texts = GET_ADHESION_TEXTS[lang];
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
    // Rappel demandé par un auteur déjà au plafond des rappels récurrents :
    // refusé avant le quota, la lecture des membres d'un rôle et tout envoi
    // (sinon l'envoi immédiat partait, puis seul le rappel était refusé, à
    // chaque relance). L'insertion plafonnée reste la garde finale.
    if (await refusedAtReminderCap(interaction, intInterval, lang)) return;
    // Sans permission, l'auteur ne reçoit que sa propre copie : pas de quota.
    // Avec, tout envoi en message privé à un membre ou à un rôle compte, texte
    // par défaut compris : sans cela, un compte détourné relançait sans fin
    // l'envoi à un rôle de 50 membres. Le quota est réservé **avant** la
    // lecture des membres du rôle (`checkRole`), qui relit toute la liste des
    // membres du serveur chez Discord : un compte au bout de son quota ne la
    // fait plus relire en boucle.
    const quota = !memberPermMissing && (member !== null || role !== null)
        ? reserveStaffDm(interaction.user.id)
        : null;
    if (quota && !quota.allowed) {
        await safeFollowUp(interaction, quota.refusal(lang), true, []);
        return;
    }
    // Sans permission, rien ne part vers le rôle : l'auteur reçoit sa copie.
    let roleMembers: GuildMember[] | null = null;
    if (!memberPermMissing && role !== null) {
        const check = await checkRoleReleasing(quota,
            () => checkRole(client, interaction, role, member, {intInterval, withChannel: channel !== null, lang}));
        if (check === REFUSED) return;
        roleMembers = check;
    }
    const refusals: string[] = [];
    const dmStats: DmStats = {delivered: 0};
    const delivered = await sendCountingQuota(
        () => sendAdhesion(client, message, {channel, member, role}, memberPermMissing, interaction.user, {refusals, roleMembers, lang, dmStats}),
        quota, dmStats);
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
 * Refuse un rappel demandé par un auteur déjà au plafond des rappels
 * récurrents, avant tout envoi.
 * @param interaction Commande en cours, qui reçoit le refus.
 * @param intInterval Intervalle demandé, `0` sans rappel.
 * @param lang Langue du refus.
 * @returns `true` si la commande a été refusée.
 */
async function refusedAtReminderCap(interaction: ChatInputCommandInteraction,
                                    intInterval: number,
                                    lang: Lang): Promise<boolean> {
    if (Number.isNaN(intInterval) || intInterval <= 0 || !(await recurringReminderCapReached(interaction.user.id))) return false;
    await safeFollowUp(interaction, recurringReminderCapText(interaction.user.id, lang) + NOTHING_SENT[lang], true, []);
    return true;
}

/**
 * Lit les membres du rôle visé (`checkRole`) et, si la lecture refuse ou
 * lève, rend l'envoi réservé (l'essai reste compté) : rien n'est parti.
 * @param quota Réservation du quota, ou `null` sans quota.
 * @param check Lecture du rôle.
 * @returns Le résultat de la lecture.
 */
async function checkRoleReleasing(quota: StaffDmReservation | null,
                                  check: () => ReturnType<typeof checkRole>): ReturnType<typeof checkRole> {
    try {
        const result = await check();
        if (result === REFUSED && quota?.allowed) quota.release();
        return result;
    } catch (error) {
        if (quota?.allowed) quota.release();
        throw error;
    }
}

/**
 * Lance l'envoi et rend l'usage du quota si **aucun** message privé n'a été
 * remis (`dmStats.delivered === 0`), que l'envoi ait levé ou non. Le résultat
 * global ne suffit pas : un envoi à un rôle qui échoue chez un seul membre, ou
 * dont seul le salon demandé en même temps échoue, est parti chez les autres ;
 * le rendre ouvrait le quota bien au-delà de sa limite. Il reste donc compté.
 * @param send Envoi à lancer.
 * @param quota Réservation du quota, ou `null` sans quota.
 * @param dmStats Compte des messages privés remis, tenu par l'envoi.
 * @returns `true` si tout a été remis.
 */
async function sendCountingQuota(send: () => Promise<boolean>,
                                 quota: StaffDmReservation | null,
                                 dmStats: DmStats): Promise<boolean> {
    try {
        return await send();
    } finally {
        if (dmStats.delivered === 0 && quota?.allowed) quota.release();
    }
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
 * @param options `intInterval` : intervalle du rappel demandé, `0` sans
 *   rappel ; `withChannel` : un salon était aussi demandé, le refus dit qu'il
 *   n'a rien reçu ; `lang` : langue du refus.
 * @returns `REFUSED` si l'envoi est refusé (l'auteur en est avisé), sinon les
 *   membres du rôle déjà lus, ou `null` s'ils restent à lire.
 */
async function checkRole(client: Client,
                           interaction: ChatInputCommandInteraction,
                           role: Role,
                           member: GuildMember | null,
                           {intInterval, withChannel, lang}: {intInterval: number, withChannel: boolean, lang: Lang}): Promise<GuildMember[] | null | typeof REFUSED> {
    const channelNote = withChannel ? CHANNEL_NOT_SERVED[lang] : "";
    if (isEveryoneRole(role)) {
        await safeFollowUp(interaction, EVERYONE_REFUSED_NOTICES[lang] + channelNote, true, []);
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
        await safeFollowUp(interaction, roleUnreadableNotice(role.name, lang) + REMINDER_NOT_SAVED[lang] + channelNote, true, []);
        return REFUSED;
    }
    const {recipients, roleCount} = await collectRecipients(client, role, member, members);
    if (recipients.length <= MAX_ADHESION_DMS) return members;
    await safeFollowUp(interaction,
        recipientCapNotice(role.name, roleCount, recipients.length, MAX_ADHESION_DMS, lang) + REMINDER_NOT_SAVED[lang] + channelNote,
        true, []);
    return REFUSED;
}

export {getAdhesion};
