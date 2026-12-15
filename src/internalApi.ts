/**
 * Serveur Express interne, consomme exclusivement par l'app web sœur `appbluegenji`.
 *
 * Monte sur `/internal` et proteg par un header `x-internal-token` (voir
 * `authorize`) plutot que par un cookie ou une session : c'est un service a
 * service, pas un endpoint navigateur. Chaque route repond en JSON et
 * n'expose que ce que l'app a besoin d'afficher (dashboard, stats, flux
 * d'evenements) ou de declencher (envoi de DM, alerte arbitre) — jamais
 * d'acces direct a la base, toujours via `Bdd` et ses requetes parametrees.
 */

import os from "node:os";
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import express, { type Request, type Response, type NextFunction } from "express";
import type { Client } from "discord.js";
import { getBddInstance } from "./bdd/Bdd.js";
import { sendAlert, sendLog, sendLogConfirmed, type LogKind } from "./safe/sendLog.js";
import { describeError, discordJsonCode, safeErrorDetail } from "./safe/errorGuards.js";
import { recordEvent, getBacklog, subscribe } from "./feed/feedBus.js";
import { getSnapshotsBetween } from "./snapshots/dailySnapshot.js";
import { listModules, isValidModule, setModuleEnabled, MODULE_KEYS, type ModuleKey } from "./modules/moduleGuard.js";
import {
  absDelta,
  deterministicColor,
  isLoopbackHost,
  matchesToken,
  relayStatus,
  sparklineFromBuckets,
  SPARKLINE_POINTS,
  createLineThrottle,
  withSuppressed,
  resetProcessLogThrottle,
  logProcessError,
  internalErrorHandler,
  asyncRoute,
  wrapUnwrappedRoutes,
  appRouteKeys,
  type RelayStatus,
} from "./internalApi/helpers.js";
import { parseSiteVisitStats, saveSiteVisitStats } from "./siteVisits/siteVisits.js";
import { parseDirectMessageRequest, parseRefereeAlert, refereeDmMessage as dmCopy } from "./notifications/notifications.js";
import { isLegacyLoginCode, isLoginCode, loginCodeMessage, parseCodePurpose, parseDmLocale } from "./notifications/dmLanguage.js";
import { deliverDirectMessages, alertLeadership, alertReferees, HomeGuildUnavailableError } from "./notifications/deliver.js";
import { HandleResolutionBusyError, HandleResolutionTimeoutError, resolveDiscordHandle } from "./notifications/resolveHandle.js";
import { MESSAGE_RETENTION_DAYS } from "./privacy/retentionPeriods.js";
import { formatNotify, parseNotify, sendOwnerDm } from "./internalApi/sancturai.js";
import { registerVoiceRoutes } from "./voice/voiceRoutes.js";
import { GATEWAY_SEARCH_BUDGET, MAX_HANDLE_LENGTH, takeResolveSlot, takeSendCodeSlot } from "./internalApi/authQuotas.js";
import { createResponseCache, type ResponseCache } from "./internalApi/responseCache.js";
import {
  acquireFeedStream,
  chargeStaffAlertDms,
  checkStaffAlertDms,
  limitInternalRoutes,
  refuseRateLimited,
  registerRouteKeys,
  takeDmRecipients,
  takeFailedAuthSlot,
} from "./internalApi/routeQuotas.js";
import {
  announceLive,
  isLiveIssueFinal,
  neutralizeMassMentions,
  liveFailureReport,
  liveFailureVerdict,
  forgetLiveIssue,
  LiveChannelUnavailableError,
  parseLiveAnnouncement,
  shouldLogLiveIssue,
} from "./notifications/liveAnnouncement.js";

/**
 * Fenetre des compteurs tires de `OGMsg` / `DPMsg` (`/internal/stats`,
 * `/internal/kpis`, `/internal/servers`).
 *
 * Ces tables sont purgees a `MESSAGE_RETENTION_DAYS` : un compteur annonce sur
 * 30 jours n'en voyait que sept, et la comparaison des KPI a la periode
 * 30-60 jours portait sur une plage toujours vide. La fenetre est donc celle de
 * la conservation, et elle est renvoyee dans les reponses (`windowDays`) pour
 * que le site affiche ce qui a ete compte plutot qu'une duree recopiee.
 */
const MESSAGE_WINDOW_DAYS = MESSAGE_RETENTION_DAYS;
const MESSAGE_WINDOW_SQL = `date >= datetime('now', '-${MESSAGE_WINDOW_DAYS} day')`;

/**
 * Relais par jour de `/internal/activity`, paramètre `-N day`. `date >= date('now', ?, '+1 day')`
 * garde la fenêtre de `date(date) > date('now', ?)` (jours entiers après J-N) sans
 * fonction sur la colonne : l'index `idx_dpmsg_date` sert, la table n'est plus parcourue.
 */
export const RELAY_ACTIVITY_SQL =
  "SELECT date(date) AS day, COUNT(*) AS count FROM DPMsg WHERE date >= date('now', ?, '+1 day') GROUP BY day ORDER BY day ASC";

/** Longueur minimale d'un `INTERNAL_API_TOKEN` hexadécimal (256 bits, `openssl rand -hex 32`). */
export const INTERNAL_API_TOKEN_MIN_LENGTH = 64;

/**
 * Longueur minimale d'un `INTERNAL_API_TOKEN` qui n'est pas que de
 * l'hexadécimal (256 bits en base64 / base64url, `openssl rand -base64 32`) :
 * un secret de 256 bits ainsi écrit ne doit pas être refusé pour sa forme.
 */
export const INTERNAL_API_TOKEN_MIN_LENGTH_BASE64 = 43;

/** Force exigée d'`INTERNAL_API_TOKEN`, en bits ({@link internalApiTokenBits}). */
export const INTERNAL_API_TOKEN_MIN_BITS = 256;

/**
 * Caractères distincts en deçà desquels la force d'un jeton est bornée par
 * leur nombre (`log2(distincts)` bits par caractère) : 64 chiffres
 * hexadécimaux tirés au hasard en comptent 16 (moins de 10 : une chance sur
 * mille milliards), `aaaa…` ou `deadbeef…` un à six.
 */
const TOKEN_MIN_DISTINCT_CHARS = 10;

/**
 * Longueur de reprise (bord) à partir de laquelle un jeton est tenu pour un
 * motif répété : un jeton aléatoire hexadécimal n'en a une de 8 qu'une fois
 * sur quatre milliards.
 */
const TOKEN_MIN_REPEATED_CHARS = 8;

/** Bits comptés par caractère d'un jeton fait de lettres seules (texte, phrase de passe). */
const TOKEN_TEXT_BITS_PER_CHAR = 2;

/**
 * Plus petite période d'une chaîne (`s[i] === s[i + p]` partout) : sa
 * longueur si elle ne se répète pas.
 */
function smallestPeriod(text: string): number {
  // Fonction d'échec de Knuth-Morris-Pratt : la période est n - bord.
  const failure = new Array<number>(text.length).fill(0);
  for (let i = 1, k = 0; i < text.length; i++) {
    while (k > 0 && text[i] !== text[k]) { k = failure[k - 1]; }
    if (text[i] === text[k]) { k += 1; }
    failure[i] = k;
  }
  return text.length - failure[text.length - 1];
}

/**
 * Force **au mieux** d'un jeton, d'après le plus petit alphabet qui l'écrit —
 * une borne haute : un jeton qui ne l'atteint pas ne peut pas être un secret
 * de 256 bits. Les formes visiblement faibles sont comptées pour ce qu'elles
 * valent.
 *
 * - Le remplissage `=` final ne compte pas ; des séparateurs seuls, rien.
 * - Un motif répété (`abab…`, `Ab1!Ab1!…`) ne vaut que son motif.
 * - Séparateurs (`-`, `_`, `.`, `:`) retirés, que de l'hexadécimal : 4 bits
 *   par chiffre (`openssl rand -hex 32` ; des groupes tirets n'ajoutent rien).
 * - Séparateurs retirés, que des lettres (une phrase, `Mon_Secret_…`,
 *   `MonSecret…`) : {@link TOKEN_TEXT_BITS_PER_CHAR} bits par lettre.
 * - Séparateurs retirés, lettres d'une seule casse et chiffres (base32,
 *   base36) : 5 bits par caractère.
 * - Sinon base64 / base64url (`openssl rand -base64 32`) : 6 bits par caractère,
 *   séparateurs compris (ils en font partie).
 * - Tout autre alphabet : 4 bits par caractère (64 caractères exigés).
 * - Moins de {@link TOKEN_MIN_DISTINCT_CHARS} caractères distincts : au plus
 *   `log2(distincts)` bits par caractère.
 * @param value Jeton lu, sans espaces autour.
 * @returns Le nombre de bits que la forme du jeton permet au plus.
 */
export function internalApiTokenBits(value: string): number {
  let end = value.length;
  while (end > 0 && value[end - 1] === "=") { end -= 1; }
  const core = value.slice(0, end);
  const compact = core.replace(/[-_.:]/g, "");
  if (compact === "") { return 0; }
  // Répétition : un début repris à la fin sur au moins
  // {@link TOKEN_MIN_REPEATED_CHARS} caractères. Plus court, ce n'en est pas
  // une — un premier caractère égal au dernier, qu'un jeton aléatoire sur
  // seize a, fait déjà une « période » de n - 1.
  const period = smallestPeriod(compact);
  if (compact.length - period >= TOKEN_MIN_REPEATED_CHARS) { return internalApiTokenBits(compact.slice(0, period)); }
  const bits = alphabetBits(core, compact);
  const distinct = new Set(compact).size;
  if (distinct >= TOKEN_MIN_DISTINCT_CHARS) { return bits; }
  return Math.min(bits, Math.floor(compact.length * Math.log2(distinct)));
}

