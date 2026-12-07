import type {CommandTable} from "./commandHandler.js";
import {getAdhesion} from "../commandsHandlers/adhesions/getAdhesion.js";
import {broadcast} from "../commandsHandlers/broadcast.js";
import {buildServerChoices} from "../utils/buildServerChoices.js";
import {contactAdminServerCommand} from "../commandsHandlers/contactAdminServer.js";
import {remoteServerReset} from "../commandsHandlers/services/remoteServerReset.js";
import {ApplicationCommandOptionType, Client} from "discord.js";
import {displaySetupAdhesion} from "../commandsHandlers/adhesions/displaySetupAdhesion.js";
import {deleteSetupAdhesion} from "../commandsHandlers/adhesions/deleteSetupAdhesion.js";
import {loadAdhesionFiles} from "../commandsHandlers/adhesions/loadAdhesionFiles.js";
import {adhesionValide} from "../commandsHandlers/adhesions/adhesionValide.js";
import { adhesionPerimee } from "../commandsHandlers/adhesions/adhesionPerimee.js";
import {setTournamentLink} from "../commandsHandlers/admin/setTournamentLink.js";
import {MAX_TOURNAMENT_LINK_LENGTH, TOURNAMENT_LINK_KINDS, TOURNAMENT_LINK_LABELS} from "../tournament/tournamentLinks.js";
import {messageTournoi} from "../commandsHandlers/messageTournoi.js";
import {STAFF_MESSAGE_MAX_LENGTH} from "../tournament/siteStaffMessage.js";
import {absence, absencePeriode} from "../commandsHandlers/absence.js";
import {absenceCancel} from "../commandsHandlers/absenceCancel.js";
import {MAX_ABSENCE_DAYS} from "../absence/absenceDates.js";

/** Langues anglaises de Discord : le nom et les descriptions anglais de `/message-tournoi`. */
const EN_LOCALES = ["en-US", "en-GB"] as const;
function inEnglish(text: string): Record<string, string> {
    return Object.fromEntries(EN_LOCALES.map((locale) => [locale, text]));
}

/**
 * `default_member_permissions` « aucun droit » : la commande n'est visible
 * que des administrateurs du serveur, tant qu'un administrateur ne l'ouvre
 * pas à un rôle (Paramètres du serveur → Intégrations). Défense en
 * profondeur : le gestionnaire vérifie lui-même le droit (`requireStaff`),
 * il ne compte jamais sur ce réglage, qu'un administrateur peut changer.
 */
const STAFF_ONLY_PERMISSIONS = "0";

/** Longueur maximale du texte libre de `/adhesion-perimee` (message privé Discord : 2 000). */
export const ADHESION_PERIMEE_MESSAGE_MAX = 1800;

/**
 * Construit la liste des commandes slash Blue et les enregistre côté client Discord.
 * @param client Client Discord utilisé pour les appels API.
 * @returns Objet dictionnaire des commandes Blue (nom -> handler + paramètres) fusionnable avec les commandes globales.
 */
