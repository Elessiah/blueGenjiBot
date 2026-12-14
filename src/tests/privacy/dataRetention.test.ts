import test from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { DiscordAPIError, type Client } from "discord.js";
import { RESTJSONErrorCodes } from "discord-api-types/v10";

const TMP_DB = path.join(os.tmpdir(), `bgenji-retention-${randomUUID()}.sqlite`);
process.env.BDD_PATH = TMP_DB;

import { getBddInstance, closeBddInstance, resetBddInstance } from "../../bdd/Bdd.js";
import { ACTIVITY_AUTHOR_RETENTION_DAYS } from "../../privacy/retentionPeriods.js";
import {
  anonymizeOldActivity,
  eraseGuild,
  eraseLeftGuild,
  forgetDeletedChannels,
  forgetDepartedGuilds,
  forgetStaleRankFilters,
  resetStaleRankDeferrals,
  STALE_RANK_FETCH_LIMIT,
  staleRankBatch,
  runDataRetention,
  STALE_RANK_DEFERRAL_ALERT_MS,
} from "../../privacy/dataRetention.js";
import { formatPlayerStats } from "../../commandsHandlers/statsPlayer.js";
import { _resetServer } from "../../commandsHandlers/services/resetServer.js";
import { _resetChannel } from "../../commandsHandlers/services/resetChannel.js";

const logs: string[] = [];
/** `flags` de chaque envoi au salon de supervision (`null` : notifie). */
const channelFlags: unknown[] = [];

/** Client minimal : `sendLog` écrit au propriétaire et au salon d'administration. */
function fakeClient(joinedGuildIds: string[], applicationId = "app-prod", ready = true): Client {
  return {
    isReady: () => ready,
    application: { id: applicationId },
    user: { id: `user-of-${applicationId}` },
    guilds: { cache: new Map(joinedGuildIds.map((id) => [id, { id }])) },
    users: { fetch: async () => ({ send: async (msg: string | { content: string }) => { logs.push(typeof msg === "string" ? msg : msg.content); return { id: "m1" }; } }) },
    channels: { cache: new Map(), fetch: async () => ({ send: async (msg: string | { content: string; flags?: unknown }) => {
      logs.push(typeof msg === "string" ? msg : msg.content);
      if (typeof msg !== "string") channelFlags.push(msg.flags ?? null);
      return { id: "m2" };
    } }) },
  } as unknown as Client;
}

async function count(sql: string, values: unknown[] = []): Promise<number> {
  const bdd = await getBddInstance();
  const rows = await bdd.raw<{ n: number }>(sql, values);
  return Number(rows[0].n);
}

async function seedGuild(guildId: string, channelId: string): Promise<void> {
  const bdd = await getBddInstance();
  await bdd.raw("INSERT INTO ChannelPartner (id_channel, id_guild) VALUES (?, ?)", [channelId, guildId]);
  await bdd.raw("INSERT INTO ChannelPartnerRank (id_channel, id_rank) VALUES (?, 1)", [channelId]);
  await bdd.raw("INSERT INTO RefereeRole (id_guild, id_role, set_by) VALUES (?, 'role-ref', 'admin-1')", [guildId]);
}

test("une table UserLink existante est supprimée à l'ouverture de la base", async () => {
  // Base d'avant le retrait de `/link` : la table existe et porte des lignes.
  const before = await getBddInstance();
  await before.raw("CREATE TABLE IF NOT EXISTS UserLink (id_user TEXT PRIMARY KEY, code TEXT NOT NULL, expires_at DATETIME NOT NULL, linked_at DATETIME)");
  await before.raw("INSERT INTO UserLink (id_user, code, expires_at) VALUES ('u1', '123456', DATETIME('now'))");
  // Préférence du module `oauth`, retiré avec `/link`.
  await before.raw("INSERT INTO ServerModule (id_guild, module_key, enabled) VALUES ('g-oauth', 'oauth', 1)");
  assert.equal(
    await count("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name = 'UserLink'"),
    1,
  );
  await resetBddInstance();
  assert.equal(
    await count("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name = 'UserLink'"),
    0,
  );
  assert.equal(await count("SELECT COUNT(*) AS n FROM ServerModule WHERE module_key = 'oauth'"), 0);
  // Réglage de connexion rejoué à l'ouverture.
  assert.equal(await count("SELECT secure_delete AS n FROM pragma_secure_delete"), 1);
});

test("deleteGuildChannels continue après un salon en échec et nomme l'échec", async () => {
  await seedGuild("g-chan", "c-chan-1");
  const bdd = await getBddInstance();
  await bdd.raw("INSERT INTO ChannelPartner (id_channel, id_guild) VALUES ('c-chan-2', 'g-chan')");
  const original = bdd.deleteChannelServices;
  bdd.deleteChannelServices = async (id: string) =>
    id === "c-chan-1" ? { success: false, message: "busy c-chan-1" } : original.call(bdd, id);
  let removal;
  try {
    removal = await bdd.deleteGuildChannels("g-chan");
  } finally {
    bdd.deleteChannelServices = original;
  }
  assert.equal(removal.success, false);
  assert.equal(removal.found, 2);
  assert.match(removal.message, /busy c-chan-1/);
  assert.equal(await count("SELECT COUNT(*) AS n FROM ChannelPartner WHERE id_channel = 'c-chan-2'"), 0);
  await bdd.forgetGuild("g-chan");
  await bdd.deleteGuildChannels("g-chan");
});