/** Bits d'un jeton d'après son alphabet ({@link internalApiTokenBits}). */
function alphabetBits(core: string, compact: string): number {
  if (/^[0-9a-f]+$/i.test(compact)) { return compact.length * 4; }
  if (/^[A-Za-z]+$/.test(compact)) { return compact.length * TOKEN_TEXT_BITS_PER_CHAR; }
  if (/^[0-9a-z]+$/.test(compact) || /^[0-9A-Z]+$/.test(compact)) { return compact.length * 5; }
  if (/^[A-Za-z0-9+/_-]+$/.test(core)) { return core.length * 6; }
  return core.length * 4;
}

/**
 * État d'`INTERNAL_API_TOKEN` : absent, défini mais vide (espaces seulement),
 * trop faible (`short` : moins de {@link INTERNAL_API_TOKEN_MIN_BITS} bits selon {@link internalApiTokenBits} ;
 * `shared` : égal à `SITE_INTERNAL_TOKEN`, le jeton de l'autre
 * sens), ou sa valeur.
 */
export type InternalApiTokenState =
  | { state: "absent" }
  | { state: "blank" }
  | { state: "weak"; reason: "short"; length: number; bits: number }
  | { state: "weak"; reason: "shared"; length: number }
  | { state: "set"; value: string };

/**
 * Lit `INTERNAL_API_TOKEN` **une seule façon** pour toutes les routes, sans
 * espaces autour, comme le site lit sa copie (`BOT_INTERNAL_TOKEN`) : un
 * retour à la ligne collé dans le `.env` ne doit pas tout refuser. Une valeur
 * faite d'espaces seulement n'est **pas** une absence : c'est une
 * configuration ratée, refusée partout (503) — prise pour une absence, elle
 * ouvrait l'API sans jeton sur la boucle locale. Un jeton trop court se
 * devine par essais en masse (le bot ne verrouille rien après des essais
 * ratés), un jeton égal à `SITE_INTERNAL_TOKEN` ferait d'une fuite d'un sens
 * une fuite des deux : refusés partout aussi (503).
 * @param env Environnement lu (tests).
 * @returns L'état de la variable.
 */
export function internalApiToken(env: NodeJS.ProcessEnv = process.env): InternalApiTokenState {
  const raw = env.INTERNAL_API_TOKEN;
  const site = env.SITE_INTERNAL_TOKEN;
  // Évalué une fois par couple de valeurs lues : le coût (expressions
  // régulières sur 64 caractères) ne se paie pas à chaque requête, et un
  // changement d'environnement se voit tout de suite.
  if (tokenMemo && tokenMemo.raw === raw && tokenMemo.site === site) { return tokenMemo.state; }
  const state = evaluateInternalApiToken(raw, site);
  tokenMemo = { raw, site, state };
  return state;
}

let tokenMemo: { raw: string | undefined; site: string | undefined; state: InternalApiTokenState } | null = null;

function evaluateInternalApiToken(raw: string | undefined, siteRaw: string | undefined): InternalApiTokenState {
  if (raw === undefined || raw === "") { return { state: "absent" }; }
  const value = raw.trim();
  if (value === "") { return { state: "blank" }; }
  const bits = internalApiTokenBits(value);
  if (bits < INTERNAL_API_TOKEN_MIN_BITS) { return { state: "weak", reason: "short", length: value.length, bits }; }
  if (value === siteRaw?.trim()) { return { state: "weak", reason: "shared", length: value.length }; }
  return { state: "set", value };
}

/**
 * `true` quand l'absence d'`INTERNAL_API_TOKEN` est **explicitement** permise :
 * `INTERNAL_API_ALLOW_NO_TOKEN=1` **et** `NODE_ENV=development`, sur la boucle
 * locale seulement. Le développement se déclare : la production du bot ne
 * définit pas `NODE_ENV` (`node dist/main.js`), un test « hors production »
 * n'y garderait donc rien. Sans ce choix, une absence refuse tout (503) : l'oubli
 * d'une variable ne doit jamais ouvrir l'API — même en boucle locale, où un
 * autre processus de la machine ou une requête forgée par le site
 * (SSRF) suffirait à faire écrire le bot à n'importe qui.
 * @param host Interface d'écoute (`INTERNAL_API_HOST`).
 * @param env Environnement lu (tests).
 */
export function internalApiNoTokenAllowed(host: string | undefined, env: NodeJS.ProcessEnv = process.env): boolean {
  return env.INTERNAL_API_ALLOW_NO_TOKEN?.trim() === "1"
    && env.NODE_ENV?.trim() === "development"
    && isLoopbackHost(host);
}

/**
 * Verifie le header `x-internal-token` avant de laisser passer une requete `/internal/*`.
 *
 * **Échoue fermé** : jeton absent, vide ou trop faible ({@link internalApiToken}),
 * toutes les routes répondent 503 `INTERNAL_API_TOKEN_NOT_CONFIGURED`. Seule
 * exception, le développement local qui l'a demandé
 * ({@link internalApiNoTokenAllowed}) : jeton absent, la boucle locale passe.
 *
 * @param req Requete Express entrante.
 * @param res Reponse Express.
 * @param next Passe la main a la route si le jeton correspond.
 */
function authorize(req: Request, res: Response, next: NextFunction): void {
  const token = internalApiToken();
  if (token.state === "absent" && internalApiNoTokenAllowed(process.env.INTERNAL_API_HOST)) {
    next();
    return;
  }
  if (token.state !== "set") {
    res.status(503).json({ error: "INTERNAL_API_TOKEN_NOT_CONFIGURED" });
    return;
  }

  if (!matchesToken(req.header("x-internal-token"), token.value)) {
    refuseUnauthorized(res);
    return;
  }

  next();
}

/**
 * Refus d'un jeton faux : 401 `UNAUTHORIZED`, ou 429 `RATE_LIMITED` une fois
 * le compteur des refus plein (`FAILED_AUTH_PER_MINUTE`, toutes routes
 * confondues) — rien n'est journalisé, ni le jeton reçu.
 * @param res Réponse Express.
 */
function refuseUnauthorized(res: Response): void {
  const verdict = takeFailedAuthSlot();
  if (!verdict.allowed) {
    refuseRateLimited(res, verdict.retryAfterMs);
    return;
  }
  res.status(401).json({ error: "UNAUTHORIZED" });
}

const STARTUP_TS = Date.now();

/** Réponse de `GET /internal/stats`. */
interface BotStatsPayload {
  affiliatedServers: number;
  affiliatedChannels: number;
  messagesLast7Days: number;
  relayedMessagesLast7Days: number;
  uniqueUsersLast7Days: number;
  windowDays: number;
}

/**
 * Durée de vie des chiffres de `GET /internal/stats` (ms) : au plus un calcul
 * (cinq lectures SQLite) par période, quel que soit le nombre de visiteurs.
 */
export const STATS_CACHE_MS = 30 * 1000;

/** Durée pendant laquelle un échec de calcul est rendu tel quel (ms) : une base verrouillée n'est pas réinterrogée à chaque visite. */
export const STATS_FAILURE_CACHE_MS = 5 * 1000;

const statsCache: ResponseCache<BotStatsPayload> = createResponseCache(STATS_CACHE_MS, STATS_FAILURE_CACHE_MS);

/** Vide le cache de `GET /internal/stats` (tests). */
export function clearStatsCache(): void {
  statsCache.clear();
}

/**
 * Lit `package.json` pour donner a `/internal/status` une version et un hash de build.
 *
 * Le hash n'est pas un vrai hash de commit git (indisponible en prod, ou seul
 * `dist/` est deploye) : c'est un hash du contenu + de la date de
 * modification du fichier, suffisant pour distinguer deux deploiements sans
 * dependre d'un outillage git absent en production.
 *
 * @returns Version, hash de build derive et date de derniere modification ; valeurs de repli si le fichier est illisible.
 */
function readPackageInfo(): { version: string; buildHash: string; buildDate: string } {
  try {
    const pkgPath = path.resolve(process.cwd(), "package.json");
    const pkgRaw = fs.readFileSync(pkgPath, "utf8");
    const pkg = JSON.parse(pkgRaw) as { version?: string };
    const stat = fs.statSync(pkgPath);
    const version = pkg.version ?? "0.0.0";
    const buildHash = createHash("sha256").update(pkgRaw + stat.mtimeMs.toString()).digest("hex").slice(0, 7);
    return { version, buildHash, buildDate: new Date(stat.mtimeMs).toISOString() };
  } catch {
    return { version: "0.0.0", buildHash: "unknown", buildDate: new Date(0).toISOString() };
  }
}

const PKG_INFO = readPackageInfo();

