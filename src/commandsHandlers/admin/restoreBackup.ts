import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { MessageFlags, type ChatInputCommandInteraction, type Client } from "discord.js";

import {
  archiveSourcesFromEnv,
  type ArchiveListing,
  type ArchiveSources,
  decryptDatabase,
  fetchArchive,
  findMissingCommand,
  listArchives,
  missingCommandText,
  pickArchive,
} from "../../backup/archiveSource.js";
import { restoreDatabase, type RestoreResult } from "../../backup/restoreDatabase.js";
import { runDataRetention } from "../../privacy/dataRetention.js";
import { purgeFeedIdentifiers } from "../../feed/feedBus.js";
import { backupNowPlanFromEnv } from "../../backup/backupNow.js";
import { readRunningSince } from "../../backup/backupStatus.js";
import { endOperation, tryBeginOperation, type BackupOperation } from "../../backup/operationLock.js";
import { sweepStaleRestoreDirs } from "../../backup/restoreTempDirs.js";
import { requireOwner } from "../../check/requireOwner.js";
import { safeReply } from "../../safe/safeReply.js";
import { langOf, type Lang } from "../../tournament/staffMessageView.js";
import { sendLog } from "../../safe/sendLog.js";

/** Refus d'une restauration pendant une sauvegarde lancée par `/backup-now`. */
export const RESTORE_DURING_BACKUP_REFUSAL: Record<Lang, string> = {
  fr: "❌ Une sauvegarde (`/backup-now`) est en cours : relance la restauration une fois qu'elle est finie.",
  en: "❌ A backup (`/backup-now`) is running: start the restore again once it is done.",
};

/** Refus d'une restauration pendant une autre restauration. */
export const RESTORE_DURING_RESTORE_REFUSAL: Record<Lang, string> = {
  fr: "❌ Une restauration est déjà en cours : attends son résultat.",
  en: "❌ A restore is already in progress: wait for its result.",
};

/** Refus d'une restauration pendant une sauvegarde du cron (marqueur du script). */
export const RESTORE_DURING_CRON_REFUSAL: Record<Lang, string> = {
  fr: "❌ Une sauvegarde planifiée est en cours sur la machine du bot : relance la restauration une fois qu'elle est finie.",
  en: "❌ A scheduled backup is running on the bot's machine: start the restore again once it is done.",
};

/** Ce qui empêche une restauration de partir. */
export type RestoreBlocker = BackupOperation | "cron-running";

/**
 * Prend le verrou `restore` (`operationLock.ts`), puis vérifie qu'aucune
 * sauvegarde du cron (ou laissée par un redémarrage du bot) ne tourne : son
 * marqueur, relu comme le fait `/backup-now`. Sur refus, le verrou est rendu.
 * @param statusPath Statut du script, dont le marqueur `.running` est relu.
 * @param runningSince Lecture du marqueur, injectable pour les tests.
 * @returns `null` si la restauration peut partir (verrou tenu) ; sinon ce qui la bloque.
 */
export async function reserveRestore(
  statusPath: string = backupNowPlanFromEnv().statusPath,
  runningSince: (statusPath: string) => Promise<number | null> = readRunningSince,
): Promise<RestoreBlocker | null> {
  const held = tryBeginOperation("restore");
  if (held !== null) {
    return held;
  }
  try {
    if ((await runningSince(statusPath)) !== null) {
      endOperation("restore");
      return "cron-running";
    }
  } catch (error) {
    endOperation("restore");
    throw error;
  }
  return null;
}

/**
 * Dernier contrôle du marqueur du cron avant d'écraser la base. Un marqueur
 * illisible annule la restauration **sans** la dire échouée (la base n'a pas
 * été touchée) : ni « Restauration échouée » ni ligne d'échec au journal Discord.
 * @param interaction Interaction en cours (réponse différée).
 * @param runningSince Lecture du marqueur, injectable pour les tests.
 * @param statusPath Statut du script, dont le marqueur `.running` est relu.
 * @returns `true` si la restauration doit s'arrêter (réponse déjà envoyée).
 */
