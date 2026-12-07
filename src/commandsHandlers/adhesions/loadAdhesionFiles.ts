import {Attachment, ChatInputCommandInteraction, Client, MessageFlags} from "discord.js";
import {unlink, writeFile} from "node:fs/promises";
import {adhesionFilePath} from "../../adhesion/adhesionPath.js";
import {safeFollowUp} from "../../safe/safeFollowUp.js";
import {PathsAdhesions} from "../../adhesion/types.js";
import {loadAdhesionPaths} from "../../adhesion/loadAdhesionPaths.js";
import {saveAdhesionPaths} from "../../adhesion/saveAdhesionPaths.js";
import {safeReply} from "../../safe/safeReply.js";
import {sendLog} from "../../safe/sendLog.js";
import {langOf} from "../../tournament/staffMessageView.js";
import {warnRefusalOnce} from "../../check/refusalWarn.js";
import {logRefusalOnce} from "../../check/requireStaff.js";

const ADHESION_FILES = Object.freeze({
    ADHESION: 0,
    STATUS: 1,
});

/**
 * Supprime un ancien fichier d'adhésion stocké localement.
 * @param interaction Interaction utilisateur en cours.
 * @param path Chemin(s) de fichier utilisé(s).
 * @returns `true` si le fichier local ciblé est supprimé; `false` si la suppression échoue.
 */
async function deleteOldAttachment(interaction: ChatInputCommandInteraction,
                                   path: string): Promise<boolean> {
    try {
        await unlink(path);
        return true;
    } catch (e) {
        await safeFollowUp(
            interaction,
            "Impossible de supprimer " + path + ". Erreur : " + (e as TypeError).message,
            false,
            []
        );
        return false;
    }
}

/**
 * Nettoie les anciens fichiers avant enregistrement des nouveaux.
 * @param interaction Interaction utilisateur en cours.
 * @param adhesion_file Type de fichier ciblé (`ADHESION` ou `STATUS`).
 * @returns Chemins d'adhésion mis à jour si tout se passe bien; `null` si lecture/suppression/sauvegarde échoue.
 */
async function manageOldFiles(interaction: ChatInputCommandInteraction,
                              adhesion_file: number): Promise<PathsAdhesions | null> {
    const paths: PathsAdhesions | null = await loadAdhesionPaths(interaction);
    if (!paths)
        return null;
    const path: string = adhesion_file == ADHESION_FILES.ADHESION ? paths.adhesion : paths.status;
    if (!path || path.length == 0)
        return paths;
    await deleteOldAttachment(interaction, path);
    if (adhesion_file == ADHESION_FILES.ADHESION) {
        paths.adhesion = "";
        paths.adhesionName = "";
    } else {
        paths.status = "";
        paths.statusName = "";
    }
    return await saveAdhesionPaths(paths, interaction) ? paths : null;
}

/**
 * Télécharge et sauvegarde une pièce jointe d'adhésion.
 * @param interaction Interaction utilisateur en cours.
 * @param attachment Pièce jointe Discord à télécharger et stocker.
 * @param adhesion_file Type de fichier ciblé (`ADHESION` ou `STATUS`).
 * @returns `true` si téléchargement, écriture disque et sauvegarde de la configuration réussissent; sinon `false`.
 */
async function downloadAttachment(interaction: ChatInputCommandInteraction,
                                  attachment: Attachment,
                                  adhesion_file: number): Promise<boolean> {
    const res : Response = await fetch(attachment.url);
    if (!res.ok) {
        await safeFollowUp(interaction, "Echec du chargement de " + attachment.name, false, []);
        return false;
    }
    const paths: PathsAdhesions | null = await manageOldFiles(interaction, adhesion_file);
    if (!paths)
        return false;
    // Le nom vient de celui qui televerse : `path.basename` le ramene au dossier
    // de stockage, un `../` ne peut plus en sortir.
    const newPath: string = adhesionFilePath(attachment.name);
    if (adhesion_file == ADHESION_FILES.ADHESION) {
        paths.adhesion = newPath;
        paths.adhesionName = attachment.name;
    } else {
        paths.status = newPath;
        paths.statusName = attachment.name;
    }
    const buf: Buffer<ArrayBuffer> = Buffer.from(await res.arrayBuffer());
    await writeFile(newPath, buf);
    await saveAdhesionPaths(paths, interaction);
    return true;
}

/**
 * Charge les nouvelles pièces jointes et met à jour la configuration.
 * @param client Client Discord utilisé pour les appels API.
 * @param interaction Interaction utilisateur en cours.
 */
async function loadAdhesionFiles(client: Client,
                                 interaction: ChatInputCommandInteraction): Promise<void> {
    const adhesionFile: Attachment | null = interaction.options.getAttachment("adhesion");
    const statusFile: Attachment | null = interaction.options.getAttachment("status");
    let hasLoad: boolean = false;
    let hasError: boolean = false;

    if (interaction.user.id != process.env.OWNER_ID && interaction.user.id != process.env.PRESIDENT) {
        await safeReply(interaction, langOf(interaction.locale) === "en"
            ? "You are not allowed to load adhesion files."
            : "Tu n'as pas le droit de charger les fichiers d'adhésion.");
        // Aucun identifiant de joueur dans un message Discord : il ne va que
        // dans pm2.
        warnRefusalOnce("load-adhesion-files", interaction.user.id, `[load-adhesion-files] refus pour le compte ${interaction.user.id}`);
        // Une ligne au plus par période au salon : un script qui martèle la
        // commande ne l'inonde pas.
        await logRefusalOnce(client, "load-adhesion-files", "Un compte non autorisé a essayé de changer les fichiers d'adhésion (identifiant dans les journaux pm2).");
        return;
    }

    await interaction.deferReply({ flags: MessageFlags.Ephemeral });

    if (adhesionFile) {
        if (await downloadAttachment(interaction, adhesionFile, ADHESION_FILES.ADHESION))
            hasLoad = true;
        else
            hasError = true;
    }
    if (statusFile) {
        if (await downloadAttachment(interaction, statusFile, ADHESION_FILES.STATUS))
            hasLoad = true;
        else
            hasError = true;
    }
    if (!hasLoad && !hasError) {
        await safeFollowUp(interaction, "Pas de fichier à charger", true, []);
    } else if (!hasError) {
        await safeFollowUp(interaction, "Fichier(s) chargé(s) !", true, []);
        await sendLog(client, "Les fichiers d'adhésions ont été modifié");
    }
}

export {loadAdhesionFiles};
