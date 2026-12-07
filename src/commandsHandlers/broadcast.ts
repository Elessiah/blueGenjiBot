import { Client, ChatInputCommandInteraction,MessageFlags, type TextChannel} from "discord.js";

import type {Bdd} from "../bdd/Bdd.js";
import { getBddInstance} from "../bdd/Bdd.js";
import {checkPermissions} from "../check/checkPermissions.js";
import {safeChannel} from "../safe/safeChannel.js";
import {safeReply} from "../safe/safeReply.js";
import {sendLog} from "../safe/sendLog.js";
import {reserveStaffDm} from "../check/staffDmQuota.js";
import {langOf} from "../tournament/staffMessageView.js";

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
        await safeReply(interaction, "You don't have permission to broadcast !");
        return false;
    }
    const quota = reserveStaffDm(interaction.user.id);
    if (!quota.allowed) {
        await safeReply(interaction, quota.refusal(langOf(interaction.locale)));
        return false;
    }
    let delivered = 0;
    try {
        const bdd: Bdd = await getBddInstance();
        await interaction.deferReply({flags: MessageFlags.Ephemeral});
        const targets: {id_channel: string}[] = await bdd.get("ChannelPartner", ["id_channel"]) as {id_channel: string}[];
        const msg = `# Developer Announcement Broadcast!\n> ${interaction.options.getString("message")}`;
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
    } finally {
        if (delivered === 0) quota.release();
    }
    await safeReply(interaction, "Broadcast executed !", true, true);
    return true;
}

export {broadcast};
