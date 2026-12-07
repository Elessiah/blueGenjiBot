import test, { after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { randomUUID } from "node:crypto";

const TMP_DIR = path.join(os.tmpdir(), "bgenji-staff-gate-" + randomUUID());
fs.mkdirSync(TMP_DIR, { recursive: true });
process.env.BDD_PATH = path.join(TMP_DIR, "bot.sqlite");
process.env.ADHESIONS_PATH = TMP_DIR;
process.env.OWNER_ID = "owner-1";
process.env.PRESIDENT = "president-1";
process.env.INFO_SERV = "log-channel";
process.env.SERV_GENJI = "guild-genji";
process.env.SERV_RIVALS = "guild-rivals";

import type { ChatInputCommandInteraction, Client } from "discord.js";
import { closeBddInstance, getBddInstance } from "../../bdd/Bdd.js";
import { adhesionPerimee } from "../../commandsHandlers/adhesions/adhesionPerimee.js";
import { deleteSetupAdhesion, DELETE_REMINDER_TEXTS } from "../../commandsHandlers/adhesions/deleteSetupAdhesion.js";
import { displaySetupAdhesion } from "../../commandsHandlers/adhesions/displaySetupAdhesion.js";
import { adhesionValide } from "../../commandsHandlers/adhesions/adhesionValide.js";
import { loadAdhesionFiles } from "../../commandsHandlers/adhesions/loadAdhesionFiles.js";
import { banlist, BANLIST_REFUSAL, canReadBanList } from "../../commandsHandlers/ban/banlist.js";
import { resetStaffGateLogForTests, STAFF_ONLY_REFUSAL } from "../../check/requireStaff.js";
import { ADHESION_PERIMEE_MESSAGE_MAX, fillBlueCommands } from "../../config/fillBlueCommands.js";

type Sent = { content?: string };

/** Faux client : les lignes du journal Discord vont dans `logs`. */
function fakeClient(logs: string[]): Client {
  return {
    users: { fetch: async () => ({ username: "x", send: async () => ({ id: "dm" }) }) },
    channels: { fetch: async () => ({ send: async (p: Sent) => { logs.push(p.content ?? ""); return { id: "log" }; } }) },
    guilds: { fetch: async () => ({ name: "g" }) },
  } as unknown as Client;
}

type Options = { authorId?: string; guildId?: string | null; locale?: string; integer?: number | null };

/**
 * Fausse interaction. Sans `authorId` propriétaire, `checkPermissions` refuse
 * (ni membre en cache, ni salon).
 */
function fakeInteraction(replies: string[], dms: string[], opts: Options = {}): ChatInputCommandInteraction {
  const authorId = opts.authorId ?? "123456789012345678";
  const target = { id: "target-1", toString: () => "<@target-1>", send: async (p: Sent | string) => { dms.push(typeof p === "string" ? p : p.content ?? ""); return { id: "dm" }; } };
  const record = async (p: Sent) => { replies.push(p.content ?? ""); return {}; };
  return {
    user: { id: authorId },
    member: { id: authorId },
    guildId: opts.guildId ?? "guild-genji",
    guild: null,
    channel: null,
    locale: opts.locale ?? "fr",
    client: fakeClient([]),
    reply: record,
    editReply: record,
    followUp: record,
    deferReply: async () => ({}),
    options: {
      getUser: () => target,
      getMember: () => ({ user: target }),
      getString: () => null,
      getInteger: () => opts.integer ?? null,
      getAttachment: () => null,
    },
  } as unknown as ChatInputCommandInteraction;
}

beforeEach(() => resetStaffGateLogForTests());

after(async () => {
  await closeBddInstance();
  fs.rmSync(TMP_DIR, { recursive: true, force: true });
});

async function insertReminder(): Promise<number> {
  const bdd = await getBddInstance();
  const rows = await bdd.writeReturning<{ id: number }>(
    "INSERT INTO AdhesionInterval (message, guild_id, member_id, author_id, interval_days) VALUES ('m', 'guild-genji', 'target-1', 'owner-1', 30) RETURNING id");
  return rows[0].id;
}

async function reminderExists(id: number): Promise<boolean> {
  const bdd = await getBddInstance();
  return (await bdd.raw("SELECT 1 FROM AdhesionInterval WHERE id = ?", [id])).length === 1;
}

test("adhesionPerimee_member_refusedAndNoDirectMessage", async () => {
  const replies: string[] = [];
  const dms: string[] = [];

  await adhesionPerimee(fakeClient([]), fakeInteraction(replies, dms));

  assert.deepEqual(replies, [STAFF_ONLY_REFUSAL.fr]);
  assert.deepEqual(dms, []);
});

test("adhesionPerimee_owner_sendsDirectMessage", async () => {
  const replies: string[] = [];
  const dms: string[] = [];

  await adhesionPerimee(fakeClient([]), fakeInteraction(replies, dms, { authorId: "owner-1" }));

  assert.equal(dms.length, 1);
  assert.deepEqual(replies, ["Message d'adhésion périmée envoyé à <@target-1> !"]);
});

test("adhesionPerimee_eleventhMessageWithinHour_refusedByQuota", async () => {
  const dms: string[] = [];
  for (let i = 0; i < 10; i++) {
    await adhesionPerimee(fakeClient([]), fakeInteraction([], dms, { authorId: "president-1" }));
  }
  const replies: string[] = [];

  await adhesionPerimee(fakeClient([]), fakeInteraction(replies, dms, { authorId: "president-1", locale: "en-US" }));

  assert.equal(dms.length, 10);
  assert.match(replies[0], /^Limit of 10 messages per hour reached: try again in \d+ min\.$/);
});

test("deleteSetupAdhesion_member_refusedAndReminderKept", async () => {
  const id = await insertReminder();
  const replies: string[] = [];

  await deleteSetupAdhesion(fakeClient([]), fakeInteraction(replies, [], { integer: id }));

  assert.deepEqual(replies, [STAFF_ONLY_REFUSAL.fr]);
  assert.equal(await reminderExists(id), true);
});

test("deleteSetupAdhesion_owner_deletesReminder", async () => {
  const id = await insertReminder();
  const replies: string[] = [];

  await deleteSetupAdhesion(fakeClient([]), fakeInteraction(replies, [], { authorId: "owner-1", integer: id }));

  assert.deepEqual(replies, [DELETE_REMINDER_TEXTS.fr.deleted(id)]);
  assert.equal(await reminderExists(id), false);
});

test("deleteSetupAdhesion_ownerUnknownId_repliesNotFound", async () => {
  const replies: string[] = [];

  await deleteSetupAdhesion(fakeClient([]), fakeInteraction(replies, [], { authorId: "owner-1", integer: 999_999, locale: "en-GB" }));

  assert.deepEqual(replies, [DELETE_REMINDER_TEXTS.en.notFound(999_999)]);
});

test("displaySetupAdhesion_member_refusedWithoutList", async () => {
  await insertReminder();
  const replies: string[] = [];

  await displaySetupAdhesion(fakeClient([]), fakeInteraction(replies, []));

  assert.deepEqual(replies, [STAFF_ONLY_REFUSAL.fr]);
});

test("adhesionValide_member_repliesRefusalInsteadOfSilence", async () => {
  const replies: string[] = [];
  const dms: string[] = [];

  await adhesionValide(fakeClient([]), fakeInteraction(replies, dms, { locale: "en-US" }));

  assert.deepEqual(replies, [STAFF_ONLY_REFUSAL.en]);
  assert.deepEqual(dms, []);
});

test("loadAdhesionFiles_member_discordLogNamesNoAccount", async () => {
  const logs: string[] = [];
  const replies: string[] = [];

  await loadAdhesionFiles(fakeClient(logs), fakeInteraction(replies, []));

  assert.deepEqual(replies, ["Tu n'as pas le droit de charger les fichiers d'adhésion."]);
  assert.equal(logs.length, 1);
  assert.doesNotMatch(logs[0], /123456789012345678/);
});

test("canReadBanList_ownerFromPartnerGuild_allowed", async () => {
  const actual = await canReadBanList(fakeInteraction([], [], { authorId: "owner-1", guildId: "partner" }), async () => false);

  assert.equal(actual, true);
});

test("canReadBanList_presidentFromPartnerGuild_allowed", async () => {
  const actual = await canReadBanList(fakeInteraction([], [], { authorId: "president-1", guildId: "partner" }), async () => false);

  assert.equal(actual, true);
});

test("canReadBanList_partnerGuildAdmin_refusedWithoutCheckingRole", async () => {
  let checked = false;

  const actual = await canReadBanList(fakeInteraction([], [], { guildId: "partner" }), async () => { checked = true; return true; });

  assert.equal(actual, false);
  assert.equal(checked, false);
});

test("canReadBanList_blueGenjiStaff_allowed", async () => {
  const actual = await canReadBanList(fakeInteraction([], [], { guildId: "guild-rivals" }), async () => true);

  assert.equal(actual, true);
});

test("canReadBanList_blueGenjiMember_refused", async () => {
  const actual = await canReadBanList(fakeInteraction([], [], { guildId: "guild-genji" }), async () => false);

  assert.equal(actual, false);
});

test("banlist_partnerGuildAdmin_repliesRefusal", async () => {
  const replies: string[] = [];

  await banlist(fakeClient([]), fakeInteraction(replies, [], { guildId: "partner", locale: "en-US" }));

  assert.deepEqual(replies, [BANLIST_REFUSAL.en]);
});

test("fillBlueCommands_reminderAndExpiryCommands_hiddenFromNonAdminsByDefault", async () => {
  const commands = await fillBlueCommands(fakeClient([]));

  assert.equal(commands["adhesion-perimee"].parameters.default_member_permissions, "0");
  assert.equal(commands["delete-rappel-adhesion"].parameters.default_member_permissions, "0");
  assert.equal(commands["show-rappel-adhesion"].parameters.default_member_permissions, "0");
});

test("fillBlueCommands_deleteReminderOption_pointsToShowCommand", async () => {
  const commands = await fillBlueCommands(fakeClient([]));

  assert.match(commands["delete-rappel-adhesion"].parameters.options[0].description, /\/show-rappel-adhesion/);
});

test("fillBlueCommands_expiryMessage_cappedBelowDiscordLimit", async () => {
  const commands = await fillBlueCommands(fakeClient([]));

  assert.equal(commands["adhesion-perimee"].parameters.options[1].max_length, ADHESION_PERIMEE_MESSAGE_MAX);
});
