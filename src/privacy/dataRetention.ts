/**
 * Durées de conservation des données personnelles que le bot garde en base
 * (la purge des messages relayés elle-même vit dans
 * `messages/manageMsgExpiration.ts` ; ce module ne fait que la rattraper).
 *
 * Neuf ménages, joués au démarrage, chaque nuit par la tâche `cron`
 * existante et après une restauration de la base — aucun ordonnanceur de plus :
 *
 * - **messages relayés** : la purge à 7 jours (`manageMsgExpiration`) n'était
 *   entraînée que par un nouveau relais ; une semaine sans relais la laissait
 *   dormir. La nuit la rattrape ;
 * - **scrims et recherches** : au-delà de `ACTIVITY_AUTHOR_RETENTION_DAYS`,
 *   repliés en nombres par jour, serveur et niveau (ou rôle), sans auteur —
 *   et, avant cela, leurs niveaux et rôles saisis en texte libre avant les
 *   choix fermés ramenés à ces choix ou à « non précisé »
 *   (`normalizeLegacyActivityDetails`, idempotent) ;
 * - **serveurs quittés pendant un arrêt** : Discord n'envoie `guildDelete` qu'à
 *   un bot connecté. Un serveur quitté pendant que le bot était arrêté — ou
 *   dont l'oubli a échoué à mi-chemin — garderait sinon sa configuration sans
 *   limite, alors que plus personne sur ce serveur ne peut la retirer ;
 * - **salons relayés supprimés pendant un arrêt** : même raison pour
 *   `channelDelete`. Le salon restait relayé en base et chaque relais vers lui
 *   échouait ;
 * - **fil d'activité** (`FeedEvent`) : au-delà de `FEED_EVENT_RETENTION_DAYS` ;
 * - **journal privé du staff** : au-delà de `STAFF_LOG_RETENTION_DAYS`, sauf
 *   les messages d'une exclusion en cours (`privacy/staffLogRetention.ts`) ;
 * - **copies de secours d'une restauration** : au-delà de
 *   `ROLLBACK_RETENTION_DAYS` (`backup/restoreDatabase.ts`) ;
 * - **absences terminées** : les lignes `Absence` dont le dernier jour est
 *   passé ne rappellent plus rien et sont supprimées (la ligne publiée au
 *   salon « Absences » reste, le registre étant définitif) ;
 * - **lignes orphelines** : le service d'une annonce relayée nulle part
 *   (`Bdd.purgeRelayOrphans`), et les filtres de rang d'un salon non relayé
 *   qui a disparu — supprimé, ou serveur quitté (`forgetStaleRankFilters`).
 */

import { DiscordAPIError, type Client, type Guild } from "discord.js";
import { RESTJSONErrorCodes } from "discord-api-types/v10";

import { getBddInstance, type Bdd } from "../bdd/Bdd.js";
import { manageMsgExpiration } from "../messages/manageMsgExpiration.js";
import { reportError } from "../safe/processGuards.js";
import { sendAlert, sendLog } from "../safe/sendLog.js";

import { purgeOldRollbacks } from "../backup/restoreDatabase.js";
import { purgeOldFeedEvents } from "../feed/feedBus.js";
import { purgeStaffLogs, retryBanNoticeWithdrawals } from "./staffLogRetention.js";
import { ACTIVITY_AUTHOR_RETENTION_DAYS, FEED_EVENT_RETENTION_DAYS } from "./retentionPeriods.js";
import { parisDateString } from "../absence/absenceDates.js";

/**
 * Efface l'auteur des scrims et recherches plus vieux que la durée de
 * conservation. N'échoue jamais bruyamment : l'erreur est signalée.
 * @param client Client Discord, pour le signalement d'erreur.
 * @returns Nombre de lignes anonymisées, ou `null` si le ménage a échoué.
 */
