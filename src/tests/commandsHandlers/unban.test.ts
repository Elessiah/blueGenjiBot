import test from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { randomUUID } from "node:crypto";
import type { ChatInputCommandInteraction, Client } from "discord.js";

const TMP_DIR = path.join(os.tmpdir(), `bgenji-unban-${randomUUID()}`);
fs.mkdirSync(TMP_DIR, { recursive: true });
process.env.BDD_PATH = path.join(TMP_DIR, "bot.sqlite");
process.env.OWNER_ID = "900000000000000001";
process.env.PRESIDENT = "900000000000000002";
process.env.INFO_SERV = "800000000000000001";
process.env.SERV_GENJI = "700000000000000001";
process.env.SERV_RIVALS = "700000000000000002";

import { unban, unbanWith } from "../../commandsHandlers/ban/unban.js";
import { checkBan, settleBanNotices } from "../../check/checkBan.js";
import { closeBddInstance, getBddInstance, resetBddInstance, setBddRestoring } from "../../bdd/Bdd.js";
import { UNBAN_TEXTS } from "../../commandsHandlers/ban/unban.js";
import { bindGetiRelay } from "../../geti/getiRelay.js";

/**
 * `/unban` : la levée vaut sur-le-champ pour le relais, qui garde une minute
 * le verdict « exclu » d'un auteur de messages (`checkBan`).
 */

const OWNER = process.env.OWNER_ID as string;
const TARGET = "500000000000000001";

/** Faux client : motif lisible au salon du staff, messages privés acceptés, effacements notés. */
function fakeClient(deletedDms: string[] = []): Client {
  return {
    users: {
      fetch: async (id: string) => ({
        id,
        send: async () => ({ id: `dm-${id}` }),
        createDM: async () => ({ messages: { delete: async (messageId: string) => { deletedDms.push(`${id}:${messageId}`); } } }),
      }),
    },
    channels: {
      fetch: async () => ({
        send: async () => ({ id: "admin-msg" }),
        messages: {
          fetch: async () => ({ content: "Spam" }),
          delete: async () => undefined,
        },
      }),
    },
  } as unknown as Client;
}

/** Interaction `/unban id_ban:<target>` du propriétaire, sur un serveur BlueGenji. */
function unbanInteraction(client: Client, target: string, replies: string[] = []): ChatInputCommandInteraction {
  return {
    client,
    reply: async ({ content }: { content: string }) => { replies.push(content); },
    editReply: async () => undefined,
    guild: { id: process.env.SERV_GENJI, memberCount: 10, members: { cache: new Map() } },
    user: { id: OWNER },
    member: { id: OWNER },
    channel: {},
    locale: "en-US",
    options: { getString: () => target },
  } as unknown as ChatInputCommandInteraction;
}

test.after(async () => {
  await closeBddInstance();
  fs.rmSync(TMP_DIR, { recursive: true, force: true });
});

test("unban_afterCachedVerdict_verdictForgotten", async () => {
  const client = fakeClient();
  const bdd = await getBddInstance();
  await bdd.set("Ban", ["id_user", "id_moderator", "id_reason"], [TARGET, "400000000000000001", "reason-1"]);
  assert.equal(await checkBan(client, TARGET), "BANNED");
  await settleBanNotices();

  assert.equal(await unban(client, unbanInteraction(client, TARGET)), true);

  assert.equal(await checkBan(client, TARGET), "NOT_BANNED");
});

test("unban_noticeIdInRow_noticeDeleted", async () => {
  // La ligne effacée est rendue par la même instruction : l'avis qu'elle
  // désigne à cet instant est celui qui est retiré.
  const deletedDms: string[] = [];
  const client = fakeClient(deletedDms);
  const bdd = await getBddInstance();
  await bdd.set("Ban", ["id_user", "id_moderator", "id_reason"], [TARGET, "400000000000000001", "reason-2"]);
  await bdd.raw("UPDATE Ban SET id_notice_user = ? WHERE id_user = ?", ["notice-new", TARGET]);

  assert.equal(await unban(client, unbanInteraction(client, TARGET)), true);

  assert.deepEqual(deletedDms, [`${TARGET}:notice-new`]);
  assert.deepEqual(await bdd.raw("SELECT id_user FROM Ban WHERE id_user = ?", [TARGET]), []);
});

test("unban_unknownTarget_unknownReplyAndNoDeletion", async () => {
  // Déjà levée (par un autre modérateur) ou jamais prononcée : rien à faire.
  const deletedDms: string[] = [];
  const replies: string[] = [];
  const client = fakeClient(deletedDms);

  assert.equal(await unban(client, unbanInteraction(client, "500000000000000099", replies)), true);

  assert.deepEqual(replies, ["Unknown ID ban !"]);
  assert.deepEqual(deletedDms, []);
});