test("_resetServer réussit même quand Discord ne connaît plus le serveur", async () => {
  await seedGuild("g-left", "c-left");
  const client = {
    ...fakeClient(["g-stay"]),
    guilds: { cache: new Map(), fetch: async () => { throw new Error("Unknown Guild"); } },
  } as unknown as Client;
  const ret = await _resetServer(client, "g-left");
  assert.equal(ret.success, true);
  assert.equal(await count("SELECT COUNT(*) AS n FROM ChannelPartner WHERE id_guild = 'g-left'"), 0);
  await (await getBddInstance()).forgetGuild("g-left");
});

test("scrims et recherches de plus de 30 jours sont repliés en nombres, sans auteur", async () => {
  const bdd = await getBddInstance();
  await bdd.raw("INSERT INTO Scrim (id_author, game, level, id_guild, date) VALUES ('u-old', 'MR', '3', 'g1', DATETIME('now', '-31 days'))");
  await bdd.raw("INSERT INTO Scrim (id_author, game, level, id_guild, date) VALUES ('u-new', 'MR', '3', 'g1', DATETIME('now', '-29 days'))");
  await bdd.raw("INSERT INTO Recrute (id_author, role, id_guild, date) VALUES ('u-old', 'TANK', 'g1', DATETIME('now', '-40 days'))");

  const anonymized = await anonymizeOldActivity(fakeClient(["g1"]));
  assert.equal(anonymized, 2);
  assert.equal(await count("SELECT COUNT(*) AS n FROM Scrim WHERE id_author = 'u-old'"), 0);
  assert.equal(await count("SELECT COUNT(*) AS n FROM Recrute WHERE id_author = 'u-old'"), 0);
  assert.equal(await count("SELECT COUNT(*) AS n FROM Scrim WHERE id_author = 'u-new'"), 1);
  // Repliées : plus aucune ligne ancienne, seulement des nombres par jour.
  assert.equal(await count("SELECT COUNT(*) AS n FROM Scrim WHERE date < DATETIME('now', '-30 days')"), 0);
  assert.equal(await count("SELECT COALESCE(SUM(count), 0) AS n FROM ActivityDaily WHERE kind = 'scrim' AND id_guild = 'g1' AND detail = '3'"), 1);
  assert.equal(await count("SELECT COALESCE(SUM(count), 0) AS n FROM ActivityDaily WHERE kind = 'recrute' AND detail = 'TANK'"), 1);
  // Les compteurs par serveur ne perdent rien : lignes récentes + nombres repliés.
  assert.equal(
    await count("SELECT (SELECT COUNT(*) FROM Scrim WHERE id_guild = 'g1') + (SELECT SUM(count) FROM ActivityDaily WHERE kind = 'scrim' AND id_guild = 'g1') AS n"),
    2,
  );
  // Idempotent : rien n'est replié deux fois.
  assert.equal(await anonymizeOldActivity(fakeClient(["g1"])), 0);
});

test("la fenêtre d'anonymisation est celle de /stats", () => {
  assert.equal(ACTIVITY_AUTHOR_RETENTION_DAYS, 30);
  const message = formatPlayerStats({ messages: 4, scrims: 2, recherches: 1 });
  assert.match(message, /Messages partenaires \(7 derniers jours\) : 4/);
  assert.match(message, /Scrims proposes \(30 derniers jours\) : 2/);
  assert.match(message, /Recherches \(30 derniers jours\) : 1/);
  assert.doesNotMatch(message, /30j/);
});

test("un serveur quitté pendant l'arrêt est oublié au démarrage, les autres restent", async () => {
  await seedGuild("g-gone", "c-gone");
  await seedGuild("g-stay", "c-stay");
  const bdd = await getBddInstance();
  await bdd.raw("INSERT INTO ServerModule (id_guild, module_key, enabled) VALUES ('g-orphan', 'scrims', 0)");

  logs.length = 0;
  const forgotten = await forgetDepartedGuilds(fakeClient(["g-stay"]));
  assert.deepEqual([...(forgotten ?? [])].sort(), ["g-gone", "g-orphan"]);
  assert.equal(await count("SELECT COUNT(*) AS n FROM ChannelPartner WHERE id_guild = 'g-gone'"), 0);
  assert.equal(await count("SELECT COUNT(*) AS n FROM ChannelPartnerRank WHERE id_channel = 'c-gone'"), 0);
  assert.equal(await count("SELECT COUNT(*) AS n FROM RefereeRole WHERE id_guild = 'g-gone'"), 0);
  // Reste d'un `forgetGuild` partiel : une seule table encore peuplée.
  assert.equal(await count("SELECT COUNT(*) AS n FROM ServerModule WHERE id_guild = 'g-orphan'"), 0);
  assert.equal(await count("SELECT COUNT(*) AS n FROM ChannelPartner WHERE id_guild = 'g-stay'"), 1);
  assert.equal(await count("SELECT COUNT(*) AS n FROM RefereeRole WHERE id_guild = 'g-stay'"), 1);
  assert.ok(logs.some((line) => line.includes("2 serveur(s) que le bot ne rejoint plus")));
});

