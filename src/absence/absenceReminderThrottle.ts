/**
 * Anti-flood du rappel d'absence : un même absent n'est rappelé qu'une fois par
 * salon et par fenêtre de temps. Sans cela, un absent qui porte un rôle souvent
 * mentionné (`@staff`), ou quelqu'un qui le mentionne en boucle, ferait répondre
 * le bot à chaque message — du bruit dans le salon (l'absent n'est jamais « ping »,
 * `allowedMentions` à aucun, mais le salon se remplirait).
 *
 * État en mémoire seulement (perdu au redémarrage, sans conséquence : au pire un
 * rappel de plus), borné : au-delà de `MAX_TRACKED` clés, les plus anciennes sont
 * chassées. Aucune donnée personnelle persistée. Fonction **pure vis-à-vis de
 * l'état passé** : `pickRemindable` reçoit la carte, ce qui la rend testable.
 */

/** Fenêtre entre deux rappels du même absent dans le même salon. */
export const REMINDER_COOLDOWN_MS = 10 * 60 * 1000;

/** Plafond de clés suivies (salon:absent) : au-delà, les plus anciennes partent. */
export const MAX_TRACKED_REMINDERS = 500;

/** Dernier rappel par clé `salon:absent`, en millisecondes. Partagé par le bot. */
const lastRemindedAt = new Map<string, number>();

/**
 * Parmi des absents à rappeler dans un salon, ceux dont la fenêtre de rappel est
 * écoulée ; marque ceux qui sont retenus comme rappelés à `now`.
 * @param channelId Salon du message.
 * @param userIds Absents candidats au rappel.
 * @param now Instant courant (ms).
 * @param options Réglages et état (injectables pour les tests).
 * @param options.state Carte `salon:absent` → dernier rappel (défaut : état partagé).
 * @param options.windowMs Fenêtre de rappel (défaut : `REMINDER_COOLDOWN_MS`).
 * @param options.maxEntries Plafond de clés (défaut : `MAX_TRACKED_REMINDERS`).
 * @returns Les absents à rappeler maintenant, dans l'ordre reçu.
 */
export function pickRemindable(
  channelId: string,
  userIds: readonly string[],
  now: number,
  options: { state?: Map<string, number>; windowMs?: number; maxEntries?: number } = {},
): string[] {
  const state = options.state ?? lastRemindedAt;
  const windowMs = options.windowMs ?? REMINDER_COOLDOWN_MS;
  const maxEntries = options.maxEntries ?? MAX_TRACKED_REMINDERS;

  const allowed: string[] = [];
  for (const userId of userIds) {
    const key = `${channelId}:${userId}`;
    const last = state.get(key);
    if (last !== undefined && now - last < windowMs) { continue; }
    allowed.push(userId);
    state.set(key, now);
  }

  const excess = state.size - maxEntries;
  if (excess > 0) {
    const oldestFirst = [...state.entries()].sort((a, b) => a[1] - b[1]);
    for (let i = 0; i < excess; i++) {
      state.delete(oldestFirst[i][0]);
    }
  }
  return allowed;
}
