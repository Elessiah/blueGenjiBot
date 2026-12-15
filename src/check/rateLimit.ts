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
 * reste acceptable pour une limite de confort (rien n'est écrit en base).
 * La clé (identifiant Discord de l'auteur) est oubliée dès que son dernier
 * usage sort de la fenêtre, par une minuterie : elle n'est pas gardée
 * au-delà de `windowMs`, même si l'auteur ne revient pas. Une seule
 * minuterie par clé, posée à son premier usage ; si l'auteur est revenu
 * entre-temps, elle se repose pour le temps restant au lieu d'être
 * remplacée à chaque appel, sur l'horloge des appels (`now`) (un compte qui martèle la commande ne coûte ni
 * `clearTimeout` ni `setTimeout` par essai).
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

/**
 * Plus long délai que `setTimeout` respecte (2^31 - 1 ms, ~24,8 jours) : au-delà,
 * Node le ramène à 1 ms, et la clé serait oubliée aussitôt après chaque usage.
 */
const MAX_WINDOW_MS = 2_147_483_647;

/** Délai minimal entre deux balayages complets (le balayage parcourt toute la table). */
const SWEEP_MIN_INTERVAL_MS = 60 * 1000;

/** Nombre de clés au-delà duquel les fenêtres échues sont purgées d'un coup. */
const SWEEP_THRESHOLD = 1000;

/**
 * @param limit Nombre d'usages permis par fenêtre (entier ≥ 1).
 * @param windowMs Durée de la fenêtre glissante, en millisecondes (> 0 et
 *   ≤ {@link MAX_WINDOW_MS}, que la minuterie d'oubli sait attendre).
 * @returns Un quota neuf, vide.
 * @throws Si `limit` ou `windowMs` n'est pas un nombre positif, ou si
 *   `windowMs` dépasse {@link MAX_WINDOW_MS}.
 */
export function createRateLimiter(limit: number, windowMs: number): RateLimiter {
    if (!Number.isInteger(limit) || limit < 1) {
        throw new RangeError("limit must be a positive integer");
    }
    if (!Number.isFinite(windowMs) || windowMs <= 0) {
        throw new RangeError("windowMs must be a positive number");
    }
    if (windowMs > MAX_WINDOW_MS) {
        throw new RangeError("windowMs must not exceed the setTimeout limit (2^31 - 1 ms)");
    }
    /**
     * Usages d'une clé : dates croissantes, les `head` premières déjà sorties de
     * la fenêtre (avancer `head` ne copie rien ; le tableau se compacte quand
     * la moitié est périmée), d'où un contrôle sans allocation.
     */
    interface Usage { times: number[]; head: number }
    const usages = new Map<string, Usage>();
    const liveCount = (usage: Usage): number => usage.times.length - usage.head;
    const expiries = new Map<string, ReturnType<typeof setTimeout>>();

    /** Oublie la clé et sa minuterie. */
    function forget(key: string): void {
        usages.delete(key);
        const timer = expiries.get(key);
        if (timer !== undefined) {
            clearTimeout(timer);
            expiries.delete(key);
        }
    }

    /**
     * Pose la minuterie qui oublie la clé quand son dernier usage sort de la
     * fenêtre, sauf si elle existe déjà. À l'échéance, si la clé a servi
     * depuis, la minuterie se repose pour le temps restant. `unref` : elle ne
     * retient pas l'arrêt du processus.
     */
    function scheduleExpiry(key: string, delay: number, armedAt: number): void {
        if (expiries.has(key)) {
            return;
        }
        const timer = setTimeout(() => {
            try {
                expiries.delete(key);
                const usage = usages.get(key);
                if (!usage || liveCount(usage) === 0) {
                    usages.delete(key);
                    return;
                }
                const firedAt = armedAt + delay;
                const remaining = usage.times[usage.times.length - 1] + windowMs - firedAt;
                if (remaining > 0) {
                    scheduleExpiry(key, Math.min(remaining, MAX_WINDOW_MS), firedAt);
                } else {
                    usages.delete(key);
                }
            } catch (err) {
                console.error("[rateLimit] oubli d'une clé échoué :", err);
            }
        }, Math.max(0, Math.min(delay, MAX_WINDOW_MS)));
        timer.unref?.();
        expiries.set(key, timer);
    }

    /** Dernier balayage complet (millisecondes) : il n'est pas rejoué à chaque appel. */
    let lastSweep = 0;

    /** Retire les clés dont tous les usages sont sortis de la fenêtre. */
    function sweep(now: number): void {
        for (const [key, usage] of usages) {
            if (liveCount(usage) === 0 || usage.times[usage.times.length - 1] <= now - windowMs) {
                forget(key);
            }
        }
    }

    return {
        take(key: string, now: number = Date.now()): RateLimitVerdict {
            // Horloge reculée depuis le dernier balayage : il repart d'ici
            // plutôt que d'attendre que l'horloge rattrape l'ancien instant.
            const sweepDue = now < lastSweep || now - lastSweep >= Math.min(windowMs, SWEEP_MIN_INTERVAL_MS);
            if (usages.size >= SWEEP_THRESHOLD && sweepDue) {
                lastSweep = now;
                sweep(now);
            }
            let usage = usages.get(key);
            if (!usage) {
                usage = { times: [], head: 0 };
                usages.set(key, usage);
            }
            const { times } = usage;
            // Un usage daté « à venir » (horloge reculée depuis) est oublié :
            // sans quoi la fenêtre resterait pleine aussi longtemps que le recul.
            if (times.length > usage.head && times[times.length - 1] > now) {
                usage.times = times.filter((time, index) => index >= usage.head && time <= now);
                usage.head = 0;
            }
            const cutoff = now - windowMs;
            while (usage.head < usage.times.length && usage.times[usage.head] <= cutoff) {
                usage.head += 1;
            }
            if (usage.head > 32 && usage.head * 2 > usage.times.length) {
                usage.times = usage.times.slice(usage.head);
                usage.head = 0;
            }
            const live = liveCount(usage);
            if (live >= limit) {
                scheduleExpiry(key, usage.times[usage.times.length - 1] + windowMs - now, now);
                return { allowed: false, retryAfterMs: usage.times[usage.head] + windowMs - now };
            }
            usage.times.push(now);
            scheduleExpiry(key, windowMs, now);
            return { allowed: true };
        },
        refund(key: string, at: number): void {
            const usage = usages.get(key);
            if (!usage) {
                return;
            }
            // Le plus souvent l'usage le plus récent : on cherche depuis la fin.
            const index = usage.times.lastIndexOf(at);
            if (index >= usage.head) {
                usage.times.splice(index, 1);
            }
            if (liveCount(usage) === 0) {
                forget(key);
            }
        },
        size(): number {
            return usages.size;
        },
    };
}
