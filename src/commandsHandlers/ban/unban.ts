import {safeReply} from "../../safe/safeReply.js";
import {checkPermissions} from "../../check/checkPermissions.js";
import {Bdd, getBddInstance} from "../../bdd/Bdd.js";
import type {ChatInputCommandInteraction, Client, Guild} from "discord.js";
import {Ban} from "../../bdd/types.js";
import {deleteBanMessages} from "../../privacy/staffLogRetention.js";
import {forgetBanVerdict} from "../../check/checkBan.js";
import {requestGetiResync} from "../../geti/getiRelay.js";
import {sendLog} from "../../safe/sendLog.js";
import {safeErrorDetail} from "../../safe/errorGuards.js";
import {langOf, type Lang} from "../../tournament/staffMessageView.js";

/** Réponses de `/unban`, dans les deux langues du bot. */
export const UNBAN_TEXTS: Record<Lang, {
    noGuild: string;
    tooSmall: string;
    noPermission: string;
    noTarget: string;
    unavailable: string;
    unknown: string;
    done: string;
}> = {
    fr: {
        noGuild: "Erreur interne : le serveur de la commande est introuvable. Réessaie !",
        tooSmall: "Ton serveur n'a pas assez de membres pour lever une exclusion.\n" +
            "Il en faut 50 au moins.\n" +
            "Au besoin, contacte 'Elessiah' ou les administrateurs d'un serveur qui remplit la condition.\n",
        noPermission: "Tu n'as pas la permission de lever une exclusion.\n" +
            "Au besoin, contacte 'Elessiah' ou les administrateurs de ton serveur.\n",
        noTarget: "Paramètre 'id_ban' introuvable ! Réessaie !",
        unavailable: "La base du bot est indisponible : réessaie dans quelques minutes.",
        unknown: "Aucune exclusion pour cet identifiant !",
        done: "Exclusion levée.",
    },
    en: {
        noGuild: "Internal error. The guild was not found with the interaction. Please try again !",
        tooSmall: "Your server doesn't have enough members to unban users.\n" +
            "A minimum of 50 members is required.\n" +
            "If necessary, please contact 'Elessiah' or the administrators of a server that meets the requirements to take appropriate measures.\n",
        noPermission: "You don't have permission to unban users.\n" +
            "Please contact 'Elessiah' or your server administrators to take appropriate action if needed.\n",
        noTarget: "Parameter 'id_ban' was not found ! Please try again !",
        unavailable: "The database is unavailable. Please try again in a few minutes.",
        unknown: "Unknown ID ban !",
        done: "User successfully unbanned.",
    },
};

/**
 * Retire un utilisateur de la liste de bannissement.
 * @param client Client Discord utilisé pour les appels API.
 * @param interaction Interaction utilisateur en cours.
 * @returns `false` si préconditions/permissions/paramètres invalides; `true` quand la commande est traitée (ID inconnu ou débannissement effectué).
 */
async function unban(client: Client,
                     interaction: ChatInputCommandInteraction): Promise<boolean> {
    const texts = UNBAN_TEXTS[langOf(interaction.locale)];
    const guild: Guild | null = interaction.guild;
    if (!guild) {
        await safeReply(interaction, texts.noGuild);
        return false;
    }
    if (guild.id !== process.env.SERV_RIVALS && guild.id !== process.env.SERV_GENJI && guild.memberCount < 50) {
        await safeReply(interaction, texts.tooSmall);
        return false;
    }
    if (!(await checkPermissions(interaction))) {
        await safeReply(interaction, texts.noPermission);
        return false;
    }
    const target: string | null = interaction.options.getString("id_ban");
    if (!target) {
        await safeReply(interaction, texts.noTarget);
        return false;
    }
    let bdd: Bdd;
    try {
        bdd = await getBddInstance();
    } catch (error) {
        // Restauration en cours : la base ne se rouvre pas avant la fin de la copie.
        await sendLog(client, `Failed to unban: ${safeErrorDetail(error)}`);
        await safeReply(interaction, texts.unavailable);
        return true;
    }
    // L'avis remis à l'exclu est mis en file **avant** la levée : la ligne
    // `Ban` est le seul endroit qui garde son identifiant, et un arrêt du bot
    // entre les deux le laisserait sinon introuvable. Effacé ci-dessous, il en
    // sort. Au mieux : une table ou une colonne d'avis absente (étape du schéma
    // en échec) n'empêche jamais la levée — le staff en est averti.
    await bdd.write("INSERT OR IGNORE INTO BanNoticeWithdrawal (id_user, id_message, queued_at) "
        + "SELECT id_user, id_notice_user, ? FROM Ban WHERE id_user = ? AND id_notice_user IS NOT NULL", [Date.now(), target])
        .catch((error: unknown) => sendLog(client, `Ban notice not queued before unban: ${safeErrorDetail(error)}`));
    let removed: Ban[];
    try {
        // La ligne effacée est rendue par la même instruction : un avis remis
        // pendant la levée y figure déjà (sinon, il se voit sans ligne et s'efface lui-même).
        removed = await bdd.writeReturning<Ban>("DELETE FROM Ban WHERE id_user = ? RETURNING *", [target]);
    } catch (error) {
        // Base fermée (restauration) ou occupée : « ID inconnu » serait faux.
        // L'avis mis en file reste : la purge de nuit l'effacera et la ligne
        // `Ban` l'oubliera, ce qui ne fait que retirer un rappel à l'exclu
        // (l'avis du jour suivant le remplace) — le retirer de la file, au
        // contraire, pouvait perdre un avis qu'un retrait concurrent y croyait gardé.
        await sendLog(client, `Failed to unban: ${safeErrorDetail(error)}`);
        await safeReply(interaction, texts.unavailable);
        return true;
    }
    if (removed.length === 0) {
        await safeReply(interaction, texts.unknown);
    } else {
        // Le relais garde une minute le verdict « exclu » : la levée vaut sur-le-champ.
        forgetBanVerdict(target);
        // Ses annonces directes encore dans les salons GETI reviennent sur le site.
        requestGetiResync();
        // Réponse d'abord : Discord n'attend que 3 s, et les suppressions
        // ci-dessous font plusieurs appels.
        await safeReply(interaction, texts.done);
        // Le motif et l'avis de l'exclusion n'ont plus d'objet : effacés du
        // salon du staff et des messages privés du propriétaire. Au mieux — ce
        // qui resterait n'est plus protégé de la purge d'un an du journal.
        for (const ban of removed) {
            await deleteBanMessages(client, ban);
        }
    }
    return true;
}

export {unban};