test("un identifiant de serveur NULL n'est jamais compté comme oublié", async () => {
  const bdd = await getBddInstance();
  await bdd.raw("INSERT INTO RefereeRole (id_guild, id_role, set_by) VALUES (NULL, 'role-x', 'admin-1')");
  assert.equal((await bdd.listConfiguredGuildIds()).includes("null"), false);
  assert.deepEqual(await forgetDepartedGuilds(fakeClient(["g-stay"])), []);
});

test("eraseGuild retire les salons relayés même si l'oubli de la configuration échoue", async () => {
  await seedGuild("g-partial", "c-partial");
  const bdd = await getBddInstance();
  const original = bdd.forgetGuild;
  bdd.forgetGuild = async () => { throw new Error("SQLITE_BUSY"); };
  try {
    await assert.rejects(eraseGuild("g-partial"), /SQLITE_BUSY/);
  } finally {
    bdd.forgetGuild = original;
  }
  assert.equal(await count("SELECT COUNT(*) AS n FROM ChannelPartner WHERE id_guild = 'g-partial'"), 0);
  // La configuration restée en place est reprise par le rattrapage suivant.
  assert.equal(await count("SELECT COUNT(*) AS n FROM RefereeRole WHERE id_guild = 'g-partial'"), 1);
  assert.deepEqual(await forgetDepartedGuilds(fakeClient(["g-stay"])), ["g-partial"]);
  assert.equal(await count("SELECT COUNT(*) AS n FROM RefereeRole WHERE id_guild = 'g-partial'"), 0);
});

test("le rattrapage n'efface rien pour une autre application Discord que celle de la base", async () => {
  for (const id of ["g-a", "g-b", "g-c", "g-d"]) {
    await seedGuild(id, `c-${id}`);
  }
  // La base appartient à l'application de production, quel que soit l'ordre des tests.
  assert.equal(await (await getBddInstance()).claimOwnerApplication("app-prod"), true);
  logs.length = 0;
  // Bot de développement lancé sur la base de production : son cache ne la décrit pas.
  assert.equal(await forgetDepartedGuilds(fakeClient(["g-dev"], "app-dev")), null);
  assert.equal(await count("SELECT COUNT(*) AS n FROM ChannelPartner WHERE id_guild IN ('g-a', 'g-b', 'g-c', 'g-d', 'g-stay')"), 5);
  assert.ok(logs.some((line) => line.includes("autre application")));
  assert.deepEqual(channelFlags.slice(-1), [null], "une alerte : notifie");
  // L'application propriétaire, elle, rattrape tout l'arriéré d'un coup.
  const forgotten = await forgetDepartedGuilds(fakeClient(["g-stay"]));
  assert.deepEqual([...(forgotten ?? [])].sort(), ["g-a", "g-b", "g-c", "g-d"]);
});

test("runDataRetention ne lève pas quand un ménage échoue, et les suivants passent", async () => {
  await seedGuild("g-after-failure", "c-after-failure");
  const bdd = await getBddInstance();
  const original = bdd.anonymizeActivityAuthors;
  bdd.anonymizeActivityAuthors = async () => { throw new Error("boom"); };
  try {
    await runDataRetention(fakeClient(["g-stay"]));
  } finally {
    bdd.anonymizeActivityAuthors = original;
  }
  // Le rattrapage des serveurs, qui suit l'anonymisation en échec, a bien joué.
  assert.equal(await count("SELECT COUNT(*) AS n FROM ChannelPartner WHERE id_guild = 'g-after-failure'"), 0);
  assert.equal(await count("SELECT COUNT(*) AS n FROM RefereeRole WHERE id_guild = 'g-after-failure'"), 0);
});

test("un salon partenaire sans identifiant est bien retiré avec son serveur", async () => {
  const bdd = await getBddInstance();
  await bdd.raw("INSERT INTO ChannelPartner (id_channel, id_guild) VALUES (NULL, 'g-null-chan')");
  const removal = await bdd.deleteGuildChannels("g-null-chan");
  assert.equal(removal.success, true);
  assert.equal(await count("SELECT COUNT(*) AS n FROM ChannelPartner WHERE id_guild = 'g-null-chan'"), 0);
});

test("channelDelete d'un salon jamais relayé n'écrit rien au journal", async () => {
  logs.length = 0;
  const ret = await _resetChannel(fakeClient(["g-stay"]), "c-never-relayed");
  assert.equal(ret.success, true);
  assert.deepEqual(logs, []);
});

test("les filtres de rang d'un salon pas encore relayé survivent au ménage", async () => {
  const bdd = await getBddInstance();
  await bdd.raw("INSERT INTO ChannelPartnerRank (id_channel, id_rank) VALUES ('c-future', 1)");
  await runDataRetention(fakeClient(["g-stay"]));
  assert.equal(await count("SELECT COUNT(*) AS n FROM ChannelPartnerRank WHERE id_channel = 'c-future'"), 1);
});

test("deux passes simultanées n'en font qu'une, puis une relance", async () => {
  const client = fakeClient(["g-stay"]);
  const first = runDataRetention(client);
  const second = runDataRetention(client);
  assert.equal(first, second);
  await first;
  // Terminée : un appel suivant lance une passe neuve.
  const third = runDataRetention(client);
  assert.notEqual(third, first);
  await third;
});