/**
 * Estime la charge CPU du process sur une fenetre courte, pour `/internal/status`.
 *
 * `process.cpuUsage()` ne donne qu'un cumul depuis le demarrage ; il faut deux
 * releves espaces pour en tirer un pourcentage instantane. 100 ms suffit a
 * lisser le bruit sans ralentir la route de facon perceptible.
 *
 * @returns Pourcentage de CPU utilise (0-100), rapporte au nombre de coeurs disponibles.
 */
async function getCpuPercent(): Promise<number> {
  const start = process.cpuUsage();
  const startTime = Date.now();
  await new Promise((r) => setTimeout(r, 100));
  const diff = process.cpuUsage(start);
  const elapsedMs = Date.now() - startTime;
  const totalCpuMs = (diff.user + diff.system) / 1000;
  const cpuCount = os.cpus().length || 1;
  return Math.min(100, Math.round((totalCpuMs / (elapsedMs * cpuCount)) * 100));
}

/**
 * Refuse en `404 GUILD_NOT_JOINED` un serveur que le bot n'a pas rejoint, pour
 * les routes de modules (lecture et écriture) : un réglage y serait effacé au
 * prochain rattrapage des serveurs quittés, et un « tout actif » serait
 * trompeur. Une seule règle pour les deux routes.
 * @param client Client Discord.
 * @param res Réponse, envoyée en cas de refus.
 * @param guildId Serveur visé.
 * @returns `true` si la réponse est partie (la route s'arrête).
 */
function refuseUnjoinedGuild(client: Client, res: Response, guildId: string): boolean {
  if (client.guilds.cache.has(guildId)) { return false; }
  res.status(404).json({ error: "GUILD_NOT_JOINED" });
  return true;
}

/**
 * Lit un entier dans la chaîne de requête, avec repli.
 *
 * `Number("abc")` vaut `NaN`, que `Math.min`/`Math.max` propagent : la
 * pagination de `/internal/servers` rendait alors une liste vide et
 * `limit: null`. Une valeur illisible prend le défaut, une fraction est
 * tronquée (une tranche de 2,5 serveurs n'existe pas).
 * @param value Valeur brute de `req.query`.
 * @param fallback Valeur retenue si `value` est absente ou non numérique.
 * @returns Un entier fini.
 */
function queryInteger(value: unknown, fallback: number): number {
  // `Number("")` vaut 0 : un paramètre présent mais vide vaut absent.
  if (typeof value === "string" && value.trim() === "") { return fallback; }
  const parsed = Number(value ?? fallback);
  return Number.isFinite(parsed) ? Math.trunc(parsed) : fallback;
}

/** Délai entre deux envois au salon de logs d'une même ligne d'erreur hors route. */
const INTERNAL_ERROR_REPORT_COOLDOWN_MS = 10 * 60 * 1000;
/** Étranglement des envois au salon de logs : routes (`catch`) et erreurs hors route. */
const internalErrorReports = createLineThrottle(INTERNAL_ERROR_REPORT_COOLDOWN_MS);

/**
 * `?scope=discord` de `/internal/health`, lu sans dépendre de la casse, des
 * espaces ni d'un paramètre répété (qui donne un tableau) : un appel mal formé
 * ne retombe pas en silence sur la sonde complète, qui lit la base.
 * @param scope Valeur brute de `req.query.scope`.
 * @returns `true` pour la sonde du seul client Discord.
 */
export function isDiscordScope(scope: unknown): boolean {
  const first = Array.isArray(scope) ? scope[0] : scope;
  return typeof first === "string" && first.trim().toLowerCase() === "discord";
}

/**
 * Ligne de démarrage sur `INTERNAL_API_TOKEN` (jamais sa valeur), pour pm2.
 * @param state État du jeton ({@link internalApiToken}).
 * @param host Interface d'écoute (`INTERNAL_API_HOST`).
 * @param env Environnement lu (tests).
 * @returns La ligne à journaliser, ou `null` si le jeton est utilisable.
 */
export function internalApiTokenWarning(
  state: InternalApiTokenState,
  host: string | undefined = undefined,
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  switch (state.state) {
    case "set":
      return null;
    case "blank":
      return "INTERNAL_API_TOKEN : défini mais vide (espaces seulement), toutes les routes internes sont refusées (503).";
    case "weak":
      return state.reason === "short"
        ? `INTERNAL_API_TOKEN : ${state.length} caractères, ${state.bits} bits au plus selon sa forme, moins de ${INTERNAL_API_TOKEN_MIN_BITS} (${INTERNAL_API_TOKEN_MIN_LENGTH} au moins en hexadécimal, openssl rand -hex 32 ; ${INTERNAL_API_TOKEN_MIN_LENGTH_BASE64} en base64 aléatoire) : toutes les routes internes sont refusées (503).`
        : "INTERNAL_API_TOKEN : égal à SITE_INTERNAL_TOKEN, chaque sens doit avoir son jeton : toutes les routes internes sont refusées (503).";
    case "absent":
      if (internalApiNoTokenAllowed(host, env)) {
        return "INTERNAL_API_TOKEN absent : API interne ouverte sans jeton sur la boucle locale (INTERNAL_API_ALLOW_NO_TOKEN=1, NODE_ENV=development).";
      }
      return env.INTERNAL_API_ALLOW_NO_TOKEN?.trim() === "1"
        ? "INTERNAL_API_TOKEN absent : toutes les routes internes sont refusées (503) ; INTERNAL_API_ALLOW_NO_TOKEN=1 est ignoré sans NODE_ENV=development et une écoute en boucle locale."
        : "INTERNAL_API_TOKEN absent : toutes les routes internes sont refusées (503).";
  }
}

/**
 * `true` quand l'état du jeton refuse toutes les routes internes : le
 * démarrage en fait une alerte au salon de logs (pm2 seul ne se lit pas à temps).
 * @param state État d'`INTERNAL_API_TOKEN` ({@link internalApiToken}).
 * @param host Interface d'écoute (`INTERNAL_API_HOST`).
 * @param env Environnement lu (tests).
 */
export function internalApiTokenCutsSite(
  state: InternalApiTokenState["state"],
  host: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (state === "set") { return false; }
  return !(state === "absent" && internalApiNoTokenAllowed(host, env));
}

/** Ligne pm2 d'un code à 6 chiffres reçu, au plus une par heure. */
const legacyLoginCodeWarnings = createLineThrottle(60 * 60 * 1000);

function warnLegacyLoginCode(): void {
  const line = "/internal/auth/send-code : code à 6 chiffres reçu (ancienne forme, site à mettre à jour)";
  const verdict = legacyLoginCodeWarnings.check(line);
  if (verdict.emit) { console.warn(withSuppressed(line, verdict.suppressed)); }
}

/** Oublie la dernière ligne « code à 6 chiffres » (tests). */
export function resetLegacyLoginCodeWarning(): void {
  legacyLoginCodeWarnings.reset();
}

/**
 * Clé d'étranglement d'une ligne d'erreur : la ligne sans le statut HTTP final
 * (`, statut 503` ou `, statut 503)`) — une panne de Discord qui rend 429, 500 puis 503
 * reste une seule panne, annoncée une fois.
 * @param line Ligne d'erreur.
 * @returns La clé.
 */
export function internalErrorThrottleKey(line: string): string {
  return line.replace(/, statut \d{3}(\)?)$/, "$1");
}

/**
 * Dit si une ligne d'erreur part au salon de logs : une fois par ligne (statut HTTP mis
 * à part, {@link internalErrorThrottleKey}) et par {@link INTERNAL_ERROR_REPORT_COOLDOWN_MS},
 * pour qu'une panne répétée (chaque appel du site) n'inonde pas le salon — qu'elle vienne
 * d'une erreur hors route ou du `catch` d'une route. Une ligne refusée part quand même
 * au journal du processus (pm2), lui-même étranglé à une ligne identique par minute.
 * @param line Ligne d'erreur (code et type seuls).
 * @param now Horloge injectable, pour les tests.
 * @returns `true` si la ligne doit partir.
 */
export function shouldReportInternalError(line: string, now: number = Date.now()): boolean {
  return internalErrorReports.check(internalErrorThrottleKey(line), now).emit;
}

/** Vide la mémoire des étranglements, salon de logs et journal du processus (tests). */
export function resetInternalErrorReports(): void {
  internalErrorReports.reset();
  resetProcessLogThrottle();
}

/**
 * Signale l'échec d'une route (`catch` d'une route) : toujours au journal du processus
 * (pm2, une ligne identique par minute), et au salon de logs au plus une fois par
 * panne et par {@link INTERNAL_ERROR_REPORT_COOLDOWN_MS} — une base ou Discord en panne,
 * interrogés toutes les quelques secondes par le site, n'inondent pas le salon (ni ne
 * consomment la limite de Discord). L'étiquette `context` du site est dans la ligne
 * mais pas dans la clé d'étranglement (ni le statut HTTP, {@link internalErrorThrottleKey},
 * même clé pour pm2 et le salon) : changer d'étiquette à chaque appel ne fait pas
 * repartir l'alerte, et le compte des lignes tues se dit « du même type ». La réponse 500
 * part, elle, à chaque appel.
 * @param client Client Discord.
 * @param label Étiquette de la route (`notify/dm error`).
 * @param detail Détail de l'erreur (`safeErrorDetail` : type, code, statut).
 * @param options `context` du site (bornée par son analyse) ; `alert` pour une alerte qui notifie (`sendAlert`).
 */
