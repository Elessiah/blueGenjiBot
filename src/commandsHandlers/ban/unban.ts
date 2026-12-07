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
import {isBlueGenjiStaff} from "../../check/blueGenjiStaff.js";
import type {PermissionCheck} from "../../check/requireStaff.js";
import {warnRefusalOnce} from "../../check/refusalWarn.js";

/** Réponses de `/unban`, dans les deux langues du bot. */
export const UNBAN_TEXTS: Record<Lang, {
    noGuild: string;
    noPermission: string;
    noTarget: string;
    unavailable: string;
    unknown: string;
    done: string;
}> = {
    fr: {
        noGuild: "Erreur interne : le serveur de la commande est introuvable. Réessaie !",
        noPermission: "Lever une exclusion est réservé au staff BlueGenji (depuis un serveur BlueGenji).\n" +
            "Pour faire lever une exclusion, contacte le staff BlueGenji.",
        noTarget: "Paramètre 'id_ban' introuvable ! Réessaie !",
        unavailable: "La base du bot est indisponible : réessaie dans quelques minutes.",
        unknown: "Aucune exclusion pour cet identifiant !",
        done: "Exclusion levée.",
    },
    en: {
        noGuild: "Internal error. The guild was not found with the interaction. Please try again !",
        noPermission: "Lifting a ban is reserved for BlueGenji staff (from a BlueGenji server).\n" +
            "To have a ban lifted, contact BlueGenji staff.",
        noTarget: "Parameter 'id_ban' was not found ! Please try again !",
        unavailable: "The database is unavailable. Please try again in a few minutes.",
        unknown: "Unknown ID ban !",
        done: "User successfully unbanned.",
    },
};

/**
 * Retire un utilisateur de la liste de bannissement (gestionnaire de `/unban`).
 *
 * Deux paramètres seulement : `main.ts` appelle tout gestionnaire avec
 * `(client, interaction, guildId)`, et un troisième paramètre y recevrait
 * l'identifiant du serveur — la vérification des droits passe donc par
 * {@link unbanWith}.
 * @param client Client Discord utilisé pour les appels API.
 * @param interaction Interaction utilisateur en cours.
 * @returns `false` si préconditions/permissions/paramètres invalides; `true` quand la commande est traitée (ID inconnu ou débannissement effectué).
 */
async function unban(client: Client,
                     interaction: ChatInputCommandInteraction): Promise<boolean> {
    return unbanWith(client, interaction, checkPermissions);
}

/**
 * Corps de `/unban`, avec la vérification des droits sur le serveur fournie.
 * @param client Client Discord utilisé pour les appels API.
 * @param interaction Interaction utilisateur en cours.
 * @param check Vérification des droits sur le serveur.
 * @returns Voir {@link unban}.
 */
async function unbanWith(client: Client,
                         interaction: ChatInputCommandInteraction,
                         check: PermissionCheck): Promise<boolean> {
    const texts = UNBAN_TEXTS[langOf(interaction.locale)];
    const guild: Guild | null = interaction.guild;
    if (!guild) {
        await safeReply(interaction, texts.noGuild);
        return false;
    }
    // Réservé au staff BlueGenji (décision du 7 décembre 2026) : avant,
    // l'administrateur de tout serveur d'au moins 50 membres (comptes de bots
    // compris) levait toute exclusion du réseau — un serveur monté pour
    // l'occasion avec une cinquantaine de comptes de bots suffisait. Les
    // administrateurs partenaires prononcent toujours les exclusions.
    if (!(await isBlueGenjiStaff(interaction, check))) {
        warnRefusalOnce("unban", interaction.user.id, `[unban] refus pour le compte ${interaction.user.id}`);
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

export {unban, unbanWith};