test("guildDelete d'une autre application n'efface pas le serveur", async () => {
  await seedGuild("g-shared", "c-shared");
  assert.equal(await eraseLeftGuild(fakeClient(["g-stay"], "app-dev"), "g-shared"), false);
  assert.equal(await count("SELECT COUNT(*) AS n FROM ChannelPartner WHERE id_guild = 'g-shared'"), 1);
  assert.equal(await eraseLeftGuild(fakeClient(["g-stay"]), "g-shared"), true);
  assert.equal(await count("SELECT COUNT(*) AS n FROM ChannelPartner WHERE id_guild = 'g-shared'"), 0);
});

test("eraseLeftGuild_unrelayedChannelOfLeftGuild_rankFiltersErased", async () => {
  const bdd = await getBddInstance();
  await bdd.raw("INSERT INTO ChannelPartnerRank (id_channel, id_rank) VALUES ('c-left-unrelayed', 1), ('c-elsewhere', 1)");

  const erased = await eraseLeftGuild(fakeClient(["g-stay"]), "g-left-ranks", ["c-left-unrelayed"]);

  assert.equal(erased, true);
  assert.equal(await count("SELECT COUNT(*) AS n FROM ChannelPartnerRank WHERE id_channel = 'c-left-unrelayed'"), 0);
  assert.equal(await count("SELECT COUNT(*) AS n FROM ChannelPartnerRank WHERE id_channel = 'c-elsewhere'"), 1);
  await bdd.raw("DELETE FROM ChannelPartnerRank WHERE id_channel = 'c-elsewhere'");
});

test("eraseLeftGuild_otherApplication_rankFiltersKept", async () => {
  const bdd = await getBddInstance();
  await bdd.raw("INSERT INTO ChannelPartnerRank (id_channel, id_rank) VALUES ('c-left-dev', 1)");

  const erased = await eraseLeftGuild(fakeClient(["g-stay"], "app-dev"), "g-left-dev", ["c-left-dev"]);

  assert.equal(erased, false);
  assert.equal(await count("SELECT COUNT(*) AS n FROM ChannelPartnerRank WHERE id_channel = 'c-left-dev'"), 1);
  await bdd.raw("DELETE FROM ChannelPartnerRank WHERE id_channel = 'c-left-dev'");
});

test("eraseGuild_withChannelIds_erasesUnrelayedRankFilters", async () => {
  await seedGuild("g-erase-ranks", "c-erase-relayed");
  await (await getBddInstance()).raw("INSERT INTO ChannelPartnerRank (id_channel, id_rank) VALUES ('c-erase-unrelayed', 1), ('c-erase-elsewhere', 1)");

  await eraseGuild("g-erase-ranks", ["c-erase-unrelayed"]);

  assert.equal(await count("SELECT COUNT(*) AS n FROM ChannelPartnerRank WHERE id_channel IN ('c-erase-unrelayed', 'c-erase-relayed')"), 0);
  assert.equal(await count("SELECT COUNT(*) AS n FROM ChannelPartnerRank WHERE id_channel = 'c-erase-elsewhere'"), 1);
  await (await getBddInstance()).raw("DELETE FROM ChannelPartnerRank WHERE id_channel = 'c-erase-elsewhere'");
});

test("eraseGuild_rankFilterStepFails_otherStepsRunThenThrows", async () => {
  await seedGuild("g-rank-fail", "c-rank-fail");
  const bdd = await getBddInstance();
  const original = bdd.deleteUnrelayedRankFilters;
  bdd.deleteUnrelayedRankFilters = async () => { throw new Error("SQLITE_BUSY"); };
  try {
    await assert.rejects(eraseGuild("g-rank-fail", ["c-rank-fail-unrelayed"]), /SQLITE_BUSY/);
  } finally {
    bdd.deleteUnrelayedRankFilters = original;
  }

  assert.equal(await count("SELECT COUNT(*) AS n FROM ChannelPartner WHERE id_guild = 'g-rank-fail'"), 0);
  assert.equal(await count("SELECT COUNT(*) AS n FROM RefereeRole WHERE id_guild = 'g-rank-fail'"), 0);
});

test("eraseGuild_afterErasure_walTruncated", async () => {
  await seedGuild("g-wal", "c-wal");
  const bdd = await getBddInstance();
  const original = bdd.truncateWal;
  let truncations = 0;
  bdd.truncateWal = async () => { truncations += 1; return true; };
  try {
    await eraseGuild("g-wal");
  } finally {
    bdd.truncateWal = original;
  }

  assert.equal(truncations, 1);
});

test("eraseGuild_truncateWalFalse_noTruncation", async () => {
  await seedGuild("g-no-wal", "c-no-wal");
  const bdd = await getBddInstance();
  const original = bdd.truncateWal;
  let truncations = 0;
  bdd.truncateWal = async () => { truncations += 1; return true; };
  try {
    await eraseGuild("g-no-wal", [], { truncateWal: false });
  } finally {
    bdd.truncateWal = original;
  }

  assert.equal(truncations, 0);
});

test("eraseGuild_truncationPartial_warnsInPm2", async () => {
  await seedGuild("g-wal-partial", "c-wal-partial");
  const bdd = await getBddInstance();
  const original = bdd.truncateWal;
  const warnings: string[] = [];
  const warn = console.warn;
  bdd.truncateWal = async () => false;
  console.warn = (line: string) => { warnings.push(String(line)); };
  try {
    await eraseGuild("g-wal-partial");
  } finally {
    bdd.truncateWal = original;
    console.warn = warn;
  }

  assert.equal(warnings.filter((line) => line.includes("journal WAL non vidé")).length, 1);
});

