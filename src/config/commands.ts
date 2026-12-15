import {ApplicationCommandOptionType, ApplicationIntegrationType, InteractionContextType} from "discord.js";
import type {CommandTable} from "./commandHandler.js";

import {ban_id} from "../commandsHandlers/ban/ban_id.js";
import {ban_username} from "../commandsHandlers/ban/ban_username.js";
import {banlist} from "../commandsHandlers/ban/banlist.js";
import {unban} from "../commandsHandlers/ban/unban.js";
import {printHelp} from "../commandsHandlers/printHelp.js";
import {displayChannelFilter} from "../commandsHandlers/services/displayChannelFilter.js";
import {displayChannelRankFilter} from "../commandsHandlers/services/displayChannelRankFilter.js";
import {listPartner} from "../commandsHandlers/services/listPartner.js";
import {newChannelPartner} from "../commandsHandlers/services/newChannelPartner.js";
import {resetChannel} from "../commandsHandlers/services/resetChannel.js";
import {resetServer} from "../commandsHandlers/services/resetServer.js";
import {setChannelFilter} from "../commandsHandlers/services/setChannelFilter.js";
import {setChannelRankFilter} from "../commandsHandlers/services/setChannelRankFilter.js";
import {areaFilter} from "../utils/globals.js";

import {rankChoices} from "./rankChoices.js";
import {servicesChoices} from "./servicesChoices.js";
import {RECRUIT_ROLE_CHOICES, SCRIM_LEVEL_CHOICES} from "./searchChoices.js";
import {setBotAdminRole} from "../commandsHandlers/admin/setBotAdminRole.js";
import {showBotAdminRole} from "../commandsHandlers/admin/showBotAdminRole.js";
import {setServerInvite} from "../commandsHandlers/admin/setServerInvite.js";
import {showServerInvite} from "../commandsHandlers/admin/showServerInvite.js";
import {resetServerInvite} from "../commandsHandlers/admin/resetServerInvite.js";
import {setRefereeRole} from "../commandsHandlers/admin/setRefereeRole.js";
import {showRefereeRole} from "../commandsHandlers/admin/showRefereeRole.js";
import {resetRefereeRole} from "../commandsHandlers/admin/resetRefereeRole.js";
import {ping} from "../commandsHandlers/ping.js";
import {scrim} from "../commandsHandlers/scrim.js";
import {recrute} from "../commandsHandlers/recrute.js";
import {statsPlayer} from "../commandsHandlers/statsPlayer.js";
import {statsSite} from "../commandsHandlers/statsSite.js";
import {relay} from "../commandsHandlers/admin/relay.js";
import {configModule} from "../commandsHandlers/admin/configModule.js";
import {restoreBackup} from "../commandsHandlers/admin/restoreBackup.js";
import {backupCheck} from "../commandsHandlers/admin/backupCheck.js";
import {backupNow} from "../commandsHandlers/admin/backupNow.js";
import {tournoi} from "../commandsHandlers/tournoi.js";
import {sancturaiReply} from "../commandsHandlers/sancturaiReply.js";

/**
 * Registre statique des commandes slash : handler, description et options de chacune.
 *
 * `updateCommands()` s'appuie dessus pour enregistrer les commandes aupres de
 * Discord, et `interactionCreate` (`main.ts`) pour retrouver le handler d'une
 * commande recue. Les commandes qui dependent d'un etat runtime (services
 * partenaires ajoutes dynamiquement) sont completees a part par
 * `fillBlueCommands()` plutot que declarees ici.
 */
