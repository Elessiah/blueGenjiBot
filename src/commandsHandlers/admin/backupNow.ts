import { MessageFlags, type ChatInputCommandInteraction, type Client } from "discord.js";

import {
  BACKUP_NOW_COOLDOWN_MS,
  BACKUP_NOW_TIMEOUT_MS,
  backupNowPlanFromEnv,
  beginBackupNow,
  executeBackupNow,
  type BackupNowDeps,
  type BackupNowOutcome,
  type BackupNowPlan,
  type BackupNowRefusal,
} from "../../backup/backupNow.js";
import { endOperation } from "../../backup/operationLock.js";
import { requireOwner } from "../../check/requireOwner.js";
import { safeReply } from "../../safe/safeReply.js";
import { sendLog } from "../../safe/sendLog.js";
import { langOf, type Lang } from "../../tournament/staffMessageView.js";

/**
 * Au-delà, la réponse différée n'est plus modifiable (jeton d'interaction de
 * 15 min) : l'issue part en message privé au propriétaire.
 */
export const INTERACTION_EDIT_WINDOW_MS = 14 * 60 * 1000;

/** Minutes, arrondies au supérieur (au moins 1). */
function minutes(ms: number): number {
  return Math.max(1, Math.ceil(ms / 60000));
}

/**
 * Taille lisible d'une archive.
 * @param bytes Taille en octets.
 * @param lang Langue de la réponse.
 * @returns « 12,4 Mo » / « 12.4 MB », ou en kilo-octets sous 1 Mio.
 */
export function formatArchiveSize(bytes: number, lang: Lang): string {
  const [kilo, mega] = lang === "fr" ? ["Ko", "Mo"] : ["KB", "MB"];
  if (bytes < 1024 * 1024) {
    return `${Math.round(bytes / 1024)} ${kilo}`;
  }
  const value = (bytes / 1024 / 1024).toFixed(1);
  return `${lang === "fr" ? value.replace(".", ",") : value} ${mega}`;
}

/**
 * Durée lisible.
 * @param ms Durée en millisecondes.
 * @returns « 3 min 12 s », ou « 45 s ».
 */
export function formatDuration(ms: number): string {
  const total = Math.round(ms / 1000);
  const min = Math.floor(total / 60);
  const sec = total % 60;
  return min > 0 ? `${min} min ${sec} s` : `${sec} s`;
}

