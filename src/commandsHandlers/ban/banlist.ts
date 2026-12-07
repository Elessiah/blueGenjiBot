import {MessageFlags, type ChatInputCommandInteraction, type Client, type TextChannel} from "discord.js";

import type {Bdd} from "../../bdd/Bdd.js";
import {getBddInstance} from '../../bdd/Bdd.js';
import type {Ban} from "../../bdd/types.js";
import {checkPermissions} from "../../check/checkPermissions.js";
import {safeReply} from "../../safe/safeReply.js";
import {safeFollowUp} from "../../safe/safeFollowUp.js";
import {sendLog} from "../../safe/sendLog.js";
import {splitForDiscord} from "../../utils/splitForDiscord.js";
import {cutText} from "../../utils/cutText.js";
import {safeErrorDetail} from "../../safe/errorGuards.js";
import {isBlueGenjiGuild} from "../admin/setTournamentLink.js";
import {langOf, type Lang} from "../../tournament/staffMessageView.js";
import type {PermissionCheck} from "../../check/requireStaff.js";

/** Refus de `/ban-list`, dans les deux langues du bot. */
export const BANLIST_REFUSAL: Record<Lang, string> = {
    fr: "La liste des exclusions du réseau est réservée au staff BlueGenji (depuis un serveur BlueGenji).\n" +
        "Pour lever une exclusion avec /unban, utilise l'identifiant Discord du joueur concerné.",
    en: "The network ban list is reserved for BlueGenji staff (from a BlueGenji server).\n" +
        "To lift a ban with /unban, use the Discord ID of the player concerned.",
};

/** Base indisponible (restauration), dans les deux langues du bot. */
export const BANLIST_UNAVAILABLE: Record<Lang, string> = {
    fr: "La liste des exclusions est indisponible : réessaie dans quelques minutes.",
    en: "The ban list is unavailable: please try again in a few minutes.",
};

/** Longueur maximale d'un motif dans la liste : une ligne reste lisible et tient dans un message. */
export const BANLIST_REASON_MAX = 300;

/** Longueur maximale d'un pseudo dans la liste (Discord en permet 32). */
const BANLIST_NAME_MAX = 40;

/**
 * Prépare un texte libre (motif, pseudo) pour un bloc de code en ligne :
 * sans accent grave (il fermerait le bloc et casserait l'affichage des lignes
 * suivantes), sans saut de ligne, et coupé à `max` caractères — une ligne ne
 * dépasse donc jamais la taille d'un message et n'est jamais coupée en deux.
 * @param text Texte brut.
 * @param max Longueur maximale.
 * @returns Le texte, sûr dans un bloc de code en ligne.
 */
export function inlineCodeSafe(text: string, max: number): string {
    return cutText(text.replaceAll("`", "'").replace(/\s+/g, " ").trim(), max);
}

/**
 * Qui lit la liste complète des exclusions : le titulaire et la présidence,
 * d'où qu'ils la demandent, et le staff d'un serveur BlueGenji
 * (`checkPermissions` lancé **depuis** `SERV_GENJI` / `SERV_RIVALS`).
 *
 * Avant, `checkPermissions` seul suffisait : l'administrateur de **tout**
 * serveur où le bot est installé — y compris un serveur créé pour l'occasion —
 * lisait la liste de tout le réseau (pseudos, modérateurs, motifs). Pas de
 * liste énumérable sans droit : un administrateur partenaire garde
 * `/ban-user-…` et `/unban` (par l'identifiant Discord du joueur), pas la
 * liste.
 * @param interaction Interaction `/ban-list`.
 * @param check Vérification des droits (défaut : `checkPermissions`).
 * @returns `true` si l'auteur peut lire la liste.
 */
export async function canReadBanList(interaction: ChatInputCommandInteraction,
                                     check: PermissionCheck = checkPermissions): Promise<boolean> {
    const userId = interaction.user.id;
    if (userId === process.env.OWNER_ID || userId === process.env.PRESIDENT) {
        return true;
    }
    if (!isBlueGenjiGuild(interaction.guildId)) {
        return false;
    }
    return check(interaction);
}

