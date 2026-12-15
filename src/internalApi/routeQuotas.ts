/**
 * Quotas propres du bot sur **toutes** les routes `/internal/*`.
 *
 * Le site plafonne déjà ce qu'il demande ; ces bornes-ci sont la défense en
 * profondeur exigée « sur toute route exposée » : un bogue du site, un
 * processus de la machine ou un jeton interne fuité ne doit pas pouvoir faire
 * travailler le bot sans fin (requêtes en boucle, messages privés en masse,
 * flux d'activité ouverts par centaines). Chaque borne est **au-dessus** de ce
 * que le site demande en temps normal : elle ne se voit qu'en cas d'abus.
 *
 * Au-delà, la route répond **429** `RATE_LIMITED` (un code seulement) avec un
 * en-tête `Retry-After` en secondes ; le site traite tout refus du bot comme
 * un bot occupé (meilleur effort, coupe-circuit). Les quotas propres de la
 * connexion par code (`authQuotas.ts` : `BOT_RESOLVE_BUSY`,
 * `TOO_MANY_CODE_REQUESTS`) sont plus serrés que ceux-ci et gardent leurs codes.
 *
 * En mémoire seulement (`createRateLimiter`) : un redémarrage les remet à zéro,
 * rien n'est écrit, aucune clé n'est journalisée (une clé est une route, jamais
 * une personne).
 */
import type { NextFunction, Request, Response } from "express";
import { createRateLimiter, type RateLimiter } from "../check/rateLimit.js";
import { createBulkWindowBudget, type BulkWindowBudget } from "./authQuotas.js";

/** Fenêtre de tous les quotas par route (ms). */
export const ROUTE_WINDOW_MS = 60 * 1000;

/**
 * Requêtes par minute et par route, à défaut d'une borne propre
 * ({@link ROUTE_LIMITS}). Le plus gros appelant légitime est la sonde
 * `/internal/health`, appelée avant chaque demande anonyme de code
 * (128 par minute au plus côté site).
 */
export const DEFAULT_ROUTE_REQUESTS_PER_MINUTE = 600;

/**
 * Requêtes par minute, toutes routes confondues — pris **avant** le quota de
 * la route : il borne aussi le nombre de clés suivies (une route inventée en
 * ouvre une pour une minute).
 */
export const INTERNAL_REQUESTS_PER_MINUTE = 3000;

/**
 * Bornes propres, par route (méthode et chemin, identifiants numériques
 * ramenés à `:id`) : les routes qui font écrire le bot à des personnes.
 */
export const ROUTE_LIMITS: Readonly<Record<string, number>> = Object.freeze({
  // Lots de 100 destinataires au plus (`MAX_RECIPIENTS`) : le nombre de
  // messages privés est borné à part ({@link DM_RECIPIENTS_PER_WINDOW}).
  "POST /internal/notify/dm": 120,
  // Alertes au staff (signalements, contestations) : déjà plafonnées par le site.
  "POST /internal/notify/referees": 60,
  "POST /internal/notify/leadership": 60,
  "POST /internal/sancturai/notify": 60,
  // `@everyone` dans #live : quelques annonces par soirée.
  "POST /internal/announce/live": 30,
  // Salons vocaux d'équipe (deux par match, 15 min avant) : un salon Discord
  // créé par appel, et un serveur en tient 500 au plus.
  "POST /internal/voice/channels": 240,
  // Journal du staff : le site regroupe déjà ses lignes (`bot-log-batcher`).
  "POST /internal/log": 300,
});

/**
 * Messages privés des alertes au staff (`/internal/notify/referees` : jusqu'à
 * 25 arbitres par serveur ; `/internal/notify/leadership` : deux), par
 * {@link DM_RECIPIENTS_WINDOW_MS}, budget **à part** de celui des rappels de
 * match : des alertes en boucle n'écrivent pas aux mêmes personnes sans fin,
 * et les rappels ne prennent rien aux alertes.
 */
export const STAFF_ALERT_DMS_PER_WINDOW = 1500;

/**
 * Requêtes par minute vers des routes **inconnues** ({@link OTHER_ROUTES_KEY}),
 * dans un compteur à part qui ne prend rien au quota global : des chemins
 * inventés ne peuvent pas affamer les vraies routes.
 */