test("runDataRetention_endOfPass_walTruncatedAndReported", async () => {
  const lines: string[] = [];
  const log = console.log;
  console.log = (line: string) => { lines.push(String(line)); };
  try {
    await runDataRetention(fakeClient(["g-stay"]));
  } finally {
    console.log = log;
  }

  const summary = lines.find((line) => line.startsWith("[data-retention]")) ?? "";
  assert.match(summary, /journal WAL : vidé/);
});

test("un client pas encore prêt n'efface rien", async () => {
  assert.equal(await forgetDepartedGuilds(fakeClient([], "app-prod", false)), null);
  assert.equal(await count("SELECT COUNT(*) AS n FROM ChannelPartner WHERE id_guild = 'g-stay'"), 1);
});

/** Erreur discord.js portant le code donné, comme celles de `channels.fetch`. */
function apiError(code: number): DiscordAPIError {
  return new DiscordAPIError({ code, message: "test" }, code, 404, "GET", "https://discord.test", {});
}

/**
 * Client dont un serveur rejoint expose un cache de salons. `fetch` lève
 * « salon inconnu » pour `gone`, « accès manquant » pour `hidden`,
 * « permissions manquantes » pour `forbidden`, et rend un
 * salon où `sendLog` peut écrire pour tout le reste.
 */
function channelClient(
  guildId: string,
  cachedChannelIds: string[],
  {
    gone = [] as string[],
    hidden = [] as string[],
    forbidden = [] as string[],
    available = true,
    applicationId = "app-prod",
    ready = true,
  } = {},
): Client {
  const fetched: string[] = [];
  return {
    isReady: () => ready,
    application: { id: applicationId },
    user: { id: `user-of-${applicationId}` },
    guilds: {
      cache: new Map([[guildId, { id: guildId, available, channels: { cache: new Map(cachedChannelIds.map((id) => [id, { id }])) } }]]),
    },
    users: { fetch: async () => ({ send: async (msg: string | { content: string }) => { logs.push(typeof msg === "string" ? msg : msg.content); return { id: "m1" }; } }) },
    channels: {
      fetched,
      cache: new Map(cachedChannelIds.map((id) => [id, { id }])),
      fetch: async (id: string) => {
        fetched.push(id);
        if (gone.includes(id)) { throw apiError(RESTJSONErrorCodes.UnknownChannel); }
        if (hidden.includes(id)) { throw apiError(RESTJSONErrorCodes.MissingAccess); }
        if (forbidden.includes(id)) { throw apiError(RESTJSONErrorCodes.MissingPermissions); }
        return { id, send: async (msg: string | { content: string }) => { logs.push(typeof msg === "string" ? msg : msg.content); return { id: "m2" }; } };
      },
    },
  } as unknown as Client;
}

async function addPartnerChannel(guildId: string, channelId: string): Promise<void> {
  const bdd = await getBddInstance();
  await bdd.raw("INSERT INTO ChannelPartner (id_channel, id_guild) VALUES (?, ?)", [channelId, guildId]);
}

async function partnerChannelCount(channelId: string): Promise<number> {
  return count("SELECT COUNT(*) AS n FROM ChannelPartner WHERE id_channel = ?", [channelId]);
}

test("un salon relayé supprimé pendant l'arrêt est retiré, ses voisins restent", async () => {
  await seedGuild("g-chan", "c-alive");
  await addPartnerChannel("g-chan", "c-deleted");
  const bdd = await getBddInstance();
  await bdd.raw("INSERT INTO ChannelPartnerRank (id_channel, id_rank) VALUES ('c-deleted', 2)");
  logs.length = 0;
  const removed = await forgetDeletedChannels(channelClient("g-chan", ["c-alive"], { gone: ["c-deleted"] }));
  assert.deepEqual(removed, ["c-deleted"]);
  assert.equal(await partnerChannelCount("c-deleted"), 0);
  assert.equal(await count("SELECT COUNT(*) AS n FROM ChannelPartnerRank WHERE id_channel = 'c-deleted'"), 0);
  assert.equal(await partnerChannelCount("c-alive"), 1);
  // La configuration du serveur, elle, n'est pas touchée : il est toujours rejoint.
  assert.equal(await count("SELECT COUNT(*) AS n FROM RefereeRole WHERE id_guild = 'g-chan'"), 1);
  assert.ok(logs.some((line) => line.includes("1 salon(s) relayé(s) supprimé(s)")));
});

test("un salon absent du cache mais injoignable pour une autre raison est gardé", async () => {
  await seedGuild("g-hidden", "c-hidden");
  await addPartnerChannel("g-hidden", "c-thread");
  // `c-thread` : fil archivé, absent du cache mais rendu par Discord.
  const removed = await forgetDeletedChannels(channelClient("g-hidden", [], { hidden: ["c-hidden"] }));
  assert.deepEqual(removed, []);
  assert.equal(await partnerChannelCount("c-hidden"), 1);
  assert.equal(await partnerChannelCount("c-thread"), 1);
});

test("un salon présent dans le cache n'est pas relu chez Discord", async () => {
  await seedGuild("g-cached", "c-cached");
  const client = channelClient("g-cached", ["c-cached"]);
  assert.deepEqual(await forgetDeletedChannels(client), []);
  assert.deepEqual((client.channels as unknown as { fetched: string[] }).fetched, []);
});

