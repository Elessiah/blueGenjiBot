import type { ChatInputCommandInteraction, Client, GuildMember, Role, TextChannel } from "discord.js";
import { sendLog } from "../safe/sendLog.js";
import { safeFollowUp } from "../safe/safeFollowUp.js";
import { Bdd, getBddInstance } from "../bdd/Bdd.js";
import type { status } from "../types.js";
import { toSQLiteDate } from "../utils/toSQLiteDatetime.js";
import { ITERATION_UNLIMITED, initialIteration } from "./iteration.js";
import { langOf, type Lang } from "../tournament/staffMessageView.js";
import { isOwnerOrPresident } from "../check/requireStaff.js";

/**
 * Rappels **récurrents** (`/get-adhesion` avec `interval`) qu'un même auteur
 * peut garder actifs, tous serveurs confondus (un plafond par serveur se
 * doublait sur les deux serveurs BlueGenji), quels que soient le texte
 * (personnalisé ou par défaut) et la cible (membre, rôle ou salon).
 *
 * Le quota des envois du staff (`check/staffDmQuota.ts`) ne compte que
 * l'envoi immédiat : sans borne ici, un compte du staff détourné posait dix
 * rappels par heure (ou sans quota du tout vers un salon seul), chacun relancé
 * sans fin, et faisait partir des milliers de messages par jour. Le plafond
 * ne visait d'abord que le texte personnalisé en message privé : le texte par
 * défaut vers un rôle de 50 membres, ou un texte libre posté dans un salon,
 * passaient sans limite.
 */
export const MAX_RECURRING_REMINDERS = 5;

/**
 * Refus d'un rappel au-delà de {@link MAX_RECURRING_REMINDERS}, par langue.
 * Un rappel ne se supprime que depuis le serveur où il a été posé : un auteur
 * qui n'y a plus de droits demande au titulaire du bot ou à la présidence, qui
 * les voient et les suppriment depuis tout serveur.
 */
export const RECURRING_REMINDER_CAP_TEXTS: Record<Lang, string> = {
    fr: `Limite de ${MAX_RECURRING_REMINDERS} rappels récurrents atteinte, tous serveurs confondus : aucun rappel n'a été enregistré. Supprime-en un avec /delete-rappel-adhesion, sur le serveur où il a été posé (/show-rappel-adhesion ne liste que ceux du serveur courant), ou demande-le au titulaire du bot ou à la présidence.`,
    en: `Limit of ${MAX_RECURRING_REMINDERS} recurring reminders reached, across all servers: no reminder was saved. Delete one with /delete-rappel-adhesion, on the server where it was set (/show-rappel-adhesion only lists the current server's), or ask the bot's owner or the presidency.`,
};

/**
 * Même refus pour le titulaire du bot et la présidence, qui listent et
 * suppriment leurs rappels de tous les serveurs depuis n'importe lequel.
 */
export const RECURRING_REMINDER_CAP_TEXTS_ALL_SERVERS: Record<Lang, string> = {
    fr: `Limite de ${MAX_RECURRING_REMINDERS} rappels récurrents atteinte, tous serveurs confondus : aucun rappel n'a été enregistré. Supprime-en un avec /delete-rappel-adhesion (/show-rappel-adhesion liste ceux de tous les serveurs).`,
    en: `Limit of ${MAX_RECURRING_REMINDERS} recurring reminders reached, across all servers: no reminder was saved. Delete one with /delete-rappel-adhesion (/show-rappel-adhesion lists those of every server).`,
};

/**
 * @param userId Auteur refusé.
 * @param lang Langue du refus.
 * @returns Le refus du plafond qui dit à cet auteur comment libérer une place.
 */
export function recurringReminderCapText(userId: string, lang: Lang): string {
    return (isOwnerOrPresident(userId) ? RECURRING_REMINDER_CAP_TEXTS_ALL_SERVERS : RECURRING_REMINDER_CAP_TEXTS)[lang];
}

/**
 * Vérifie, en lecture seule, si l'auteur a déjà {@link MAX_RECURRING_REMINDERS}
 * rappels récurrents : `/get-adhesion` refuse ainsi un rappel **avant** de lire
 * les membres d'un rôle et de rien envoyer. L'insertion plafonnée en une
 * instruction ({@link setupIntervalAdhesion}) reste la garde finale (deux
 * commandes simultanées). Une base indisponible rend `false` : l'insertion
 * décide alors.
 * @param authorId Auteur du rappel demandé.
 * @returns `true` si le plafond est déjà atteint.
 */
export async function recurringReminderCapReached(authorId: string): Promise<boolean> {
    try {
        const bdd: Bdd = await getBddInstance();
        const rows = await bdd.raw<{ n: number }>(
            "SELECT COUNT(*) AS n FROM AdhesionInterval WHERE author_id = ? AND interval_days > 0", [authorId]);
        return (rows[0]?.n ?? 0) >= MAX_RECURRING_REMINDERS;
    } catch {
        return false;
    }
}

