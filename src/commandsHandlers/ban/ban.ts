import type {ChatInputCommandInteraction, Client, Guild, User} from "discord.js";
import { MessageFlags } from "discord.js";

import {getBddInstance, type Bdd} from "../../bdd/Bdd.js";
import {isBddRestoringError} from "../../bdd/restoringError.js";
import {safeErrorDetail} from "../../safe/errorGuards.js";
import {deleteDPMsgs} from "../../bdd/deleteDPMsgs.js";
import {checkBan} from "../../check/checkBan.js";
import {checkPermissions} from "../../check/checkPermissions.js";
import {safeReply} from "../../safe/safeReply.js";
import {sendLog} from "../../safe/sendLog.js";
import type {idSendLogMsg} from "../../safe/types.js";
import {deleteBanMessages} from "../../privacy/staffLogRetention.js";
import {requestGetiResync} from "../../geti/getiRelay.js";
import {langOf, type Lang} from "../../tournament/staffMessageView.js";

/** Réponses de `/ban-user-of-this-server` et `/ban-user-of-another-server`, dans les deux langues du bot. */
export const BAN_TEXTS: Record<Lang, {
    noGuild: string;
    missingParameter: string;
    missingUsernameParameter: string;
    userNotFound: string;
    tooSmall: string;
    noPermission: string;
    alreadyBanned: string;
    unavailable: string;
    reasonNotLogged: string;
    notRecorded: string;
    done: string;
}> = {
    fr: {
        noGuild: "Erreur lors de la vérification de ton droit d'exclure : le serveur est absent de l'interaction. Réessaie !",
        missingParameter: "Un ou plusieurs paramètres manquent (membre introuvable sur ce serveur ?). Réessaie !",
        missingUsernameParameter: "Le pseudo ou le motif manque. Réessaie !",
        userNotFound: "Utilisateur introuvable ! Réessaie !",
        tooSmall: "Ton serveur n'a pas assez de membres pour exclure un utilisateur.\n" +
            "Il en faut au moins 50.\n" +
            "Si nécessaire, contacte 'Elessiah' ou les administrateurs d'un serveur qui remplit cette condition.\n",
        noPermission: "Tu n'as pas la permission d'exclure un utilisateur.\n" +
            "Contacte 'Elessiah' ou les administrateurs de ton serveur si une action est nécessaire.\n",
        alreadyBanned: "Cet utilisateur est déjà exclu.",
        unavailable: "Base des exclusions injoignable, réessaie dans un instant.",
        reasonNotLogged: "Le motif n'a pas pu être consigné au journal de modération : rien n'a été enregistré, réessaie dans un instant.",
        notRecorded: "L'exclusion n'a pas pu être enregistrée, réessaie dans un instant.",
        done: "Le membre a bien été exclu !",
    },
    en: {
        noGuild: "Error occured while checking your right to ban... Guild was not into the interaction. Please try again !",
        missingParameter: "Missing one or more parameter (member not on this server?). Please try again.",
        missingUsernameParameter: "The username or the reason is missing. Please try again.",
        userNotFound: "User was not found! Please try again!",
        tooSmall: "Your server doesn't have enough members to ban users.\n" +
            "A minimum of 50 members is required.\n" +
            "If necessary, please contact 'Elessiah' or the administrators of a server that meets the requirements to take appropriate measures.\n",
        noPermission: "You don't have permission to ban users.\n" +
            "Please contact 'Elessiah' or your server administrators to take appropriate action if needed.\n",
        alreadyBanned: "This user has been already banned.",
        unavailable: "Ban database unreachable, please try again in a moment.",
        reasonNotLogged: "The reason could not be written to the moderation log: nothing was recorded, please try again in a moment.",
        notRecorded: "Ban could not be recorded, please try again in a moment.",
        done: "Member has been successfully banned !",
    },
};

/**
 * Ban un utilisateur des utilisations du bot discord.
 * @param client Client Discord utilisé pour les appels API.
 * @param interaction Interaction utilisateur en cours.
 * @param user Utilisateur concerne.
 * @param reason Motif fourni pour le bannissement.
 * @returns `true` si l'utilisateur est déjà banni ou banni avec succès; `false` si préconditions/permissions échouent ou erreur base/log.
 */