// --- Revue sécurité EF-14, cycle 6 : l'avis est mis en file avant la levée ---

/** Faux client dont l'effacement des messages privés échoue (Discord indisponible). */
function dmDeleteFailingClient(): Client {
  return {
    users: {
      fetch: async (id: string) => ({
        id,
        send: async () => ({ id: "log-dm" }),
        createDM: async () => ({ messages: { delete: async () => { throw Object.assign(new Error("Service Unavailable"), { code: 0 }); } } }),
      }),
    },
    channels: { fetch: async () => ({ send: async () => ({ id: "log-1" }), messages: { delete: async () => undefined } }) },
  } as unknown as Client;
}

async function banWithNotice(target: string, notice: string): Promise<void> {
  const bdd = await getBddInstance();
  await bdd.set("Ban", ["id_user", "id_moderator", "id_reason"], [target, "400000000000000001", "reason-3"]);
  await bdd.raw("UPDATE Ban SET id_notice_user = ? WHERE id_user = ?", [notice, target]);
}

test("unban_noticeDeleteFails_noticeKeptInQueue", async () => {
  const target = "500000000000000011";
  await banWithNotice(target, "notice-q");
  const client = dmDeleteFailingClient();

  assert.equal(await unban(client, unbanInteraction(client, target)), true);

  const bdd = await getBddInstance();
  assert.deepEqual(await bdd.raw("SELECT id_message FROM BanNoticeWithdrawal WHERE id_user = ?", [target]), [{ id_message: "notice-q" }]);
});

test("unban_noticeDeleted_queueEmpty", async () => {
  const target = "500000000000000012";
  await banWithNotice(target, "notice-ok");
  const client = fakeClient([]);

  assert.equal(await unban(client, unbanInteraction(client, target)), true);

  const bdd = await getBddInstance();
  assert.deepEqual(await bdd.raw("SELECT id_message FROM BanNoticeWithdrawal WHERE id_user = ?", [target]), []);
});

test("unban_databaseUnavailable_unavailableReplyAndBanKept", async () => {
  const target = "500000000000000013";
  await banWithNotice(target, "notice-db");
  const bdd = await getBddInstance();
  const original = bdd.writeReturning.bind(bdd);
  bdd.writeReturning = async () => { throw new Error("Database is not open"); };
  const replies: string[] = [];
  const client = fakeClient([]);
  try {
    assert.equal(await unban(client, unbanInteraction(client, target, replies)), true);
  } finally {
    bdd.writeReturning = original;
  }

  assert.deepEqual(replies, ["The database is unavailable. Please try again in a few minutes."]);
  assert.equal((await bdd.raw("SELECT id_user FROM Ban WHERE id_user = ?", [target])).length, 1);
});

test("unban_queueInsertFails_banStillLifted", async () => {
  // Table des avis absente (étape du schéma en échec) : la levée passe quand même.
  const target = "500000000000000014";
  await banWithNotice(target, "notice-i");
  const bdd = await getBddInstance();
  const original = bdd.write.bind(bdd);
  bdd.write = async (query: string, values?: unknown[]) => {
    if (query.startsWith("INSERT OR IGNORE INTO BanNoticeWithdrawal")) { throw new Error("no such table: BanNoticeWithdrawal"); }
    return original(query, values);
  };
  const replies: string[] = [];
  const client = fakeClient([]);
  try {
    assert.equal(await unban(client, unbanInteraction(client, target, replies)), true);
  } finally {
    bdd.write = original;
  }

  assert.deepEqual(replies, ["User successfully unbanned."]);
  assert.deepEqual(await bdd.raw("SELECT id_user FROM Ban WHERE id_user = ?", [target]), []);
});

test("unban_queueInsertFails_staffWarned", async () => {
  // Avis non mis en file avant la levée : le staff le sait.
  const target = "500000000000000015";
  await banWithNotice(target, "notice-w");
  const bdd = await getBddInstance();
  const original = bdd.write.bind(bdd);
  bdd.write = async (query: string, values?: unknown[]) => {
    if (query.startsWith("INSERT OR IGNORE INTO BanNoticeWithdrawal")) { throw new Error("no such table: BanNoticeWithdrawal"); }
    return original(query, values);
  };
  const logs: string[] = [];
  const base = fakeClient([]);
  const client = {
    ...base,
    channels: {
      fetch: async () => ({
        send: async (payload: unknown) => {
          logs.push(typeof payload === "string" ? payload : String((payload as { content?: unknown }).content));
          return { id: "admin-msg" };
        },
        messages: { fetch: async () => ({ content: "Spam" }), delete: async () => undefined },
      }),
    },
  } as unknown as Client;
  try {
    assert.equal(await unban(client, unbanInteraction(client, target)), true);
  } finally {
    bdd.write = original;
  }

  assert.ok(logs.some((log) => log.includes("Ban notice not queued before unban: Error, code inconnu")), JSON.stringify(logs));
  assert.deepEqual(await bdd.raw("SELECT id_user FROM Ban WHERE id_user = ?", [target]), []);
});