export async function cronStartedSinceReserve(
  interaction: ChatInputCommandInteraction,
  runningSince: (statusPath: string) => Promise<number | null> = readRunningSince,
  statusPath: string = backupNowPlanFromEnv().statusPath,
): Promise<boolean> {
  let since: number | null;
  try {
    since = await runningSince(statusPath);
  } catch (error) {
    console.error("[restore-backup] Marqueur de sauvegarde illisible :", (error as Error).message);
    await safeReply(interaction, "❌ Restauration annulée : détail dans les journaux pm2.", true, true);
    return true;
  }
  if (since !== null) {
    await safeReply(interaction, RESTORE_DURING_CRON_REFUSAL[langOf(interaction.locale)], true, true);
    return true;
  }
  return false;
}

/** Refus d'une restauration, selon ce qui la bloque. */
const RESTORE_BLOCKED_REFUSALS: Record<RestoreBlocker, Record<Lang, string>> = {
  backup: RESTORE_DURING_BACKUP_REFUSAL,
  restore: RESTORE_DURING_RESTORE_REFUSAL,
  "cron-running": RESTORE_DURING_CRON_REFUSAL,
};

/** Nombre d'archives montrées quand la commande est lancée sans `archive`. */
const LISTED_ARCHIVES = 10;

/** Renvoi vers le détail, gardé hors de Discord. */
const SEE_PM2 = "détail dans les journaux pm2";

/**
 * Texte d'un échec de restauration, **pour Discord** : sans le message brut.
 *
 * Celui de `rclone`, `age` ou `tar` porte le remote et le dossier distants,
 * le dossier temporaire, le chemin de la clé : rien de cela ne part sur
 * Discord, ni dans le salon de logs ni dans la réponse. Le détail est écrit
 * dans les journaux pm2 (`console.error`) par l'appelant. Seule exception, la
 * commande introuvable, que `missingCommandText` nomme sans chemin : c'est
 * elle qui dit à l'exploitant quoi corriger.
 * @param error Erreur reçue.
 * @returns Le texte à montrer.
 */
export function restoreFailureText(error: unknown): string {
  const missing = findMissingCommand(error);
  return missing ? `${missingCommandText(missing)} — ${SEE_PM2}` : SEE_PM2;
}

/**
 * Libellé, sans détail, d'une source qui n'a pas répondu (`listArchives`
 * préfixe chaque échec de « stockage distant » ou « dossier local »).
 * @param failure Échec tel que `listArchives` le rend.
 * @returns Le libellé de la source.
 */
export function failedSourceLabel(failure: string): string {
  const end = failure.indexOf(" : ");
  return end > 0 ? failure.slice(0, end) : "source";
}

/**
 * Liste les archives, ou répond à leur place quand aucune source n'a répondu.
 *
 * `listArchives` ne lève que si **toutes** les sources configurées ont
 * échoué : elles sont toutes nommées, sans quoi la panne de l'une (dossier
 * local) ne se verrait qu'une fois l'autre (commande absente) réparée.
 * @param interaction Interaction `/restore-backup`, déjà différée.
 * @param sources Sources configurées (au moins une).
 * @returns Le listage, ou `null` si la réponse est partie.
 */
async function listOrExplain(
  interaction: ChatInputCommandInteraction,
  sources: ArchiveSources,
): Promise<ArchiveListing | null> {
  try {
    return await listArchives(sources);
  } catch (error) {
    console.error("[restore-backup] Archives illisibles :", (error as Error).message);
    const failed = [sources.remote && "stockage distant", sources.localDir && "dossier local"].filter(Boolean).join(", ");
    await safeReply(interaction, `❌ Archives illisibles : ${failed} (${restoreFailureText(error)})`, true, true);
    return null;
  }
}

/**
 * Ligne qui signale une source muette, sans son détail (journaux pm2).
 *
 * Sans elle, « aucune archive » se lirait « aucune sauvegarde ». « Non lue »
 * plutôt qu'« injoignable » : la cause peut être une commande introuvable,
 * que le texte nomme alors.
 * @param failures Échecs partiels rendus par `listArchives`.
 * @param missingCommand Commande introuvable, ou `null`.
 * @returns La ligne à ajouter à la réponse, ou une chaîne vide.
 */
