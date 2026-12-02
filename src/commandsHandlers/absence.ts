import { ChatInputCommandInteraction, Client } from "discord.js";

import { getBddInstance } from "../bdd/Bdd.js";
import { safeReply } from "../safe/safeReply.js";
import { sendLog } from "../safe/sendLog.js";
import {
  AbsenceInput,
  parisDateString,
  parseAbsenceInput,
  parseAbsenceRangeInput,
  toFrenchDate,
} from "../absence/absenceDates.js";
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
  const startRaw = interaction.options.getString("date-debut", true);
  const days = interaction.options.getInteger("jours", true);
  await declareAbsence(client, interaction, (today) => parseAbsenceInput(startRaw, days, today));
}

/**
 * `/absence-periode` : comme `/absence`, mais la plage se donne par sa date de
 * fin (dernier jour d'absence, inclus) au lieu d'un nombre de jours. Même
 * enregistrement, même note, mêmes refus.
 * @param client Client Discord.
 * @param interaction Interaction de la commande.
 */
async function absencePeriode(client: Client, interaction: ChatInputCommandInteraction): Promise<void> {
  const startRaw = interaction.options.getString("date-debut", true);
  const endRaw = interaction.options.getString("date-fin", true);
  await declareAbsence(client, interaction, (today) => parseAbsenceRangeInput(startRaw, endRaw, today));
}

/**
 * Tronc commun des deux déclarations : valide la saisie, refuse une seconde
 * absence, publie la note puis enregistre la plage.
 * @param client Client Discord.
 * @param interaction Interaction de la commande.
 * @param parse Analyse de la saisie, pour le jour courant à Paris.
 */
async function declareAbsence(
  client: Client,
  interaction: ChatInputCommandInteraction,
  parse: (todayIso: string) => AbsenceInput,
): Promise<void> {
  if (!interaction.guild) {
    await safeReply(interaction, "Cette commande est utilisable uniquement sur un serveur.");
    return;
  }

  const today = parisDateString(new Date());
  const parsed = parse(today);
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
    await sendLog(client, `/${interaction.commandName} enregistrement échoué (${interaction.user.id}) : ${result.message}`);
    return;
  }

  const confirmation = `✅ Absence enregistrée du ${toFrenchDate(parsed.start)} au ${toFrenchDate(parsed.end)} inclus. ` +
    "Si on te mentionne pendant cette période, le bot rappellera que tu es absent·e.\n" +
    "Pour l'annuler : `/absence-annuler`.";
  await safeReply(interaction, note.posted ? confirmation : `${confirmation}\n⚠️ La note au salon « Absences » n'a pas pu être publiée.`);
}

export { absence, absencePeriode };