/** Réponses de `/backup-now`, dans les deux langues du bot. Aucune ne porte de chemin ni de sortie du script. */
export const BACKUP_NOW_TEXTS: Record<Lang, {
  refusals: Record<BackupNowRefusal, (retryInMs: number) => string>;
  started: string;
  confirmRequired: string;
  success: (outcome: BackupNowOutcome) => string;
  failures: Record<Exclude<BackupNowOutcome["reason"], "ok">, string>;
  /** Ajouté à un échec selon `archiveReplaced` : remplacée (`true`) ou peut-être (`null`). */
  archiveNote: { replaced: string; maybe: string };
  unexpected: string;
}> = {
  fr: {
    refusals: {
      running: () => "❌ Une sauvegarde lancée par `/backup-now` est déjà en cours : attends son résultat.",
      stuck: () => "❌ Le script de la sauvegarde précédente ne s'est pas arrêté après son arrêt forcé : aucun résultat n'en viendra. Il faut l'arrêter sur la machine du bot (détail dans les journaux pm2).",
      "cron-running": () => "❌ Une sauvegarde planifiée est en cours sur la machine du bot : relance une fois qu'elle est finie.",
      restoring: () => "❌ Une restauration (`/restore-backup`) est en cours : relance la sauvegarde une fois qu'elle est finie.",
      cooldown: (retryInMs) => `❌ Une sauvegarde a été lancée il y a moins de ${minutes(BACKUP_NOW_COOLDOWN_MS)} min (même échouée). Réessaie dans ${minutes(retryInMs)} min.`,
      "script-missing": () => "❌ Script de sauvegarde introuvable ou non exécutable sur la machine du bot (détail dans les journaux pm2).",
    },
    confirmRequired: "❌ Sauvegarde non lancée : l'archive porte la date du jour et remplace celle d'aujourd'hui, s'il y en a une. Relance la commande avec `confirmer: true`.",
    started: `⏳ Sauvegarde lancée. Le résultat s'affiche ici (en message privé si elle dépasse 14 min ; arrêt forcé à ${minutes(BACKUP_NOW_TIMEOUT_MS)} min). L'archive porte la date du jour : celle d'aujourd'hui, s'il y en a une, est remplacée.`,
    success: (o) => `✅ Sauvegarde terminée en ${formatDuration(o.durationMs)} : ${o.parts || "base"}, ${formatArchiveSize(o.sizeBytes, "fr")}. L'archive du jour est à jour ; durée de conservation inchangée.`,
    failures: {
      timeout: `❌ Sauvegarde arrêtée : pas finie au bout de ${minutes(BACKUP_NOW_TIMEOUT_MS)} min (détail dans les journaux pm2).`,
      spawn: "❌ Le script de sauvegarde n'a pas pu être lancé (détail dans les journaux pm2).",
      busy: "❌ Une sauvegarde planifiée a démarré juste avant : rien n'a été lancé, et le délai entre deux lancements n'est pas compté. Relance une fois qu'elle est finie.",
      "no-status": "❌ Sauvegarde sans statut : le script n'a rien écrit pour cette exécution, elle est comptée en échec (détail dans les journaux pm2).",
      failed: "❌ Sauvegarde échouée (détail dans les journaux pm2).",
    },
    archiveNote: {
      replaced: " L'archive des bases a toutefois été envoyée : c'est désormais l'archive du jour (elle a remplacé celle d'aujourd'hui, s'il y en avait une).",
      maybe: " L'archive d'aujourd'hui, s'il y en avait une, a pu être remplacée ou effacée : vérifie avec `/backup-check`.",
    },
    unexpected: "❌ Erreur inattendue pendant la sauvegarde (détail dans les journaux pm2).",
  },
  en: {
    refusals: {
      running: () => "❌ A backup started with `/backup-now` is already running: wait for its result.",
      stuck: () => "❌ The previous backup script did not stop after its forced stop: no result will come from it. It must be stopped on the bot's machine (details in the pm2 logs).",
      "cron-running": () => "❌ A scheduled backup is running on the bot's machine: try again once it is done.",
      restoring: () => "❌ A restore (`/restore-backup`) is in progress: start the backup again once it is done.",
      cooldown: (retryInMs) => `❌ A backup was started less than ${minutes(BACKUP_NOW_COOLDOWN_MS)} min ago (even a failed one). Try again in ${minutes(retryInMs)} min.`,
      "script-missing": () => "❌ Backup script missing or not executable on the bot's machine (details in the pm2 logs).",
    },
    confirmRequired: "❌ Backup not started: the archive is named after today's date and replaces today's archive, if there is one. Run the command again with `confirmer: true`.",
    started: `⏳ Backup started. The result will show here (by private message if it takes more than 14 min; forced stop at ${minutes(BACKUP_NOW_TIMEOUT_MS)} min). The archive is named after today's date: today's archive, if there is one, is replaced.`,
    success: (o) => `✅ Backup finished in ${formatDuration(o.durationMs)}: ${o.parts || "database"}, ${formatArchiveSize(o.sizeBytes, "en")}. Today's archive is up to date; retention period unchanged.`,
    failures: {
      timeout: `❌ Backup stopped: not finished after ${minutes(BACKUP_NOW_TIMEOUT_MS)} min (details in the pm2 logs).`,
      spawn: "❌ The backup script could not be started (details in the pm2 logs).",
      busy: "❌ A scheduled backup started just before: nothing was started, and the delay between two runs is not counted. Try again once it is done.",
      "no-status": "❌ Backup without status: the script wrote nothing for this run, it counts as a failure (details in the pm2 logs).",
      failed: "❌ Backup failed (details in the pm2 logs).",
    },
    archiveNote: {
      replaced: " The databases archive was sent all the same: it is now today's archive (it replaced today's archive, if there was one).",
      maybe: " Today's archive, if there was one, may have been replaced or deleted: check with `/backup-check`.",
    },
    unexpected: "❌ Unexpected error during the backup (details in the pm2 logs).",
  },
};

/**
 * Texte de l'issue, dans la langue de l'auteur.
 * @param outcome Issue de la sauvegarde.
 * @param lang Langue.
 * @returns Le texte, sans chemin ni sortie du script.
 */
export function outcomeText(outcome: BackupNowOutcome, lang: Lang): string {
  const texts = BACKUP_NOW_TEXTS[lang];
  if (outcome.reason === "ok") { return texts.success(outcome); }
  let note = "";
  if (outcome.archiveReplaced === true) { note = texts.archiveNote.replaced; }
  if (outcome.archiveReplaced === null) { note = texts.archiveNote.maybe; }
  return texts.failures[outcome.reason] + note;
}

/** Dépendances de la commande, injectables pour les tests. */
export interface BackupNowCommandDeps extends BackupNowDeps {
  /** Chemins de la sauvegarde. */
  plan?: BackupNowPlan;
  /** Envoi de l'issue en message privé, quand la réponse n'est plus modifiable. */
  sendPrivate?: (client: Client, content: string) => Promise<void>;
  /** Journal Discord (anonyme). */
  discordLog?: (client: Client, line: string) => Promise<void>;
}

/**
 * Message privé au propriétaire (`OWNER_ID`), sans mention qui notifie.
 * @param client Client Discord.
 * @param content Texte.
 */
async function sendOwnerPrivate(client: Client, content: string): Promise<void> {
  const ownerId = process.env.OWNER_ID?.trim();
  if (!ownerId) { return; }
  const owner = await client.users.fetch(ownerId);
  await owner.send({ content, allowedMentions: { parse: [] } });
}

/**
 * Rend l'issue : en modifiant la réponse différée tant que Discord l'accepte,
 * sinon (fenêtre dépassée, ou modification refusée — réponse jamais différée,
 * jeton expiré) en message privé au propriétaire. Ne lève jamais.
 * @param client Client Discord.
 * @param interaction Interaction en cours.
 * @param content Texte de l'issue.
 * @param now Instant présent (ms).
 * @param deps Dépendances injectables.
 */