async function reportRouteFailure(
  client: Client,
  label: string,
  detail: string,
  options: { context?: string; alert?: boolean } = {},
): Promise<void> {
  const { context, alert = false } = options;
  const line = context === undefined ? `${label}: ${detail}` : `${label} (${context}): ${detail}`;
  // Même clé pour pm2 et pour le salon (étiquette du site et statut HTTP mis à part) : une
  // panne qui rend 500 puis 502 reste une ligne par minute, et le compte des lignes tues
  // ne leur prête ni l'étiquette ni le statut de celle qui part.
  const key = internalErrorThrottleKey(`${label}: ${detail}`);
  logProcessError(`[internalApi] ${line}`, { key: `[internalApi] ${key}`, suppressedNote: "du même type" });
  if (!shouldReportInternalError(key)) { return; }
  await (alert ? sendAlert(client, line) : sendLog(client, line));
}

/**
 * Envoie au salon de logs la ligne d'une erreur levée hors d'une route (500) ; au mieux.
 * @param client Client Discord.
 * @param line Ligne d'erreur, sans message ni pile (`internalErrorLogLine`).
 */
function reportInternalError(client: Client, line: string): void {
  if (!shouldReportInternalError(line)) { return; }
  void sendLog(client, line).catch(() => undefined);
}

/**
 * Routes que le dernier `startInternalApi` a dû envelopper d'office (`wrapUnwrappedRoutes`),
 * relues par les tests des routes : la liste doit rester vide, l'enveloppe n'étant qu'un filet.
 */
export let startupUnwrappedRoutes: readonly string[] = [];

/**
 * Construit, monte et demarre le serveur Express de l'API interne.
 *
 * Le port reste en ecoute sur `INTERNAL_API_HOST` (127.0.0.1 par defaut) et
 * non sur toutes les interfaces : l'API interne n'a jamais vocation a etre
 * jointe depuis l'exterieur, seulement par l'app web sœur sur la meme
 * machine. Un `EADDRINUSE` est traite comme fatal (voir le listener
 * `server.on("error", ...)` plus bas) car il signale un process precedent
 * encore vivant sur le meme port — pm2 doit relancer proprement plutot que
 * de laisser tourner un bot dont l'API interne est inaccessible.
 *
 * @param client Client Discord deja instancie, utilise par les routes pour lire l'etat du bot et envoyer des messages.
 * @returns Le serveur HTTP Express demarre.
 */
