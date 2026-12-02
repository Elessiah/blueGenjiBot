/**
 * Salon « Absences » : le salon où le bot note, **définitivement**, chaque
 * absence déclarée (une ligne par absence, qui reste en place même une fois
 * l'absence passée — c'est le registre lisible par les membres, pas un message
 * éphémère). La table `Absence` ne garde, elle, que la plage en cours ou à
 * venir, purgée une fois l'absence terminée (`privacy/dataRetention.ts`).
 */

/** Identifiant du salon « Absences » du serveur BlueGenji, quand `ABSENCE_CHANNEL_ID` n'est pas posé. */
export const DEFAULT_ABSENCE_CHANNEL_ID = "1511777057896399009";

/** Un identifiant Discord : 5 à 25 chiffres. */
const SNOWFLAKE_PATTERN = /^\d{5,25}$/;

/**
 * Salon où publier le registre des absences : `ABSENCE_CHANNEL_ID`, sinon le
 * salon « Absences » du serveur BlueGenji par défaut. Une valeur mal formée est
 * ignorée au profit du défaut (comme `voiceCategoryId`).
 * @returns L'identifiant du salon « Absences ».
 */
export function absenceChannelId(): string {
  const configured = process.env.ABSENCE_CHANNEL_ID?.trim();
  return configured && SNOWFLAKE_PATTERN.test(configured) ? configured : DEFAULT_ABSENCE_CHANNEL_ID;
}