export const OTHER_ROUTES_REQUESTS_PER_MINUTE = 120;

/**
 * Destinataires de messages privés (`/internal/notify/dm`) par
 * {@link DM_RECIPIENTS_WINDOW_MS}, tous appels confondus. Le bot les envoie
 * un par un sous la limite de Discord (quelques par seconde) : un envoi
 * légitime n'atteint pas ce rythme, une boucle s'y arrête avant que Discord ne
 * marque le bot comme expéditeur de masse.
 */
export const DM_RECIPIENTS_PER_WINDOW = 3000;
export const DM_RECIPIENTS_WINDOW_MS = 10 * 60 * 1000;

/**
 * Flux d'activité (`/internal/feed/stream`) ouverts en même temps. Le site en
 * tient 40 au plus (`MAX_BOT_FEED_STREAMS`), plus deux essais d'éviction en
 * cours : la marge couvre les reconnexions qui se recouvrent.
 */
export const MAX_FEED_STREAMS = 64;

/**
 * Routes dont la réponse est **mise en cache** par le bot : leur coût est
 * borné par le cache, et elles échappent aux quotas ordinaires (global et par
 * route). `GET /internal/stats` suit la page publique `/bot` du site, plafonnée
 * par IP seulement : un refus 429 au quota ordinaire y ouvrirait le
 * coupe-circuit du site et ferait sauter les rappels de match d'un simple
 * afflux de visiteurs. Elles gardent un plafond propre, très haut
 * ({@link CACHED_ROUTE_REQUESTS_PER_MINUTE}) : une boucle ou un jeton fuité
 * reste borné.
 */
export const CACHED_ROUTES: ReadonlySet<string> = new Set(["GET /internal/stats"]);

/**
 * Requêtes par minute sur une route mise en cache ({@link CACHED_ROUTES}),
 * dans un compteur à part qui ne prend rien au quota global : dix fois le
 * plafond ordinaire, soit 100 par seconde soutenues — au-delà de ce que le
 * site sert lui-même, un afflux réel de visiteurs ne l'atteint pas.
 */
export const CACHED_ROUTE_REQUESTS_PER_MINUTE = DEFAULT_ROUTE_REQUESTS_PER_MINUTE * 10;

/**
 * Routes à paramètre non numérique, ramenées à leur motif : une valeur par
 * appel (`moduleKey`) ne doit pas ouvrir un quota neuf à chaque fois.
 */
const PARAMETERIZED_ROUTES: readonly (readonly [RegExp, string])[] = [
  [/^\/internal\/servers\/:id\/modules\/[^/]+$/, "/internal/servers/:id/modules/:modulekey"],
];

/**
 * Requêtes refusées pour jeton faux (401) par minute, toutes routes
 * confondues ; au-delà, 429 `RATE_LIMITED`. Le vrai rempart est la force du
 * jeton (256 bits) : ce compteur borne le travail qu'un appelant sans jeton
 * fait faire au bot, il ne prend rien aux requêtes authentifiées.
 */
export const FAILED_AUTH_PER_MINUTE = 120;

/** Code de refus, le seul porté par la réponse. */
export const RATE_LIMITED = "RATE_LIMITED";

const ALL_ROUTES = "*";

let globalLimiter: RateLimiter = createRateLimiter(INTERNAL_REQUESTS_PER_MINUTE, ROUTE_WINDOW_MS);
let cachedRouteLimiter: RateLimiter = createRateLimiter(CACHED_ROUTE_REQUESTS_PER_MINUTE, ROUTE_WINDOW_MS);
let routeLimiters = new Map<number, RateLimiter>();
let otherRoutesLimiter: RateLimiter = createRateLimiter(OTHER_ROUTES_REQUESTS_PER_MINUTE, ROUTE_WINDOW_MS);
let failedAuthLimiter: RateLimiter = createRateLimiter(FAILED_AUTH_PER_MINUTE, ROUTE_WINDOW_MS);
let dmRecipientsBudget: BulkWindowBudget = createBulkWindowBudget(DM_RECIPIENTS_PER_WINDOW, DM_RECIPIENTS_WINDOW_MS);
let staffAlertDmBudget: BulkWindowBudget = createBulkWindowBudget(STAFF_ALERT_DMS_PER_WINDOW, DM_RECIPIENTS_WINDOW_MS);
let openFeedStreams = 0;

