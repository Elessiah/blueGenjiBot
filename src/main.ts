import "dotenv/config";
import {
  Attachment,
  ChatInputCommandInteraction,
  Client,
  Message,
  TextChannel,
} from "discord.js";
import cron from "node-cron";
import { getBddInstance, closeBddInstance } from "./bdd/Bdd.js";
import { deleteDPMsgs } from "./bdd/deleteDPMsgs.js";
import { checkBan, settleBanNotices, stopBanNotices } from "./check/checkBan.js";
import { _resetChannel } from "./commandsHandlers/services/resetChannel.js";
import { buildClientOptions } from "./config/clientOptions.js";
import { commands, globalCommands } from "./config/commands.js";
import { fillBlueCommands } from "./config/fillBlueCommands.js";
import { checkIntervalleAdhesion } from "./adhesion/checkIntervalleAdhesion.js";
import { buildServiceMessage } from "./messages/buildServiceMessage.js";
import { manageDistribution } from "./messages/manageDistribution.js";
import { sendAlert, sendLog } from "./safe/sendLog.js";
import { installProcessGuards, reportError } from "./safe/processGuards.js";
import { isBddRestoringError } from "./bdd/restoringError.js";
import { replyRestoring, UNAVAILABLE_REPLY } from "./safe/replyRestoring.js";
import { BANNED_REPLY, UNKNOWN_COMMAND_REPLY } from "./safe/gateReplies.js";
import { langOf } from "./tournament/staffMessageView.js";
import { safeReact } from "./safe/safeReact.js";
import { safeReply } from "./safe/safeReply.js";
import { updateCommands } from "./utils/updateCommands.js";
import { updateGlobalCommands } from "./utils/updateGlobalCommands.js";
import { startInternalApi } from "./internalApi.js";
import { registerGetiRelay } from "./geti/getiRelay.js";
import { purgeFeedIdentifiers } from "./feed/feedBus.js";
import { eraseLeftGuild, runDataRetention } from "./privacy/dataRetention.js";
import { rememberDepartedGuildChannels, takeDepartedGuildChannels } from "./privacy/departedGuildChannels.js";
import { recordDailySnapshot } from "./snapshots/dailySnapshot.js";
import { sendDatabaseBackup } from "./backup/weeklyBackup.js";
import { sweepStaleRestoreDirs } from "./backup/restoreTempDirs.js";
import { currentOperation } from "./backup/operationLock.js";
import {
  handleVoiceChannelDeleted,
  handleVoiceStateUpdate,
  sweepVoiceChannels,
  VOICE_SWEEP_CRON,
} from "./voice/matchVoice.js";
import { handleAbsenceMention } from "./absence/absenceReminder.js";
import { homeGuildIds } from "./notifications/notifications.js";

/**
 * Point d'entree du bot : client Discord, listeners d'evenements et taches cron.
 *
 * Tout vit ici plutot que d'etre eclate car c'est le seul endroit qui a besoin
 * de connaitre le client Discord ET l'API interne ET les crons a la fois — le
 * separer forcerait a faire circuler le `Client` un peu partout pour un gain
 * de lisibilite douteux. Chaque listener (`interactionCreate`, `messageCreate`,
 * ...) et chaque callback `cron.schedule` a sa propre garde try/catch : ils
 * s'executent hors de la pile applicative normale, et une exception non
 * capturee y devient un `unhandledRejection` qui tue le process (voir
 * `installProcessGuards`, `safe/processGuards.ts`).
 */
// Aucune mention ne notifie par défaut : voir `config/clientOptions.ts`.
const client = new Client(buildClientOptions());

// Serveurs BlueGenji, calculés une seule fois : `messageCreate` les consulte à
// chaque message, et la valeur ne change pas en cours d'exécution (`dotenv` est
// déjà chargé à l'import). Rappel d'absence restreint à ces serveurs.
const HOME_GUILD_IDS = new Set(homeGuildIds(process.env));

installProcessGuards(client);

// Annonces GETI : six salons du serveur BlueGenji recopiés vers le site (lecture seule côté Discord).
const getiRelay = registerGetiRelay(client);

let internalApiServer: ReturnType<typeof startInternalApi> | null = null;

