import { Client, ChatInputCommandInteraction,MessageFlags, type TextChannel} from "discord.js";

import type {Bdd} from "../bdd/Bdd.js";
import { getBddInstance} from "../bdd/Bdd.js";
import {checkPermissions} from "../check/checkPermissions.js";
import {safeChannel} from "../safe/safeChannel.js";
import {safeReply} from "../safe/safeReply.js";
import {sendLog} from "../safe/sendLog.js";
import {reserveStaffDm} from "../check/staffDmQuota.js";
import {langOf, type Lang} from "../tournament/staffMessageView.js";
import {isBddRestoringError} from "../bdd/restoringError.js";
import {safeErrorDetail} from "../safe/errorGuards.js";

/** Réponses de `/broadcast`, dans les deux langues du bot. */
export const BROADCAST_TEXTS: Record<Lang, {refused: string; done: (delivered: number) => string; notDelivered: string}> = {
    fr: {
        refused: "Tu n'as pas la permission de diffuser un message !",
        done: (delivered) => `Diffusion effectuée dans ${delivered} salon(s) partenaire(s) !`,
        notDelivered: "Diffusion non effectuée : aucun salon partenaire ne l'a reçue. Elle ne compte pas dans ton quota d'envois.",
    },
    en: {
        refused: "You don't have permission to broadcast!",
        done: (delivered) => `Broadcast delivered to ${delivered} partner channel(s)!`,
        notDelivered: "Broadcast not delivered: no partner channel received it. It does not count towards your sending quota.",
    },
};

/**
 * En-tête du message diffusé, lu dans des salons partenaires des deux langues
 * (le bot ne connaît pas la langue d'un salon) : les deux, côte à côte.
 */
export const BROADCAST_HEADER = "# Annonce des développeurs · Developer Announcement";

/**
 * Diffuse un message administratif vers tous les channels partenaires.
 *
 * Passe par le quota partagé des envois du staff (`check/staffDmQuota.ts`) :
 * une diffusion compte pour un, rendue si aucun salon ne l'a reçue. Sans lui,
 * un compte du staff détourné relançait sans fin un texte libre dans tous les
 * salons partenaires.
 * @param client Client Discord utilisé pour les appels API.
 * @param interaction Interaction utilisateur en cours.
 * @returns `false` si permissions insuffisantes ou quota des envois du staff atteint (l'auteur a reçu le refus) ; sinon `true` après tentative de diffusion globale (même avec erreurs partielles).
 */
async function broadcast(client: Client,
                         interaction: ChatInputCommandInteraction): Promise<boolean> {
    if (!await checkPermissions(interaction)) {
        await safeReply(interaction, BROADCAST_TEXTS[langOf(interaction.locale)].refused);
        return false;
    }
    const quota = reserveStaffDm(interaction.user.id);
    if (!quota.allowed) {
        await safeReply(interaction, quota.refusal(langOf(interaction.locale)));
        return false;
    }
    let delivered = 0;
    let deferred = false;
    try {
        const bdd: Bdd = await getBddInstance();
        await interaction.deferReply({flags: MessageFlags.Ephemeral});
        deferred = true;
        const targets: {id_channel: string}[] = await bdd.get("ChannelPartner", ["id_channel"]) as {id_channel: string}[];
        const msg = `${BROADCAST_HEADER}\n> ${interaction.options.getString("message")}`;
        for (const target of targets) {
            try {
                const channel: TextChannel | null = await client.channels.fetch(target.id_channel) as TextChannel | null;
                if (channel == null) {
                    continue;
                }
                if (await safeChannel(client, channel, undefined, [], msg)) delivered++;
            } catch (e) {
                await sendLog(client, "Broadcast channel has failed one time : " + (e as TypeError).message);
            }
        }
    } catch (error) {
        // Restauration en cours : `main.ts` répond « revient sous peu ». Toute
        // autre erreur (ouverture de la base, lecture des salons…) laissait la
        // réponse sans suite : l'auteur lit « non effectuée » ci-dessous.
        if (isBddRestoringError(error)) throw error;
        await sendLog(client, "Broadcast failed: " + safeErrorDetail(error));
    } finally {
        if (delivered === 0) quota.release();
    }
    // Rien de remis : l'auteur ne lit pas « effectuée » (et son quota lui est rendu).
    // Réponse non différée (base qui ne s'ouvre pas, différé refusé) : une
    // réponse directe, l'édition d'une réponse jamais différée échouerait.
    const texts = BROADCAST_TEXTS[langOf(interaction.locale)];
    await safeReply(interaction, delivered === 0 ? texts.notDelivered : texts.done(delivered), true, deferred);
    return true;
}

export {broadcast};