export function partialFailureText(failures: string[], missingCommand: string | null): string {
  if (failures.length === 0) {
    return "";
  }
  console.error("[restore-backup] Source non lue :", failures.join(" ; "));
  const cause = missingCommand ? missingCommandText(missingCommand) : SEE_PM2;
  return `\n⚠️ Source non lue : ${failures.map(failedSourceLabel).join(", ")} (${cause})`;
}

/**
 * Répond, journalise et fait suivre une restauration menée à son terme.
 *
 * Une sauvegarde peut ramener au flux d'activité des identifiants Discord que
 * l'API interne servirait, tels quels, à la page publique `/bot` : la purge
 * passe avant la réponse et le journal, la base restaurée étant déjà
 * ouverte. Elle est locale et ne lève pas.
 *
 * Un échec porte le message brut du système de fichiers (chemins de la base
 * et du dossier temporaire) : Discord — réponse comme salon de logs — n'en
 * reçoit que le résumé, sans chemin, pas même celui de la copie de
 * l'ancienne base ; le détail va dans les journaux pm2.
 *
 * Le reste de ce que la sauvegarde a ramené (auteurs de plus de 30 jours, fil
 * d'activité ancien, serveurs quittés) n'attend pas la nuit — mais pas la
 * réponse non plus : le rattrapage des serveurs fait des appels réseau. Il
 * ne lève jamais.
 * @param client Client Discord, pour la journalisation.
 * @param interaction Interaction `/restore-backup` en cours.
 * @param archiveName Archive restaurée.
 * @param result Résultat de `restoreDatabase`.
 */
async function reportRestore(
  client: Client,
  interaction: ChatInputCommandInteraction,
  archiveName: string,
  result: RestoreResult,
): Promise<void> {
  const who = `Restauration de la base par le compte ${interaction.user.id} (${archiveName}) : `;
  if (!result.success) {
    const rollback = result.rollbackPath ? ` (ancienne base : ${result.rollbackPath})` : "";
    console.error("[restore-backup]", result.message + rollback);
    await safeReply(interaction, `❌ ${result.summary} (${SEE_PM2})`, true, true);
    await sendLog(client, `${who}échec — ${SEE_PM2}`);
    return;
  }
  await purgeFeedIdentifiers(client);
  const rollback = result.rollbackPath ? `\nSauvegarde de l'ancienne base : \`${result.rollbackPath}\`` : "";
  await safeReply(interaction, `✅ ${result.message}${rollback}`, true, true);
  await sendLog(client, `${who}succès — ${result.message}`);
  void runDataRetention(client);
}

/**
 * Restaure la base SQLite du bot depuis une archive chiffrée **présente sur la
 * machine du bot** (dossier local ou stockage distant), déchiffrée sur place.
 *
 * Aucune base ne transite plus par Discord : la commande ne prend qu'une date
 * ou un nom d'archive (voir `backup/archiveSource.ts`). Sans `archive`, elle
 * liste les archives disponibles et ne restaure rien.
 *
 * Réservée au propriétaire déclaré dans `OWNER_ID` : la commande écrase la base
 * de production, aucun rôle Discord ne suffit à l'autoriser.
 * @param client Client Discord, pour la journalisation.
 * @param interaction Interaction `/restore-backup` en cours.
 * @returns Rien ; la réponse part par `safeReply`.
 */