/** Table des commandes Blue (promesse gardée), chauffée au démarrage ou à la première commande Blue. */
let blueCommandTable: ReturnType<typeof fillBlueCommands> | null = null;

/**
 * La table des commandes Blue, bâtie **une seule fois** : la promesse est gardée,
 * si bien que deux premières commandes simultanées partagent la même construction.
 * Une construction en échec n'est pas gardée (la suivante réessaie).
 */
function getBlueCommandTable(client: Client): ReturnType<typeof fillBlueCommands> {
  if (!blueCommandTable) {
    const building = fillBlueCommands(client);
    blueCommandTable = building;
    building.catch(() => {
      if (blueCommandTable === building) blueCommandTable = null;
    });
  }
  return blueCommandTable;
}

client.on("interactionCreate", async (interaction) => {
  if (!interaction.isCommand()) return;

  // La garde couvre tout le corps, pas seulement le handler : `checkBan` et
  // `fillBlueCommands` touchent SQLite et peuvent lever (base verrouillée
  // pendant la sauvegarde, par exemple).
  const { commandName } = interaction;
  try {
    const banVerdict = await checkBan(client, interaction.user.id, false);
    if (banVerdict === "BANNED") {
      await safeReply(
        interaction as ChatInputCommandInteraction,
        BANNED_REPLY[langOf(interaction.locale)],
      );
      return;
    }
    // Verdict indisponible : on n'execute pas la commande, mais on ne l'annonce
    // pas comme un bannissement -- ce serait accuser a tort tout le monde
    // pendant la sauvegarde nocturne. La commande aurait de toute facon echoue :
    // elle lit la meme base.
    if (banVerdict === "UNKNOWN") {
      await safeReply(
        interaction as ChatInputCommandInteraction,
        UNAVAILABLE_REPLY[langOf(interaction.locale)],
      );
      return;
    }

    let command = commands[commandName] ?? globalCommands[commandName];
    if (!command) {
      // La table des commandes Blue ne se bâtit qu'une fois : ses gestionnaires
      // ne changent pas, et la rebâtir (choix des serveurs partenaires : SQLite
      // et un appel Discord par serveur) avant chaque commande mangeait les 3 s
      // que Discord laisse pour accuser l'interaction.
      command = (await getBlueCommandTable(client))[commandName];
      if (!command) {
        await safeReply(interaction as ChatInputCommandInteraction, UNKNOWN_COMMAND_REPLY[langOf(interaction.locale)]);
        return;
      }
    }

    await command.handler(client, interaction, interaction.guildId);
  } catch (error) {
    // Base en cours de restauration : `reportError` se tait (refus attendu),
    // mais la commande restait sans réponse (« L'application ne répond
    // plus »). L'auteur apprend que le service revient sous peu.
    if (isBddRestoringError(error)) {
      await replyRestoring(interaction as ChatInputCommandInteraction);
      return;
    }
    await reportError(client, `commande /${commandName}`, error);
  }
});

client.on("messageCreate", async (message) => {
  try {
    if (message.author.bot || message.author.system) return;

    // Rappel d'absence (serveurs BlueGenji seuls), sous sa propre garde : son
    // échec ne doit priver ni les serveurs partenaires de la distribution, ni
    // l'inverse. Les absences ne se déclarent que là, et les rôles mentionnés
    // (@staff, rôle de la personne) y sont des concepts du réseau.
    if (message.guildId && HOME_GUILD_IDS.has(message.guildId)) {
      try {
        await handleAbsenceMention(client, message);
      } catch (error) {
        await reportError(client, "messageCreate (absence)", error);
      }
    }

    const bdd = await getBddInstance();
    let services: { name: string; id_service: number }[];

    try {
      services = (await bdd.get(
        "ChannelPartnerService",
        ["Service.name", "Service.id_service"],
        {
          Service: "ChannelPartnerService.id_service = Service.id_service",
          ChannelPartner: "ChannelPartnerService.id_channel = ChannelPartner.id_channel",
        },
        { query: "ChannelPartner.id_channel = ?", values: [message.channelId] },
      )) as { name: string; id_service: number }[];
    } catch (error) {
      await sendLog(client, `Error while getting services : ${(error as Error).message}`);
      return;
    }

    if (services.length > 0) {
      await manageDistribution(message, client, bdd, message.channelId, services);
    }
  } catch (error) {
    await reportError(client, "messageCreate", error);
  }
});