test("rien n'est retiré d'un serveur indisponible, d'un client pas prêt ou d'une autre application", async () => {
  await seedGuild("g-guarded", "c-guarded");
  assert.deepEqual(await forgetDeletedChannels(channelClient("g-guarded", [], { gone: ["c-guarded"], available: false })), []);
  assert.equal(await forgetDeletedChannels(channelClient("g-guarded", [], { gone: ["c-guarded"], ready: false })), null);
  assert.equal(
    await forgetDeletedChannels(channelClient("g-guarded", [], { gone: ["c-guarded"], applicationId: "app-dev" })),
    null,
  );
  assert.equal(await partnerChannelCount("c-guarded"), 1);
});

async function addRankFilter(channelId: string): Promise<void> {
  const bdd = await getBddInstance();
  await bdd.raw("INSERT INTO ChannelPartnerRank (id_channel, id_rank) VALUES (?, 1)", [channelId]);
}

async function rankFilterCount(channelId: string): Promise<number> {
  return count("SELECT COUNT(*) AS n FROM ChannelPartnerRank WHERE id_channel = ?", [channelId]);
}

test("forgetStaleRankFilters_unknownChannel_deletesItsFilters", async () => {
  await addRankFilter("r-deleted");

  const removed = await forgetStaleRankFilters(channelClient("g-rank", [], { gone: ["r-deleted"] }));

  assert.equal(removed, 1);
  assert.equal(await rankFilterCount("r-deleted"), 0);
});

test("forgetStaleRankFilters_missingAccessAfterGuildLeft_deletesItsFilters", async () => {
  await addRankFilter("r-left-guild");

  const removed = await forgetStaleRankFilters(channelClient("g-rank", [], { hidden: ["r-left-guild"] }));

  assert.equal(removed, 1);
  assert.equal(await rankFilterCount("r-left-guild"), 0);
});

test("forgetStaleRankFilters_cachedChannel_keptWithoutAskingDiscord", async () => {
  await addRankFilter("r-cached");
  const client = channelClient("g-rank", ["r-cached"], { gone: ["r-cached"] });

  const removed = await forgetStaleRankFilters(client);

  assert.equal(removed, 0);
  assert.equal(await rankFilterCount("r-cached"), 1);
  assert.equal((client.channels as unknown as { fetched: string[] }).fetched.includes("r-cached"), false);
  await (await getBddInstance()).raw("DELETE FROM ChannelPartnerRank WHERE id_channel = 'r-cached'");
});

test("forgetStaleRankFilters_otherDiscordError_kept", async () => {
  await addRankFilter("r-forbidden");

  const removed = await forgetStaleRankFilters(channelClient("g-rank", [], { forbidden: ["r-forbidden"] }));

  assert.equal(removed, 0);
  assert.equal(await rankFilterCount("r-forbidden"), 1);
  await (await getBddInstance()).raw("DELETE FROM ChannelPartnerRank WHERE id_channel = 'r-forbidden'");
});

test("forgetStaleRankFilters_channelStillExists_kept", async () => {
  // Fil archivé : absent du cache, mais rendu par Discord.
  await addRankFilter("r-archived-thread");

  const removed = await forgetStaleRankFilters(channelClient("g-rank", []));

  assert.equal(removed, 0);
  assert.equal(await rankFilterCount("r-archived-thread"), 1);
  await (await getBddInstance()).raw("DELETE FROM ChannelPartnerRank WHERE id_channel = 'r-archived-thread'");
});

test("forgetStaleRankFilters_relayedChannel_notTouched", async () => {
  await addPartnerChannel("g-rank", "r-relayed");
  await addRankFilter("r-relayed");
  const client = channelClient("g-rank", [], { gone: ["r-relayed"] });

  const removed = await forgetStaleRankFilters(client);

  assert.equal(removed, 0);
  assert.equal(await rankFilterCount("r-relayed"), 1);
  assert.equal((client.channels as unknown as { fetched: string[] }).fetched.includes("r-relayed"), false);
});

const DAY = 24 * 60 * 60 * 1000;
const DAY_0 = Date.UTC(2026, 11, 14, 3);
const DAY_1 = DAY_0 + DAY;

test("forgetStaleRankFilters_moreChannelsThanLimit_boundedFetchesThenNextDay", async () => {
  await (await getBddInstance()).raw("DELETE FROM ChannelPartnerRank");
  const ids = Array.from({ length: STALE_RANK_FETCH_LIMIT + 30 }, (_, i) => `r-cap-${String(i).padStart(4, "0")}`);
  for (const id of ids) { await addRankFilter(id); }
  const client = channelClient("g-rank", [], { gone: ids });

  const first = await forgetStaleRankFilters(client, DAY_0);
  const fetchedFirst = (client.channels as unknown as { fetched: string[] }).fetched.length;
  const second = await forgetStaleRankFilters(client, DAY_1);

  assert.equal(first, STALE_RANK_FETCH_LIMIT);
  assert.equal(fetchedFirst, STALE_RANK_FETCH_LIMIT);
  assert.equal(second, 30);
  assert.equal(await count("SELECT COUNT(*) AS n FROM ChannelPartnerRank WHERE id_channel LIKE 'r-cap-%'"), 0);
});