/**
 * Affiche la liste des utilisateurs bannis, en plusieurs messages éphémères
 * si elle dépasse la limite d'un message Discord.
 * @param client Client Discord utilisé pour les appels API.
 * @param interaction Interaction utilisateur en cours.
 */
async function banlist(client: Client,
                       interaction: ChatInputCommandInteraction): Promise<void> {
    // Chaque ligne recopie la raison du bannissement, relue dans le canal
    // d'administration de BlueGenji (`INFO_SERV`) : le contenu d'un salon
    // privé, le nom des bannis et celui des modérateurs.
    const lang: Lang = langOf(interaction.locale);
    if (!(await canReadBanList(interaction))) {
        console.warn(`[ban-list] refus pour le compte ${interaction.user.id}`);
        await safeReply(interaction, BANLIST_REFUSAL[lang]);
        return;
    }
    let ban_users: Ban[];
    try {
        const bdd: Bdd = await getBddInstance();
        ban_users = await bdd.get("Ban") as Ban[];
    } catch (error) {
        // Base fermée (restauration) : « aucune exclusion » serait faux.
        await sendLog(client, `ban-list: ${safeErrorDetail(error)}`);
        await safeReply(interaction, BANLIST_UNAVAILABLE[lang]);
        return;
    }
    if (ban_users.length === 0) {
        await safeReply(interaction, lang === "en" ? "There are no banned users." : "Aucune exclusion en cours.");
        return;
    }
    // Les lectures Discord (pseudos, motifs) dépassent vite les 3 s qu'accorde
    // Discord pour accuser l'interaction : la réponse est différée. Une
    // interaction déjà expirée ne peut plus recevoir de réponse.
    try {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    } catch (error) {
        await sendLog(client, `ban-list: deferReply failed: ${safeErrorDetail(error)}`);
        return;
    }
    let logChannel: TextChannel | null = null;
    try {
        logChannel = await client.channels.fetch(process.env.INFO_SERV!) as TextChannel | null;
    } catch (e) {
        await sendLog(client, "Error while retrieving ban log channel : " + (e as TypeError).message);
    }
    if (!logChannel) {
        await sendLog(client, "Log channel was not found !");
    }
    let msg: string = lang === "en" ? "Banned users:\n" : "Joueurs exclus :\n";
    for (const user of ban_users) {
        msg += await describeBan(client, logChannel, user, lang);
    }
    const chunks = splitForDiscord(msg);
    await safeReply(interaction, chunks[0], true, true);
    for (const chunk of chunks.slice(1)) {
        await safeFollowUp(interaction, chunk, true);
    }
}

/**
 * Une ligne de la liste : exclu, modérateur, motif, date, identifiant.
 * @param client Client Discord.
 * @param logChannel Salon qui porte les motifs, ou `null` s'il est illisible.
 * @param user Exclusion à décrire.
 * @param lang Langue du lecteur.
 * @returns La ligne, terminée par un saut de ligne.
 */
async function describeBan(client: Client, logChannel: TextChannel | null, user: Ban, lang: Lang): Promise<string> {
    let banned: string;
    let moderator: string;
    let reason: string;
    try {
        banned = (await client.users.fetch(user.id_user)).username;
    } catch {
        banned = "Unknown User";
    }
    try {
        moderator = (await client.users.fetch(user.id_moderator)).username;
    } catch {
        moderator = "Unknown Moderator";
    }
    if (!logChannel) {
        reason = "Unknown Reason";
    } else {
        try {
            reason = (await logChannel.messages.fetch(user.id_reason)).content;
        } catch (e) {
            reason = "UnknownReason";
            await sendLog(client, "Error while retrieving ban reason : " + (e as TypeError).message);
        }
    }
    banned = inlineCodeSafe(banned, BANLIST_NAME_MAX);
    moderator = inlineCodeSafe(moderator, BANLIST_NAME_MAX);
    reason = inlineCodeSafe(reason, BANLIST_REASON_MAX) || "-";
    return lang === "en"
        ? ` - \`${banned}\` banned by \`${moderator}\` for \`${reason}\` (${user.date}). Discord ID: ${user.id_user}\n`
        : ` - \`${banned}\` exclu par \`${moderator}\` pour \`${reason}\` (${user.date}). Identifiant Discord : ${user.id_user}\n`;
}

export {banlist, describeBan};