/**
 * Clé de quota d'une requête : méthode et chemin, chaque segment fait de
 * chiffres (identifiant Discord) ramené à `:id`, la barre finale retirée — un
 * salon vocal par appel ne fait pas un quota par salon. Le chemin est mis en
 * minuscules et `HEAD` compté comme `GET`, comme Express les route : une
 * variante de casse ne doit pas ouvrir un quota neuf sur la même route. Les
 * routes à paramètre non numérique sont ramenées à leur motif
 * ({@link PARAMETERIZED_ROUTES}).
 * @param method Méthode HTTP.
 * @param path Chemin demandé (sans la chaîne de requête).
 * @returns La clé, par exemple `POST /internal/voice/channels/:id/release`.
 */
export function routeQuotaKey(method: string, path: string): string {
  // Chemin démesuré : jamais une route réelle, ni une clé de plus en mémoire.
  if (path.length > MAX_KEY_PATH_LENGTH) { return OTHER_ROUTES_KEY; }
  const cacheKey = `${method} ${path}`;
  const cached = keyCache.get(cacheKey);
  if (cached !== undefined) { return cached; }
  const key = computeRouteQuotaKey(method, path);
  // Routes réelles réservées ({@link registerRouteKeys}) : toute autre clé
  // tombe dans le quota commun des routes inventées. Sans liste enregistrée
  // (tests), les clés distinctes suivies sont bornées : au-delà, les routes
  // inventées partagent un seul quota — mais une route à borne propre ou en
  // cache garde toujours la sienne.
  let resolved: string;
  if (registeredKeys.size > 0) {
    resolved = registeredKeys.has(key) || STATIC_KEYS.has(key) ? key : OTHER_ROUTES_KEY;
  } else {
    resolved = STATIC_KEYS.has(key) || knownKeys.has(key) || knownKeys.size < MAX_TRACKED_ROUTE_KEYS ? key : OTHER_ROUTES_KEY;
    if (resolved !== OTHER_ROUTES_KEY && !STATIC_KEYS.has(resolved)) { knownKeys.add(resolved); }
  }
  if (keyCache.size >= MAX_KEY_CACHE) { keyCache.clear(); }
  keyCache.set(cacheKey, resolved);
  return resolved;
}

/** Plus long chemin examiné : au-delà, quota commun des routes inconnues. */
const MAX_KEY_PATH_LENGTH = 200;
/** Clés de route distinctes suivies au plus (mémoire bornée). */
const MAX_TRACKED_ROUTE_KEYS = 256;
/** Entrées du cache chemin brut → clé (vidé quand il est plein). */
const MAX_KEY_CACHE = 512;
/** Clé commune des routes inventées, une fois la table des clés pleine. */
export const OTHER_ROUTES_KEY = "* /internal/other";

let keyCache = new Map<string, string>();
let knownKeys = new Set<string>();
/** Routes réelles de l'application ({@link registerRouteKeys}), en clés de quota. */
let registeredKeys = new Set<string>();
/** Clés à borne propre ou en cache : jamais versées au quota commun. */
const STATIC_KEYS: ReadonlySet<string> = new Set([...Object.keys(ROUTE_LIMITS), ...CACHED_ROUTES]);

/**
 * Réserve leur quota propre aux routes réelles de l'application
 * (`appRouteKeys`) : dès lors, tout chemin qui n'en est pas une partage le
 * quota commun {@link OTHER_ROUTES_KEY}, et des chemins inventés ne peuvent
 * plus ni ouvrir des clés ni verser une vraie route dans ce quota commun.
 * Appelé par `startInternalApi` une fois les routes montées.
 * @param routes Routes en `MÉTHODE chemin`, paramètres Express (`:channelId`) compris.
 */
export function registerRouteKeys(routes: Iterable<string>): void {
  const keys = new Set<string>();
  for (const route of routes) {
    const space = route.indexOf(" ");
    if (space <= 0) { continue; }
    keys.add(computeRouteQuotaKey(route.slice(0, space), route.slice(space + 1)));
  }
  registeredKeys = keys;
  keyCache = new Map();
}