test("forgetStaleRankFilters_reachableChannelsOverLimit_doNotStarveTheOthers", async () => {
  await (await getBddInstance()).raw("DELETE FROM ChannelPartnerRank");
  // STALE_RANK_FETCH_LIMIT salons joignables (relus chaque nuit), puis 5 supprimés derrière eux.
  const reachable = Array.from({ length: STALE_RANK_FETCH_LIMIT }, (_, i) => `r-live-${String(i).padStart(4, "0")}`);
  const gone = Array.from({ length: 5 }, (_, i) => `r-zzgone-${i}`);
  for (const id of [...reachable, ...gone]) { await addRankFilter(id); }
  const client = channelClient("g-rank", [], { gone });

  const removedDay0 = await forgetStaleRankFilters(client, DAY_0);
  const removedDay1 = await forgetStaleRankFilters(client, DAY_1);

  assert.equal((removedDay0 ?? 0) + (removedDay1 ?? 0), 5);
  assert.equal(await count("SELECT COUNT(*) AS n FROM ChannelPartnerRank WHERE id_channel LIKE 'r-zzgone-%'"), 0);
  await (await getBddInstance()).raw("DELETE FROM ChannelPartnerRank WHERE id_channel LIKE 'r-live-%'");
});

test("staleRankBatch_candidatesAtLimit_returnsAll", () => {
  const ids = Array.from({ length: STALE_RANK_FETCH_LIMIT }, (_, i) => `c-${String(i).padStart(4, "0")}`);

  const batch = staleRankBatch(ids, DAY_0);

  assert.deepEqual(batch, ids);
});

test("staleRankBatch_overLimitSameDay_sameWindowAfterRestart", () => {
  // Deux passes du même jour (démarrage puis nuit) : aucun état en mémoire.
  const ids = Array.from({ length: STALE_RANK_FETCH_LIMIT + 30 }, (_, i) => `c-${String(i).padStart(4, "0")}`);

  const morning = staleRankBatch(ids, DAY_0);
  const evening = staleRankBatch(ids, DAY_0 + 15 * 60 * 60 * 1000);

  assert.equal(morning.length, STALE_RANK_FETCH_LIMIT);
  assert.deepEqual(evening, morning);
});

test("staleRankBatch_overLimitConsecutiveDays_coversEveryId", () => {
  const ids = Array.from({ length: STALE_RANK_FETCH_LIMIT + 30 }, (_, i) => `c-${String(i).padStart(4, "0")}`);

  const seen = new Set([...staleRankBatch(ids, DAY_0), ...staleRankBatch(ids, DAY_1)]);

  assert.equal(seen.size, ids.length);
});

test("forgetStaleRankFilters_outageWithMissingAccess_keepsFilter", async () => {
  resetStaleRankDeferrals();
  await addRankFilter("r-outage");

  const removed = await forgetStaleRankFilters(channelClient("g-rank", [], { hidden: ["r-outage"], available: false }));

  assert.equal(removed, 0);
  assert.equal(await rankFilterCount("r-outage"), 1);
  await (await getBddInstance()).raw("DELETE FROM ChannelPartnerRank WHERE id_channel = 'r-outage'");
  resetStaleRankDeferrals();
});

test("forgetStaleRankFilters_outageWithUnknownChannel_deletesGoneChannel", async () => {
  await addRankFilter("r-outage-gone");

  const removed = await forgetStaleRankFilters(channelClient("g-rank", [], { gone: ["r-outage-gone"], available: false }));

  assert.equal(removed, 1);
  assert.equal(await rankFilterCount("r-outage-gone"), 0);
});

const T0 = Date.parse("2026-12-01T03:00:00.000Z");
const HOUR = 60 * 60 * 1000;

/** Alertes de report envoyées depuis la remise à zéro de `logs`. */
function deferralAlerts(): number {
  return logs.filter((line) => line.includes("forgetStaleRankFilters:")).length;
}

/** Client en panne où `r-long-outage` répond « accès manquant ». */
function outageClient(): Client {
  return channelClient("g-rank", [], { hidden: ["r-long-outage"], available: false });
}

async function withLongOutageFilter(run: () => Promise<void>): Promise<void> {
  resetStaleRankDeferrals();
  await addRankFilter("r-long-outage");
  logs.length = 0;
  try {
    await run();
  } finally {
    await (await getBddInstance()).raw("DELETE FROM ChannelPartnerRank WHERE id_channel = 'r-long-outage'");
    resetStaleRankDeferrals();
  }
}

test("forgetStaleRankFilters_deferredUnderThreeDays_noAlert", async () => {
  await withLongOutageFilter(async () => {
    // Démarrage, restauration et nuits : bien des passes, mais moins de trois jours.
    for (const at of [T0, T0 + HOUR, T0 + 2 * HOUR, T0 + STALE_RANK_DEFERRAL_ALERT_MS - 1]) {
      await forgetStaleRankFilters(outageClient(), at);
    }

    assert.equal(deferralAlerts(), 0);
    assert.equal(await rankFilterCount("r-long-outage"), 1);
  });
});

