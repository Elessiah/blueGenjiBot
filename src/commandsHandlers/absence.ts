import { ChatInputCommandInteraction, Client } from "discord.js";

import { getBddInstance } from "../bdd/Bdd.js";
import { safeReply } from "../safe/safeReply.js";
import { sendLog } from "../safe/sendLog.js";
import { parisDateString, parseAbsenceInput, toFrenchDate } from "../absence/absenceDates.js";
import { postAbsenceNote } from "../absence/absenceNote.js";

/**
 * `/absence` : un membre déclare une plage de jours d'absence (date de début +
 * nombre de jours). Le bot note l'absence au salon « Absences » (définitivement)
 * et rappellera son absence s'il est mentionné pendant la plage
 * (`absence/absenceReminder.ts`).
 *
 * Une seule absence en cours ou à venir à la fois : il faut annuler la
 * précédente (`/absence-annuler`) avant d'en déclarer une autre.
 * @param client Client Discord.
 * @param interaction Interaction de la commande.
 */
async function absence(client: Client, interaction: ChatInputCommandInteraction): Promise<void> {
  if (!interaction.guild) {
    await safeReply(interaction, "Cette commande est utilisable uniquement sur un serveur.");
    return;
  }

  const startRaw = interaction.options.getString("date-debut", true);
  const days = interaction.options.getInteger("jours", true);

  const today = parisDateString(new Date());
  const parsed = parseAbsenceInput(startRaw, days, today);
  if (!parsed.ok) {
    await safeReply(interaction, parsed.error);
    return;
  }

  const bdd = await getBddInstance();
  const existing = await bdd.getUserAbsence(interaction.guild.id, interaction.user.id, today);
  if (existing) {
    await safeReply(
      interaction,
      `Tu as déjà une absence enregistrée (du ${toFrenchDate(existing.start_date)} au ${toFrenchDate(existing.end_date)} inclus). ` +
        "Annule-la avec `/absence-annuler` avant d'en déclarer une nouvelle.",
    );
    return;
  }

  const note = await postAbsenceNote(client, interaction.user.id, parsed.start, parsed.end);
  const result = await bdd.setAbsence(interaction.user.id, interaction.guild.id, parsed.start, parsed.end, note.messageId);
  if (!result.success) {
    await safeReply(interaction, "Échec de l'enregistrement de ton absence. Réessaie dans un instant.");
    await sendLog(client, `/absence enregistrement échoué (${interaction.user.id}) : ${result.message}`);
    return;
  }

  const confirmation = `✅ Absence enregistrée du ${toFrenchDate(parsed.start)} au ${toFrenchDate(parsed.end)} inclus. ` +
    "Si on te mentionne pendant cette période, le bot rappellera que tu es absent·e.\n" +
    "Pour l'annuler : `/absence-annuler`.";
  await safeReply(interaction, note.posted ? confirmation : `${confirmation}\n⚠️ La note au salon « Absences » n'a pas pu être publiée.`);
}

export { absence };
