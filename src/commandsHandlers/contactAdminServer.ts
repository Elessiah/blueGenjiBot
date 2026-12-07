import {PermissionsBitField, MessageFlags} from "discord.js";
import type { Client, ChatInputCommandInteraction, Guild, GuildMember, User, Collection, Role} from "discord.js";

import {checkPermissions} from "../check/checkPermissions.js";
import {safeReply} from "../safe/safeReply.js";
import {safeUser} from "../safe/safeUser.js";
import {sendLog} from "../safe/sendLog.js";
import {getAdminRole} from "../utils/getAdminRole.js";
import {fetchRoleMembers} from "../utils/fetchRoleMembers.js";
import {reserveStaffDm} from "../check/staffDmQuota.js";
import {langOf, type Lang} from "../tournament/staffMessageView.js";
import {isBddRestoringError} from "../bdd/restoringError.js";
import {safeErrorDetail} from "../safe/errorGuards.js";

/** Réponses de `/contact-admin-server`, dans les deux langues du bot (les journaux restent en anglais). */
export const CONTACT_ADMIN_TEXTS: Record<Lang, {
    refused: string;
    noServer: string;
    fetchFailed: string;
    noMessage: string;
    sent: (delivered: number, total: number) => string;
    notDelivered: string;
    incomplete: string;
}> = {
    fr: {
        refused: "Tu n'as pas la permission de contacter les administrateurs d'un serveur.\n" +
            "Contacte 'Elessiah' ou les administrateurs de ton serveur si une action est nécessaire.\n",
        noServer: "Impossible de lire le paramètre 'server'. Réessaie !",
        fetchFailed: "Erreur interne : le serveur visé est introuvable ! Réessaie.",
        noMessage: "Paramètre 'message' introuvable. Réessaie.",
        sent: (delivered, total) => delivered === total
            ? `Message envoyé à ${total} administrateur(s) !`
            : `Message remis à ${delivered} administrateur(s) sur ${total} : les autres ne l'ont pas reçu (messages privés fermés ou erreur Discord).`,
        notDelivered: "Message non remis : aucun administrateur ne l'a reçu (messages privés fermés ou erreur Discord). " +
            "Il ne compte pas dans ton quota d'envois.",
        incomplete: "\nAttention : Discord n'a pas laissé le bot lire tous les rôles d'administration, " +
            "certains administrateurs ne l'ont peut-être pas reçu. Réessaie plus tard si besoin.",
    },
    en: {
        refused: "You don't have permission to contact admin users.\n" +
            "Please contact 'Elessiah' or your server administrators to take appropriate action if needed.\n",
        noServer: "Failed to retrieve the parameter 'server'. Please try again !",
        fetchFailed: "Internal error : Failed to fetch the targeted server ! Please try again.",
        noMessage: "Parameter 'message' not found. Please try again.",
        sent: (delivered, total) => delivered === total
            ? `Message successfully sent to ${total} admin(s) !`
            : `Message delivered to ${delivered} of ${total} admin(s): the others did not receive it (closed direct messages or Discord error).`,
        notDelivered: "Message not delivered: no admin received it (closed direct messages or Discord error). " +
            "It does not count towards your sending quota.",
        incomplete: "\nWarning: Discord did not let the bot read every admin role, " +
            "so some admins may not have received it. Please try again later if needed.",
    },
};

/**
 * Transmet un message à l'équipe d'administration du serveur concerné.
 * @param client Client Discord utilisé pour les appels API.
 * @param interaction Interaction utilisateur en cours.
 * @param guildID Identifiant du serveur cible (utilisé en appel interne sans interaction).
 * @param msg Contenu à transmettre aux administrateurs (fourni directement hors interaction).
 * @returns `true` si la demande est traitée jusqu'à la phase d'envoi; `false` si paramètres, permissions ou serveur sont invalides.
 */
