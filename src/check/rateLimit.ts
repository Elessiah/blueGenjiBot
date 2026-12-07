/**
 * Quota en mémoire, par clé (un auteur, le plus souvent), sur une fenêtre
 * glissante.
 *
 * Défense en profondeur pour les commandes réservées au staff qui font écrire
 * le bot à quelqu'un d'autre (`/adhesion-perimee`) : même autorisé, un compte
 * détourné ou un script ne doit pas pouvoir faire partir des centaines de
 * messages privés au nom du bot. Le quota se **réserve** dans le même appel
 * que sa vérification (`take`) : aucune attente ne sépare la lecture de
 * l'écriture, deux commandes simultanées ne peuvent donc pas passer toutes
 * deux sur le dernier essai.
 *
 * En mémoire seulement : un redémarrage remet les compteurs à zéro, ce qui
 * reste acceptable pour une limite de confort (les compteurs n'ont rien de
 * personnel à garder, et rien n'est écrit en base).
 */

/** Verdict d'une demande de quota. */
export type RateLimitVerdict =
    | { allowed: true }
    | { allowed: false; retryAfterMs: number };

/** Un quota : `limit` usages par `windowMs` et par clé. */
export interface RateLimiter {
    /**
     * Réserve un usage pour `key` s'il en reste un dans la fenêtre.
     * @param key Clé du quota (identifiant Discord de l'auteur).
     * @param now Instant de la demande, en millisecondes (défaut : maintenant).
     * @returns `allowed: true` si l'usage est réservé ; sinon le délai avant le prochain usage possible.
     */
    take(key: string, now?: number): RateLimitVerdict;
    /**
     * Rend un usage réservé par `take` qui n'a finalement rien produit (un
     * message privé non remis, par exemple) : le quota compte ce qui part,
     * pas les essais.
     * @param key Clé passée à `take`.
     * @param at Instant passé à `take` pour cet usage.
     */
    refund(key: string, at: number): void;
    /** Nombre de clés suivies (pour les tests : la mémoire reste bornée). */
    size(): number;
}

/** Nombre de clés au-delà duquel les fenêtres échues sont purgées. */
const SWEEP_THRESHOLD = 1000;

/**
 * @param limit Nombre d'usages permis par fenêtre (entier ≥ 1).
 * @param windowMs Durée de la fenêtre glissante, en millisecondes (> 0).
 * @returns Un quota neuf, vide.
 * @throws Si `limit` ou `windowMs` n'est pas un nombre positif.
 */
export function createRateLimiter(limit: number, windowMs: number): RateLimiter {
    if (!Number.isInteger(limit) || limit < 1) {
        throw new RangeError("limit must be a positive integer");
    }
    if (!Number.isFinite(windowMs) || windowMs <= 0) {
        throw new RangeError("windowMs must be a positive number");
    }
    const usages = new Map<string, number[]>();

    /** Retire les clés dont tous les usages sont sortis de la fenêtre. */
    function sweep(now: number): void {
        for (const [key, times] of usages) {
            if (times.length === 0 || times[times.length - 1] <= now - windowMs) {
                usages.delete(key);
            }
        }
    }

    return {
        take(key: string, now: number = Date.now()): RateLimitVerdict {
            if (usages.size >= SWEEP_THRESHOLD) {
                sweep(now);
            }
            const recent = (usages.get(key) ?? []).filter((time) => time > now - windowMs);
            if (recent.length >= limit) {
                usages.set(key, recent);
                return { allowed: false, retryAfterMs: recent[0] + windowMs - now };
            }
            recent.push(now);
            usages.set(key, recent);
            return { allowed: true };
        },
        refund(key: string, at: number): void {
            const times = usages.get(key);
            if (!times) {
                return;
            }
            const index = times.indexOf(at);
            if (index !== -1) {
                times.splice(index, 1);
            }
            if (times.length === 0) {
                usages.delete(key);
            }
        },
        size(): number {
            return usages.size;
        },
    };
}
