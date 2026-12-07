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
import {isBlueGenjiStaff} from "../../check/blueGenjiStaff.js";
import {langOf, type Lang} from "../../tournament/staffMessageView.js";
import type {PermissionCheck} from "../../check/requireStaff.js";
import {warnRefusalOnce} from "../../check/refusalWarn.js";

/** Refus de `/ban-list`, dans les deux langues du bot. */
export const BANLIST_REFUSAL: Record<Lang, string> = {
    fr: "La liste des exclusions du réseau est réservée au staff BlueGenji (depuis un serveur BlueGenji).\n" +
        "Pour faire lever une exclusion, contacte le staff BlueGenji.",
    en: "The network ban list is reserved for BlueGenji staff (from a BlueGenji server).\n" +
        "To have a ban lifted, contact BlueGenji staff.",
};

/** Base indisponible (restauration), dans les deux langues du bot. */
export const BANLIST_UNAVAILABLE: Record<Lang, string> = {
    fr: "La liste des exclusions est indisponible : réessaie dans quelques minutes.",
    en: "The ban list is unavailable: please try again in a few minutes.",
};

/** Libellés d'une valeur illisible dans la liste, dans les deux langues du bot. */
export const BANLIST_UNKNOWN: Record<Lang, {user: string; moderator: string; reason: string}> = {
    fr: {user: "Compte inconnu", moderator: "Modérateur inconnu", reason: "Motif illisible"},
    en: {user: "Unknown user", moderator: "Unknown moderator", reason: "Unreadable reason"},
};

/** Identifiant Discord (snowflake) : seul un tel identifiant de message est demandé au salon. */
const SNOWFLAKE = /^\d{17,20}$/;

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

/** Nombre de lignes décrites en parallèle (lectures Discord de pseudos et de motifs). */
export const BANLIST_CONCURRENCY = 5;

/**
 * Temps accordé aux lectures Discord : le jeton d'une réponse différée expire
 * au bout de 15 minutes. Passé ce délai, les lignes restantes sortent sans
 * pseudo ni motif (date et identifiant Discord, ce qui suffit à `/unban`).
 */
export const BANLIST_LOOKUP_BUDGET_MS = 10 * 60 * 1000;

/**
 * État partagé par les lignes d'une même liste : pseudos déjà lus (un
 * modérateur qui a posé cent exclusions n'est lu qu'une fois, un compte
 * introuvable n'est pas redemandé), motifs illisibles comptés pour **un seul**
 * message de journal, et l'heure limite des lectures.
 */
export interface BanLookups {
    /** Pseudo (ou `null` si illisible) par identifiant, sous forme de promesse partagée. */
    names: Map<string, Promise<string | null>>;
    /** Nombre de motifs que le salon n'a pas pu rendre. */
    reasonFailures: number;
    /** Instant (ms) après lequel plus aucune lecture Discord n'est lancée. */
    deadline: number;
}

/**
 * @param now Instant de départ, en millisecondes (défaut : maintenant).
 * @returns Un état de lecture neuf, vide.
 */
export function newBanLookups(now: number = Date.now()): BanLookups {
    return { names: new Map(), reasonFailures: 0, deadline: now + BANLIST_LOOKUP_BUDGET_MS };
}

/**
 * Exécute `task` sur chaque élément, `limit` à la fois, en gardant l'ordre.
 * @param items Éléments.
 * @param limit Parallélisme maximal.
 * @param task Travail par élément (ne doit pas lever).
 * @returns Les résultats, dans l'ordre des éléments.
 */
export async function mapWithConcurrency<T, R>(items: readonly T[], limit: number, task: (item: T) => Promise<R>): Promise<R[]> {
    const results: R[] = new Array<R>(items.length);
    let next = 0;
    const worker = async (): Promise<void> => {
        while (next < items.length) {
            const index = next++;
            results[index] = await task(items[index]);
        }
    };
    await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
    return results;
}

/**
 * Qui lit la liste complète des exclusions : le staff BlueGenji
 * ({@link isBlueGenjiStaff}).
 *
 * Avant, `checkPermissions` seul suffisait : l'administrateur de **tout**
 * serveur où le bot est installé lisait la liste de tout le réseau (pseudos,
 * modérateurs, motifs). Un administrateur partenaire garde `/ban-user-…`, pas
 * la liste ni `/unban`.
 * @param interaction Interaction `/ban-list`.
 * @param check Vérification des droits (défaut : `checkPermissions`).
 * @returns `true` si l'auteur peut lire la liste.
 */
export async function canReadBanList(interaction: ChatInputCommandInteraction,
                                     check: PermissionCheck = checkPermissions): Promise<boolean> {
    return isBlueGenjiStaff(interaction, check);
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
        warnRefusalOnce("ban-list", interaction.user.id, `[ban-list] refus pour le compte ${interaction.user.id}`);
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
    const lookups = newBanLookups();
    const lines = await mapWithConcurrency(ban_users, BANLIST_CONCURRENCY,
        (user) => describeBan(client, logChannel, user, lang, lookups));
    msg += lines.join("");
    if (lookups.reasonFailures > 0) {
        await sendLog(client, `ban-list: ${lookups.reasonFailures} motif(s) absent(s) ou illisible(s) dans le salon de journal.`);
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
 * @param lookups État partagé de la liste (cache de pseudos, échecs, heure limite).
 * @returns La ligne, terminée par un saut de ligne.
 */
async function describeBan(client: Client, logChannel: TextChannel | null, user: Ban, lang: Lang,
                           lookups: BanLookups = newBanLookups()): Promise<string> {
    const readName = (id: string): Promise<string | null> => {
        let cached = lookups.names.get(id);
        if (!cached) {
            cached = Date.now() > lookups.deadline
                ? Promise.resolve(null)
                : client.users.fetch(id).then((account) => account.username, () => null);
            lookups.names.set(id, cached);
        }
        return cached;
    };
    const [bannedName, moderatorName] = await Promise.all([readName(user.id_user), readName(user.id_moderator)]);
    const unknown = BANLIST_UNKNOWN[lang];
    let banned: string = bannedName ?? unknown.user;
    let moderator: string = moderatorName ?? unknown.moderator;
    let reason: string = unknown.reason;
    // Une exclusion posée quand le salon de journal était injoignable porte un
    // `id_reason` vide : `messages.fetch("")` rendrait une collection (pas un
    // message), et la ligne — donc toute la liste — échouerait. Elle compte
    // parmi les motifs illisibles du journal : le staff apprend qu'une
    // exclusion n'a pas de motif consigné.
    if (!SNOWFLAKE.test(user.id_reason ?? "")) {
        lookups.reasonFailures++;
    } else if (logChannel && Date.now() <= lookups.deadline) {
        try {
            const message = await logChannel.messages.fetch(user.id_reason);
            if (typeof message?.content === "string") {
                reason = message.content;
            } else {
                lookups.reasonFailures++;
            }
        } catch {
            lookups.reasonFailures++;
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
