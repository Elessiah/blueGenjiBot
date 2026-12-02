import { ChatInputCommandInteraction, Client } from "discord.js";

import { getBddInstance } from "../bdd/Bdd.js";
import { safeReply } from "../safe/safeReply.js";
import { parisDateString, toFrenchDate } from "../absence/absenceDates.js";
import { markAbsenceNoteCancelled } from "../absence/absenceNote.js";

/**
 * `/absence-annuler` : un membre annule sa propre absence en cours ou à venir.
 * La ligne de la base part (plus aucun rappel) et celle du salon « Absences »
 * est barrée et annotée « annulée » (le registre reste, mais juste).
 * @param client Client Discord.
 * @param interaction Interaction de la commande.
 */
async function absenceCancel(client: Client, interaction: ChatInputCommandInteraction): Promise<void> {
  if (!interaction.guild) {
    await safeReply(interaction, "Cette commande est utilisable uniquement sur un serveur.");
    return;
  }

  const today = parisDateString(new Date());
  const bdd = await getBddInstance();
  const removed = await bdd.cancelAbsence(interaction.guild.id, interaction.user.id, today);
  if (!removed) {
    await safeReply(interaction, "Tu n'as aucune absence en cours ou à venir à annuler.");
    return;
  }

  if (removed.id_message) {
    await markAbsenceNoteCancelled(client, removed.id_message, interaction.user.id, removed.start_date, removed.end_date);
  }

  await safeReply(
    interaction,
    `✅ Absence annulée (elle était prévue du ${toFrenchDate(removed.start_date)} au ${toFrenchDate(removed.end_date)} inclus).`,
  );
}

export { absenceCancel };