async function deliver(
  client: Client,
  interaction: ChatInputCommandInteraction,
  content: string,
  now: number,
  deps: BackupNowCommandDeps,
): Promise<void> {
  if (now - interaction.createdTimestamp < INTERACTION_EDIT_WINDOW_MS) {
    try {
      if (await safeReply(interaction, content, true, true)) { return; }
    } catch (error) {
      console.error("[backup-now] réponse impossible :", (error as Error).message);
    }
  }
  try {
    await (deps.sendPrivate ?? sendOwnerPrivate)(client, `\`/backup-now\` : ${content}`);
  } catch (error) {
    console.error("[backup-now] message privé impossible :", (error as Error).message);
  }
}

/**
 * Corps de `/backup-now`, dépendances injectées. Séparé du gestionnaire : le
 * registre des commandes passe un troisième argument (l'identifiant du
 * serveur), qui ne doit pas tomber dans un paramètre facultatif.
 * @param client Client Discord.
 * @param interaction Interaction en cours.
 * @param deps Dépendances injectables.
 * @returns Rien ; les réponses partent par `safeReply`.
 */
export async function answerBackupNow(
  client: Client,
  interaction: ChatInputCommandInteraction,
  deps: BackupNowCommandDeps = {},
): Promise<void> {
  if (!(await requireOwner(interaction))) {
    return;
  }
  const lang = langOf(interaction.locale);
  const texts = BACKUP_NOW_TEXTS[lang];
  // Geste qui remplace l'archive du jour : confirmé, comme `/restore-backup`.
  if (interaction.options.getBoolean("confirmer") !== true) {
    await safeReply(interaction, texts.confirmRequired, true);
    return;
  }
  const now = deps.now ?? Date.now;
  const discordLog = deps.discordLog ?? sendLog;
  const plan = deps.plan ?? backupNowPlanFromEnv();

  // Accusé de réception d'abord : les vérifications touchent le disque (script,
  // marqueur), et Discord n'attend que 3 s avant d'expirer l'interaction.
  let deferred = false;
  try {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    deferred = true;
  } catch (error) {
    console.error("[backup-now] réponse différée impossible :", (error as Error).message);
  }
  const answer = async (content: string): Promise<void> => {
    if (deferred) {
      await safeReply(interaction, content, true, true);
    } else {
      await deliver(client, interaction, content, now(), deps);
    }
  };

  let start;
  try {
    start = await beginBackupNow(plan, deps);
  } catch (error) {
    console.error("[backup-now] vérifications impossibles :", (error as Error).message);
    await answer(texts.unexpected);
    return;
  }
  if (!start.started) {
    await answer(texts.refusals[start.refusal](start.retryInMs ?? 0));
    return;
  }

  // Verrou tenu : `executeBackupNow` le rend ; si quelque chose lève avant son
  // appel, le `finally` le rend (jamais un verrou laissé tenu jusqu'au redémarrage).
  let executing = false;
  try {
    // Le propriétaire est nommé dans pm2 ; Discord ne reçoit qu'une ligne anonyme.
    console.log(`[backup-now] sauvegarde lancée par ${interaction.user.tag} (${interaction.user.id}).`);
    try {
      if (deferred) { await safeReply(interaction, texts.started, true, true); }
      await discordLog(client, "Sauvegarde à la demande (/backup-now) lancée par le propriétaire.");
    } catch (error) {
      console.error("[backup-now] annonce du départ impossible :", (error as Error).message);
    }
    let outcome: BackupNowOutcome;
    executing = true;
    try {
      outcome = await executeBackupNow(plan, start.startedAt, deps);
    } catch (error) {
      console.error("[backup-now] échec imprévu :", (error as Error).message);
      await deliver(client, interaction, texts.unexpected, now(), deps);
      return;
    }
    console.log(`[backup-now] issue : ${outcome.reason} (${formatDuration(outcome.durationMs)}).`);
    try {
      await discordLog(client, `Sauvegarde à la demande (/backup-now) : ${outcome.ok ? "succès" : "échec"}.`);
    } catch (error) {
      console.error("[backup-now] journal Discord impossible :", (error as Error).message);
    }
    await deliver(client, interaction, outcomeText(outcome, lang), now(), deps);
  } finally {
    if (!executing) { endOperation("backup"); }
  }
}

/**
 * Lance tout de suite la sauvegarde chiffrée des bases (et des images) par le
 * script du cron système, puis rend son issue : réussie ou non, taille,
 * parties, durée. Réservée au propriétaire (`OWNER_ID`), comme
 * `/restore-backup` ; réponse éphémère, différée.
 * @param client Client Discord.
 * @param interaction Interaction `/backup-now` en cours.
 * @returns Rien ; les réponses partent par `safeReply`.
 */
export async function backupNow(client: Client, interaction: ChatInputCommandInteraction): Promise<void> {
  await answerBackupNow(client, interaction);
}