client.on("messageUpdate", async (oldMessage, newMessage) => {
  try {
    // Message hors cache (partiel `Message`, activé pour les annonces GETI) :
    // comme avant ce partiel, sa modification n'est pas relayée aux serveurs
    // partenaires — l'ancien message, pièce jointe comprise, n'est pas connu.
    if (oldMessage.partial || newMessage.partial) return;

    const bdd = await getBddInstance();
    const duplicatedMessages = (await bdd.get(
      "DPMsg",
      ["id_msg", "id_channel"],
      {},
      { query: "id_og = ?", values: [oldMessage.id] },
    )) as { id_msg: string; id_channel: string }[];

    if (!newMessage.guild || duplicatedMessages.length === 0) return;

    let embed;
    if (oldMessage.attachments.size === 1) {
      const attachment: Attachment | undefined = oldMessage.attachments.values().next().value;
      embed = await buildServiceMessage(client, newMessage, newMessage.channel.id, attachment);
    } else {
      embed = await buildServiceMessage(client, newMessage, newMessage.channel.id);
    }

    for (const duplicate of duplicatedMessages) {
      const channel = (await client.channels.fetch(duplicate.id_channel)) as TextChannel | null;
      if (!channel) {
        await sendLog(client, "Failed to retrieve message channel to update it !");
        continue;
      }

      let targetMessage: Message;
      try {
        targetMessage = (await channel.messages.fetch(duplicate.id_msg)) as Message;
      } catch (error) {
        await sendLog(client, `Failed to fetch duplicated message to update it ! ${(error as Error).message}`);
        continue;
      }

      try {
        await targetMessage.edit({ embeds: [embed] });
      } catch (error) {
        await sendLog(client, `Error while edit : ${(error as Error).message}`);
      }
    }

    // Le message d'origine peut avoir été supprimé entre l'édition et ici.
    await safeReact(client, newMessage, "📝");
  } catch (error) {
    await reportError(client, "messageUpdate", error);
  }
});

client.on("messageDelete", async (message) => {
  try {
    await deleteDPMsgs(client, message.id);
  } catch (error) {
    await reportError(client, "messageDelete", error);
  }
});