async function contactAdminServer(client: Client,
                                  interaction?: ChatInputCommandInteraction,
                                  guildID?: string,
                                  msg?: string): Promise<boolean> {
    if (interaction == undefined && (guildID == undefined || msg == undefined)) {
        await sendLog(client, "Missing parameters for contactAdminServer!");
        return false;
    }
    if (interaction && !(await checkPermissions(interaction))) {
        await safeReply(interaction, CONTACT_ADMIN_TEXTS[langOf(interaction.locale)].refused);
        return false;
    }
    const serverId = await resolveServerId(interaction, guildID);
    if (!serverId) {
        if (interaction)
            await safeReply(interaction, CONTACT_ADMIN_TEXTS[langOf(interaction.locale)].noServer, true, true);
        return false;
    }
    const server = await fetchServer(client, serverId, interaction);
    if (!server) {
        return false;
    }
    const content = interaction ? interaction.options.getString("message") ?? undefined : msg;
    if (!content) {
        await refuseNoMessage(client, interaction);
        return false;
    }
    const sent = await sendCountingQuota(client, server, content, interaction);
    if (!sent) {
        return false;
    }
    if (interaction) {
        await confirmSent(interaction, sent);
    }
    return true;
}

/**
 * Confirme l'envoi à l'auteur, dans sa langue. Le compte annoncé est celui
 * des messages **remis** : rien de remis, l'auteur ne lit pas « envoyé » (et
 * son quota lui est rendu). `incomplete` : les membres d'un rôle
 * d'administration n'ont pas pu être lus, seuls ceux déjà connus du bot (ou
 * le propriétaire) ont reçu le message.
 */
async function confirmSent(interaction: ChatInputCommandInteraction, sent: AdminSend): Promise<void> {
    const texts = CONTACT_ADMIN_TEXTS[langOf(interaction.locale)];
    const summary = sent.delivered === 0 ? texts.notDelivered : texts.sent(sent.delivered, sent.targets.length);
    await safeReply(interaction, summary + (sent.incomplete ? texts.incomplete : ""), true, true);
}

/** Destinataires, et si les membres d'un rôle d'administration sont restés illisibles. */
type AdminTargets = {
    targets: User[],
    incomplete: boolean,
};

/** Destinataires, et nombre de messages privés réellement remis. */
type AdminSend = AdminTargets & { delivered: number };

/**
 * Envoie le message aux administrateurs du serveur sous le quota partagé des
 * envois du staff (`check/staffDmQuota.ts`) : un texte libre en message privé
 * aux administrateurs d'un serveur, comme `/adhesion-perimee` ; sans lui, un
 * compte détourné passait d'une commande à l'autre. Un envoi compte pour un,
 * rendu si personne ne l'a reçu. L'appel interne (sans interaction) n'y est
 * pas soumis.
 * @returns Les destinataires et le nombre de messages remis, ou `null` si le quota refuse ou si l'envoi échoue (l'auteur en est avisé).
 */
async function sendCountingQuota(client: Client, server: Guild, content: string,
                                 interaction: ChatInputCommandInteraction | undefined): Promise<AdminSend | null> {
    const quota = interaction ? reserveStaffDm(interaction.user.id) : null;
    if (interaction && quota && !quota.allowed) {
        await safeReply(interaction, quota.refusal(langOf(interaction.locale)), true, true);
        return null;
    }
    let delivered = 0;
    try {
        // Après le refus d'un message vide : la lecture des administrateurs
        // peut récupérer tous les membres du serveur, limitée en débit par Discord.
        const admins = await collectAdmins(client, server);
        delivered = await sendToAdmins(client, admins.targets, content);
        return {...admins, delivered};
    } catch (error) {
        // Restauration en cours : `main.ts` répond « revient sous peu ». Toute
        // autre erreur laissait la réponse différée sur « réfléchit… » : l'auteur
        // lit « non remis » (son quota lui est rendu ci-dessous).
        if (isBddRestoringError(error)) throw error;
        await sendLog(client, `contact-admin-server failed on guild '${server.id}': ${safeErrorDetail(error)}`);
        if (interaction)
            await safeReply(interaction, CONTACT_ADMIN_TEXTS[langOf(interaction.locale)].notDelivered, true, true);
        return null;
    } finally {
        if (delivered === 0 && quota?.allowed) quota.release();
    }
}

