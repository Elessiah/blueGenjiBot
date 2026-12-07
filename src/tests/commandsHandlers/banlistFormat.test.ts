import test from "node:test";
import assert from "node:assert/strict";
import { BANLIST_REASON_MAX, describeBan, inlineCodeSafe } from "../../commandsHandlers/ban/banlist.js";
import type { Client } from "discord.js";
import type { Ban } from "../../bdd/types.js";

test("inlineCodeSafe_backticksAndLineBreaks_neutralized", () => {
  const actual = inlineCodeSafe("triche ```code```\nrécidive", BANLIST_REASON_MAX);

  assert.equal(actual, "triche '''code''' récidive");
});

test("inlineCodeSafe_textOverMax_cutWithEllipsis", () => {
  const actual = inlineCodeSafe("a".repeat(BANLIST_REASON_MAX + 50), BANLIST_REASON_MAX);

  assert.equal(actual.length, BANLIST_REASON_MAX);
  assert.ok(actual.endsWith("…"));
});

test("inlineCodeSafe_textAtMax_keptWhole", () => {
  const text = "b".repeat(BANLIST_REASON_MAX);

  assert.equal(inlineCodeSafe(text, BANLIST_REASON_MAX), text);
});

/** Client dont chaque compte se lit sous le pseudo « pseudo ». */
const namedClient = { users: { fetch: async () => ({ username: "pseudo" }) } } as unknown as Client;
const BAN: Ban = { id_user: "500000000000000001", id_moderator: "500000000000000002", id_reason: "r", date: new Date("2026-12-01T00:00:00.000Z") };

test("describeBan_french_labelsDiscordId", async () => {
  const actual = await describeBan(namedClient, null, BAN, "fr");

  assert.match(actual, /\. Identifiant Discord : 500000000000000001\n$/);
});

test("describeBan_english_labelsDiscordId", async () => {
  const actual = await describeBan(namedClient, null, BAN, "en");

  assert.match(actual, /\. Discord ID: 500000000000000001\n$/);
});