/** Oublie les routes enregistrées (tests). */
export function clearRegisteredRouteKeys(): void {
  registeredKeys = new Set();
  keyCache = new Map();
}

function computeRouteQuotaKey(method: string, path: string): string {
  const joined = path
    .toLowerCase()
    .split("/")
    // Identifiant numérique, ou paramètre Express (`:channelId`) d'une route déclarée.
    .map((segment) => (/^\d+$/.test(segment) || segment.startsWith(":") ? ":id" : segment))
    .join("/");
  let end = joined.length;
  while (end > 0 && joined[end - 1] === "/") { end -= 1; }
  const normalized = joined.slice(0, end);
  const pattern = PARAMETERIZED_ROUTES.find(([shape]) => shape.test(normalized));
  const verb = method.toUpperCase();
  return `${verb === "HEAD" ? "GET" : verb} ${pattern ? pattern[1] : normalized || "/"}`;
}

/**
 * @param key Clé de quota ({@link routeQuotaKey}).
 * @returns Requêtes permises par minute sur cette route.
 */
export function routeLimitFor(key: string): number {
  return ROUTE_LIMITS[key] ?? DEFAULT_ROUTE_REQUESTS_PER_MINUTE;
}

function limiterFor(limit: number): RateLimiter {
  let limiter = routeLimiters.get(limit);
  if (!limiter) {
    limiter = createRateLimiter(limit, ROUTE_WINDOW_MS);
    routeLimiters.set(limit, limiter);
  }
  return limiter;
}

/** Verdict d'une réservation de requête. */
export type RouteQuotaVerdict = { allowed: true } | { allowed: false; retryAfterMs: number };

/**
 * Réserve une requête : une place du quota global, puis une de la route (la
 * première est rendue si la seconde manque). Synchrone.
 * @param key Clé de quota ({@link routeQuotaKey}).
 * @param now Instant de la demande (tests).
 * @returns Le verdict.
 */
export function takeRouteSlot(key: string, now: number = Date.now()): RouteQuotaVerdict {
  const global = globalLimiter.take(ALL_ROUTES, now);
  if (!global.allowed) { return global; }
  const route = limiterFor(routeLimitFor(key)).take(key, now);
  if (!route.allowed) {
    globalLimiter.refund(ALL_ROUTES, now);
    return route;
  }
  return { allowed: true };
}

/**
 * Requête refusée pour jeton faux : `true` tant que le compteur
 * ({@link FAILED_AUTH_PER_MINUTE}) n'est pas plein (réponse 401), `false`
 * au-delà (réponse 429).
 * @param now Instant de la demande (tests).
 * @returns Le verdict.
 */
export function takeFailedAuthSlot(now: number = Date.now()): RouteQuotaVerdict {
  return failedAuthLimiter.take(ALL_ROUTES, now);
}

/**
 * Alerte au staff : refusée quand le budget de messages privés des alertes
 * ({@link STAFF_ALERT_DMS_PER_WINDOW}) est plein. Le nombre de destinataires
 * n'est connu qu'après l'envoi : il est imputé ensuite ({@link chargeStaffAlertDms}).
 * @param now Instant de la demande (tests).
 * @returns Le verdict.
 */
export function checkStaffAlertDms(now: number = Date.now()): RouteQuotaVerdict {
  const wait = staffAlertDmBudget.retryAfterMs(1, now);
  return wait > 0 ? { allowed: false, retryAfterMs: wait } : { allowed: true };
}

/**
 * Impute au budget des alertes les messages privés réellement envoyés.
 * @param sent Messages envoyés par l'alerte.
 * @param now Instant de l'imputation (tests).
 */
export function chargeStaffAlertDms(sent: number, now: number = Date.now()): void {
  staffAlertDmBudget.charge(sent, now);
}

/** Réservation de destinataires : à rendre si rien n'est parti. */
export type DmRecipientsSlot = { allowed: true; refund: () => void } | { allowed: false; retryAfterMs: number };

/**
 * Réserve **d'un coup** `count` destinataires de messages privés : tous ou aucun.
 * @param count Destinataires de l'appel.
 * @param now Instant de la demande (tests).
 * @returns La réservation (avec de quoi la rendre), ou le délai avant que le
 *   lot tienne dans la fenêtre.
 */