/** Réponses de la programmation d'un rappel, par langue. */
export const SETUP_REMINDER_TEXTS: Record<Lang, {
    noSend: string;
    invalidDate: string;
    failed: string;
    scheduled: (when: number, suite: string) => string;
    everyDays: (days: number) => string;
    totalSends: (count: number) => string;
}> = {
    fr: {
        noSend: "Impossible de programmer un rappel sans aucun envoi à faire !",
        invalidDate: "Échéance invalide : aucun rappel n'a été programmé. Vérifiez la date (jj/mm/aaaa) ou l'intervalle.",
        failed: "Echec de la programmation ! Veuillez réessayer !",
        scheduled: (when, suite) => `Rappel programmé. Prochain envoi <t:${when}:F> (**<t:${when}:R>**)${suite}.`,
        everyDays: (days) => `, puis tous les **${days} jours**`,
        totalSends: (count) => `, ${count} envois au total`,
    },
    en: {
        noSend: "Cannot schedule a reminder with nothing to send!",
        invalidDate: "Invalid date: no reminder was scheduled. Check the date (dd/mm/yyyy) or the interval.",
        failed: "Scheduling failed! Please try again!",
        scheduled: (when, suite) => `Reminder scheduled. Next send <t:${when}:F> (**<t:${when}:R>**)${suite}.`,
        everyDays: (days) => `, then every **${days} days**`,
        totalSends: (count) => `, ${count} sends in total`,
    },
};

/**
 * Insère le rappel, en une instruction, seulement si l'auteur a moins de
 * {@link MAX_RECURRING_REMINDERS} rappels récurrents, tous serveurs confondus
 * (compte et écriture sans attente entre eux). Un rappel est récurrent s'il a
 * une cadence (`interval_days > 0`, `/get-adhesion` avec `interval`) : le
 * rappel de péremption de `/adhesion-valide` (cadence 0, un envoi) n'en est
 * pas un, et un rappel à nombre d'envois fini reste compté jusqu'au dernier
 * (le compte sur `iteration`, qui décroît, le laissait sortir avant la fin).
 */
const CAPPED_REMINDER_INSERT = `INSERT INTO AdhesionInterval
        (message, guild_id, channel_id, member_id, role_id, author_id, interval_days, nextTransmission, iteration)
    SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?
    WHERE (SELECT COUNT(*) FROM AdhesionInterval
           WHERE author_id = ? AND interval_days > 0) < ?`;

/** Destinataires d'un rappel : au moins l'un des trois, ou un message seul. */
export interface ReminderTarget {
    /** Message personnalisé à joindre aux adhésions. */
    message: string | null;
    /** Canal cible, ou null. */
    channel: TextChannel | null;
    /** Membre cible, ou null. */
    member: GuildMember | null;
    /** Rôle cible, ou null. */
    role: Role | null;
}

/** Cadence d'un rappel. */
export interface ReminderSchedule {
    /** Intervalle en jours. */
    intInterval: number;
    /** Date du premier envoi. */
    nextTransmission: Date;
    /** Nombre d'envois à faire, ou `undefined` pour un rappel sans terme. */
    iteration?: number;
}

/**
 * Programme un rappel d'adhésion à intervalle régulier dans la base de données.
 * @param client Client Discord utilisé pour les logs.
 * @param interaction Interaction utilisateur pour les réponses.
 * @param target Message et destinataires du rappel.
 * @param schedule Intervalle, premier envoi et nombre d'envois.
 */
