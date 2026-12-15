/**
 * Garde des commandes réservées au staff : la même vérification que les
 * commandes sœurs (`checkPermissions` : titulaire, présidence, rôle admin du
 * bot ou administrateur du serveur), plus un refus **qui répond**.
 *
 * Sans réponse, Discord affiche « L'application ne répond plus » : c'est ce
 * que faisait `/adhesion-valide` à un membre sans droit. Le refus part en
 * éphémère, dans la langue du client Discord de l'auteur.
 *
 * Journal : l'identifiant du compte refusé ne va **que** dans pm2
 * (`console.warn`) ; le salon de journal Discord reçoit « un compte », jamais
 * un identifiant ni un pseudo (règle de vie privée des messages Discord), et
 * au plus une ligne par commande toutes les {@link REFUSAL_LOG_COOLDOWN_MS}
 * millisecondes, pour qu'un script qui martèle la commande n'inonde pas le
 * salon ; la ligne pm2 est elle aussi limitée (une par compte et par commande
 * et par minute, `refusalWarn.ts`).
 */

import type { ChatInputCommandInteraction, Client } from "discord.js";
import { checkPermissions } from "./checkPermissions.js";
import { isBotOwner } from "./requireOwner.js";
import { safeReply } from "../safe/safeReply.js";
import { sendLog } from "../safe/sendLog.js";
import { warnRefusalOnce } from "./refusalWarn.js";
import { langOf, type Lang } from "../tournament/staffMessageView.js";

/** Refus d'une commande réservée au staff, dans les deux langues du bot. */
export const STAFF_ONLY_REFUSAL: Record<Lang, string> = {
    fr: "Tu n'as pas la permission d'utiliser cette commande : elle est réservée au staff.",
    en: "You do not have permission to use this command: it is reserved for staff.",
};

/** Délai minimal entre deux lignes de journal Discord pour une même commande refusée. */
export const REFUSAL_LOG_COOLDOWN_MS = 10 * 60 * 1000;

/** Dernière ligne de journal Discord écrite, par commande. */
const lastRefusalLog = new Map<string, number>();

/** Vérification injectable (les tests n'ont pas de serveur Discord). */
export type PermissionCheck = (interaction: ChatInputCommandInteraction) => Promise<boolean>;

/**
 * @param client Client Discord, pour le journal.
 * @param interaction Interaction de la commande.
 * @param command Nom de la commande, sans la barre oblique (`adhesion-perimee`).
 * @param check Vérification des droits (défaut : `checkPermissions`).
 * @param now Instant présent, en millisecondes (défaut : maintenant).
 * @returns `true` si l'auteur peut lancer la commande ; sinon `false`, le refus déjà répondu et journalisé.
 */
export async function requireStaff(client: Client,
                                   interaction: ChatInputCommandInteraction,
                                   command: string,
                                   check: PermissionCheck = checkPermissions,
                                   now: number = Date.now()): Promise<boolean> {
    if (await check(interaction)) {
        return true;
    }
    warnRefusalOnce(command, interaction.user.id, `[staff-gate] /${command} refusée au compte ${interaction.user.id}`, now);
    await safeReply(interaction, STAFF_ONLY_REFUSAL[langOf(interaction.locale)], true);
    await logRefusalOnce(client, command, `Commande /${command} refusée à un compte non autorisé (identifiant dans les journaux pm2).`, now);
    return false;
}

/**
 * Ligne du salon de journal Discord pour un refus, sans identifiant : au plus
 * une par commande toutes les {@link REFUSAL_LOG_COOLDOWN_MS}, tous comptes
 * confondus. Partagée par les commandes gardées hors de {@link requireStaff}
 * (`/load-adhesion-files`), pour qu'aucune n'inonde le salon.
 * @param client Client Discord, pour le journal.
 * @param command Nom de la commande, sans la barre oblique.
 * @param line Ligne à écrire (jamais un identifiant ni un pseudo).
 * @param now Instant présent, en millisecondes (défaut : maintenant).
 * @returns `true` si la ligne a été écrite.
 */
export async function logRefusalOnce(client: Client, command: string, line: string, now: number = Date.now()): Promise<boolean> {
    const last = lastRefusalLog.get(command);
    if (last !== undefined && now - last < REFUSAL_LOG_COOLDOWN_MS) {
        return false;
    }
    lastRefusalLog.set(command, now);
    await sendLog(client, line);
    return true;
}

/**
 * @param userId Identifiant Discord de l'auteur.
 * @returns `true` pour le titulaire du bot (`OWNER_ID`) ou la présidence (`PRESIDENT`), qui voient les données de tous les serveurs.
 */
export function isOwnerOrPresident(userId: string): boolean {
    return isBotOwner(userId)
        || (Boolean(process.env.PRESIDENT?.trim()) && userId === process.env.PRESIDENT?.trim());
}

/** Remet à zéro la limite du journal (tests seulement). */
export function resetStaffGateLogForTests(): void {
    lastRefusalLog.clear();
}