export async function anonymizeOldActivity(client: Client): Promise<number | null> {
  try {
    const bdd = await getBddInstance();
    const removed = await bdd.anonymizeActivityAuthors(ACTIVITY_AUTHOR_RETENTION_DAYS);
    return removed.Scrim + removed.Recrute;
  } catch (error) {
    await reportError(client, "anonymizeOldActivity", error);
    return null;
  }
}

/**
 * Efface tout ce que la base garde d'un serveur quitté : sa configuration
 * (`forgetGuild`), ses salons relayés et leurs services, et les filtres de
 * rang de ses salons **pas encore relayés** quand ils sont connus
 * (`channelIds` : relevés avant que discord.js ne vide le cache, voir
 * `departedGuildChannels.ts` ; le rattrapage du démarrage ne les connaît pas,
 * `forgetStaleRankFilters` les reprend dans la même passe de ménage).
 * Le journal WAL est ensuite vidé (`Bdd.truncateWal`) : l'ancienne image des
 * pages effacées n'y reste pas. Un vidage partiel ou en échec est noté dans
 * le journal pm2 ; la passe de ménage suivante le reprend.
 *
 * Unique chemin d'oubli, partagé par `guildDelete` et le rattrapage du
 * démarrage : deux copies divergeraient à la prochaine table ajoutée. Le
 * serveur n'est pas relu chez Discord — il n'y est plus joignable, et
 * `_resetServer`, qui le relit pour journaliser son nom, échouait justement là.
 * Un échec de la configuration ne prive pas le serveur du retrait de ses
 * salons relayés — qui cesseraient sinon d'être visés par des relais
 * voués à l'échec : les deux sont tentés, puis la première erreur remonte.
 * Ce qui reste est repris par le rattrapage suivant.
 * @param guildId Identifiant du serveur quitté.
 * @param channelIds Salons connus du serveur quitté (aucun par défaut).
 * @param options.truncateWal `false` quand l'appelant vide le journal lui-même
 *   une fois tous ses effacements faits (passe de ménage) : un point de
 *   contrôle par serveur serait autant d'écritures pour rien.
 * @throws La première erreur rencontrée, une fois toutes les étapes tentées.
 */
export async function eraseGuild(
  guildId: string,
  channelIds: readonly string[] = [],
  options: { truncateWal?: boolean } = {},
): Promise<void> {
  const bdd = await getBddInstance();
  let failure: unknown = null;
  // Étapes indépendantes (l'ordre n'importe pas) : chacune est tentée même si
  // une autre échoue.
  try {
    await bdd.forgetGuild(guildId);
  } catch (error) {
    failure = error;
  }
  try {
    const removal = await bdd.deleteGuildChannels(guildId);
    if (!removal.success) { throw new Error(removal.message); }
  } catch (error) {
    failure ??= error;
  }
  try {
    await bdd.deleteUnrelayedRankFilters(channelIds);
  } catch (error) {
    failure ??= error;
  }
  if (options.truncateWal !== false) {
    const emptied = await bdd.truncateWal().catch(() => false);
    if (!emptied) {
      console.warn("[data-retention] journal WAL non vidé après l'effacement d'un serveur quitté : repris au ménage suivant.");
    }
  }
  if (failure !== null) { throw failure; }
}

/**
 * La base appartient-elle à l'application connectée (`BotOwner`) ?
 *
 * L'application (celle de `CLIENT_ID`), pas l'utilisateur du bot : sur une
 * application ancienne les deux identifiants diffèrent, et c'est celui de
 * l'application que l'exploitant reconnaît dans `BotOwner`. Sans elle, rien :
 * revendiquer la base avec l'identifiant de l'utilisateur la fermerait ensuite
 * à l'application elle-même.
 * @param client Client Discord.
 * @returns `true`/`false`, ou `null` quand rien ne peut être conclu.
 */
async function ownsDatabase(client: Client): Promise<boolean | null> {
  const applicationId = client.application?.id;
  if (!applicationId) { return null; }
  return (await getBddInstance()).claimOwnerApplication(applicationId);
}