client.on("clientReady", async () => {
  try {
    // Avant d'ouvrir l'API interne, et non apres : c'est elle qui sert le flux
    // d'activite a l'app web, laquelle le republie sur une page publique. Une
    // base en service porte encore les identifiants Discord collectes avant la
    // regle d'anonymisation, et `getBacklog()` les rejouerait au premier
    // lecteur. La purge n'echoue jamais bruyamment : le bot doit demarrer meme
    // si elle ne passe pas.
    await purgeFeedIdentifiers(client);

    if (!internalApiServer) {
      internalApiServer = startInternalApi(client);
    }

    // Au démarrage puis chaque nuit : c'est au démarrage qu'on rattrape les
    // serveurs quittés pendant l'arrêt, qu'aucun `guildDelete` n'annoncera.
    // Lancé sans être attendu — il ne lève jamais : il ne retarde ni
    // l'enregistrement des commandes ni la pose des tâches cron, et leur
    // échec ne peut pas le priver de passer.
    void runDataRetention(client);

    // Base en clair d'une restauration tuée par le redémarrage (`/restore-backup`) :
    // effacée dès le démarrage, aucune restauration ne tournant encore. Ne lève pas.
    if (currentOperation() === null) {
      void sweepStaleRestoreDirs();
    }

    // Commandes globales (MP du bot, dont `/sancturai-reply`) : une seule fois,
    // au démarrage. Ne lève pas, comme `updateCommands`.
    await updateGlobalCommands(client);

    // Table des commandes Blue chauffée au démarrage : la première commande Blue
    // ne paie pas sa construction dans les 3 s de l'accusé. Un échec est réessayé à la commande.
    void getBlueCommandTable(client).catch(() => undefined);

    // `updateCommands` ne lève pas : un serveur en échec ne bloque ni les
    // suivants ni la pose des tâches cron plus bas.
    for (const guild of client.guilds.cache.values()) {
      console.log("Server ready : ", guild.name);
      await updateCommands(client, guild.id);
    }

    // Chacun sous sa garde : un échec au démarrage ne doit pas empêcher la
    // pose des tâches cron qui suivent — le ménage de la nuit en fait partie.
    try {
      await checkIntervalleAdhesion(client);
    } catch (error) {
      await reportError(client, "clientReady checkIntervalleAdhesion", error);
    }
    try {
      await recordDailySnapshot(client);
    } catch (error) {
      await reportError(client, "clientReady recordDailySnapshot", error);
    }
    // Une tâche cron s'exécute hors de toute pile applicative : sans garde, son
    // échec devient un rejet non capturé, donc un arrêt du process.
    cron.schedule(
      "5 0 * * *",
      async () => {
        // Le ménage d'abord, pour que l'instantané du jour ne compte pas les
        // salons d'un serveur quitté. Il signale son propre échec ; la garde
        // ne sert que si cela cessait d'être vrai.
        try {
          await runDataRetention(client);
        } catch (error) {
          await reportError(client, "cron runDataRetention", error);
        }
        try {
          await recordDailySnapshot(client);
        } catch (error) {
          await reportError(client, "cron recordDailySnapshot", error);
        }
      },
      { timezone: "Europe/Paris" },
    );
    cron.schedule(
      "0 10 * * *",
      async () => {
        try {
          await checkIntervalleAdhesion(client);
        } catch (error) {
          await reportError(client, "cron checkIntervalleAdhesion", error);
        }
      },
      { timezone: "Europe/Paris" },
    );
    // Rapport hebdomadaire de sauvegarde envoyé en MP au propriétaire (lundi 04h00) ;
    // il relit la sauvegarde du dimanche soir (cron système, dimanche et mardi 23 h 49).
    cron.schedule(
      "0 4 * * 1",
      async () => {
        try {
          await sendDatabaseBackup(client);
        } catch (error) {
          await reportError(client, "cron sendDatabaseBackup", error);
        }
      },
      { timezone: "Europe/Paris" },
    );

    // Salons vocaux de match : un balayage au démarrage (ceux libérés pendant
    // l'arrêt, ceux supprimés à la main), puis toutes les 30 minutes. Il ne
    // lève jamais ; la garde ne sert que si cela cessait d'être vrai.
    void sweepVoiceChannels(client).catch((error) => reportError(client, "clientReady sweepVoiceChannels", error));
    cron.schedule(VOICE_SWEEP_CRON, async () => {
      try {
        await sweepVoiceChannels(client);
      } catch (error) {
        await reportError(client, "cron sweepVoiceChannels", error);
      }
    });

    // Annonces GETI : rattrapage de la durée de garde de chaque salon (14 jours, 7 pour les scrims), lancé sans être
    // attendu (il ne lève pas ; il journalise dans pm2, jamais sur Discord).
    void getiRelay?.backfill().catch((error: unknown) => {
      console.error("[geti] rattrapage :", error instanceof Error ? error.name : typeof error);
    });

    // Peut-être un redémarrage après une panne : une alerte, qui notifie.
    await sendAlert(client, "Bot just started! (If it's not a restart it's a crash)");
  } catch (error) {
    await reportError(client, "clientReady", error);
  }
});

client.on("guildCreate", async (guild) => {
  try {
    for (const currentGuild of client.guilds.cache.values()) {
      await updateCommands(client, currentGuild.id);
    }
    const { runSetupWizard } = await import("./utils/setupWizard.js");
    await runSetupWizard(guild, client);
    await sendLog(client, `Bot has join : ${guild.name}`);
  } catch (error) {
    await reportError(client, "guildCreate", error);
  }
});

// Avant `guildDelete`, qui ne voit plus les salons du serveur quitté.
client.on("raw", (packet) => {
  // Appelé dans la boucle de réception de discord.js : une exception ici
  // empêcherait le traitement du paquet (et de `guildDelete`).
  try {
    rememberDepartedGuildChannels(client, packet);
  } catch (error) {
    console.error("[guildDelete] Relevé des salons d'un serveur quitté en échec :", (error as Error).message);
    // Sans attendre (boucle de réception) ; message seul, sans identifiant.
    void sendLog(client, "Relevé des salons d'un serveur quitté en échec : ses filtres de rang non relayés attendront le ménage de nuit.")
      .catch(() => {});
  }
});

