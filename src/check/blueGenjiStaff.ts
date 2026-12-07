/**
 * Staff BlueGenji au sens des commandes réservées au réseau entier
 * (`/ban-list`, `/unban`) : le titulaire du bot et la présidence, depuis tout
 * serveur où le bot est installé, et le staff d'un serveur BlueGenji (`checkPermissions`
 * — administrateur du serveur ou rôle admin du bot — lancé **depuis**
 * `SERV_GENJI` / `SERV_RIVALS`).
 *
 * `checkPermissions` seul ne suffit pas : l'administrateur de **tout** serveur
 * où le bot est installé — y compris un serveur créé pour l'occasion — y
 * passe.
 */

import type { ChatInputCommandInteraction } from "discord.js";
import { checkPermissions } from "./checkPermissions.js";
import { isOwnerOrPresident, type PermissionCheck } from "./requireStaff.js";
import { isBlueGenjiGuild } from "../commandsHandlers/admin/setTournamentLink.js";

/**
 * @param interaction Interaction de la commande.
 * @param check Vérification des droits sur le serveur (défaut : `checkPermissions`).
 * @returns `true` si l'auteur est le titulaire, la présidence, ou le staff d'un
 *   serveur BlueGenji qui lance la commande depuis ce serveur.
 */
export async function isBlueGenjiStaff(interaction: ChatInputCommandInteraction,
                                       check: PermissionCheck = checkPermissions): Promise<boolean> {
    if (isOwnerOrPresident(interaction.user.id)) {
        return true;
    }
    if (!isBlueGenjiGuild(interaction.guildId)) {
        return false;
    }
    return check(interaction);
}
