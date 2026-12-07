/**
 * Bornes propres au bot sur les routes de connexion par code
 * (`/internal/auth/resolve`, `/internal/auth/send-code`).
 *
 * Le site plafonne déjà chaque demande (par réseau, par compte, sur tout le
 * site). Ces bornes-ci sont la défense en profondeur exigée « sur toute route
 * exposée » : un bogue du site ou un jeton interne fuité ne doit pas pouvoir
 * faire balayer tous les serveurs en boucle — chaque recherche par pseudo
 * consomme le budget d'envois de la passerelle Discord, partagé avec le
 * relais — ni faire écrire le bot sans fin à un même joueur.
 *
 * En mémoire seulement (`createRateLimiter`) ; aucune clé n'est journalisée.
 */
import { createRateLimiter, type RateLimiter } from "../check/rateLimit.js";

/** Recherches par pseudo, tous appelants confondus, par minute : l'usage réel est de quelques dizaines par jour. */
export const RESOLVE_PER_MINUTE = 60;

/** Codes envoyés à un même identifiant Discord par quart d'heure (le site en permet moins par usage). */
export const SEND_CODE_PER_ACCOUNT = 10;
export const SEND_CODE_WINDOW_MS = 15 * 60 * 1000;

/**
 * Longueur maximale d'un pseudo cherché : un nom d'utilisateur Discord compte
 * 32 caractères au plus, `@` et l'ancien `#1234` compris on reste sous 40.
 * Au-delà, la requête de membres dépasserait la taille admise par la
 * passerelle, qui couperait la session du bot pour tout le reste.
 */
export const MAX_HANDLE_LENGTH = 64;

/** Clé unique du quota global des recherches. */
const ALL_CALLERS = "*";

let resolveLimiter: RateLimiter = createRateLimiter(RESOLVE_PER_MINUTE, 60 * 1000);
let sendCodeLimiter: RateLimiter = createRateLimiter(SEND_CODE_PER_ACCOUNT, SEND_CODE_WINDOW_MS);

/**
 * Réserve une recherche par pseudo.
 * @param now Instant de la demande (tests).
 * @returns `true` si la recherche peut avoir lieu.
 */
export function takeResolveSlot(now?: number): boolean {
  return resolveLimiter.take(ALL_CALLERS, now).allowed;
}

/**
 * Réserve l'envoi d'un code à `discordId`.
 * @param discordId Destinataire (jamais journalisé).
 * @param now Instant de la demande (tests).
 * @returns `true` si l'envoi peut avoir lieu.
 */
export function takeSendCodeSlot(discordId: string, now?: number): boolean {
  return sendCodeLimiter.take(discordId, now).allowed;
}

/** Remet les quotas à zéro (tests). */
export function resetAuthQuotas(): void {
  resolveLimiter = createRateLimiter(RESOLVE_PER_MINUTE, 60 * 1000);
  sendCodeLimiter = createRateLimiter(SEND_CODE_PER_ACCOUNT, SEND_CODE_WINDOW_MS);
}