/** Relais GETI simulé : compte les rattrapages demandés par `/unban`. */
function boundResyncs(): { count: () => number } {
  let backfills = 0;
  bindGetiRelay({ forgetExclusions: () => undefined, backfill: async () => { backfills += 1; } });
  return { count: () => backfills };
}

test("unban_lifted_requestsGetiResync", async () => {
  const bdd = await getBddInstance();
  await bdd.set("Ban", ["id_user", "id_moderator", "id_reason"], ["500000000000000071", "400000000000000001", "reason-71"]);
  const client = fakeClient();
  const resyncs = boundResyncs();
  try {
    assert.equal(await unban(client, unbanInteraction(client, "500000000000000071")), true);
  } finally {
    bindGetiRelay(null);
  }

  assert.equal(resyncs.count(), 1);
});

test("unban_unknownTarget_noResync", async () => {
  const client = fakeClient();
  const resyncs = boundResyncs();
  try {
    await unban(client, unbanInteraction(client, "500000000000000072"));
  } finally {
    bindGetiRelay(null);
  }

  assert.equal(resyncs.count(), 0);
});

test("unban_frenchLocale_unknownIdReplyInFrench", async () => {
  const client = fakeClient();
  const replies: string[] = [];
  const interaction = { ...unbanInteraction(client, "500000000000000098", replies), locale: "fr" } as unknown as ChatInputCommandInteraction;

  await unban(client, interaction);

  assert.deepEqual(replies, [UNBAN_TEXTS.fr.unknown]);
});

test("unban_whileRestoring_unavailableReplyAndNoThrow", async () => {
  const client = fakeClient();
  const replies: string[] = [];
  await resetBddInstance();
  setBddRestoring(true);
  try {
    assert.equal(await unban(client, unbanInteraction(client, "500000000000000097", replies)), true);
  } finally {
    setBddRestoring(false);
  }

  assert.deepEqual(replies, [UNBAN_TEXTS.en.unavailable]);
});

// D118 (2026-12-07) : /unban réservée au staff BlueGenji.
const PARTNER_GUILD = "700000000000000099";
const PARTNER_ADMIN = "600000000000000001";
const allowed = async () => true;
const denied = async () => false;

/** Interaction `/unban id_ban:<target>` d'un auteur donné, sur un serveur donné. */
function gatedInteraction(target: string, author: string, guildId: string, replies: string[], locale = "fr"): ChatInputCommandInteraction {
  return {
    client: fakeClient(),
    reply: async ({ content }: { content: string }) => { replies.push(content); },
    editReply: async () => undefined,
    guild: { id: guildId, memberCount: 500, members: { cache: new Map() } },
    guildId,
    user: { id: author },
    member: { id: author },
    channel: {},
    locale,
    options: { getString: () => target },
  } as unknown as ChatInputCommandInteraction;
}

/** Pose une exclusion de `target`. */
async function banRow(target: string): Promise<void> {
  const bdd = await getBddInstance();
  await bdd.set("Ban", ["id_user", "id_moderator", "id_reason"], [target, "400000000000000001", "reason-gate"]);
}

async function bansOf(target: string): Promise<number> {
  const bdd = await getBddInstance();
  return (await bdd.raw<{ id_user: string }>("SELECT id_user FROM Ban WHERE id_user = ?", [target])).length;
}

test("unban_partnerAdminOf50PlusServer_refusedBanKept", async () => {
  const target = "500000000000000101";
  await banRow(target);
  const replies: string[] = [];

  const actual = await unbanWith(fakeClient(), gatedInteraction(target, PARTNER_ADMIN, PARTNER_GUILD, replies), allowed);

  assert.equal(actual, false);
  assert.deepEqual(replies, [UNBAN_TEXTS.fr.noPermission]);
  assert.equal(await bansOf(target), 1);
});

test("unban_partnerAdminEnglish_refusalInEnglishAsksStaff", async () => {
  const replies: string[] = [];

  await unbanWith(fakeClient(), gatedInteraction("500000000000000102", PARTNER_ADMIN, PARTNER_GUILD, replies, "en-US"), allowed);

  assert.deepEqual(replies, [UNBAN_TEXTS.en.noPermission]);
  assert.match(UNBAN_TEXTS.en.noPermission, /contact BlueGenji staff/);
});