async function fillBlueCommands(client: Client) {
    const serverChoices = await buildServerChoices(client);
    const blueCommands = {
        "get-adhesion": {
            handler: getAdhesion,
            parameters: {
                description: "Envoie l'adhésion (Disponible uniquement sur les serveurs BlueGenji)",
                options: [
                    {
                        name: "message",
                        description: "Message d'accompagnement",
                        type: ApplicationCommandOptionType.String, // 3 for string
                        required: false
                    },
                    {
                        name: "channel",
                        description: "Channel à envoyer l'adhésion",
                        type: ApplicationCommandOptionType.Channel, // 7 for channel
                        required: false
                    },
                    {
                        name: "membre",
                        description: "Membre à envoyer l'adhésion",
                        type: ApplicationCommandOptionType.User, // 6 membre
                        required: false
                    },
                    {
                        name: "role",
                        description: "Role à envoyer l'adhésion",
                        type: ApplicationCommandOptionType.Role, // 8 for role
                        required: false
                    },
                    {
                        name: "interval",
                        description: "Intervalle en jours pour un renvoi automatique, répété jusqu'à suppression du rappel",
                        type: ApplicationCommandOptionType.String,
                        required: false
                    }
                ]
            }
        },
        "broadcast": {
            handler: broadcast,
            parameters: {
                description: "Send a message on all services. Use with precautions ! (Admin only)",
                description_localizations: {
                    fr: "Envoie un message dans tous les salons partenaires. À utiliser avec prudence ! (Admin)",
                },
                options: [
                    {
                        name: "message",
                        description: "Broadcast message",
                        description_localizations: {fr: "Message à diffuser"},
                        type: ApplicationCommandOptionType.String,
                        required: true
                    }
                ]
            }
        },
        "contact-admin-server": {
            handler: contactAdminServerCommand,
            parameters: {
                description: "Send a message to the admins of a specific server using the bot (Admin only)",
                description_localizations: {
                    fr: "Envoie un message aux administrateurs d'un serveur, par le bot (Admin)",
                },
                options: [
                    {
                        name: "server",
                        description: "Server targeted",
                        description_localizations: {fr: "Serveur visé"},
                        type: ApplicationCommandOptionType.String,
                        required: true,
                        choices: serverChoices,
                    },
                    {
                        name: "message",
                        description: "Content of your message",
                        description_localizations: {fr: "Contenu de ton message"},
                        type: ApplicationCommandOptionType.String,
                        required: true,
                    }
                ]
            }
        },
        "remote-server-reset": {
            handler: remoteServerReset,
            parameters: {
                description: "Admin only ! Remotely reset a server",
                options: [
                    {
                        name: "server",
                        description: "Server targeted",
                        type: ApplicationCommandOptionType.String,
                        required: true,
                        choices: serverChoices,
                    }
                ]
            }
        },
        "show-rappel-adhesion": {
            handler: displaySetupAdhesion,
            parameters: {
                description: "Affiche les programmations de rappel d'adhésion (STAFF)",
                description_localizations: inEnglish("Display the scheduled membership reminders (STAFF)"),
                default_member_permissions: STAFF_ONLY_PERMISSIONS,
            }
        },
        "delete-rappel-adhesion": {
            handler: deleteSetupAdhesion,
            parameters: {
                description: "Supprime une programmation de rappel d'adhésion (STAFF)",
                description_localizations: inEnglish("Delete a scheduled membership reminder (STAFF)"),
                default_member_permissions: STAFF_ONLY_PERMISSIONS,
                options: [
                    {
                        name: "id-rappel",
                        description: "Numéro du rappel, voir la commande /show-rappel-adhesion",
                        description_localizations: inEnglish("Reminder number, see the /show-rappel-adhesion command"),
                        type: ApplicationCommandOptionType.Integer,
                        required: true
                    }
                ]
            }
        },
        "load-adhesion-files": {
            handler: loadAdhesionFiles,
            parameters: {
                description: "Charge un nouveau fichier d'adhésion et/ou de status d'association",
                options: [
                    {
                        name: "adhesion",
                        description: "Nouveau fichier d'adhésion à charger",
                        type: ApplicationCommandOptionType.Attachment,
                        required: false,
                    },
                    {
                        name: "status",
                        description: "Nouveau fichier de status d'association à charger",
                        type: ApplicationCommandOptionType.Attachment,
                        required: false,
                    }
                ]
            }
        },
        "adhesion-valide": {
            handler: adhesionValide,
            parameters: {
                description: "Envoie un message avec l'adhésion validée passé en paramètre",
                options: [
                    {
                        name: "user",
                        description: "Membre à l'adhésion validé",
                        type: ApplicationCommandOptionType.User,
                        required: true,
                    },
                    {
                        name: "date-peremption",
                        description: "Date de péremption de l'adhésion (format DD/MM/YYYY)",
                        type: ApplicationCommandOptionType.String,
                        required: true,
                    },
                    {
                        name: "adhesion",
                        description: "Fichier à envoyer avec le message automatique",
                        type: ApplicationCommandOptionType.Attachment,
                        required: false,
                    },
                    {
                        name: "message-valide",
                        description: "Message à envoyer pour l'annonce de bulletin d'adhésion valide",
                        type: ApplicationCommandOptionType.String,
                        required: false,
                    },
                    {
                        name: "message-perimee",
                        description: "Message à envoyer pour l'annonce de bulletin d'adhésion périmée",
                        type: ApplicationCommandOptionType.String,
                        required: false,
                    }
                ]
            }
        },
        "set-tournoi-lien": {
            handler: setTournamentLink,
            parameters: {
                description: "Modifie un lien affiché par /tournoi (ADMINS BLUEGENJI)",
                options: [
                    {
                        name: "lien",
                        description: "Lien à modifier",
                        type: ApplicationCommandOptionType.String,
                        required: true,
                        choices: TOURNAMENT_LINK_KINDS.map((kind) => ({name: TOURNAMENT_LINK_LABELS[kind], value: kind})),
                    },
                    {
                        name: "url",
                        description: "Nouvelle adresse https ; vide = lien par défaut",
                        type: ApplicationCommandOptionType.String,
                        required: false,
                        max_length: MAX_TOURNAMENT_LINK_LENGTH,
                    }
                ]
            }
        },
        "message-tournoi": {
            handler: messageTournoi,
            parameters: {
                // Le site vérifie lui-même le droit (permission `tournaments` du compte rattaché) :
                // aucune permission Discord ne filtre la commande.
                description: "Écrit aux participants d'un tournoi du site, après aperçu (STAFF DES TOURNOIS)",
                name_localizations: inEnglish("tournament-message"),
                description_localizations: inEnglish("Write to the participants of a site tournament, after a preview (TOURNAMENT STAFF)"),
                options: [
                    {
                        name: "tournoi",
                        name_localizations: inEnglish("tournament"),
                        description: "Numéro du tournoi, ou lien de sa fiche sur le site",
                        description_localizations: inEnglish("Tournament number, or link to its page on the site"),
                        type: ApplicationCommandOptionType.String,
                        required: true,
                        max_length: 500,
                    },
                    {
                        name: "message",
                        description: "Texte envoyé en message privé et en notification push",
                        description_localizations: inEnglish("Text sent by direct message and push notification"),
                        type: ApplicationCommandOptionType.String,
                        required: true,
                        max_length: STAFF_MESSAGE_MAX_LENGTH,
                    }
                ]
            }
        },
        "absence": {
            handler: absence,
            parameters: {
                description: "Déclare une absence : le bot la note et rappelle ton absence si on te mentionne (TOUS)",
                options: [
                    {
                        name: "date-debut",
                        description: "Premier jour d'absence (format JJ/MM/AAAA)",
                        type: ApplicationCommandOptionType.String,
                        required: true,
                        min_length: 10,
                        max_length: 10,
                    },
                    {
                        name: "jours",
                        description: `Nombre de jours d'absence (1 à ${MAX_ABSENCE_DAYS})`,
                        type: ApplicationCommandOptionType.Integer,
                        required: true,
                        min_value: 1,
                        max_value: MAX_ABSENCE_DAYS,
                    }
                ]
            }
        },
        "absence-periode": {
            handler: absencePeriode,
            parameters: {
                description: "Comme /absence, mais avec une date de fin au lieu d'un nombre de jours (TOUS)",
                options: [
                    {
                        name: "date-debut",
                        description: "Premier jour d'absence (format JJ/MM/AAAA)",
                        type: ApplicationCommandOptionType.String,
                        required: true,
                        min_length: 10,
                        max_length: 10,
                    },
                    {
                        name: "date-fin",
                        description: `Dernier jour d'absence, inclus (format JJ/MM/AAAA, ${MAX_ABSENCE_DAYS} jours au plus)`,
                        type: ApplicationCommandOptionType.String,
                        required: true,
                        min_length: 10,
                        max_length: 10,
                    }
                ]
            }
        },
        "absence-annuler": {
            handler: absenceCancel,
            parameters: {
                description: "Annule ton absence en cours ou à venir (TOUS)"
            }
        },
        "adhesion-perimee": {
            handler: adhesionPerimee,
            parameters: {
                description: "Prévient un membre en message privé que son adhésion est périmée (STAFF)",
                description_localizations: inEnglish("Tell a member by direct message that their membership has expired (STAFF)"),
                default_member_permissions: STAFF_ONLY_PERMISSIONS,
                options: [
                    {
                        name: "user",
                        description: "Membre dont l'adhésion est périmée",
                        description_localizations: inEnglish("Member whose membership has expired"),
                        type: ApplicationCommandOptionType.User,
                        required: true,
                    },
                    {
                        name: "message",
                        description: "Texte à envoyer à la place du message automatique",
                        description_localizations: inEnglish("Text sent instead of the default message"),
                        type: ApplicationCommandOptionType.String,
                        required: false,
                        max_length: ADHESION_PERIMEE_MESSAGE_MAX,
                    }
                ]
            }
        }
    } satisfies CommandTable;
    return blueCommands;
}
export { fillBlueCommands };