async function ban(client: Client,
                   interaction: ChatInputCommandInteraction,
                   user: User,
                   reason: string): Promise<boolean> {
    await interaction.deferReply({flags: MessageFlags.Ephemeral });
    const texts = BAN_TEXTS[langOf(interaction.locale)];
    const guild: Guild | null = interaction.guild;
    if (!guild) {
        await safeReply(interaction, texts.noGuild, true, true);
        return false;
    }
    if (guild.id !== process.env.SERV_RIVALS && guild.id !== process.env.SERV_GENJI && guild.memberCount < 50) {
        await safeReply(interaction, texts.tooSmall, true, true);
        return false;
    }
    if (!(await checkPermissions(interaction))) {
        await safeReply(interaction, texts.noPermission, true, true);
        return false;
    }
    // La réponse est déjà différée : une base qui ne s'ouvre pas laissait le
    // modérateur sur « réfléchit… » sans fin. Restauration en cours : `main.ts`
    // répond « revient sous peu ».
    let bdd: Bdd;
    try {
        bdd = await getBddInstance();
    } catch (error) {
        if (isBddRestoringError(error)) throw error;
        await sendLog(client, `Bdd failed in ban: ${safeErrorDetail(error)}`);
        await safeReply(interaction, texts.unavailable, true, true);
        return false;
    }
    const banVerdict = await checkBan(client, user.id, false);
    if (banVerdict === "BANNED") {
        await safeReply(interaction, texts.alreadyBanned, true, true);
        return true;
    }
    // Verdict indisponible : on refuse plutot que de bannir a l'aveugle. La
    // ligne `Ban` n'a pas de cle sur `id_user`, un second bannissement du meme
    // compte en creerait donc un doublon -- et le motif publie au salon
    // d'administration l'aurait ete pour rien.
    if (banVerdict === "UNKNOWN") {
        await safeReply(interaction, texts.unavailable, true, true);
        return false;
    }
    // Identifiants, jamais de pseudos, au journal : un pseudo se change et se
    // lit par quiconque voit le salon, l'identifiant suffit à retrouver le compte.
    // Les identifiants des messages de l'exclusion (avis au salon, motif au
    // salon et en message privé au propriétaire) sont gardés avec elle :
    // `/unban` les efface, et la purge d'un an du journal les épargne tant
    // qu'elle dure. L'avis ne part qu'au salon, comme avant (`copyToOwner`).
    const notice: idSendLogMsg = {admin: "", owner: ""};
    await sendLog(client, `*Un joueur (id ${user.id}) a été exclu par un modérateur (id ${interaction.user.id}).*`, notice, false);
    const ids: idSendLogMsg = {admin: "", owner: ""};
    await sendLog(client, "**Reason:** " + reason, ids);
    if (!ids.admin) {
        // Motif absent du journal de modération : l'exclusion serait écrite
        // sans motif consigné (les conditions d'utilisation l'exigent), et son
        // avis à l'exclu n'aurait rien à citer. Rien n'est enregistré, les
        // messages déjà publiés sont retirés.
        await deleteBanMessages(client, {
            id_user: user.id,
            id_moderator: interaction.user.id,
            id_reason: "",
            date: new Date(),
            id_reason_owner: ids.owner || null,
            id_notice_admin: notice.admin || null,
        });
        await sendLog(client, "Ban not recorded: the reason could not be logged");
        await safeReply(interaction, texts.reasonNotLogged, true, true);
        return false;
    }
    // `set` ne lève pas : il rend son échec (colonne absente si la migration
    // a échoué, base verrouillée). Sans ce contrôle, l'exclusion n'était pas
    // écrite alors que le modérateur lisait « banned ».
    let failure: string | null = null;
    try {
        const status = await bdd.set('Ban',
            ['id_user', 'id_moderator', 'id_reason', 'id_reason_owner', 'id_notice_admin'],
            [user.id, interaction.user.id, ids.admin, ids.owner || null, notice.admin || null]);
        if (!status.success) {
            failure = status.message;
        }
    } catch (e) {
        failure = (e as TypeError).message;
    }
    if (failure !== null) {
        // L'avis et le motif sont déjà publiés : sans exclusion écrite, ils
        // décriraient une exclusion qui n'existe pas (et chaque nouvel essai
        // en publierait d'autres).
        await deleteBanMessages(client, {
            id_user: user.id,
            id_moderator: interaction.user.id,
            id_reason: ids.admin,
            date: new Date(),
            id_reason_owner: ids.owner || null,
            id_notice_admin: notice.admin || null,
        });
        await sendLog(client, 'Error while register ban : ' + failure);
        await safeReply(interaction, texts.notRecorded, true, true);
        return false;
    }
    // Ses annonces directes des salons GETI quittent le site (le relais ne les pousse plus) : demandé
    // dès l'exclusion écrite, pour qu'un échec du ménage des relais ci-dessous ne l'empêche pas.
    requestGetiResync();
    const OGMsgs: {id_msg: string}[] = await bdd.get('OGMsg', ['id_msg'], {}, {query: "id_author = ?", values: [user.id]}) as {id_msg: string}[];
    for (const OGMsg of OGMsgs) {
        await deleteDPMsgs(client, OGMsg.id_msg);
    }
    await safeReply(interaction, texts.done, true, true);
    return true;
}

export {ban};