/**
 * `guildDelete` : efface un serveur quitté, **si** la base appartient à
 * l'application connectée. Un bot lancé avec un autre jeton sur cette base
 * (développement) et retiré d'un serveur où le bot de production reste
 * effacerait sinon la configuration de ce dernier : les tables sont indexées
 * par serveur, pas par application.
 *
 * Les filtres de rang posés sur un salon **pas encore relayé** ne portent pas
 * de serveur : `eraseGuild` les efface par la liste des salons que le serveur
 * quitté avait en cache ; un salon inconnu du cache est rattrapé la nuit
 * (`forgetStaleRankFilters`).
 * @param client Client Discord.
 * @param guildId Serveur quitté.
 * @param channelIds Salons du serveur quitté, relevés au paquet `GUILD_DELETE`
 *   (`takeDepartedGuildChannels`) : à l'évènement `guildDelete`, discord.js a
 *   déjà vidé `guild.channels.cache`.
 * @returns `true` si le serveur a été effacé, `false` si la garde l'a empêché.
 * @throws Comme `eraseGuild`.
 */
export async function eraseLeftGuild(client: Client, guildId: string, channelIds: readonly string[] = []): Promise<boolean> {
  if ((await ownsDatabase(client)) !== true) { return false; }
  await eraseGuild(guildId, channelIds);
  return true;
}

/**
 * Oublie les serveurs configurés en base que le bot n'a plus rejoints.
 *
 * Le cache ne perd un serveur que sur `guildDelete` : un retrait survenu
 * pendant une coupure du gateway qui n'a pas pu reprendre sa session reste
 * au cache jusqu'au redémarrage — d'où la promesse « au redémarrage suivant »
 * des textes, la passe de nuit n'étant qu'un rattrapage de plus.
 *
 * Deux gardes avant tout effacement, irréversible : le client doit être prêt
 * (avant `clientReady`, Discord n'a encore livré aucun serveur et le cache
 * vide effacerait la configuration de tous ; prêt, un cache vide veut bien
 * dire que le bot n'est plus sur aucun serveur), et la base doit appartenir à l'application connectée
 * (`claimOwnerApplication`) — un bot lancé avec un autre jeton sur cette base,
 * un bot de développement par exemple, a un cache qui ne la décrit pas. Un serveur
 * momentanément indisponible (panne Discord) reste dans le cache, marqué
 * `available: false` : il n'est donc pas oublié.
 * @param client Client Discord connecté (`client.guilds.cache` rempli).
 * @returns Identifiants des serveurs oubliés, ou `null` si le rattrapage n'a
 *          pas été joué (client pas prêt, application inconnue, base fermée ou
 *          appartenant à une autre application) — à distinguer d'une passe
 *          qui n'a rien trouvé.
 */
export async function forgetDepartedGuilds(client: Client): Promise<string[] | null> {
  const joined = client.guilds.cache;
  if (!client.isReady()) { return null; }
  // Un processus par shard ne voit que ses serveurs : il prendrait ceux des
  // autres pour quittés. Le bot ne se partitionne pas ; s'il le fait un jour,
  // le rattrapage se tait plutôt que d'effacer la moitié du réseau.
  if ((client.shard?.count ?? 1) > 1) { return null; }
  const bdd = await getBddInstance();
  const owned = await ownsDatabase(client);
  if (owned === null) { return null; }
  if (!owned) {
    // Purge RGPD suspendue, action requise : une alerte, qui notifie.
    await sendAlert(
      client,
      "Rattrapage des serveurs quittés ignoré : cette base appartient à une autre application Discord " +
        "(si le bot a changé d'application, vider la table BotOwner).",
    );
    return null;
  }
  const departed = (await bdd.listConfiguredGuildIds()).filter((id) => !joined.has(id));
  const forgotten: string[] = [];
  for (const guildId of departed) {
    // Relu avant chaque effacement : entre la liste et ici, des `await` ont
    // pu laisser le bot être réinvité sur ce serveur (et y être reconfiguré).
    if (client.guilds.cache.has(guildId)) { continue; }
    try {
      // Journal WAL vidé une fois, à la fin de la passe de ménage.
      await eraseGuild(guildId, [], { truncateWal: false });
      forgotten.push(guildId);
    } catch (error) {
      // Le serveur nommé : un échec qui se répète chaque nuit doit dire lequel.
      await reportError(client, `forgetDepartedGuilds (serveur ${guildId})`, error);
    }
  }
  if (forgotten.length > 0) {
    // Pas « pendant un arrêt » : après une restauration, ce sont aussi des
    // serveurs quittés depuis longtemps, que la sauvegarde avait ramenés.
    await sendLog(client, `${forgotten.length} serveur(s) que le bot ne rejoint plus : configuration effacée.`);
  }
  return forgotten;
}