export function startInternalApi(client: Client) {
  const app = express();
  // Pas d'en-tête `X-Powered-By` : la version du framework n'a pas à être annoncée.
  app.disable("x-powered-by");
  // Garde avant la lecture du corps, et corps lu sous `/internal` seulement : un corps
  // envoyé sans jeton, ou hors de l'API, n'est jamais analysé. Toute route qui lit
  // `req.body` doit donc vivre sous `/internal` (ailleurs, `req.body` reste vide).
  // Quota par route entre les deux (`internalApi/routeQuotas.ts`) : une requête
  // refusée (429 `RATE_LIMITED`) n'est pas analysée non plus.
  app.use("/internal", authorize, limitInternalRoutes, express.json());

  app.get("/internal/feed/stream", asyncRoute(async (req: Request, res: Response) => {
    // Flux ouverts en même temps, bornés : chacun tient une socket et un abonné.
    const releaseStream = acquireFeedStream();
    if (!releaseStream) {
      refuseRateLimited(res, 1000);
      return;
    }
    // Rendue à la fermeture de la connexion, quelle qu'en soit la cause (y
    // compris un échec avant l'abonnement).
    res.on("close", releaseStream);
    // Fermeture vue avant l'abonnement (pendant la lecture de l'historique) :
    // rien ne doit alors s'abonner ni armer de minuterie.
    let closed = false;
    let cleanup: () => void = () => {};
    req.on("close", () => { closed = true; cleanup(); });
    try {
      res.setHeader("Content-Type", "text/event-stream");
      res.setHeader("Cache-Control", "no-cache, no-transform");
      res.setHeader("Connection", "keep-alive");
      res.setHeader("X-Accel-Buffering", "no");
      res.flushHeaders?.();

      const lastIdHeader = req.header("last-event-id");
      const sinceId = lastIdHeader ? Number(lastIdHeader) : undefined;
      const backlog = await getBacklog(13, Number.isFinite(sinceId) ? sinceId : undefined);
      for (const ev of backlog) {
        res.write(`id: ${ev.id}\n`);
        res.write(`event: feed\n`);
        res.write(`data: ${JSON.stringify(ev)}\n\n`);
      }

      if (closed || res.destroyed) { return; }
      const unsubscribe = subscribe((ev) => {
        try {
          res.write(`id: ${ev.id}\n`);
          res.write(`event: feed\n`);
          res.write(`data: ${JSON.stringify(ev)}\n\n`);
        } catch { /* connection closed */ }
      });

      const heartbeat = setInterval(() => {
        try { res.write(`: heartbeat ${Date.now()}\n\n`); }
        catch { clearInterval(heartbeat); }
      }, 30000);

      cleanup = () => {
        clearInterval(heartbeat);
        unsubscribe();
        try { res.end(); } catch { /* noop */ }
      };
    } catch (error) {
      await reportRouteFailure(client, "/internal/feed/stream error", safeErrorDetail(error));
      // `flushHeaders()` a deja repondu : `res.status().json()` leverait ici
      // ERR_HTTP_HEADERS_SENT, dans un `catch` -- donc un rejet non gere qu'
      // Express 4 ne rattrape pas. Un flux deja ouvert se ferme, il ne se
      // repond plus.
      if (res.headersSent) {
        // Meme precaution qu'a la fermeture du flux plus haut : on est deja
        // dans un `catch`, et `res.end()` sur une socket detruite y leverait
        // un rejet non capture — qu'Express 4 ne rattrape pas davantage.
        try { res.end(); } catch { /* socket deja fermee */ }
        return;
      }
      res.status(500).json({ error: "INTERNAL_FEED_ERROR" });
    }
  }));

  // `?scope=discord` : le seul client Discord, sans la sonde SQLite. Le site
  // l'appelle avant chaque demande anonyme de code de connexion ; une base
  // occupée (sauvegarde, restauration) ne doit pas fermer la connexion alors
  // qu'un message privé peut partir.
  app.get("/internal/health", asyncRoute(async (req: Request, res: Response) => {
    const checks: Record<string, string | number> = {};
    let allOk = true;
    try {
      checks.discord = client.isReady() ? "ok" : "down";
      if (!client.isReady()) { allOk = false; }
      checks.latency = Math.max(0, Math.round(client.ws.ping));
      if ((checks.latency as number) > 1000) { allOk = false; }
    } catch { checks.discord = "error"; allOk = false; }
    if (isDiscordScope(req.query.scope)) {
      res.status(allOk ? 200 : 503).json({ status: allOk ? "healthy" : "unhealthy", checks });
      return;
    }
    try {
      const bdd = await getBddInstance();
      const probe = await bdd.get("Service", ["COUNT(*) AS total"], {}, { query: "1 = 1", values: [] }) as { total: number }[];
      checks.database = probe ? "ok" : "error";
      // Une lecture qui ne lève pas mais ne rend rien (base fermée pendant une
      // restauration) n'est pas une base saine.
      if (!probe) { allOk = false; }
    } catch { checks.database = "error"; allOk = false; }
    res.status(allOk ? 200 : 503).json({ status: allOk ? "healthy" : "unhealthy", checks });
  }));

  app.get("/internal/invite", asyncRoute((_req: Request, res: Response) => {
    const clientId = process.env.CLIENT_ID ?? "";
    if (!clientId) {
      res.status(500).json({ error: "CLIENT_ID_NOT_CONFIGURED" });
      return;
    }
    const permissions = "1099511627776";
    const scopes = ["bot", "applications.commands"];
    const url = `https://discord.com/api/oauth2/authorize?client_id=${encodeURIComponent(clientId)}&permissions=${permissions}&scope=${scopes.map(encodeURIComponent).join("%20")}`;
    res.json({ url, permissions, scopes });
  }));

  app.get("/internal/status", asyncRoute(async (_req: Request, res: Response) => {
    try {
      const uptimeMs = Date.now() - STARTUP_TS;
      const gatewayLatency = Math.max(0, Math.round(client.ws.ping));
      const shardSize = client.ws.shards.size || 1;
      const shardTotal = (client.shard?.count) ?? shardSize;
      const cpuUsage = await getCpuPercent();
      const ramUsage = Math.round(process.memoryUsage().rss / 1024 / 1024);
      const isReady = client.isReady();
      let status: "OPERATIONAL" | "DEGRADED" | "DOWN" = "OPERATIONAL";
      if (!isReady) {
        status = "DOWN";
      } else if (gatewayLatency >= 500 || cpuUsage >= 90) {
        status = "DEGRADED";
      }
      res.json({
        startupTs: STARTUP_TS,
        uptimeMs,
        version: PKG_INFO.version,
        buildHash: PKG_INFO.buildHash,
        buildDate: PKG_INFO.buildDate,
        gatewayLatency,
        shardCount: { active: shardSize, total: shardTotal },
        cpuUsage,
        ramUsage,
        status,
      });
    } catch (error) {
      await reportRouteFailure(client, "/internal/status error", safeErrorDetail(error));
      res.status(500).json({ error: "INTERNAL_STATUS_ERROR" });
    }
  }));

  // En cache (`STATS_CACHE_MS`), hors quota de requêtes (`CACHED_ROUTES`) :
  // la page publique `/bot` du site la suit, plafonnée par IP seulement.
  app.get("/internal/stats", asyncRoute(async (_req: Request, res: Response) => {
    try {
      res.json(await statsCache.get(computeStats));
    } catch (error) {
      await reportRouteFailure(client, "/internal/stats error", safeErrorDetail(error));
      res.status(500).json({ error: "INTERNAL_STATS_ERROR" });
    }
  }));

  /** Chiffres de `/internal/stats`, cinq lectures SQLite. */
  async function computeStats(): Promise<BotStatsPayload> {
    const bdd = await getBddInstance();

    const affiliatedServers = (await bdd.get(
      "ChannelPartner",
      ["COUNT(DISTINCT id_guild) AS total"],
      {},
      { query: "1 = 1", values: [] },
    )) as { total: number }[];

    const affiliatedChannels = (await bdd.get(
      "ChannelPartner",
      ["COUNT(*) AS total"],
      {},
      { query: "1 = 1", values: [] },
    )) as { total: number }[];

    const messagesLast7Days = (await bdd.get(
      "OGMsg",
      ["COUNT(*) AS total"],
      {},
      { query: MESSAGE_WINDOW_SQL, values: [] },
    )) as { total: number }[];

    const relayedMessagesLast7Days = (await bdd.get(
      "DPMsg",
      ["COUNT(*) AS total"],
      {},
      { query: MESSAGE_WINDOW_SQL, values: [] },
    )) as { total: number }[];

    const uniqueUsersLast7Days = (await bdd.get(
      "OGMsg",
      ["COUNT(DISTINCT id_author) AS total"],
      {},
      { query: MESSAGE_WINDOW_SQL, values: [] },
    )) as { total: number }[];

    return {
      affiliatedServers: Number(affiliatedServers[0]?.total ?? 0),
      affiliatedChannels: Number(affiliatedChannels[0]?.total ?? 0),
      messagesLast7Days: Number(messagesLast7Days[0]?.total ?? 0),
      relayedMessagesLast7Days: Number(relayedMessagesLast7Days[0]?.total ?? 0),
      uniqueUsersLast7Days: Number(uniqueUsersLast7Days[0]?.total ?? 0),
      windowDays: MESSAGE_WINDOW_DAYS,
    };
  }

  app.post("/internal/auth/resolve", asyncRoute(async (req: Request, res: Response) => {
    const handle = String(req.body?.handle || "").trim();
    // Un pseudo démesuré dépasserait la taille d'une requête de membres admise
    // par la passerelle Discord, qui couperait la session du bot.
    if (!handle || handle.length > MAX_HANDLE_LENGTH) {
      res.status(400).json({ error: "INVALID_PAYLOAD" });
      return;
    }
    // Quota propre du bot, tous appelants confondus : chaque recherche balaie
    // les serveurs et use le budget d'envois de la passerelle (relais compris).
    if (!takeResolveSlot()) {
      res.status(503).json({ error: "BOT_RESOLVE_BUSY" });
      return;
    }

    try {
      // Resolution partagee avec l'envoi de messages prives : meme traitement
      // des ID numeriques, des tags et du legacy "pseudo#1234".
      // Chaque serveur interrogé coûte une requête à la passerelle, sous des
      // budgets bornés : au-delà, discord.js les empilerait sans fin. Les
      // serveurs BlueGenji se réservent d'un coup, que le tag y soit ou non.
      const resolved = await resolveDiscordHandle(client, handle, undefined, GATEWAY_SEARCH_BUDGET);
      if (!resolved) {
        res.status(404).json({ error: "DISCORD_USER_NOT_FOUND" });
        return;
      }
      res.json(resolved);
    } catch (error) {
      if (error instanceof HandleResolutionBusyError) {
        res.status(503).json({ error: "BOT_RESOLVE_BUSY" });
        return;
      }
      if (error instanceof HandleResolutionTimeoutError) {
        // Pas une panne : des serveurs n'ont pas répondu à temps. Le site
        // connaît ce code et le distingue d'un tag introuvable. Trace en
        // console seulement (le canal de supervision serait inondé par un
        // serveur lent), et sans le tag : c'est l'identifiant d'une personne.
        console.warn("/internal/auth/resolve: recherche de tag expirée, 504 BOT_RESOLVE_TIMEOUT");
        res.status(504).json({ error: "BOT_RESOLVE_TIMEOUT" });
        return;
      }
      // Le tag cherché est le pseudo d'une personne : il ne part pas au journal.
      await reportRouteFailure(client, "Failed to resolve a discord handle", safeErrorDetail(error));
      res.status(500).json({ error: "INTERNAL_RESOLVE_ERROR" });
    }
  }));

  app.post("/internal/auth/send-code", asyncRoute(async (req: Request, res: Response) => {
    const discordId = String(req.body?.discordId || "").trim();
    const code = String(req.body?.code || "").trim();

    // Un identifiant Discord (snowflake) compte 17 à 20 chiffres : hors de
    // cette forme, l'erreur de Discord recopierait la valeur reçue. Le code a
    // 8 caractères base32 (6 chiffres pour un site pas encore déployé).
    if (!/^\d{17,20}$/.test(discordId) || !isLoginCode(code)) {
      res.status(400).json({ error: "INVALID_PAYLOAD" });
      return;
    }
    // Ancienne forme à 6 chiffres (~20 bits) : acceptée le temps du
    // déploiement, mais signalée — un site revenu en arrière se voit ainsi
    // dans pm2. Ni le code ni le destinataire.
    // Quota propre du bot par destinataire : un site défaillant ou un jeton
    // fuité ne fait pas écrire le bot sans fin à un même joueur.
    // Quota global d'abord (il borne aussi la mémoire du quota par destinataire).
    const slot = takeSendCodeSlot(discordId);
    if (!slot.allowed) {
      res.status(429).json({ error: "TOO_MANY_CODE_REQUESTS" });
      return;
    }
    // Compté seulement s'il est admis par le quota (qu'il parte ou non) : un
    // envoi refusé par le quota ne gonfle pas le signal « site revenu en arrière ».
    if (isLegacyLoginCode(code)) { warnLegacyLoginCode(); }

    // Vrai une fois le message lui-même parti vers Discord : un échec avant
    // (compte, ouverture du salon privé) ne peut rien avoir écrit.
    let sending = false;
    // Vrai une fois le message remis : plus rien ne le dit raté.
    let sent = false;
    try {
      const user = await client.users.fetch(discordId);
      const dm = await user.createDM();
      // Langue du compte du site quand il existe ; sans elle (pas de compte,
      // site plus ancien qui ne l'envoie pas), un message bilingue. `purpose`
      // distingue un code de tag (certification, changement) d'une connexion.
      sending = true;
      await dm.send(loginCodeMessage(code, parseDmLocale(req.body?.locale), parseCodePurpose(req.body?.purpose)));
      sent = true;
      await recordEvent(client, 'auth', 'Code DM envoye a un joueur');
      res.json({ success: true });
    } catch (error) {
      if (sent) {
        // Message remis, échec d'après (journal du flux) : le joueur tient son
        // code, la place reste prise et le site garde le défi.
        if (!res.headersSent) { res.json({ success: true }); }
        return;
      }
      // Rien n'est parti — échec avant le message (compte introuvable, salon
      // privé pas ouvert) : la place du destinataire est rendue (le site efface
      // lui aussi le défi). Une fois le message lancé, elle reste prise, même
      // refusé avec un code JSON : discord.js réessaie un envoi expiré ou en
      // `5xx`, et le refus lu peut être celui d'un nouvel essai alors que le
      // premier a écrit — sans quoi un même compte recevrait plus que les codes
      // que la politique du bot annonce (le site plafonne déjà chaque compte à
      // moins : la place gardée d'un refus ne gêne personne). Celle du quota
      // global n'est jamais rendue : il compte les appels à Discord, et des
      // envois ratés en boucle (messages privés fermés, identifiants inventés)
      // usent le budget de requêtes invalides.
      if (!sending) { slot.refund(); }
      // Jamais l'identifiant Discord du joueur ni le code : le salon de logs est
      // un message Discord (« un joueur », RGPD_LOGS_AND_VISITS du site). Seul
      // le code d'erreur part, le texte de Discord pouvant citer la valeur reçue.
      await reportRouteFailure(client, "Failed to send auth code to a player", safeErrorDetail(error));
      // Message lancé, échec sans refus net de Discord (pas de code JSON :
      // délai, `5xx`, connexion coupée) : il a pu arriver — un premier essai
      // remis avant le nouvel essai raté. `DISCORD_DM_UNCERTAIN` dit au site
      // de garder le défi (effacé, il ferait refuser le code reçu). Un refus
      // net (`50007`, messages privés fermés) ou un échec avant le message :
      // `DISCORD_DM_FAILED`, rien n'est arrivé.
      if (sending && discordJsonCode(error) === null) {
        res.status(502).json({ error: "DISCORD_DM_UNCERTAIN" });
        return;
      }
      res.status(500).json({ error: "DISCORD_DM_FAILED" });
    }
  }));

  /**
   * Ligne de journal poussee par le site. Seul `kind: "log"` part en
   * `@silent` (aucune notification) ; `kind: "alert"`, absent ou toute autre
   * valeur notifie : un site qui n'envoie pas encore `kind`, ou une valeur
   * inattendue, ne perd ni la ligne ni l'alerte.
   */
  app.post("/internal/log", asyncRoute(async (req: Request, res: Response) => {
    const message = String(req.body?.message || "").trim();
    if (!message) {
      res.status(400).json({ error: "MISSING_MESSAGE" });
      return;
    }
    const kind: LogKind = req.body?.kind === "log" ? "log" : "alert";

    await sendLog(client, `[AppBlueGenji] ${message}`, undefined, false, kind);
    res.json({ success: true });
  }));

  /**
   * Notification du relais SancturAI : DM au proprietaire uniquement. Echoue
   * ferme : sans INTERNAL_API_TOKEN configure, la route est refusee meme en
   * boucle locale (contrairement a authorize).
   */
  app.post("/internal/sancturai/notify", asyncRoute(async (req: Request, res: Response) => {
    // Même lecture qu'`authorize` (sans espaces autour) : sinon le même en-tête
    // passait le contrôle commun puis échouait ici.
    const expected = internalApiToken();
    if (expected.state !== "set") {
      res.status(503).json({ error: "INTERNAL_API_TOKEN_NOT_CONFIGURED" });
      return;
    }
    if (!matchesToken(req.header("x-internal-token"), expected.value)) {
      refuseUnauthorized(res);
      return;
    }
    const notify = parseNotify(req.body);
    if (!notify) {
      res.status(400).json({ error: "INVALID_PAYLOAD" });
      return;
    }
    const ok = await sendOwnerDm(client, formatNotify(notify));
    res.status(ok ? 200 : 502).json({ success: ok });
  }));

  /**
   * Frequentation du site, poussee par l'app web (elle seule mesure les visites).
   * Le bot conserve le dernier instantane et le sert a la commande /stats-site.
   */
  app.post("/internal/site-visits", asyncRoute(async (req: Request, res: Response) => {
    const stats = parseSiteVisitStats(req.body);
    if (!stats) {
      res.status(400).json({ error: "INVALID_SITE_VISIT_STATS" });
      return;
    }

    try {
      await saveSiteVisitStats(stats);
      res.json({ success: true });
    } catch (error) {
      await reportRouteFailure(client, "site-visits save error", safeErrorDetail(error));
      res.status(500).json({ error: "SITE_VISIT_STATS_SAVE_FAILED" });
    }
  }));

  /**
   * Messages prives pousses par l'app web (rappels de match).
   *
   * L'app redige le texte : elle seule connait le tournoi, le match et les
   * equipes. Le bot ne sait que joindre les comptes Discord, par ID quand
   * l'app le connait, par tag sinon.
   */
  app.post("/internal/notify/dm", asyncRoute(async (req: Request, res: Response) => {
    const request = parseDirectMessageRequest(req.body);
    if (!request) {
      res.status(400).json({ error: "INVALID_NOTIFICATION_PAYLOAD" });
      return;
    }
    // Destinataires bornés par fenêtre, tous appels confondus : un lot entier
    // ou rien (aucun message n'est parti, le site peut réessayer).
    // Rendus si rien n'est parti (serveur BlueGenji injoignable, échec levé) :
    // le site réessaie, et ses essais ne doivent pas user le budget pour rien.
    const recipientsSlot = takeDmRecipients(request.recipients.length);
    if (!recipientsSlot.allowed) {
      refuseRateLimited(res, recipientsSlot.retryAfterMs);
      return;
    }

    let report: Awaited<ReturnType<typeof deliverDirectMessages>>;
    try {
      // Seule la distribution est gardée : elle ne lève qu'avant le premier
      // envoi (serveurs BlueGenji introuvables), chaque destinataire raté
      // étant compté dans le bilan. Une erreur levée après (journal) ne doit
      // pas rendre le budget de messages déjà partis.
      report = await deliverDirectMessages(client, request.message, request.recipients);
    } catch (error) {
      // Rien n'est parti, et le dire autrement qu'en bilan est ce qui permet
      // au site de réessayer (voir l'erreur).
      recipientsSlot.refund();
      if (error instanceof HomeGuildUnavailableError) {
        res.status(503).json({ error: "HOME_GUILD_UNAVAILABLE" });
        return;
      }
      // Aucun message n'est parti : l'échec notifie.
      await reportRouteFailure(client, "notify/dm error", safeErrorDetail(error), { context: request.context, alert: true });
      res.status(500).json({ error: "NOTIFICATION_DELIVERY_FAILED" });
      return;
    }
    // Aucun message parti (tous introuvables ou injoignables, Discord en
    // panne) : le budget est rendu, les essais du site ne l'usent pas.
    if (report.sent === 0) { recipientsSlot.refund(); }
    if (report.unresolved.length > 0 || report.failed.length > 0) {
      try {
        await sendLog(
          client,
          `[AppBlueGenji] ${request.context}: ${report.sent} envoye(s), ` +
          `${report.unresolved.length} introuvable(s), ${report.failed.length} injoignable(s).`,
        );
      } catch {
        // Journal de supervision en panne : le bilan part quand même, les
        // messages sont déjà envoyés (un 500 ferait réessayer le site).
      }
    }
    res.json(report);
  }));

  /**
   * Signalement d'un probleme depuis le site : canal de logs **et** message
   * prive a chaque membre du role arbitre configure par /set-referee-role.
   */
  app.post("/internal/notify/referees", asyncRoute(async (req: Request, res: Response) => {
    const request = parseRefereeAlert(req.body);
    if (!request) {
      res.status(400).json({ error: "INVALID_NOTIFICATION_PAYLOAD" });
      return;
    }

    // Messages privés des alertes bornés par fenêtre (budget à part des rappels).
    const staffBudget = checkStaffAlertDms();
    if (!staffBudget.allowed) {
      refuseRateLimited(res, staffBudget.retryAfterMs);
      return;
    }

    try {
      const report = await alertReferees(client, `[AppBlueGenji] ${request.message}`, dmCopy(request));
      chargeStaffAlertDms(report.sent);
      res.json(report);
    } catch (error) {
      // L'alerte n'est pas partie : l'échec notifie, lui.
      await reportRouteFailure(client, "notify/referees error", safeErrorDetail(error), { context: request.context, alert: true });
      res.status(500).json({ error: "NOTIFICATION_DELIVERY_FAILED" });
    }
  }));

  /**
   * Signalement ou contestation reçu par le site : canal de logs **et** message
   * prive au proprietaire (OWNER_ID) et au president (PRESIDENT). Meme corps
   * que l'alerte des arbitres ; l'app n'y met aucune donnee nominative.
   */
  app.post("/internal/notify/leadership", asyncRoute(async (req: Request, res: Response) => {
    const request = parseRefereeAlert(req.body);
    if (!request) {
      res.status(400).json({ error: "INVALID_NOTIFICATION_PAYLOAD" });
      return;
    }

    // Messages privés des alertes bornés par fenêtre (budget à part des rappels).
    const staffBudget = checkStaffAlertDms();
    if (!staffBudget.allowed) {
      refuseRateLimited(res, staffBudget.retryAfterMs);
      return;
    }

    try {
      const report = await alertLeadership(client, `[AppBlueGenji] ${request.message}`, dmCopy(request));
      chargeStaffAlertDms(report.sent);
      res.json(report);
    } catch (error) {
      // L'alerte n'est pas partie : l'échec notifie, lui.
      await reportRouteFailure(client, "notify/leadership error", safeErrorDetail(error), { context: request.context, alert: true });
      res.status(500).json({ error: "NOTIFICATION_DELIVERY_FAILED" });
    }
  }));

  /**
   * Annonce d'un live au debut d'un match diffuse : message `@everyone` dans le
   * salon #live du serveur BlueGenji (constante `LIVE_ANNOUNCE_CHANNEL_ID`).
   * L'app decide du moment et redige le texte ; elle reserve l'annonce avant
   * l'appel, la garde sur un succes, un `400`, un `503` `automod` ou
   * `discord-down`, ou un delai depasse (le bot a pu publier : un second
   * `@everyone` serait pire qu'une annonce perdue), et la rend sur tout autre
   * `503`, un `500` ou un bot injoignable pour reessayer. La
   * reponse part donc **avant** les signalements au staff : un canal de logs
   * lent ne doit pas faire depasser le delai du site.
   */
  app.post("/internal/announce/live", asyncRoute(async (req: Request, res: Response) => {
    // La seule route qui notifie tout le serveur exige le jeton, même sur la
    // boucle locale : un processus de la machine, ou une requête que le site
    // se laisserait forger vers 127.0.0.1, ne doit pas suffire à réveiller
    // 1 200 membres.
    if (internalApiToken().state !== "set") {
      res.status(503).json({ error: "INTERNAL_API_TOKEN_NOT_CONFIGURED" });
      return;
    }
    const request = parseLiveAnnouncement(req.body);
    if (!request) {
      res.status(400).json({ error: "INVALID_LIVE_ANNOUNCEMENT" });
      return;
    }

    /** Signale au staff, au plus une fois par heure par incident ; un envoi raté ne compte pas. */
    const reportLiveIssue = (key: string, text: string): void => {
      if (!shouldLogLiveIssue(key)) { return; }
      // Jamais de mention de masse dans le canal de logs : le bot qui peut
      // notifier tout #live pourrait aussi notifier tout le canal du staff.
      // Le lien de fin, déjà validé et publié tel quel dans #live, n'est pas
      // touché : une chaîne YouTube `/@HereForGaming` deviendrait un lien mort.
      // Confirmé : un envoi refusé par le salon de supervision n'étrangle rien.
      const link = `\n<${request.streamUrl}>`;
      const safe = text.endsWith(link)
        ? neutralizeMassMentions(text.slice(0, -link.length)) + link
        : neutralizeMassMentions(text);
      void sendLogConfirmed(client, `[AppBlueGenji] ${safe}`)
        .then((sent) => { if (!sent) { forgetLiveIssue(key); } })
        .catch(() => forgetLiveIssue(key));
    };

    try {
      const report = await announceLive(client, request);
      console.log(`[live-announce] annonce ${report.edited ? "modifiée" : "publiée"} (${request.context})`);
      res.json(report);
      if (!report.mentionEveryone) {
        reportLiveIssue(
          "mention-everyone",
          "Annonce de live publiée sans notifier : le bot n'a pas la permission " +
          "« Mentionner @everyone, @here et tous les rôles » dans le salon #live " +
          "(action requise sur Discord ; signalé au plus une fois par heure).",
        );
      }
      if (!report.embedLinks) {
        reportLiveIssue(
          "embed-links",
          "Annonce de live publiée sans aperçu de la chaîne : le bot n'a pas la permission " +
          "« Intégrer des liens » dans le salon #live (action requise sur Discord ; signalé au plus une fois par heure).",
        );
      }
    } catch (error) {
      // Lu avant d'écrire la réponse : il dit si le site a coupé la requête
      // (délai dépassé) avant qu'elle lui parvienne, pas l'effet de la réponse.
      const siteGaveUp = req.socket.destroyed;
      const unavailable = error instanceof LiveChannelUnavailableError;
      const key = unavailable ? error.key : "failed";
      console.warn(`[live-announce] annonce ${liveFailureVerdict(key)} (${request.context}) : ${safeErrorDetail(error)}`);
      if (unavailable) {
        // `reason` : la nature de l'incident, pour que le site la dise dans ses journaux.
        res.status(503).json({ error: "LIVE_CHANNEL_UNAVAILABLE", reason: error.key });
      } else {
        res.status(500).json({ error: "LIVE_ANNOUNCEMENT_FAILED" });
      }
      const detail = unavailable ? error.detail : safeErrorDetail(error);
      // Le site a coupé la requête (délai dépassé) : il garde sa réservation et
      // ne réessaiera pas, quelle que soit la cause.
      // Une annonce que le site ne réessaie pas est signalée à part (clé
      // propre à l'annonce), pour qu'aucune ne se perde sans trace.
      const final = siteGaveUp || isLiveIssueFinal(key);
      const throttleKey = final ? `${key} ${request.context}` : key;
      reportLiveIssue(throttleKey, liveFailureReport(request, key, detail, { siteGaveUp }));
    }
  }));

  app.get("/internal/kpis", asyncRoute(async (_req: Request, res: Response) => {
    try {
      const bdd = await getBddInstance();

      const serversNow = client.guilds.cache.size;
      const channelsNowRows = (await bdd.get("ChannelPartner", ["COUNT(*) AS total"], {}, { query: "1 = 1", values: [] })) as { total: number }[];
      const channelsNow = Number(channelsNowRows[0]?.total ?? 0);

      // Aucune periode precedente pour les messages : elle tomberait avant la
      // purge de `OGMsg` / `DPMsg`, donc toujours vide — d'ou `delta: null`
      // plutot qu'une variation calculee contre zero.
      const msgCurrRows = (await bdd.get("OGMsg", ["COUNT(*) AS total"], {}, { query: MESSAGE_WINDOW_SQL, values: [] })) as { total: number }[];
      const messagesNow = Number(msgCurrRows[0]?.total ?? 0);

      const relayCurrRows = (await bdd.get("DPMsg", ["COUNT(*) AS total"], {}, { query: MESSAGE_WINDOW_SQL, values: [] })) as { total: number }[];
      const relaysNow = Number(relayCurrRows[0]?.total ?? 0);

      const snap30 = await getSnapshotsBetween(31, 29);
      const serversPrev = snap30.length > 0 ? snap30[0].servers_count : serversNow;
      const channelsPrev = snap30.length > 0 ? snap30[0].channels_count : channelsNow;

      const buildSeries = async (table: "OGMsg" | "DPMsg"): Promise<number[]> => {
        // Douze points sur la fenetre de conservation (14 h chacun a 7 jours).
        const rows = await bdd.raw<{ bucket: number; count: number }>(
          `SELECT CAST((julianday('now') - julianday(date)) / ? AS INTEGER) AS bucket, COUNT(*) AS count FROM ${table} WHERE ${MESSAGE_WINDOW_SQL} GROUP BY bucket ORDER BY bucket DESC`,
          [MESSAGE_WINDOW_DAYS / 12]
        );
        const series = new Array(12).fill(0);
        for (const r of rows) {
          if (r.bucket >= 0 && r.bucket < 12) {
            series[11 - r.bucket] = Number(r.count);
          }
        }
        return series;
      };
      const messagesSeries = await buildSeries("OGMsg");
      const relaysSeries = await buildSeries("DPMsg");

      const buildSnapshotSeries = async (field: "servers_count" | "channels_count"): Promise<number[]> => {
        const snaps = await getSnapshotsBetween(30, 0);
        if (snaps.length === 0) {
          return new Array(12).fill(field === "servers_count" ? serversNow : channelsNow);
        }
        const series: number[] = [];
        for (let i = 0; i < 12; i++) {
          const idx = Math.floor((i / 11) * (snaps.length - 1));
          const s = snaps[idx];
          series.push(s[field]);
        }
        return series;
      };
      const serversSeries = await buildSnapshotSeries("servers_count");
      const channelsSeries = await buildSnapshotSeries("channels_count");

      res.json({
        servers: { value: serversNow, delta: absDelta(serversNow, serversPrev), series: serversSeries },
        channels: { value: channelsNow, delta: absDelta(channelsNow, channelsPrev), series: channelsSeries },
        messages: { value: messagesNow, delta: null, series: messagesSeries },
        relays: { value: relaysNow, delta: null, series: relaysSeries },
        windowDays: MESSAGE_WINDOW_DAYS,
      });
    } catch (error) {
      await reportRouteFailure(client, "/internal/kpis error", safeErrorDetail(error));
      res.status(500).json({ error: "INTERNAL_KPIS_ERROR" });
    }
  }));

  app.get("/internal/servers", asyncRoute(async (req: Request, res: Response) => {
    try {
      const limit = Math.max(1, Math.min(100, queryInteger(req.query.limit, 8)));
      const offset = Math.max(0, queryInteger(req.query.offset, 0));
      const bdd = await getBddInstance();

      const guilds = Array.from(client.guilds.cache.values());
      const enriched = [] as Array<{
        id: string;
        name: string;
        memberCount: number;
        relays7j: number;
        status: RelayStatus;
        sparkline: number[];
        accentColor: string;
        sigil: string;
      }>;

      for (const g of guilds) {
        const relayRows = await bdd.raw<{ total: number }>(
          `SELECT COUNT(*) AS total FROM DPMsg d JOIN ChannelPartner c ON d.id_channel = c.id_channel WHERE c.id_guild = ? AND d.${MESSAGE_WINDOW_SQL}`,
          [g.id]
        );
        const relays7j = Number(relayRows[0]?.total ?? 0);

        const lastRows = await bdd.raw<{ last_ts: string | null; hours_ago: number | null }>(
          "SELECT MAX(d.date) AS last_ts, (julianday('now') - julianday(MAX(d.date))) * 24 AS hours_ago FROM DPMsg d JOIN ChannelPartner c ON d.id_channel = c.id_channel WHERE c.id_guild = ?",
          [g.id]
        );
        const status = relayStatus(lastRows[0]?.hours_ago);

        const sparkRows = await bdd.raw<{ bucket: number; count: number }>(
          `SELECT CAST((julianday('now') - julianday(d.date)) / ? AS INTEGER) AS bucket, COUNT(*) AS count FROM DPMsg d JOIN ChannelPartner c ON d.id_channel = c.id_channel WHERE c.id_guild = ? AND d.${MESSAGE_WINDOW_SQL} GROUP BY bucket ORDER BY bucket DESC`,
          [MESSAGE_WINDOW_DAYS / SPARKLINE_POINTS, g.id]
        );
        const sparkline = sparklineFromBuckets(sparkRows);

        const memberCount = typeof g.memberCount === "number" ? g.memberCount : 0;
        enriched.push({
          id: g.id,
          name: g.name,
          memberCount,
          relays7j,
          status,
          sparkline,
          accentColor: deterministicColor(g.id),
          sigil: g.name.charAt(0).toUpperCase(),
        });
      }

      enriched.sort((a, b) => b.relays7j - a.relays7j);
      const paged = enriched.slice(offset, offset + limit);
      res.json({ servers: paged, total: enriched.length, limit, offset, windowDays: MESSAGE_WINDOW_DAYS });
    } catch (error) {
      await reportRouteFailure(client, "/internal/servers error", safeErrorDetail(error));
      res.status(500).json({ error: "INTERNAL_SERVERS_ERROR" });
    }
  }));

  // Le site n'offre plus que `7j` : les relais (`DPMsg`) sont purgés à
  // `MESSAGE_RETENTION_DAYS` et aucun compteur journalier ne les prolonge
  // (`ActivityDaily` ne replie que scrims et recherches). `30j` et `90j`
  // restent acceptées le temps qu'un site plus ancien les demande encore :
  // leurs relais au-delà de la fenêtre valent 0, et la moyenne ne se divise
  // que par les jours effectivement conservés.
  app.get("/internal/activity", asyncRoute(async (req: Request, res: Response) => {
    try {
      const range = String(req.query.range ?? "7j");
      const daysMap: Record<string, number> = { "7j": 7, "30j": 30, "90j": 90 };
      if (!(range in daysMap)) {
        res.status(400).json({ error: "INVALID_RANGE", allowed: ["7j", "30j", "90j"] });
        return;
      }
      const days = daysMap[range];
      const bdd = await getBddInstance();

      const relayDays = Math.min(days, MESSAGE_WINDOW_DAYS);
      // Jours calendaires entiers (J-6 … J) : même somme quelle que soit la plage.
      const relayRows = await bdd.raw<{ day: string; count: number }>(
        RELAY_ACTIVITY_SQL,
        [`-${relayDays} day`]
      );
      // Au-delà de 30 jours, les scrims ne sont plus des lignes mais des
      // compteurs journaliers (`ActivityDaily`) : les deux sources s'ajoutent.
      const scrimRows = await bdd.raw<{ day: string; count: number }>(
        `SELECT day, SUM(count) AS count FROM (
           SELECT date(date) AS day, COUNT(*) AS count FROM Scrim WHERE date >= datetime('now', ?) GROUP BY day
           UNION ALL
           SELECT day, SUM(count) AS count FROM ActivityDaily WHERE kind = 'scrim' AND day >= date('now', ?) GROUP BY day
         ) GROUP BY day ORDER BY day ASC`,
        [`-${days} day`, `-${days} day`]
      );

      const labels: string[] = [];
      const relays: number[] = [];
      const scrims: number[] = [];
      const relayMap = new Map(relayRows.map((r) => [r.day, Number(r.count)]));
      const scrimMap = new Map(scrimRows.map((r) => [r.day, Number(r.count)]));
      const today = new Date();
      for (let i = days - 1; i >= 0; i--) {
        const d = new Date(today);
        d.setUTCDate(d.getUTCDate() - i);
        const iso = d.toISOString().slice(0, 10);
        labels.push(iso.slice(5));
        relays.push(relayMap.get(iso) ?? 0);
        scrims.push(scrimMap.get(iso) ?? 0);
      }
      const sumRelays = relays.reduce((a, b) => a + b, 0);
      const avgPerDay = Number((sumRelays / relayDays).toFixed(2));
      res.json({ range, labels, relays, scrims, avgPerDay, windowDays: MESSAGE_WINDOW_DAYS });
    } catch (error) {
      await reportRouteFailure(client, "/internal/activity error", safeErrorDetail(error));
      res.status(500).json({ error: "INTERNAL_ACTIVITY_ERROR" });
    }
  }));

  app.get("/internal/servers/:id/modules", asyncRoute(async (req: Request, res: Response) => {
    try {
      const guildId = String(req.params.id || "").trim();
      if (!/^\d{5,32}$/.test(guildId)) {
        res.status(400).json({ error: "INVALID_GUILD_ID" });
        return;
      }
      if (refuseUnjoinedGuild(client, res, guildId)) { return; }
      const bdd = await getBddInstance();
      const modules = await listModules(guildId);

      const scrimRows = await bdd.raw<{ total: number }>(
        "SELECT COUNT(*) AS total FROM Scrim WHERE id_guild = ? AND date >= datetime('now', '-30 day')",
        [guildId]
      );
      const recruteRows = await bdd.raw<{ total: number }>(
        "SELECT COUNT(*) AS total FROM Recrute WHERE id_guild = ? AND date >= datetime('now', '-30 day')",
        [guildId]
      );
      const annonceRows = await bdd.raw<{ total: number }>(
        "SELECT COUNT(*) AS total FROM AdhesionInterval WHERE guild_id = ?",
        [guildId]
      );
      const counters: Record<ModuleKey, number> = {
        annonces: Number(annonceRows[0]?.total ?? 0),
        scrims: Number(scrimRows[0]?.total ?? 0),
        recrutement: Number(recruteRows[0]?.total ?? 0),
      };

      const enriched = modules.map((m) => ({ key: m.key, enabled: m.enabled, count30j: counters[m.key] }));
      res.json({ guildId, modules: enriched });
    } catch (error) {
      await reportRouteFailure(client, "/internal/servers/:id/modules error", safeErrorDetail(error));
      res.status(500).json({ error: "INTERNAL_MODULES_ERROR" });
    }
  }));

  app.put("/internal/servers/:id/modules/:moduleKey", asyncRoute(async (req: Request, res: Response) => {
    try {
      const guildId = String(req.params.id || "").trim();
      const moduleKey = String(req.params.moduleKey || "").trim();
      if (!/^\d{5,32}$/.test(guildId)) {
        res.status(400).json({ error: "INVALID_GUILD_ID" });
        return;
      }
      if (!isValidModule(moduleKey)) {
        res.status(400).json({ error: "INVALID_MODULE_KEY", allowed: MODULE_KEYS });
        return;
      }
      if (refuseUnjoinedGuild(client, res, guildId)) { return; }
      const enabled = req.body?.enabled === true || req.body?.enabled === 1 || req.body?.enabled === "true";
      await setModuleEnabled(guildId, moduleKey as ModuleKey, enabled);
      res.json({ guildId, module: moduleKey, enabled });
    } catch (error) {
      await reportRouteFailure(client, "/internal/servers/:id/modules/:moduleKey error", safeErrorDetail(error));
      res.status(500).json({ error: "INTERNAL_MODULE_TOGGLE_ERROR" });
    }
  }));

  // Salons vocaux d'équipe des matchs (MATCH-VOICE) : `voice/voiceRoutes.ts`.
  registerVoiceRoutes(app, client);

  // Route inconnue (dont `GET /internal/voice/channels/:id/count`, retirée) : un code,
  // jamais la page HTML d'Express qui recopie le chemin demandé. Après toutes les routes.
  // Sous `/internal` (jeton déjà vérifié) le code dit l'API ; ailleurs, rien ne la désigne.
  app.use("/internal", (_req: Request, res: Response) => {
    res.status(404).json({ error: "INTERNAL_ROUTE_NOT_FOUND" });
  });
  app.use((_req: Request, res: Response) => {
    res.status(404).json({ error: "NOT_FOUND" });
  });
  // Erreur levée hors d'une route (corps illisible, trop gros…) : `internalApi/helpers.ts`.
  // Un défaut du serveur part aussi au salon de logs, une fois par ligne et par délai.
  app.use(internalErrorHandler({ report: (line) => reportInternalError(client, line) }));
  // Une route ajoutée sans `asyncRoute` laisserait la requête sans réponse sur un rejet :
  // elle est enveloppée d'office, et signalée pour être corrigée (les tests l'exigent).
  const unwrapped = wrapUnwrappedRoutes(app);
  // Quota propre réservé à chaque route réelle : un chemin inventé ne peut ni
  // ouvrir une clé ni verser une vraie route dans le quota commun.
  registerRouteKeys(appRouteKeys(app));
  startupUnwrappedRoutes = unwrapped;
  if (unwrapped.length > 0) { console.error(`[internalApi] routes sans asyncRoute, enveloppées au démarrage : ${unwrapped.join(" ; ")}`); }

  const port = Number(process.env.INTERNAL_API_PORT || 4400);
  const host = process.env.INTERNAL_API_HOST || "127.0.0.1";
  const tokenState = internalApiToken();
  const tokenWarning = internalApiTokenWarning(tokenState, host);
  if (tokenWarning) { console.warn(`[internalApi] ${tokenWarning}`); }
  // Un jeton absent, vide ou trop faible coupe le site du bot (503
  // partout) : une alerte qui notifie, pm2 seul ne se lit pas à temps.
  if (internalApiTokenCutsSite(tokenState.state, host)) { void sendAlert(client, `Internal API : ${tokenWarning}`); }

  const server = app.listen(port, host, () => {
    console.log(`Internal API listening on http://${host}:${port}`);
  });

  // Sans écouteur, une erreur de socket remonte en exception non capturée et
  // emporte le bot Discord avec l'API. Mais un port déjà pris est
  // irrécupérable : l'avaler laisserait un bot que pm2 croit sain alors que
  // l'app web a définitivement perdu l'API interne. On sort pour que pm2
  // relance avec son backoff, le temps que le process précédent lâche le port.
  server.on("error", (error: unknown) => {
    const description = describeError(error);
    console.error(`Internal API : ${description}`);
    if ((error as { code?: string }).code === "EADDRINUSE") {
      console.error(`Internal API : port ${port} deja occupe, arret pour relance.`);
      process.exit(1);
    }
    // Le site peut perdre l'API du bot : une alerte, qui notifie.
    void sendAlert(client, `Internal API : ${description}`);
  });

  return server;
}
