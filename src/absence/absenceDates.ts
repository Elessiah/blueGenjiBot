/**
 * Dates d'une absence : saisie (date de début `JJ/MM/AAAA` + nombre de jours),
 * stockage (`AAAA-MM-JJ`, comparable tel quel en SQLite) et affichage (`JJ/MM/AAAA`).
 *
 * Tout est calculé sur des dates **de calendrier** en UTC : une absence ne porte
 * ni heure ni fuseau, et comparer des chaînes `AAAA-MM-JJ` suffit. Le seul
 * ancrage au fuseau est `parisDateString`, qui donne « le jour qu'il est » à
 * Paris — c'est lui qui décide si une absence est en cours.
 *
 * Module **pur** (aucun appel Discord ni SQLite) : testable directement.
 */

/** Durée maximale d'une absence déclarée, en jours (bornée aussi côté Discord). */
export const MAX_ABSENCE_DAYS = 180;

/**
 * Avance maximale d'une date de début, en jours : une absence ne peut pas
 * commencer à plus d'un an. Sans borne, une date lointaine (01/01/9999) ferait
 * une ligne dont la fin ne passe jamais, que la purge de nuit
 * (`purgeEndedAbsences`, `end_date < aujourd'hui`) ne retirerait jamais —
 * l'identifiant du membre resterait indéfiniment.
 */
export const MAX_ABSENCE_START_AHEAD_DAYS = 365;

/** Refus d'une date de début illisible, commun aux deux saisies. */
const INVALID_START_ERROR = "Date de début invalide. Utilise le format `JJ/MM/AAAA` (ex. `24/12/2025`).";

/**
 * Formateur de date réutilisé (sa construction coûte, et `parisDateString` peut
 * être appelé sur chaque message porteur de mention). `en-CA` rend `AAAA-MM-JJ`.
 */
