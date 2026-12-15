/**
 * Cache en mémoire d'une réponse calculée, partagé par tous les appels : les
 * routes de `CACHED_ROUTES` (`routeQuotas.ts`) y bornent leur coût (au plus un calcul par
 * durée de vie, un seul calcul en vol), à la place d'un quota de requêtes.
 *
 * Un échec n'est mis en cache que si `failureTtlMs` le demande (brièvement) :
 * une base en difficulté n'est pas réinterrogée au rythme des visiteurs.
 *
 * @module internalApi/responseCache
 */

/** Cache d'une valeur. */
export interface ResponseCache<T> {
  /**
   * @param load Calcul de la valeur, appelé si le cache est vide ou périmé.
   * @param now Instant de la demande (tests).
   * @returns La valeur en cache, ou celle du calcul (partagé s'il est déjà en vol).
   */
  get(load: () => Promise<T>, now?: number): Promise<T>;
  /** Vide le cache (tests). */
  clear(): void;
}

/**
 * @param ttlMs Durée de vie d'une valeur (ms).
 * @param failureTtlMs Durée pendant laquelle un échec est rendu tel quel (ms, 0 : jamais).
 * @param clock Horloge qui mesure la durée d'un calcul (tests).
 * @returns Un cache vide.
 */
export function createResponseCache<T>(ttlMs: number, failureTtlMs = 0, clock: () => number = Date.now): ResponseCache<T> {
  let value: { at: number; data: T } | null = null;
  let failure: { at: number; error: unknown } | null = null;
  let inFlight: Promise<T> | null = null;
  let generation = 0;
  return {
    get(load, now = Date.now()) {
      // Une date « à venir » (horloge reculée) périme la valeur.
      if (value && now >= value.at && now - value.at < ttlMs) { return Promise.resolve(value.data); }
      if (failure && now >= failure.at && now - failure.at < failureTtlMs) { return Promise.reject(failure.error); }
      if (inFlight) { return inFlight; }
      const started = generation;
      // Daté à l'issue du calcul, pas à la demande : un calcul lent (base
      // verrouillée) ne doit pas rendre un résultat déjà périmé à sa mise en cache.
      const startedAt = clock();
      const settledAt = () => now + Math.max(0, clock() - startedAt);
      const pending = load().then(
        (data) => {
          if (started === generation) { value = { at: settledAt(), data }; }
          return data;
        },
        (error: unknown) => {
          if (started === generation && failureTtlMs > 0) { failure = { at: settledAt(), error }; }
          throw error;
        },
      ).finally(() => {
        if (inFlight === pending) { inFlight = null; }
      });
      inFlight = pending;
      return pending;
    },
    clear() {
      generation += 1;
      value = null;
      failure = null;
      inFlight = null;
    },
  };
}
