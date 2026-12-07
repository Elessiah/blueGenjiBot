/**
 * Cache en mémoire d'une réponse calculée, partagé par tous les appels : les
 * routes de `CACHED_ROUTES` (`routeQuotas.ts`) y bornent leur coût (au plus un calcul par
 * durée de vie, un seul calcul en vol), à la place d'un quota de requêtes.
 *
 * Un échec n'est jamais mis en cache : l'appel suivant recalcule.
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
 * @returns Un cache vide.
 */
export function createResponseCache<T>(ttlMs: number): ResponseCache<T> {
  let value: { at: number; data: T } | null = null;
  let inFlight: Promise<T> | null = null;
  let generation = 0;
  return {
    get(load, now = Date.now()) {
      // Une date « à venir » (horloge reculée) périme la valeur.
      if (value && now >= value.at && now - value.at < ttlMs) { return Promise.resolve(value.data); }
      if (inFlight) { return inFlight; }
      const started = generation;
      const pending = load().then(
        (data) => {
          if (started === generation) { value = { at: now, data }; }
          return data;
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
      inFlight = null;
    },
  };
}