/**
 * Lecteur des membres des rôles d'un serveur : après récupération des membres
 * du serveur (le cache seul paraît vide après un redémarrage). Au premier
 * échec, journalisé par identifiant sans aucun nom, il se rabat sur le cache
 * pour ce rôle et les suivants : une nouvelle tentative par rôle échouerait
 * de même, contre la limite de débit de Discord.
 */
type RoleReader = {
    read: (role: Role) => Promise<GuildMember[]>,
    /** Note un rôle d'administration resté illisible hors du lecteur (rôle configuré). */
    markIncomplete: () => void,
    /** Un rôle d'administration, ou ses membres, sont restés illisibles. */
    incomplete: () => boolean,
};

/**
 * Crée le lecteur des rôles d'un serveur, pour un seul envoi.
 * @param client Client Discord utilisé pour le journal.
 * @param server Serveur des rôles.
 * @returns Le lecteur, et l'état de ses lectures.
 */
function roleReader(client: Client, server: Guild): RoleReader {
    let failed = false;
    let skipped = false;
    return {
        read: async (role: Role) => {
            if (!failed) {
                try {
                    return await fetchRoleMembers(server, role);
                } catch (err) {
                    failed = true;
                    const reason = err instanceof Error ? err.message : String(err);
                    await sendLog(client, `Failed to read admin role members on guild '${server.id}' (role '${role.id}'), cache used : ${reason}`);
                }
            }
            return [...role.members.values()];
        },
        markIncomplete: () => { skipped = true; },
        incomplete: () => failed || skipped,
    };
}

/**
 * Serveur visé : l'option `server` de la commande (la réponse est alors
 * différée), sinon l'identifiant passé en appel interne.
 * @returns L'identifiant, ou `null` s'il manque.
 */
async function resolveServerId(interaction: ChatInputCommandInteraction | undefined, guildID: string | undefined): Promise<string | null> {
    if (interaction) {
        await interaction.deferReply({flags: MessageFlags.Ephemeral});
        return interaction.options.getString("server");
    }
    return guildID || null;
}

/**
 * Lit le serveur visé ; un échec est répondu à l'interaction et journalisé.
 * @returns Le serveur, ou `null` s'il est illisible.
 */
async function fetchServer(client: Client, serverId: string, interaction?: ChatInputCommandInteraction): Promise<Guild | null> {
    try {
        return await client.guilds.fetch(serverId);
    } catch (err) {
        if (interaction)
            await safeReply(
                interaction,
                CONTACT_ADMIN_TEXTS[langOf(interaction.locale)].fetchFailed,
                true,
                true
            );
        await sendLog(client, "Failed to fetch the targeted server : " + (err as TypeError).message);
        return null;
    }
}

/**
 * Destinataires : les membres des rôles qui portent la permission
 * Administrateur, puis ceux du rôle admin configuré, chacun une seule fois ;
 * à défaut, le propriétaire du serveur. Les membres sont lus après
 * récupération des membres du serveur ; si elle échoue, ceux du cache sont
 * servis et le résultat le signale.
 * @returns Les destinataires, dans l'ordre d'envoi, et si la lecture est incomplète.
 */
async function collectAdmins(client: Client, server: Guild): Promise<AdminTargets> {
    const targets: Map<string, User> = new Map();
    const reader = roleReader(client, server);
    // `@everyone` (dont l'identifiant est celui du serveur) est écarté, même
    // porteur de la permission Administrateur : ses membres sont tous ceux du
    // cache, que la récupération d'un autre rôle remplit — le message
    // partirait en MP au serveur entier.
    const adminRoles: Collection<string, Role> = server.roles.cache.filter(r =>
        r.id !== server.id && r.permissions.has(PermissionsBitField.Flags.Administrator)
    );
    for (const role of adminRoles.values()) {
        addMembers(targets, await reader.read(role));
    }
    await addConfiguredAdmins(client, server, targets, reader);

    const targetsArray: User[] = Array.from(targets.values());
    if (targetsArray.length === 0) {
        targetsArray.push(await client.users.fetch(server.ownerId));
    }
    return {targets: targetsArray, incomplete: reader.incomplete()};
}