export async function restoreBackup(
  client: Client,
  interaction: ChatInputCommandInteraction,
): Promise<void> {
  if (!(await requireOwner(interaction))) {
    return;
  }

  const query = interaction.options.getString("archive")?.trim() ?? "";
  if (query && !interaction.options.getBoolean("confirmer")) {
    await safeReply(
      interaction,
      "❌ Restauration annulée : relance la commande avec `confirmer: true`. " +
        "Elle remplace la base de production en cours d'utilisation.",
    );
    return;
  }

  // Listage, téléchargement et déchiffrement dépassent les 3 s d'une interaction.
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  const sources = archiveSourcesFromEnv();
  // Le seul refus de `listArchives` qui ne doive rien aux commandes : il se
  // dit ici, nommément, plutôt que de renvoyer aux journaux.
  if (!sources.localDir && !sources.remote) {
    await safeReply(
      interaction,
      "❌ Aucune source d'archives configurée (`BACKUP_ARCHIVE_DIR` ou `BACKUP_RCLONE_REMOTE`).",
      true,
      true,
    );
    return;
  }

  const listing = await listOrExplain(interaction, sources);
  if (!listing) {
    return;
  }
  const { archives } = listing;
  const partial = partialFailureText(listing.failures, listing.missingCommand);

  if (!query) {
    const lines = archives
      .slice(0, LISTED_ARCHIVES)
      .map((archive) => `- \`${archive.name}\` (${archive.location === "local" ? "locale" : "distante"})`);
    await safeReply(
      interaction,
      (lines.length > 0
        ? `Archives disponibles :\n${lines.join("\n")}\nRelance avec \`archive: AAAA-MM-JJ\` et \`confirmer: true\`.`
        : "Aucune archive disponible.") + partial,
      true,
      true,
    );
    return;
  }

  const archive = pickArchive(archives, query);
  if (!archive) {
    await safeReply(
      interaction,
      `❌ Archive introuvable. Lance la commande sans \`archive\` pour voir la liste.${partial}`,
      true,
      true,
    );
    return;
  }

  // Une sauvegarde (à la demande ou du cron) archiverait une base à moitié
  // remplacée : la restauration attend qu'elle finisse (`operationLock.ts`,
  // marqueur du script), et tient `/backup-now` à l'écart jusqu'au bout.
  let blocker: RestoreBlocker | null;
  try {
    blocker = await reserveRestore();
  } catch (error) {
    console.error("[restore-backup] Marqueur de sauvegarde illisible :", (error as Error).message);
    await safeReply(interaction, "❌ Restauration annulée : détail dans les journaux pm2.", true, true);
    return;
  }
  if (blocker !== null) {
    await safeReply(interaction, RESTORE_BLOCKED_REFUSALS[blocker][langOf(interaction.locale)], true, true);
    return;
  }

  // Dossier neuf, nom tiré par le noyau, créé en 0700 : ni devinable ni
  // préemptable par un autre compte de la machine (lien symbolique posé
  // d'avance dans un `/tmp` partagé).
  let tmpDir = "";

  try {
    // Verrou `restore` tenu : aucune autre restauration ne s'y sert encore. La base
    // en clair d'une restauration tuée en route (bot redémarré) part ici.
    await sweepStaleRestoreDirs();
    tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "bluegenji-restore-"));
    const archivePath = await fetchArchive(sources, archive, tmpDir);
    const dbPath = await decryptDatabase(archivePath, sources.identity, tmpDir);

    // Le téléchargement et le déchiffrement durent : une sauvegarde du cron a pu
    // partir depuis la première vérification. Dernier contrôle avant d'écraser la base
    // (une sauvegarde qui partirait après ne lit jamais une base à moitié écrite :
    // le remplacement est atomique, `replaceFileAtomically`).
    if (await cronStartedSinceReserve(interaction)) {
      return;
    }
    const result = await restoreDatabase(dbPath);
    await reportRestore(client, interaction, archive.name, result);
  } catch (error) {
    console.error("[restore-backup] Restauration échouée :", (error as Error).message);
    const text = restoreFailureText(error);
    await safeReply(interaction, `❌ Restauration échouée : ${text}`, true, true);
    await sendLog(client, `Restauration de la base échouée : ${text}`);
  } finally {
    endOperation("restore");
    // L'archive et la base en clair partent avec le dossier. Vide si `mkdtemp`
    // a échoué : `rm` sur une chaîne vide viserait le dossier courant.
    if (tmpDir) {
      await fs.promises.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    }
  }
}