/**
 * Discord a-t-il dit que ce salon **n'existe plus** ?
 *
 * Seul `UnknownChannel` autorise l'effacement : un accès retiré (`MissingAccess`),
 * une limite de débit ou une coupure réseau lèvent aussi, et ne disent rien de
 * l'existence du salon — dans le doute, la ligne reste.
 * @param client Client Discord connecté.
 * @param channelId Salon absent du cache.
 * @returns `true` seulement sur un refus explicite « salon inconnu ».
 */
async function channelIsGone(client: Client, channelId: string): Promise<boolean> {
  try {
    await client.channels.fetch(channelId);
    return false;
  } catch (error) {
    return error instanceof DiscordAPIError && Number(error.code) === RESTJSONErrorCodes.UnknownChannel;
  }
}

/**
 * Retire les salons relayés des serveurs **rejoints** que Discord ne connaît
 * plus : supprimés pendant que le bot était arrêté, ils n'ont déclenché aucun
 * `channelDelete`. Les serveurs quittés relèvent de `forgetDepartedGuilds`.
 *
 * Mêmes gardes que lui : client prêt (c'est `clientReady` qui remplit les
 * caches de salons) et base appartenant à l'application connectée. Un serveur
 * marqué indisponible est sauté (son cache de salons ne le décrit pas), et un
 * salon absent du cache n'est effacé qu'après une relecture chez Discord qui
 * répond « salon inconnu » (`channelIsGone`) — le cache ne garde pas les fils
 * archivés, et toute autre erreur laisse la ligne en place.
 * @param client Client Discord connecté.
 * @returns Identifiants des salons retirés, ou `null` si le rattrapage n'a pas
 *          été joué (client pas prêt, application inconnue, autre application).
 */
export async function forgetDeletedChannels(client: Client): Promise<string[] | null> {
  if (!client.isReady()) { return null; }
  if ((await ownsDatabase(client)) !== true) { return null; }
  const bdd = await getBddInstance();
  const removed: string[] = [];
  for (const guild of client.guilds.cache.values()) {
    if (!guild.available) { continue; }
    removed.push(...await forgetGuildDeletedChannels(client, bdd, guild));
  }
  if (removed.length > 0) {
    await sendLog(client, `${removed.length} salon(s) relayé(s) supprimé(s) pendant un arrêt : retiré(s) de la base.`);
  }
  return removed;
}

/**
 * Retire les salons relayés d'un serveur rejoint que Discord ne connaît plus
 * (voir `forgetDeletedChannels`). Un retrait en échec est journalisé.
 * @param client Client Discord connecté.
 * @param bdd Base du bot.
 * @param guild Serveur disponible.
 * @returns Identifiants des salons retirés.
 */