test("unban_blueGenjiServerNonStaff_refused", async () => {
  const target = "500000000000000103";
  await banRow(target);
  const replies: string[] = [];

  const actual = await unbanWith(fakeClient(), gatedInteraction(target, PARTNER_ADMIN, process.env.SERV_GENJI as string, replies), denied);

  assert.equal(actual, false);
  assert.equal(await bansOf(target), 1);
});

test("unban_blueGenjiStaffFromRivals_banLifted", async () => {
  const target = "500000000000000104";
  await banRow(target);
  const replies: string[] = [];

  const actual = await unbanWith(fakeClient(), gatedInteraction(target, PARTNER_ADMIN, process.env.SERV_RIVALS as string, replies), allowed);

  assert.equal(actual, true);
  assert.deepEqual(replies, [UNBAN_TEXTS.fr.done]);
  assert.equal(await bansOf(target), 0);
});

test("unban_ownerFromPartnerGuild_banLiftedWithoutCheck", async () => {
  const target = "500000000000000105";
  await banRow(target);

  await unbanWith(fakeClient(), gatedInteraction(target, OWNER, PARTNER_GUILD, []), denied);

  assert.equal(await bansOf(target), 0);
});

test("unban_presidentFromPartnerGuild_banLifted", async () => {
  const target = "500000000000000106";
  await banRow(target);

  await unbanWith(fakeClient(), gatedInteraction(target, process.env.PRESIDENT as string, PARTNER_GUILD, []), denied);

  assert.equal(await bansOf(target), 0);
});

test("unban_refusal_neverMentionsMemberThreshold", () => {
  assert.doesNotMatch(UNBAN_TEXTS.fr.noPermission, /50/);
  assert.doesNotMatch(UNBAN_TEXTS.en.noPermission, /50/);
  assert.match(UNBAN_TEXTS.fr.noPermission, /staff BlueGenji/);
  assert.match(UNBAN_TEXTS.en.noPermission, /BlueGenji staff/);
});

/**
 * `main.ts` appelle tout gestionnaire avec `(client, interaction, guildId)` :
 * l'administrateur d'un serveur BlueGenji doit lever l'exclusion par ce chemin-là.
 */
test("unban_dispatchedWithGuildIdByMain_blueGenjiAdminLiftsBan", async () => {
  const target = "500000000000000107";
  await banRow(target);
  const replies: string[] = [];
  const guildId = process.env.SERV_GENJI as string;
  const guild = { id: guildId, memberCount: 500, members: { cache: new Map<string, unknown>() } };
  const member = { id: PARTNER_ADMIN, guild, roles: { cache: new Map() } };
  guild.members.cache.set(PARTNER_ADMIN, member);
  const interaction = {
    ...gatedInteraction(target, PARTNER_ADMIN, guildId, replies),
    guild,
    member,
    channel: { permissionsFor: () => ({ has: (perm: string) => perm === "Administrator" }) },
  } as unknown as ChatInputCommandInteraction;
  const handler = unban as (client: Client, interaction: ChatInputCommandInteraction, guildId: string | null) => Promise<boolean>;

  const actual = await handler(fakeClient(), interaction, guildId);

  assert.equal(actual, true);
  assert.deepEqual(replies, [UNBAN_TEXTS.fr.done]);
  assert.equal(await bansOf(target), 0);
});

test("unban_dispatchedWithGuildIdByMain_nonAdminRefused", async () => {
  const target = "500000000000000108";
  await banRow(target);
  const replies: string[] = [];
  const guildId = process.env.SERV_GENJI as string;
  const guild = { id: guildId, memberCount: 500, members: { cache: new Map<string, unknown>() } };
  const member = { id: PARTNER_ADMIN, guild, roles: { cache: new Map() } };
  guild.members.cache.set(PARTNER_ADMIN, member);
  const interaction = {
    ...gatedInteraction(target, PARTNER_ADMIN, guildId, replies),
    guild,
    member,
    channel: { permissionsFor: () => ({ has: () => false }) },
  } as unknown as ChatInputCommandInteraction;
  const handler = unban as (client: Client, interaction: ChatInputCommandInteraction, guildId: string | null) => Promise<boolean>;

  const actual = await handler(fakeClient(), interaction, guildId);

  assert.equal(actual, false);
  assert.deepEqual(replies, [UNBAN_TEXTS.fr.noPermission]);
  assert.equal(await bansOf(target), 1);
});