const commands = {
    "help": {
        handler: printHelp,
        parameters: {
            description: "Send you in private the primary informations of the bot (EVERYONE)",
            options: [
                {
                    name: "language",
                    description: "The language you want to read",
                    type: ApplicationCommandOptionType.String,
                    required: true,
                    choices: [
                        {
                            name: "English",
                            value: "en"
                        },
                        {
                            name: "Français",
                            value: "fr"
                        }
                    ]
                }
            ]
        }
    },
    "list-partner": {
        handler: listPartner,
        parameters: {
            description: "List all the servers with the service activated (EVERYONE)",
            options: [
                {
                    name: "service",
                    description: "Service you want to list",
                    type: ApplicationCommandOptionType.String,
                    required: true,
                    choices: servicesChoices
                }
            ]
        }
    },
    "assign-channel": {
        handler: newChannelPartner,
        parameters: {
            description: "Assign a channel for the service you want activate (SERVER ADMIN ONLY)",
            options: [
                {
                    name: "channel",
                    description: "Channel you want to assign",
                    type: ApplicationCommandOptionType.Channel,
                    required: true
                },
                {
                    name: "service",
                    description: "Service you want to assign",
                    type: ApplicationCommandOptionType.String, // 3 for string
                    required: true,
                    choices: servicesChoices
                },
                {
                    name: "region-filter",
                    description: "Region you want to receive",
                    type: ApplicationCommandOptionType.Integer,
                    required: true,
                    choices: [
                        {
                            name: "All (No filter)",
                            value: areaFilter.ALL
                        },
                        {
                            name: "EU (Europe)",
                            value: areaFilter.EU
                        },
                        {
                            name: "NA (North America)",
                            value: areaFilter.NA
                        },
                        {
                            name: "LATAM (Latin America)",
                            value: areaFilter.LATAM
                        },
                        {
                            name: "ASIA",
                            value: areaFilter.ASIA
                        }
                    ]
                },
                {
                    name: "rank-min",
                    description: "The lowest rank you want to receive",
                    type: ApplicationCommandOptionType.String,
                    required: false,
                    choices: rankChoices
                },
                {
                    name: "rank-max",
                    description: "The biggest rank you want to receive",
                    type: ApplicationCommandOptionType.String,
                    required: false,
                    choices: rankChoices
                }
            ]
        }
    },
    "edit-channel-filter-region": {
        handler: setChannelFilter,
        parameters: {
            description: "Edit the area that the channel receive (ADMIN ONLY)",
            options: [
                {
                  name: "channel",
                  description: "Channel you want to edit",
                  type: ApplicationCommandOptionType.Channel, // 7 for channel
                  required: true,
                },
                {
                    name: "region",
                    description: "Regional alert that you will now receive.",
                    type: ApplicationCommandOptionType.Integer,
                    required: true,
                    choices: [
                        {
                          name: "All (No filter)",
                          value: areaFilter.ALL
                        },
                        {
                            name: "EU (Europe)",
                            value: areaFilter.EU
                        },
                        {
                            name: "NA (North America)",
                            value: areaFilter.NA
                        },
                        {
                            name: "LATAM (Latin America)",
                            value: areaFilter.LATAM
                        },
                        {
                            name: "ASIA",
                            value: areaFilter.ASIA
                        }
                    ]
                }
            ]
        }
    },
    "display-channel-filter-region": {
      handler: displayChannelFilter,
      parameters: {
          description: "Display the channel region filter (EVERYONE)",
          options: [
              {
                  name: "channel",
                  description: "Channel you want to display filter",
                  type: ApplicationCommandOptionType.Channel,
                  required: true,
              }
          ]
      }
    },
    "edit-channel-filter-rank": {
        handler: setChannelRankFilter,
        parameters: {
            description: "Edit the rank filter of the channel",
            options: [
                {
                    name: "channel",
                    description: "Channel you want to edit",
                    type: ApplicationCommandOptionType.Channel,
                    required: true,
                },
                {
                    name: "rank-min",
                    description: "The lowest rank you want to receive",
                    type: ApplicationCommandOptionType.String,
                    required: true,
                    choices: rankChoices
                },
                {
                    name: "rank-max",
                    description: "The biggest rank you want to receive",
                    type: ApplicationCommandOptionType.String,
                    required: true,
                    choices: rankChoices
                }
            ]
        }
    },
    "display-channel-filter-rank": {
        handler: displayChannelRankFilter,
        parameters: {
            description: "Display the region rank filter (EVERYONE)",
            options: [
                {
                    name: "channel",
                    description: "Channel you want to display the filter",
                    type: ApplicationCommandOptionType.Channel,
                    required: true,
                }
            ]
        }
    },
    "reset-channel": {
        handler: resetChannel,
        parameters: {
            description: "Remove all the service of the channel (SERVER ADMIN ONLY)",
            options: [
                {
                    name: "channel",
                    description: "Channel you want to assign",
                    type: ApplicationCommandOptionType.Channel,
                    required: true
                }
            ]
        }
    },
    "reset-all": {
        handler: resetServer,
        parameters: {
            description: "Remove all the service of the server (SERVER ADMIN ONLY)",
        }
    },
    "ban-user-of-this-server": {
        handler: ban_id,
        parameters: {
            description: "Ban user from the bot services (ONLY SERVER 50+ members) (SERVER ADMIN ONLY)",
            options: [
                {
                    name: "user",
                    description: "User you want to ban",
                    type: ApplicationCommandOptionType.User,
                    required: true
                },
                {
                    name: "reason",
                    description: "Reason for the ban",
                    type: ApplicationCommandOptionType.String,
                    required: true
                }
            ]
        }
    },
    "ban-user-of-another-server": {
        handler: ban_username,
        parameters: {
            description: "Ban user from the bot services (ONLY SERVER 50+ members) (SERVER ADMIN ONLY)",
            options: [
                {
                    name: "username",
                    description: "Username of the user you want to ban",
                    type: ApplicationCommandOptionType.String,
                    required: true
                },
                {
                    name: "reason",
                    description: "Reason for the ban",
                    type: ApplicationCommandOptionType.String,
                    required: true
                }
            ]
        }
    },
    "ban-list": {
        handler: banlist,
        parameters: {
            description: "Show the network-wide ban list (BlueGenji staff)",
            description_localizations: {
                fr: "Affiche la liste des exclusions de tout le réseau (STAFF BLUEGENJI)",
            },
        }
    },
    "unban": {
        handler: unban,
        parameters: {
            description: "Lift a ban (BlueGenji staff: owner/presidency anywhere, admins from a BlueGenji server)",
            description_localizations: {
                fr: "Lève une exclusion (staff BlueGenji : titulaire/présidence partout, admins d'un serveur BlueGenji)",
            },
            options: [
                {
                    name: "id_ban",
                    description: "Discord ID of the banned player",
                    description_localizations: {
                        fr: "Identifiant Discord du joueur exclu",
                    },
                    type: ApplicationCommandOptionType.String,
                    required: true,
                }
            ]
        }
    },
    "set-bot-admin": {
        handler: setBotAdminRole,
        parameters: {
            description: "Sets the bot admin role",
            options: [
                {
                    name: "role",
                    description: "Role admin for the bot service",
                    type: ApplicationCommandOptionType.Role,
                    required: true,
                }
            ]
        }
    },
    "show-bot-admin": {
        handler: showBotAdminRole,
        parameters: {
            description: "Display the bot admin role",
        }
    },
    "set-server-invite": {
        handler: setServerInvite,
        parameters: {
            description: "Set a custom invite link used for this server (SERVER ADMIN ONLY)",
            options: [
                {
                    name: "invite",
                    description: "Discord invite link (ex: https://discord.gg/xxxxxx)",
                    type: ApplicationCommandOptionType.String,
                    required: true,
                }
            ]
        }
    },
    "show-server-invite": {
        handler: showServerInvite,
        parameters: {
            description: "Display the custom invite link of this server (EVERYONE)",
        }
    },
    "reset-server-invite": {
        handler: resetServerInvite,
        parameters: {
            description: "Remove the custom invite link of this server (SERVER ADMIN ONLY)",
        }
    },
    "set-referee-role": {
        handler: setRefereeRole,
        parameters: {
            description: "Set the role notified of site issue reports (SERVER ADMIN ONLY)",
            options: [
                {
                    name: "role",
                    description: "Role whose members receive the reports by DM",
                    type: ApplicationCommandOptionType.Role,
                    required: true,
                }
            ]
        }
    },
    "show-referee-role": {
        handler: showRefereeRole,
        parameters: {
            description: "Display the referee role of this server (EVERYONE)",
        }
    },
    "reset-referee-role": {
        handler: resetRefereeRole,
        parameters: {
            description: "Remove the referee role of this server (SERVER ADMIN ONLY)",
        }
    },
    "ping": {
        handler: ping,
        parameters: {
            description: "Verifie la latence du bot (TOUS)"
        }
    },
    "scrim": {
        handler: scrim,
        parameters: {
            description: "Propose une equipe pour un scrim Marvel Rivals (TOUS)",
            options: [
                {
                    name: "niveau",
                    description: "Niveau de l'equipe",
                    type: ApplicationCommandOptionType.String,
                    required: true,
                    choices: [...SCRIM_LEVEL_CHOICES]
                }
            ]
        }
    },
    "recrute": {
        handler: recrute,
        parameters: {
            description: "Publie une recherche d'equipe ou staff Marvel Rivals (TOUS)",
            options: [
                {
                    name: "role",
                    description: "Role recherche",
                    type: ApplicationCommandOptionType.String,
                    required: true,
                    choices: [...RECRUIT_ROLE_CHOICES]
                }
            ]
        }
    },
    "tournoi": {
        handler: tournoi,
        parameters: {
            description: "Donne le reglement du tournoi (FR/EN) et le formulaire pour caster (TOUS)"
        }
    },
    "stats-site": {
        handler: statsSite,
        parameters: {
            description: "Affiche la frequentation du site BlueGenji (TOUS)"
        }
    },
    "stats": {
        handler: statsPlayer,
        parameters: {
            description: "Affiche ta propre activite recente sur le bot (TOUS)"
        }
    },
    "relay": {
        handler: relay,
        parameters: {
            description: "Configure ou retire un salon de relais (ADMIN UNIQUEMENT)",
            options: [
                {
                    name: "channel",
                    description: "Salon a configurer",
                    type: ApplicationCommandOptionType.Channel,
                    required: true
                }
            ]
        }
    },
    "config": {
        handler: configModule,
        parameters: {
            description: "Active/desactive un module sur ce serveur (ADMIN UNIQUEMENT)",
            options: [
                {
                    name: "module",
                    description: "Module a basculer",
                    type: ApplicationCommandOptionType.String,
                    required: true,
                    choices: [
                        { name: "Annonces", value: "annonces" },
                        { name: "Scrims", value: "scrims" },
                        { name: "Recrutement", value: "recrutement" }
                    ]
                }
            ]
        }
    },
    "backup-check": {
        handler: backupCheck,
        parameters: {
            description: "Verifie que la derniere sauvegarde se dechiffre (PROPRIETAIRE UNIQUEMENT)"
        }
    },
    "backup-now": {
        handler: backupNow,
        parameters: {
            description: "Start an encrypted backup of the databases right now (BOT OWNER ONLY)",
            description_localizations: {
                fr: "Lance tout de suite une sauvegarde chiffrée des bases (PROPRIÉTAIRE UNIQUEMENT)",
            },
            options: [
                {
                    name: "confirmer",
                    description: "Confirms replacing today's archive, if there is one",
                    description_localizations: {
                        fr: "Confirme le remplacement de l'archive du jour, s'il y en a une",
                    },
                    type: ApplicationCommandOptionType.Boolean,
                    required: true
                }
            ]
        }
    },
    "restore-backup": {
        handler: restoreBackup,
        parameters: {
            description: "Restaure la base du bot depuis une sauvegarde chiffree (PROPRIETAIRE UNIQUEMENT)",
            // Discord exige les options obligatoires avant les facultatives.
            options: [
                {
                    name: "confirmer",
                    description: "Confirme l'ecrasement de la base de production",
                    type: ApplicationCommandOptionType.Boolean,
                    required: true
                },
                {
                    name: "archive",
                    description: "Date (AAAA-MM-JJ) ou nom de l'archive ; vide = liste des archives disponibles",
                    type: ApplicationCommandOptionType.String,
                    required: false
                }
            ]
        }
    }
} satisfies CommandTable

/**
 * Registre des commandes slash **globales**, enregistrées une seule fois au
 * démarrage par `updateGlobalCommands()` (et non par serveur). Un `PUT` global
 * remplace tout l'ensemble : toute commande globale doit figurer ici.
 * `interactionCreate` (`main.ts`) y cherche aussi le handler d'une commande reçue.
 */
const globalCommands = {
    "sancturai-reply": {
        handler: sancturaiReply,
        parameters: {
            description: "Répond à un agent SancturAI (OWNER)",
            // Les notifications SancturAI arrivent en MP : la commande n'existe que là, et seulement pour
            // les comptes qui ont installé l'app sur leur profil (installation utilisateur : le propriétaire).
            // En MP, `default_member_permissions` ne masque rien : le handler n'accepte que OWNER_ID.
            contexts: [InteractionContextType.BotDM],
            integration_types: [ApplicationIntegrationType.UserInstall],
            options: [
                { name: "id", description: "Identifiant du fil (ex. ab12cd)", type: ApplicationCommandOptionType.String, required: true, max_length: 7 },
                { name: "texte", description: "Ta réponse", type: ApplicationCommandOptionType.String, required: true, max_length: 4000 }
            ]
        }
    },
} satisfies CommandTable;

export {commands, globalCommands};