async function forgetGuildDeletedChannels(client: Client, bdd: Bdd, guild: Guild): Promise<string[]> {
  const rows = await bdd.get(
    "ChannelPartner",
    ["id_channel"],
    {},
    { query: "id_guild = ? AND id_channel IS NOT NULL", values: [guild.id] },
  ) as { id_channel: string }[];
  const removed: string[] = [];
  for (const { id_channel: channelId } of rows) {
    if (guild.channels.cache.has(channelId)) { continue; }
    if (!(await channelIsGone(client, channelId))) { continue; }
    // `deleteChannel` ne lève pas : son échec se lit sur `success`.
    const ret = await bdd.deleteChannel(channelId);
    if (ret.success) {
      removed.push(channelId);
    } else {
      await sendLog(client, `forgetDeletedChannels: retrait du salon ${channelId} échoué : ${ret.message}`);
    }
  }
  return removed;
}

/**
 * Retire les filtres de rang des salons **disparus** qui ne sont pas relayés :
 * salon supprimé, ou serveur quitté (le filtre ne porte pas de serveur, que
 * `forgetGuild` puisse atteindre). Un filtre peut précéder `/assign-channel` :
 * celui d'un salon toujours visible reste.
 *
 * Mêmes gardes que `forgetDeletedChannels`. Un salon en cache est gardé sans
 * appel ; sinon Discord est relu : « salon inconnu » (supprimé) l'efface
 * toujours ; « accès manquant » (serveur quitté — le cache décrit tous les
 * salons d'un serveur rejoint) l'efface aussi, sauf tant qu'un serveur rejoint
 * est indisponible (panne Discord : ses salons manquent alors au cache et
 * répondraient de même) — reporté à la passe suivante, avec une alerte quand
 * le report dure depuis `STALE_RANK_DEFERRAL_ALERT_MS`, renouvelée à chaque
 * nouvelle période tant qu'il dure (compté en durée, pas en passes : le
 * démarrage et une restauration en jouent aussi). Toute autre
 * erreur le garde pour la nuit suivante. « Accès manquant » vaut aussi pour un salon que le bot ne
 * peut pas lire dans un serveur rejoint (fil privé dont il n'est pas membre) :
 * il ne pourrait pas y relayer, et ses filtres se reposent par
 * `/edit-channel-filter-rank` une fois l'accès donné.
 * @param client Client Discord connecté.
 * @returns Nombre de filtres effacés, ou `null` si le ménage n'a pas été joué.
 */
export async function forgetStaleRankFilters(client: Client, now: number = Date.now()): Promise<number | null> {
  if (!client.isReady()) { return null; }
  if ((await ownsDatabase(client)) !== true) { return null; }
  const outage = [...client.guilds.cache.values()].some((guild) => guild.available === false);
  const bdd = await getBddInstance();
  const unreachable: string[] = [];
  let deferred = 0;
  const candidates = (await bdd.listUnrelayedRankFilterChannels()).filter((id) => !client.channels.cache.has(id));
  const batch = staleRankBatch(candidates, now);
  for (const channelId of batch) {
    const state = await channelReachability(client, channelId);
    if (state === "gone" || (state === "noAccess" && !outage)) {
      unreachable.push(channelId);
    } else if (state === "noAccess") {
      deferred++;
    }
  }
  const removed = await bdd.deleteUnrelayedRankFilters(unreachable);
  if (deferred === 0) {
    resetStaleRankDeferrals();
    return removed;
  }
  staleRankDeferredSince ??= now;
  const elapsed = now - staleRankDeferredSince;
  if (elapsed >= STALE_RANK_DEFERRAL_ALERT_MS
    && (staleRankLastAlertAt === null || now - staleRankLastAlertAt >= STALE_RANK_DEFERRAL_ALERT_MS)) {
    staleRankLastAlertAt = now;
    // Effacement RGPD reporté sans fin prévisible : action requise.
    await sendAlert(
      client,
      `forgetStaleRankFilters: ${deferred} salon(s) en « accès manquant » gardé(s) depuis ${Math.floor(elapsed / DAY_MS)} jour(s) : ` +
        "un serveur rejoint reste indisponible chez Discord. Leurs filtres de rang partiront à la première passe sans panne.",
    );
  }
  return removed;
}

const DAY_MS = 24 * 60 * 60 * 1000;