const PARIS_DATE_FORMAT = new Intl.DateTimeFormat("en-CA", {
  timeZone: "Europe/Paris",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

/** `AAAA-MM-JJ` à partir d'une année/mois/jour, chiffres complétés à gauche. */
function isoFromParts(year: number, month: number, day: number): string {
  const pad = (value: number): string => String(value).padStart(2, "0");
  return `${year}-${pad(month)}-${pad(day)}`;
}

/**
 * Lit une date `JJ/MM/AAAA` et la rend sous forme `AAAA-MM-JJ`, ou `null` si la
 * chaîne n'a pas la forme attendue ou ne désigne pas un vrai jour (31/02…).
 * @param raw Chaîne saisie par l'utilisateur.
 * @returns La date `AAAA-MM-JJ`, ou `null`.
 */
export function parseFrenchDate(raw: string): string | null {
  const match = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(raw.trim());
  if (!match) { return null; }
  const day = Number(match[1]);
  const month = Number(match[2]);
  const year = Number(match[3]);
  const date = new Date(Date.UTC(year, month - 1, day));
  // Un mois ou un jour hors borne est « replié » par Date (31/02 → 03/03) :
  // on le refuse en vérifiant que les composantes sont rendues à l'identique.
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) {
    return null;
  }
  return isoFromParts(year, month, day);
}

/**
 * Ajoute `days` jours à une date `AAAA-MM-JJ` (jours de calendrier, UTC).
 * @param iso Date de départ `AAAA-MM-JJ`.
 * @param days Nombre de jours à ajouter (peut être négatif).
 * @returns La date obtenue, `AAAA-MM-JJ`.
 */
export function addDays(iso: string, days: number): string {
  const [year, month, day] = iso.split("-").map(Number);
  const date = new Date(Date.UTC(year, month - 1, day + days));
  return isoFromParts(date.getUTCFullYear(), date.getUTCMonth() + 1, date.getUTCDate());
}

/**
 * Affiche une date `AAAA-MM-JJ` au format français `JJ/MM/AAAA`.
 * @param iso Date `AAAA-MM-JJ`.
 * @returns La date `JJ/MM/AAAA`.
 */
export function toFrenchDate(iso: string): string {
  const [year, month, day] = iso.split("-");
  return `${day}/${month}/${year}`;
}

/**
 * « Le jour qu'il est » à Paris, `AAAA-MM-JJ` : c'est ce jour qui sert à savoir
 * si une absence est en cours. Une absence du 10 au 12 est active tant que la
 * date de Paris est entre les deux bornes, incluses.
 * @param date Instant de référence (`new Date()` en production).
 * @returns Le jour civil parisien, `AAAA-MM-JJ`.
 */
export function parisDateString(date: Date): string {
  const parts = PARIS_DATE_FORMAT.formatToParts(date);
  const value = (type: string): string => parts.find((part) => part.type === type)?.value ?? "";
  return `${value("year")}-${value("month")}-${value("day")}`;
}

/** Résultat de l'analyse d'une saisie d'absence : plage calculée, ou motif de refus. */
export type AbsenceInput =
  | { ok: true; start: string; end: string }
  | { ok: false; error: string };

/**
 * Valide une saisie d'absence et calcule sa plage `[début, fin]` (bornes incluses).
 *
 * Saisie de `/absence`. `jours` est le **nombre de jours** d'absence : un jour à partir du début
 * donne `fin = début`. Refuse une date illisible, un nombre de jours hors
 * `[1, MAX_ABSENCE_DAYS]`, et une plage entièrement passée (fin avant aujourd'hui) :
 * déclarer une absence déjà finie n'a pas de sens et ne rappellerait jamais rien.
 * @param startRaw Date de début saisie, `JJ/MM/AAAA`.
 * @param days Nombre de jours d'absence.
 * @param todayIso Jour courant `AAAA-MM-JJ` (voir `parisDateString`).
 * @returns La plage `AAAA-MM-JJ`, ou un message d'erreur en français.
 */
export function parseAbsenceInput(startRaw: string, days: number, todayIso: string): AbsenceInput {
  const start = parseFrenchDate(startRaw);
  if (start === null) {
    return { ok: false, error: INVALID_START_ERROR };
  }
  if (!Number.isInteger(days) || days < 1 || days > MAX_ABSENCE_DAYS) {
    return { ok: false, error: `Le nombre de jours doit être un entier entre 1 et ${MAX_ABSENCE_DAYS}.` };
  }
  return checkAbsenceRange(start, addDays(start, days - 1), todayIso, "vérifie la date de début et le nombre de jours");
}

/**
 * Valide une saisie d'absence par **date de fin** (`/absence-periode`) et rend
 * sa plage `[début, fin]`, bornes incluses : même plage et mêmes refus que
 * `parseAbsenceInput`, la durée étant déduite des deux dates. Refuse en plus une
 * fin antérieure au début ; une fin égale au début fait un jour d'absence.
 * @param startRaw Date de début saisie, `JJ/MM/AAAA`.
 * @param endRaw Date de fin saisie (dernier jour d'absence), `JJ/MM/AAAA`.
 * @param todayIso Jour courant `AAAA-MM-JJ` (voir `parisDateString`).
 * @returns La plage `AAAA-MM-JJ`, ou un message d'erreur en français.
 */
export function parseAbsenceRangeInput(startRaw: string, endRaw: string, todayIso: string): AbsenceInput {
  const start = parseFrenchDate(startRaw);
  if (start === null) {
    return { ok: false, error: INVALID_START_ERROR };
  }
  const end = parseFrenchDate(endRaw);
  if (end === null) {
    return { ok: false, error: "Date de fin invalide. Utilise le format `JJ/MM/AAAA` (ex. `26/12/2025`)." };
  }
  if (end < start) {
    return { ok: false, error: "La date de fin doit être le même jour que la date de début ou après." };
  }
  if (end > addDays(start, MAX_ABSENCE_DAYS - 1)) {
    return { ok: false, error: `Une absence ne peut pas dépasser ${MAX_ABSENCE_DAYS} jours (début et fin inclus).` };
  }
  return checkAbsenceRange(start, end, todayIso, "vérifie les dates de début et de fin");
}

/**
 * Refus communs aux deux saisies, sur une plage déjà lue : début à plus d'un an
 * (`MAX_ABSENCE_START_AHEAD_DAYS`) ou plage entièrement passée.
 */
function checkAbsenceRange(start: string, end: string, todayIso: string, hint: string): AbsenceInput {
  if (start > addDays(todayIso, MAX_ABSENCE_START_AHEAD_DAYS)) {
    return { ok: false, error: "La date de début est trop lointaine : une absence ne peut pas commencer à plus d'un an." };
  }
  if (end < todayIso) {
    return { ok: false, error: `Cette absence est déjà terminée : ${hint}.` };
  }
  return { ok: true, start, end };
}