client.on("guildDelete", async (guild) => {
  try {
    // Même chemin que le rattrapage du démarrage (`eraseGuild`). Un échec est
    // signalé ; ce qui reste sera repris au prochain démarrage ou à la nuit.
    try {
      if (!(await eraseLeftGuild(client, guild.id, takeDepartedGuildChannels(guild.id)))) {
        // Effacement RGPD suspendu, action requise : une alerte, qui notifie.
        await sendAlert(
          client,
          `guildDelete: configuration du serveur ${guild.id} gardée : base d'une autre application Discord ` +
            "(elle ne sera effacée que par l'application propriétaire), ou base fermée (le rattrapage suivant la reprendra).",
        );
      }
    } catch (error) {
      await reportError(client, "guildDelete (eraseGuild)", error);
    }
    for (const currentGuild of client.guilds.cache.values()) {
      await updateCommands(client, currentGuild.id);
    }
    await sendLog(client, `Bot has leave : ${guild.name}`);
  } catch (error) {
    await reportError(client, "guildDelete", error);
  }
});

client.on("voiceStateUpdate", async (oldState) => {
  try {
    await handleVoiceStateUpdate(client, oldState);
  } catch (error) {
    await reportError(client, "voiceStateUpdate", error);
  }
});

client.on("channelDelete", async (channel) => {
  // Un salon vocal de match supprimé à la main est recréé s'il n'était pas libéré (D97), sinon oublié ; ne lève jamais.
  // Lancée sans attendre : une recréation lente (limite de débit Discord) ne retarde pas le retrait du salon.
  const voiceHandled = handleVoiceChannelDeleted(client, channel);
  try {
    const ret = await _resetChannel(client, channel.id, "guild" in channel ? channel.guild.name : undefined);
    if (!ret.success) {
      // Le salon supprimé resterait sinon relayé en base, sans trace.
      await sendLog(client, `channelDelete: retrait du salon ${channel.id} échoué : ${ret.message}`);
    }
  } catch (error) {
    await reportError(client, "channelDelete", error);
  }
  await voiceHandled;
});

/**
 * Arrêt propre : déconnexion de Discord, puis fermeture **attendue** de la base
 * (WAL checkpointé) avant `process.exit`. Un échec de l'une ou l'autre étape
 * n'empêche jamais la sortie — le process ne doit pas rester pendu jusqu'au
 * `kill` forcé de pm2.
 */
async function shutdown(): Promise<void> {
    console.log('Arrêt du bot...');
    // Un avis d'exclusion en cours d'envoi finit d'enregistrer son identifiant
    // (sinon il ne pourrait plus être effacé à la levée) — 1 s au plus : pm2
    // tue le processus au bout de 1,6 s, et la base doit encore être fermée.
    // Aucun nouvel avis pendant l'attente : il serait coupé à la fermeture.
    stopBanNotices();
    await Promise.race([settleBanNotices(), new Promise((resolve) => setTimeout(resolve, 1000).unref())]);
    try {
        await client.destroy();
    } catch (error) {
        console.error('[shutdown] déconnexion Discord', error);
    }
    try {
        await closeBddInstance();
    } catch (error) {
        console.error('[shutdown] fermeture de la base', error);
    }
    process.exit(0);
}

/** Arrêt en cours : un second signal (Ctrl+C répété, SIGINT puis SIGTERM) attend le premier. */
let shuttingDown: Promise<void> | null = null;
const onSignal = (): void => {
    shuttingDown ??= shutdown();
};
process.on('SIGINT', onSignal);
process.on('SIGTERM', onSignal);

// Contrairement aux erreurs de runtime, un échec de connexion laisse un process
// vivant mais inutile : on journalise puis on sort en erreur pour que pm2
// relance avec son backoff.
try {
  await client.login(process.env.TOKEN);
} catch (error: unknown) {
  await reportError(client, "login", error);
  process.exit(1);
}