/**
 * Ajoute les membres du rôle admin configuré par `/set-admin-role`, s'il y en
 * a un ; un rôle introuvable ou illisible est journalisé (illisible, l'envoi
 * est signalé incomplet). `@everyone` configuré
 * est écarté et journalisé, pour la même raison que parmi les rôles
 * Administrateur : le message partirait en MP au serveur entier.
 */
async function addConfiguredAdmins(client: Client, server: Guild, targets: Map<string, User>, reader: RoleReader): Promise<void> {
    const adminRoleId = await getAdminRole(server);
    if (!adminRoleId) {
        return;
    }
    if (adminRoleId === server.id) {
        await sendLog(client, `Configured admin role is the everyone role on guild '${server.id}', ignored.`);
        return;
    }
    let configuredRole: Role | null;
    try {
        configuredRole = await server.roles.fetch(adminRoleId);
    } catch (err) {
        // Ses membres manquent à l'envoi : la confirmation le dira.
        reader.markIncomplete();
        await sendLog(client, "Failed to fetch configured admin role : " + (err as TypeError).message);
        return;
    }
    if (configuredRole) {
        addMembers(targets, await reader.read(configuredRole));
    } else {
        await sendLog(client, `Configured admin role with id '${adminRoleId}' not found on guild '${server.id}'.`);
    }
}

/**
 * Ajoute des membres aux destinataires, par identifiant. Les bots en sont
 * écartés : ils ne reçoivent pas de MP, chacun ne compterait que pour un échec.
 */
function addMembers(targets: Map<string, User>, members: GuildMember[]): void {
    for (const member of members) {
        if (member.user.bot) continue;
        targets.set(member.user.id, member.user);
    }
}

/** Message absent : refusé à l'interaction dans sa langue, ou journalisé (en anglais) en appel interne. */
async function refuseNoMessage(client: Client, interaction: ChatInputCommandInteraction | undefined): Promise<void> {
    if (interaction)
        await safeReply(interaction, CONTACT_ADMIN_TEXTS[langOf(interaction.locale)].noMessage, true, true);
    else
        await sendLog(client, CONTACT_ADMIN_TEXTS.en.noMessage);
}

/**
 * Envoie le message à chaque destinataire ; les échecs sont journalisés par identifiant.
 * @returns Nombre de messages privés remis.
 */
async function sendToAdmins(client: Client, targets: User[], content: string): Promise<number> {
    let errMsg: string = "";
    let delivered = 0;
    for (const target of targets) {
        if (await safeUser(client, target, undefined, [], content))
            delivered++;
        else
            errMsg += "Echec de l'envoi pour le compte " + target.id + "\n";
    }
    if (errMsg.length > 0) {
        await sendLog(client, "Erreur pour l'envoies au admins : \n" + errMsg);
    }
    return delivered;
}

/**
 * Gestionnaire de la commande `/contact-admin-server` : `main.ts` passe
 * l'identifiant du serveur **d'où** la commande est lancée en troisième
 * argument ; il ne doit pas devenir le serveur visé (lu dans l'option `server`).
 * @param client Client Discord utilisé pour les appels API.
 * @param interaction Interaction utilisateur en cours.
 * @returns Comme {@link contactAdminServer}.
 */
async function contactAdminServerCommand(client: Client, interaction: ChatInputCommandInteraction): Promise<boolean> {
    return contactAdminServer(client, interaction);
}

export {contactAdminServer, contactAdminServerCommand};