/** Durée d'un report d'« accès manquant » au-delà de laquelle une alerte part (et repart). */
export const STALE_RANK_DEFERRAL_ALERT_MS = 3 * DAY_MS;

/** Appels Discord au plus, par passe, pour relire les salons à filtres de rang non relayés. */
export const STALE_RANK_FETCH_LIMIT = 1000;

/**
 * Fenêtre de salons relus par une passe : au plus `STALE_RANK_FETCH_LIMIT`
 * appels Discord (chaque refus 403/404 compte dans la limite de requêtes
 * invalides). Au-delà, la fenêtre avance d'un lot par jour (calée sur la
 * date, pas sur un compteur en mémoire qu'un redémarrage remettrait à zéro) :
 * les salons joignables, relus chaque fois, n'affament pas les autres, et
 * toute la liste (triée par identifiant) est relue en
 * `ceil(n / STALE_RANK_FETCH_LIMIT)` jours, redémarrages compris.
 * @param candidates Salons à relire, triés.
 * @param now Heure de la passe (ms).
 * @returns Les salons de la passe.
 */
export function staleRankBatch(candidates: readonly string[], now: number): string[] {
  if (candidates.length <= STALE_RANK_FETCH_LIMIT) { return [...candidates]; }
  const start = (Math.floor(now / DAY_MS) * STALE_RANK_FETCH_LIMIT) % candidates.length;
  return [...candidates.slice(start), ...candidates.slice(0, start)].slice(0, STALE_RANK_FETCH_LIMIT);
}

/** Début du report en cours (`null` : aucun salon reporté à la dernière passe). */
let staleRankDeferredSince: number | null = null;

/** Heure de la dernière alerte du report en cours. */
let staleRankLastAlertAt: number | null = null;

/** Oublie le report en cours (passe sans report, tests). */
export function resetStaleRankDeferrals(): void {
  staleRankDeferredSince = null;
  staleRankLastAlertAt = null;
}

/**
 * Ce que Discord dit d'un salon absent du cache.
 * @param client Client Discord connecté.
 * @param channelId Salon absent du cache.
 * @returns `"gone"` sur « salon inconnu », `"noAccess"` sur « accès
 *   manquant », `null` s'il répond ou sur toute autre erreur.
 */
async function channelReachability(client: Client, channelId: string): Promise<"gone" | "noAccess" | null> {
  try {
    await client.channels.fetch(channelId);
    return null;
  } catch (error) {
    if (!(error instanceof DiscordAPIError)) { return null; }
    const code = Number(error.code);
    if (code === RESTJSONErrorCodes.UnknownChannel) { return "gone"; }
    return code === RESTJSONErrorCodes.MissingAccess ? "noAccess" : null;
  }
}

/**
 * Les ménages (voir l'en-tête du module), dans l'ordre. Chacun signale son propre échec sans priver
 * les autres de passer ; la fonction ne lève jamais.
 * @param client Client Discord connecté.
 */
export function runDataRetention(client: Client): Promise<void> {
  // Une passe à la fois : démarrage, nuit et restauration peuvent se croiser.
  // Un appel pendant une passe la rejoint, puis en relance une (la
  // restauration a pu ramener des lignes que la passe en cours a déjà lues).
  if (running) {
    rerunRequested = true;
    return running;
  }
  running = (async () => {
    try {
      do {
        rerunRequested = false;
        await runDataRetentionOnce(client);
      } while (rerunRequested);
    } finally {
      running = null;
    }
  })();
  return running;
}

let running: Promise<void> | null = null;
let rerunRequested = false;

/**
 * Ménage des lignes orphelines (`Bdd.purgeRelayOrphans`, puis
 * `forgetStaleRankFilters`) ; chaque échec est signalé sans priver l'autre.
 * @param client Client Discord connecté.
 * @returns Le décompte pour la ligne du journal pm2.
 */
