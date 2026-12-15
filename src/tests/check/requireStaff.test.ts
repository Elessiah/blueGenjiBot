import test from "node:test";
import assert from "node:assert/strict";

process.env.OWNER_ID = "owner-1";
process.env.INFO_SERV = "log-channel";

import type { ChatInputCommandInteraction, Client } from "discord.js";
import {
  isOwnerOrPresident,
  logRefusalOnce,
  REFUSAL_LOG_COOLDOWN_MS,
  requireStaff,
  resetStaffGateLogForTests,
  STAFF_ONLY_REFUSAL,
} from "../../check/requireStaff.js";

/** Faux client : chaque ligne du salon de journal est gardée dans `logs`. */
function fakeClient(logs: string[]): Client {
  return {
    users: { fetch: async () => ({ send: async () => ({ id: "dm" }) }) },
    channels: { fetch: async () => ({ send: async (payload: { content: string }) => { logs.push(payload.content); return { id: "log" }; } }) },
  } as unknown as Client;
}

/** Fausse interaction : les réponses sont gardées dans `replies`. */
function fakeInteraction(replies: { content: string; flags?: unknown }[], locale = "fr"): ChatInputCommandInteraction {
  return {
    user: { id: "123456789012345678" },
    locale,
    reply: async (payload: { content: string; flags?: unknown }) => { replies.push(payload); },
  } as unknown as ChatInputCommandInteraction;
}

const allow = async () => true;
const deny = async () => false;

test("requireStaff_allowed_returnsTrueWithoutReply", async () => {
  resetStaffGateLogForTests();
  const replies: { content: string }[] = [];
  const logs: string[] = [];

  const actual = await requireStaff(fakeClient(logs), fakeInteraction(replies), "cmd", allow);

  assert.equal(actual, true);
  assert.deepEqual(replies, []);
  assert.deepEqual(logs, []);
});

test("requireStaff_refused_repliesFrenchEphemeralRefusal", async () => {
  resetStaffGateLogForTests();
  const replies: { content: string; flags?: unknown }[] = [];

  const actual = await requireStaff(fakeClient([]), fakeInteraction(replies), "cmd", deny, 0);

  assert.equal(actual, false);
  assert.equal(replies.length, 1);
  assert.equal(replies[0].content, STAFF_ONLY_REFUSAL.fr);
  assert.ok(replies[0].flags !== undefined);
});

test("requireStaff_refusedEnglishClient_repliesEnglishRefusal", async () => {
  resetStaffGateLogForTests();
  const replies: { content: string }[] = [];

  await requireStaff(fakeClient([]), fakeInteraction(replies, "en-GB"), "cmd", deny, 0);

  assert.equal(replies[0].content, STAFF_ONLY_REFUSAL.en);
});

test("requireStaff_refused_discordLogNamesNoAccount", async () => {
  resetStaffGateLogForTests();
  const logs: string[] = [];

  await requireStaff(fakeClient(logs), fakeInteraction([]), "adhesion-perimee", deny, 0);

  assert.equal(logs.length, 1);
  assert.match(logs[0], /\/adhesion-perimee/);
  assert.doesNotMatch(logs[0], /123456789012345678/);
});

test("requireStaff_refusedTwiceWithinCooldown_logsOnce", async () => {
  resetStaffGateLogForTests();
  const logs: string[] = [];
  const client = fakeClient(logs);

  await requireStaff(client, fakeInteraction([]), "cmd", deny, 0);
  await requireStaff(client, fakeInteraction([]), "cmd", deny, REFUSAL_LOG_COOLDOWN_MS - 1);

  assert.equal(logs.length, 1);
});

test("requireStaff_refusedAfterCooldown_logsAgain", async () => {
  resetStaffGateLogForTests();
  const logs: string[] = [];
  const client = fakeClient(logs);

  await requireStaff(client, fakeInteraction([]), "cmd", deny, 0);
  await requireStaff(client, fakeInteraction([]), "cmd", deny, REFUSAL_LOG_COOLDOWN_MS);

  assert.equal(logs.length, 2);
});

test("requireStaff_refusedOtherCommand_hasItsOwnLogCooldown", async () => {
  resetStaffGateLogForTests();
  const logs: string[] = [];
  const client = fakeClient(logs);

  await requireStaff(client, fakeInteraction([]), "one", deny, 0);
  await requireStaff(client, fakeInteraction([]), "two", deny, 0);

  assert.equal(logs.length, 2);
});

test("isOwnerOrPresident_owner_true", () => {
  assert.equal(isOwnerOrPresident("owner-1"), true);
});

test("isOwnerOrPresident_otherAccount_false", () => {
  assert.equal(isOwnerOrPresident("123456789012345678"), false);
});

test("isOwnerOrPresident_emptyIdWithoutPresidentConfigured_false", () => {
  delete process.env.PRESIDENT;

  assert.equal(isOwnerOrPresident(""), false);
});

test("logRefusalOnce_secondRefusalWithinTenMinutes_noSecondLine", async () => {
  resetStaffGateLogForTests();
  const logs: string[] = [];
  await logRefusalOnce(fakeClient(logs), "cmd", "a", 0);

  const actual = await logRefusalOnce(fakeClient(logs), "cmd", "b", REFUSAL_LOG_COOLDOWN_MS - 1);

  assert.equal(actual, false);
  assert.deepEqual(logs, ["a"]);
});

test("logRefusalOnce_afterTenMinutes_writesAgain", async () => {
  resetStaffGateLogForTests();
  const logs: string[] = [];
  await logRefusalOnce(fakeClient(logs), "cmd", "a", 0);

  const actual = await logRefusalOnce(fakeClient(logs), "cmd", "b", REFUSAL_LOG_COOLDOWN_MS);

  assert.equal(actual, true);
  assert.deepEqual(logs, ["a", "b"]);
});

test("logRefusalOnce_otherCommand_independent", async () => {
  resetStaffGateLogForTests();
  const logs: string[] = [];
  await logRefusalOnce(fakeClient(logs), "cmd", "a", 0);

  const actual = await logRefusalOnce(fakeClient(logs), "other", "b", 1);

  assert.equal(actual, true);
  assert.deepEqual(logs, ["a", "b"]);
});

test("isOwnerOrPresident_ownerIdWithTrailingWhitespace_true", () => {
  process.env.OWNER_ID = "owner-1\r\n";
  try {
    assert.equal(isOwnerOrPresident("owner-1"), true);
  } finally {
    process.env.OWNER_ID = "owner-1";
  }
});

test("isOwnerOrPresident_ownerUnsetEmptyId_false", () => {
  delete process.env.OWNER_ID;
  delete process.env.PRESIDENT;
  try {
    assert.equal(isOwnerOrPresident(""), false);
  } finally {
    process.env.OWNER_ID = "owner-1";
  }
});

test("isOwnerOrPresident_presidentWithTrailingSpace_recognised", () => {
  const previous = process.env.PRESIDENT;
  process.env.PRESIDENT = "president-1 ";
  try {
    assert.equal(isOwnerOrPresident("president-1"), true);
  } finally {
    if (previous === undefined) delete process.env.PRESIDENT;
    else process.env.PRESIDENT = previous;
  }
});