export function takeDmRecipients(count: number, now: number = Date.now()): DmRecipientsSlot {
  const budget = dmRecipientsBudget;
  if (!budget.take(count, now)) {
    return { allowed: false, retryAfterMs: budget.retryAfterMs(count, now) };
  }
  let refunded = false;
  return {
    allowed: true,
    refund: () => {
      if (refunded) { return; }
      refunded = true;
      budget.refund(count, now);
    },
  };
}

/**
 * Réserve une place de flux d'activité.
 * @returns La fonction qui rend la place (appelable plusieurs fois), ou `null`
 *   si {@link MAX_FEED_STREAMS} flux sont déjà ouverts.
 */
export function acquireFeedStream(): (() => void) | null {
  if (openFeedStreams >= MAX_FEED_STREAMS) { return null; }
  openFeedStreams += 1;
  let released = false;
  return () => {
    if (released) { return; }
    released = true;
    openFeedStreams -= 1;
  };
}

/** Flux d'activité ouverts (tests). */
export function openFeedStreamCount(): number {
  return openFeedStreams;
}

/**
 * Répond **429** `RATE_LIMITED`, `Retry-After` en secondes entières (au moins une).
 * @param res Réponse Express.
 * @param retryAfterMs Délai avant la prochaine place.
 */
export function refuseRateLimited(res: Response, retryAfterMs: number): void {
  res.setHeader("Retry-After", String(Math.max(1, Math.ceil(retryAfterMs / 1000))));
  res.status(429).json({ error: RATE_LIMITED });
}

/**
 * Chemin d'une requête **tel qu'Express le route** : `baseUrl` + `path`, tirés
 * du chemin analysé — une cible en forme absolue
 * (`POST http://127.0.0.1:4400/internal/...`), qu'Express route comme la forme
 * ordinaire, ne doit pas ouvrir un quota neuf par écriture de l'hôte.
 * @param req Requête.
 * @returns Le chemin, sans hôte ni chaîne de requête.
 */
export function routedPath(req: Pick<Request, "baseUrl" | "path">): string {
  return `${req.baseUrl ?? ""}${req.path ?? ""}`;
}

/**
 * Middleware Express : quota par route, après la vérification du jeton et
 * **avant** la lecture du corps — une requête refusée n'est jamais analysée.
 * @param req Requête.
 * @param res Réponse.
 * @param next Suite de la chaîne.
 */
export function limitInternalRoutes(req: Request, res: Response, next: NextFunction): void {
  const key = routeQuotaKey(req.method, routedPath(req));
  let verdict: RouteQuotaVerdict;
  if (CACHED_ROUTES.has(key)) {
    verdict = cachedRouteLimiter.take(key, Date.now());
  } else if (key === OTHER_ROUTES_KEY) {
    // Routes inconnues : leur compteur à part, aucune place du quota global.
    verdict = otherRoutesLimiter.take(key, Date.now());
  } else {
    verdict = takeRouteSlot(key);
  }
  if (!verdict.allowed) {
    refuseRateLimited(res, verdict.retryAfterMs);
    return;
  }
  next();
}

/** Remet tous les quotas par route à zéro (tests). */
export function resetRouteQuotas(): void {
  globalLimiter = createRateLimiter(INTERNAL_REQUESTS_PER_MINUTE, ROUTE_WINDOW_MS);
  cachedRouteLimiter = createRateLimiter(CACHED_ROUTE_REQUESTS_PER_MINUTE, ROUTE_WINDOW_MS);
  routeLimiters = new Map();
  keyCache = new Map();
  knownKeys = new Set();
  otherRoutesLimiter = createRateLimiter(OTHER_ROUTES_REQUESTS_PER_MINUTE, ROUTE_WINDOW_MS);
  failedAuthLimiter = createRateLimiter(FAILED_AUTH_PER_MINUTE, ROUTE_WINDOW_MS);
  dmRecipientsBudget = createBulkWindowBudget(DM_RECIPIENTS_PER_WINDOW, DM_RECIPIENTS_WINDOW_MS);
  staffAlertDmBudget = createBulkWindowBudget(STAFF_ALERT_DMS_PER_WINDOW, DM_RECIPIENTS_WINDOW_MS);
  openFeedStreams = 0;
}