async function purgeOrphanRows(client: Client): Promise<string> {
  let orphans: string = "échec";
  try {
    orphans = `${await (await getBddInstance()).purgeRelayOrphans()} service(s) d'annonce`;
  } catch (error) {
    await reportError(client, "purgeRelayOrphans", error);
  }
  let rankFilters: string = "échec";
  try {
    const removed = await forgetStaleRankFilters(client);
    rankFilters = removed === null ? "non jouée" : String(removed);
  } catch (error) {
    await reportError(client, "forgetStaleRankFilters", error);
  }
  return `${orphans}, filtres de rang de salons disparus : ${rankFilters}`;
}

/**
 * Une passe de tous les ménages (voir `runDataRetention`).
 * @param client Client Discord connecté.
 */
async function runDataRetentionOnce(client: Client): Promise<void> {
  let relays = "échec";
  try {
    await manageMsgExpiration(client);
    relays = "jouée";
  } catch (error) {
    await reportError(client, "manageMsgExpiration", error);
  }
  // Avant le repli : les lignes repliées cette nuit le sont déjà ramenées.
  let legacy = "échec";
  try {
    legacy = String(await (await getBddInstance()).normalizeLegacyActivityDetails());
  } catch (error) {
    await reportError(client, "normalizeLegacyActivityDetails", error);
  }
  const anonymized = await anonymizeOldActivity(client);
  let forgotten: string = "échec";
  try {
    const result = await forgetDepartedGuilds(client);
    forgotten = result === null ? "non joué" : String(result.length);
  } catch (error) {
    await reportError(client, "forgetDepartedGuilds", error);
  }
  let channels: string = "échec";
  try {
    const result = await forgetDeletedChannels(client);
    channels = result === null ? "non joué" : String(result.length);
  } catch (error) {
    await reportError(client, "forgetDeletedChannels", error);
  }
  let feed: string = "échec";
  try {
    feed = String(await purgeOldFeedEvents(FEED_EVENT_RETENTION_DAYS));
  } catch (error) {
    await reportError(client, "purgeOldFeedEvents", error);
  }
  let staffLogs: string = "échec";
  try {
    const result = await purgeStaffLogs(client);
    staffLogs = result === null ? "non joué" : String(result);
  } catch (error) {
    await reportError(client, "purgeStaffLogs", error);
  }
  let banNotices: string = "échec";
  try {
    banNotices = String(await retryBanNoticeWithdrawals(client));
  } catch (error) {
    await reportError(client, "retryBanNoticeWithdrawals", error);
  }
  const orphans = await purgeOrphanRows(client);
  let absences: string = "échec";
  try {
    absences = String(await (await getBddInstance()).purgeEndedAbsences(parisDateString(new Date())));
  } catch (error) {
    await reportError(client, "purgeEndedAbsences", error);
  }
  // Ne lève jamais.
  const rollbacks = await purgeOldRollbacks();
  // Après les effacements de la passe : leur ancienne image ne reste pas
  // dans le journal WAL (voir `Bdd.truncateWal`).
  let wal = "échec";
  try {
    wal = (await (await getBddInstance()).truncateWal()) ? "vidé" : "partiel";
  } catch (error) {
    await reportError(client, "truncateWal", error);
  }
  // Une ligne par passage dans les journaux du serveur (pm2) : une nuit à
  // zéro se distingue ainsi d'un ménage qui n'a pas tourné. Aucun identifiant.
  console.log(
    `[data-retention] purge des relais : ${relays}, textes libres ramenés aux choix : ${legacy}, auteurs anonymisés : ${anonymized ?? "échec"}, ` +
      `serveurs oubliés : ${forgotten}, salons retirés : ${channels}, évènements du fil purgés : ${feed}, ` +
      `messages du journal du staff purgés : ${staffLogs}, avis d'exclusion retirés : ${banNotices}, absences terminées purgées : ${absences}, lignes orphelines purgées : ${orphans}, copies de restauration purgées : ${rollbacks}, journal WAL : ${wal}`,
  );
}