test("forgetStaleRankFilters_deferredThreeDays_alertsOnce", async () => {
  await withLongOutageFilter(async () => {
    await forgetStaleRankFilters(outageClient(), T0);
    await forgetStaleRankFilters(outageClient(), T0 + STALE_RANK_DEFERRAL_ALERT_MS);
    await forgetStaleRankFilters(outageClient(), T0 + STALE_RANK_DEFERRAL_ALERT_MS + HOUR);

    assert.equal(STALE_RANK_DEFERRAL_ALERT_MS, 3 * 24 * HOUR);
    assert.equal(deferralAlerts(), 1);
    assert.ok(logs.some((line) => line.includes("depuis 3 jour(s)")));
    assert.equal(await rankFilterCount("r-long-outage"), 1);
  });
});

test("forgetStaleRankFilters_deferredSixDays_alertsAgain", async () => {
  await withLongOutageFilter(async () => {
    await forgetStaleRankFilters(outageClient(), T0);
    await forgetStaleRankFilters(outageClient(), T0 + STALE_RANK_DEFERRAL_ALERT_MS);
    await forgetStaleRankFilters(outageClient(), T0 + 2 * STALE_RANK_DEFERRAL_ALERT_MS);

    assert.equal(deferralAlerts(), 2);
    assert.ok(logs.some((line) => line.includes("depuis 6 jour(s)")));
  });
});

test("forgetStaleRankFilters_passWithoutDeferral_resetsClock", async () => {
  await withLongOutageFilter(async () => {
    await forgetStaleRankFilters(outageClient(), T0);
    // Passe sans panne ni salon reporté : le report en cours est oublié.
    await forgetStaleRankFilters(channelClient("g-rank", ["r-long-outage"]), T0 + HOUR);
    await forgetStaleRankFilters(outageClient(), T0 + STALE_RANK_DEFERRAL_ALERT_MS);

    assert.equal(deferralAlerts(), 0);
  });
});

test("forgetStaleRankFilters_clientNotReady_returnsNull", async () => {
  await addRankFilter("r-not-ready");

  const removed = await forgetStaleRankFilters(channelClient("g-rank", [], { gone: ["r-not-ready"], ready: false }));

  assert.equal(removed, null);
  assert.equal(await rankFilterCount("r-not-ready"), 1);
});

test("forgetStaleRankFilters_otherApplication_returnsNull", async () => {
  await addRankFilter("r-other-app");

  const removed = await forgetStaleRankFilters(channelClient("g-rank", [], { gone: ["r-other-app"], applicationId: "app-dev" }));

  assert.equal(removed, null);
  assert.equal(await rankFilterCount("r-other-app"), 1);
});

test("les niveaux et rôles en texte libre sont ramenés aux choix fermés, ou à « non précisé »", async () => {
  const bdd = await getBddInstance();
  await bdd.raw("DELETE FROM ActivityDaily");
  await bdd.raw("DELETE FROM Scrim");
  await bdd.raw("DELETE FROM Recrute");
  await bdd.raw("INSERT INTO Scrim (id_author, game, level, id_guild) VALUES ('u1', 'MR', ' Avancé ', 'g-n'), ('u2', 'MR', 'PseudoDeQuelquun', 'g-n'), ('u3', 'MR', 'intermediaire', 'g-n')");
  await bdd.raw("INSERT INTO Recrute (id_author, role, id_guild) VALUES ('u1', 'TANK', 'g-n'), ('u2', 'cherche un main heal', 'g-n')");
  await bdd.raw(
    `INSERT INTO ActivityDaily (kind, day, id_guild, detail, count) VALUES
       ('scrim', '2026-01-01', 'g-n', 'AVANCE', 2),
       ('scrim', '2026-01-01', 'g-n', 'avance', 3),
       ('scrim', '2026-01-01', 'g-n', 'Gold 3', 4),
       ('scrim', '2026-01-01', 'g-n', '', 1),
       ('recrute', '2026-01-01', 'g-n', 'Dps', 5),
       ('recrute', '2026-01-01', 'g-n', 'Débutant', 6)`,
  );

  // Scrim : 2 valeurs, Recrute : 2, ActivityDaily : AVANCE, Gold 3, Dps, Débutant (rôle hors liste).
  assert.equal(await bdd.normalizeLegacyActivityDetails(), 8);
  const scrimLevels = await bdd.raw<{ level: string }>("SELECT level FROM Scrim ORDER BY id_author");
  assert.deepEqual(scrimLevels.map((r) => r.level), ["avance", "", "intermediaire"]);
  const roles = await bdd.raw<{ role: string }>("SELECT role FROM Recrute ORDER BY id_author");
  assert.deepEqual(roles.map((r) => r.role), ["tank", ""]);
  const daily = await bdd.raw<{ kind: string; detail: string; count: number }>(
    "SELECT kind, detail, count FROM ActivityDaily WHERE id_guild = 'g-n' ORDER BY kind, detail",
  );
  // Fusion sans perte : 2 + 3 sous « avance », 4 + 1 sous « non précisé ».
  assert.deepEqual(daily.map((r) => [r.kind, r.detail, Number(r.count)]), [
    ["recrute", "", 6],
    ["recrute", "dps", 5],
    ["scrim", "", 5],
    ["scrim", "avance", 5],
  ]);
  // Idempotent.
  assert.equal(await bdd.normalizeLegacyActivityDetails(), 0);
  await bdd.raw("DELETE FROM ActivityDaily");
  await bdd.raw("DELETE FROM Scrim");
  await bdd.raw("DELETE FROM Recrute");
});

test.after(async () => {
  await closeBddInstance();
  fs.rmSync(TMP_DB, { force: true });
});
