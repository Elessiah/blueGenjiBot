/**
 * Quota partagé des commandes du staff qui font écrire le bot à d'autres
 * (en message privé, ou dans les salons partenaires).
 *
 * `/adhesion-perimee` en a eu un le premier ; `/get-adhesion` (tout envoi vers
 * un membre ou un rôle, texte par défaut compris), `/adhesion-valide` (options
 * `message-valide` / `message-perimee`, ou pièce jointe `adhesion`),
 * `/contact-admin-server` (texte libre aux administrateurs d'un serveur) et
 * `/broadcast` (texte libre dans tous les salons partenaires) ouvraient le
 * même usage sans borne : un compte du staff détourné passait simplement d'une
 * commande à l'autre. Un seul compteur par auteur pour toutes ; un envoi à un
 * rôle, aux administrateurs d'un serveur ou à tous les salons compte pour un.
 *
 * Deux limites, réservées dans le même appel que leur vérification :
 * - {@link STAFF_DM_LIMIT} envois **remis** par heure ; un envoi non remis
 *   (messages privés fermés) rend son usage (`release`) ;
 * - {@link STAFF_DM_ATTEMPT_LIMIT} **essais** par heure, remis ou non, jamais
 *   rendus : sans elle, viser sans fin un membre aux messages privés fermés
 *   ne coûtait rien, alors que chaque essai fait trois appels à Discord et une
 *   ligne au journal du staff.
 *
 * En mémoire seulement (voir `rateLimit.ts`) : identifiant Discord de
 * l'auteur et instants de ses envois de l'heure écoulée, rien en base.
 */

import { createRateLimiter, type RateLimiter } from "./rateLimit.js";
import type { Lang } from "../tournament/staffMessageView.js";

/** Envois remis permis par heure et par auteur. */
export const STAFF_DM_LIMIT = 10;

/** Essais d'envoi (remis ou non) permis par heure et par auteur. */
export const STAFF_DM_ATTEMPT_LIMIT = 20;

/** Fenêtre glissante des deux limites. */
const HOUR_MS = 60 * 60 * 1000;

let sent: RateLimiter = createRateLimiter(STAFF_DM_LIMIT, HOUR_MS);
let attempts: RateLimiter = createRateLimiter(STAFF_DM_ATTEMPT_LIMIT, HOUR_MS);

/** Réponses de refus, dans les deux langues du bot. */
export const STAFF_DM_QUOTA_TEXTS: Record<Lang, {
    sent: (minutes: number) => string;
    attempts: (minutes: number) => string;
}> = {
    fr: {
        sent: (minutes) => `Limite de ${STAFF_DM_LIMIT} envois par heure atteinte : réessaie dans ${minutes} min.`,
        attempts: (minutes) => `Limite de ${STAFF_DM_ATTEMPT_LIMIT} essais d'envoi par heure atteinte : réessaie dans ${minutes} min.`,
    },
    en: {
        sent: (minutes) => `Limit of ${STAFF_DM_LIMIT} sends per hour reached: try again in ${minutes} min.`,
        attempts: (minutes) => `Limit of ${STAFF_DM_ATTEMPT_LIMIT} send attempts per hour reached: try again in ${minutes} min.`,
    },
};

/** Verdict de {@link reserveStaffDm}. */
export type StaffDmReservation =
    | { allowed: true; release: () => void }
    | { allowed: false; refusal: (lang: Lang) => string };

/**
 * Réserve un envoi pour `authorId` sur les deux limites.
 * @param authorId Identifiant Discord de l'auteur de la commande.
 * @param now Instant de la demande, en millisecondes (défaut : maintenant).
 * @returns `allowed: true` et `release`, à appeler si l'envoi n'a pas été
 *   remis (l'essai reste compté) ; sinon le texte du refus, par langue.
 */
export function reserveStaffDm(authorId: string, now: number = Date.now()): StaffDmReservation {
    const sentVerdict = sent.take(authorId, now);
    if (!sentVerdict.allowed) {
        const minutes = toMinutes(sentVerdict.retryAfterMs);
        return { allowed: false, refusal: (lang) => STAFF_DM_QUOTA_TEXTS[lang].sent(minutes) };
    }
    const attemptVerdict = attempts.take(authorId, now);
    if (!attemptVerdict.allowed) {
        sent.refund(authorId, now);
        const minutes = toMinutes(attemptVerdict.retryAfterMs);
        return { allowed: false, refusal: (lang) => STAFF_DM_QUOTA_TEXTS[lang].attempts(minutes) };
    }
    let released = false;
    return {
        allowed: true,
        release: () => {
            if (released) return;
            released = true;
            sent.refund(authorId, now);
        },
    };
}

/** Délai d'attente arrondi à la minute supérieure, une au moins. */
function toMinutes(ms: number): number {
    return Math.max(1, Math.ceil(ms / 60_000));
}

/** Remet les deux compteurs à zéro (tests seulement). */
export function resetStaffDmQuotaForTests(): void {
    sent = createRateLimiter(STAFF_DM_LIMIT, HOUR_MS);
    attempts = createRateLimiter(STAFF_DM_ATTEMPT_LIMIT, HOUR_MS);
}