export async function setupIntervalAdhesion(
    client: Client,
    interaction: ChatInputCommandInteraction,
    target: ReminderTarget,
    schedule: ReminderSchedule
): Promise<void> {
    const { message, channel, member, role } = target;
    const { intInterval, nextTransmission, iteration } = schedule;
    if (!interaction.guild) return;
    const lang = langOf(interaction.locale);
    const texts = SETUP_REMINDER_TEXTS[lang];

    // Un rappel qui n'a aucun envoi à faire n'est pas un rappel : on refuse de
    // l'écrire plutôt que de laisser la base décider de ce qu'il devient. Le
    // `iteration ? iteration : -1` d'avant, lui, faisait tomber le zéro du côté
    // falsy et posait un rappel **perpétuel** — l'inverse de la demande.
    const storedIteration: number | null = initialIteration(iteration);
    if (storedIteration === null) {
        await sendLog(client, "Rappel refusé : " + iteration + " n'est pas un nombre d'envois.");
        await safeFollowUp(
            interaction,
            texts.noSend,
            true,
            []
        );
        return;
    }

    // Deux saisies libres mènent ici, et aucune n'est vérifiée en amont.
    //
    // `/adhesion-valide` construit cette date depuis une saisie annoncée en
    // `jj/mm/aaaa`. Une saisie que `Date` ne comprend pas — la forme ISO, par
    // exemple, que l'on tape par habitude — donne une date invalide, et
    // `toSQLiteDate` levait alors un `RangeError` au beau milieu du handler :
    // le membre vient de recevoir « votre adhésion est validée », aucun
    // rappel n'est posé, et personne ne l'apprend.
    //
    // `/get-adhesion` y mène par l'autre bout : son option `interval` est du
    // texte libre que rien ne borne, et une cadence assez grande sort de ce
    // que `Date` sait représenter. Elle a longtemps été bornée à 20 jours,
    // non par choix de produit mais parce que le rappel était alors un
    // `setInterval` en mémoire, dont le délai tient dans un entier 32 bits
    // signé — 24,86 jours. Le passage à une date en base relevée par cron a
    // retiré le plafond **et** sa raison d'être, dans le même commit. Le seul
    // plafond qui subsiste est celui de `Date`, et c'est lui qu'on tient ici.
    //
    // Le refus est donc ici, où passe l'écriture de **tout** rappel, plutôt
    // que chez l'un des deux appelants.
    if (!Number.isFinite(nextTransmission.getTime())) {
        await sendLog(client, "Rappel refusé : date d'échéance invalide.");
        await safeFollowUp(
            interaction,
            texts.invalidDate,
            true,
            []
        );
        return;
    }

    // La colonne `message` refuse `NULL` : sans texte, le rappel garde une
    // chaîne vide, que l'envoi remplace par le texte par défaut (`||`). Un
    // `NULL` faisait échouer l'écriture de tout rappel sans message.
    const storedMessage: string = message ?? "";
    const values: unknown[] = [
        storedMessage,
        interaction.guild.id,
        channel?.id ?? null,
        member?.id ?? null,
        role?.id ?? null,
        interaction.user.id,
        intInterval,
        toSQLiteDate(nextTransmission),
        storedIteration,
    ];
    const capped = intInterval > 0;
    const result: status = capped
        ? await insertCapped(values, interaction.user.id)
        : await insertUncapped(values);
    if (result.success && result.message === CAP_REACHED) {
        await safeFollowUp(interaction, recurringReminderCapText(interaction.user.id, lang), true, []);
        return;
    }

    if (!result.success) {
        await sendLog(client, "Erreur lors de la programmation d'un rappel : " + result.message);
        await safeFollowUp(
            interaction,
            texts.failed,
            true,
            []
        );
        return;
    }

    // Le message annonçait « dans N jours » quel que soit l'appelant, ce qui
    // donnait « dans 0 jours » à `/adhesion-valide`, dont l'échéance est une
    // date de péremption et non une cadence. Il dit désormais la seule chose
    // que les deux appelants ont en commun : **quand** part le prochain envoi.
    // `<t:...:F>` et `<t:...:R>` sont rendus par Discord dans le fuseau du
    // lecteur, comme le fait déjà `/show-rappel-adhesion`.
    const quand: number = Math.floor(nextTransmission.getTime() / 1000);
    let suite: string = "";
    if (storedIteration === ITERATION_UNLIMITED) suite = texts.everyDays(intInterval);
    else if (storedIteration > 1) suite = texts.totalSends(storedIteration);
    await safeFollowUp(
        interaction,
        texts.scheduled(quand, suite),
        false,
        []
    );
}

/**
 * Écrit un rappel non soumis à {@link MAX_RECURRING_REMINDERS}. Comme
 * {@link insertCapped}, ne lève pas : une base indisponible (restauration en
 * cours, par exemple) devient un échec, que l'auteur apprend.
 * @param values Valeurs de l'insertion, dans l'ordre des colonnes.
 * @returns Résultat de l'écriture.
 */
async function insertUncapped(values: unknown[]): Promise<status> {
    try {
        const bdd: Bdd = await getBddInstance();
        return await bdd.set(
            "AdhesionInterval",
            ["message", "guild_id", "channel_id", "member_id", "role_id", "author_id", "interval_days", "nextTransmission", "iteration"],
            values,
        );
    } catch (error) {
        return { success: false, message: `Error while adding "AdhesionInterval": ${(error as Error).message}` };
    }
}

/** Marque d'un rappel refusé par {@link MAX_RECURRING_REMINDERS}. */
const CAP_REACHED = "cap reached";

/**
 * Écrit un rappel soumis à {@link MAX_RECURRING_REMINDERS}.
 * @param values Valeurs de l'insertion, dans l'ordre des colonnes.
 * @param authorId Auteur du rappel.
 * @returns Succès (message {@link CAP_REACHED} si rien n'a été écrit faute de
 *   place), ou l'échec de l'écriture.
 */
async function insertCapped(values: unknown[], authorId: string): Promise<status> {
    try {
        const bdd: Bdd = await getBddInstance();
        const written = await bdd.write(CAPPED_REMINDER_INSERT, [...values, authorId, MAX_RECURRING_REMINDERS]);
        return written > 0
            ? { success: true, message: "Successfully added " }
            : { success: true, message: CAP_REACHED };
    } catch (error) {
        return { success: false, message: `Error while adding "AdhesionInterval": ${(error as Error).message}` };
    }
}
