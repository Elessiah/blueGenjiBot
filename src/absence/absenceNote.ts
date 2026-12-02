/**
 * Écriture du registre des absences dans le salon « Absences » : une ligne
 * publiée à la déclaration (gardée définitivement), barrée et annotée à
 * l'annulation. Aucune mention n'y notifie personne (`allowedMentions` à aucun) :
 * le `<@…>` n'affiche qu'un nom cliquable.
 */

import { Client } from "discord.js";

import { sendLog } from "../safe/sendLog.js";

import { absenceChannelId } from "./absenceChannel.js";
import { toFrenchDate } from "./absenceDates.js";
import { fetchAbsenceTextChannel } from "./absenceReminder.js";

/** Jamais de notification dans le registre : le `<@…>` reste un simple nom cliquable. */
const NO_MENTIONS = { parse: [] } as const;

/**
 * Corps de la ligne publiée pour une absence. Volontairement limité au membre
 * (par identifiant) et aux dates : aucun texte libre n'est publié (la ligne est
 * définitive et publique, un motif en texte libre y deviendrait une donnée
 * personnelle permanente et non effaçable — voir `dev-notes/ABSENCE.md`).
 */
function noteContent(userId: string, startIso: string, endIso: string): string {
  return `📅 <@${userId}> sera absent·e du **${toFrenchDate(startIso)}** au **${toFrenchDate(endIso)}** inclus.`;
}

/**
 * Publie la ligne d'une absence dans le salon « Absences ».
 *
 * Ne lève jamais : un salon injoignable ou un envoi refusé est journalisé, et
 * l'absence reste enregistrée (le rappel automatique, lui, se fonde sur la base,
 * pas sur ce message). L'identifiant du message, quand il part, permet de le
 * barrer à l'annulation.
 * @param client Client Discord.
 * @param userId Membre déclarant son absence.
 * @param startIso Premier jour d'absence `AAAA-MM-JJ`.
 * @param endIso Dernier jour d'absence `AAAA-MM-JJ`.
 * @returns `posted` (la ligne a bien été publiée) et l'`id` du message, ou `null`.
 */
export async function postAbsenceNote(
  client: Client,
  userId: string,
  startIso: string,
  endIso: string,
): Promise<{ posted: boolean; messageId: string | null }> {
  try {
    const channel = await fetchAbsenceTextChannel(client, absenceChannelId());
    if (!channel) {
      await sendLog(client, "absence: salon « Absences » introuvable ou non textuel ; ligne non publiée.");
      return { posted: false, messageId: null };
    }
    const sent = await channel.send({ content: noteContent(userId, startIso, endIso), allowedMentions: NO_MENTIONS });
    return { posted: true, messageId: sent.id };
  } catch (error) {
    await sendLog(client, `absence: publication au salon « Absences » échouée : ${(error as Error).message}`);
    return { posted: false, messageId: null };
  }
}

/**
 * Barre et annote la ligne d'une absence annulée, pour que le registre reste
 * juste sans perdre la trace. Ne lève jamais : un message déjà supprimé ou
 * inaccessible est simplement journalisé.
 * @param client Client Discord.
 * @param messageId Message publié à la déclaration.
 * @param userId Membre concerné.
 * @param startIso Premier jour de l'absence annulée.
 * @param endIso Dernier jour de l'absence annulée.
 */
export async function markAbsenceNoteCancelled(
  client: Client,
  messageId: string,
  userId: string,
  startIso: string,
  endIso: string,
): Promise<void> {
  try {
    const channel = await fetchAbsenceTextChannel(client, absenceChannelId());
    if (!channel) { return; }
    const message = await channel.messages.fetch(messageId).catch(() => null);
    if (!message) { return; }
    await message.edit({
      content: `❌ ~~<@${userId}> était absent·e du ${toFrenchDate(startIso)} au ${toFrenchDate(endIso)} inclus~~ *(annulée)*`,
      allowedMentions: NO_MENTIONS,
    });
  } catch (error) {
    await sendLog(client, `absence: annotation de l'annulation échouée : ${(error as Error).message}`);
  }
}
