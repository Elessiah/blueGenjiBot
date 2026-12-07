import test from "node:test";
import assert from "node:assert/strict";
import type { ChatInputCommandInteraction, Client } from "discord.js";
import { ban_id } from "../../commandsHandlers/ban/ban_id.js";
import { ban_username } from "../../commandsHandlers/ban/ban_username.js";
import { BAN_TEXTS } from "../../commandsHandlers/ban/ban.js";

/**
 * Enveloppes de `/ban-user-of-this-server` et `/ban-user-of-another-server` :
 * leurs refus parlent la langue de l'auteur, comme le reste de `/ban`.
 */

function interaction(replies: string[], locale: string, options: Record<string, unknown>): ChatInputCommandInteraction {
  return {
    locale,
    reply: async ({ content }: { content: string }) => { replies.push(content); },
    options: {
      getMember: () => options.member ?? null,
      getString: (name: string) => (options[name] as string | undefined) ?? null,
    },
  } as unknown as ChatInputCommandInteraction;
}

const client = { users: { cache: { find: () => undefined } } } as unknown as Client;

test("banId_memberMissingFrench_refusedInFrench", async () => {
  const replies: string[] = [];

  const actual = await ban_id(client, interaction(replies, "fr", { reason: "triche" }));

  assert.equal(actual, false);
  assert.deepEqual(replies, [BAN_TEXTS.fr.missingParameter]);
});

test("banId_reasonMissingEnglish_refusedInEnglish", async () => {
  const replies: string[] = [];

  await ban_id(client, interaction(replies, "en-US", { member: { user: { id: "1" } } }));

  assert.deepEqual(replies, [BAN_TEXTS.en.missingParameter]);
});

test("banUsername_parameterMissingFrench_refusedInFrench", async () => {
  const replies: string[] = [];

  const actual = await ban_username(client, interaction(replies, "fr", { username: "someone" }));

  assert.equal(actual, false);
  assert.deepEqual(replies, [BAN_TEXTS.fr.missingUsernameParameter]);
});

test("banUsername_usernameMissingEnglish_noServerMemberHint", async () => {
  const replies: string[] = [];

  await ban_username(client, interaction(replies, "en-US", { reason: "triche" }));

  assert.deepEqual(replies, [BAN_TEXTS.en.missingUsernameParameter]);
  assert.doesNotMatch(replies[0], /server/);
});

test("banUsername_unknownUserEnglish_notFoundInEnglish", async () => {
  const replies: string[] = [];

  const actual = await ban_username(client, interaction(replies, "en-US", { username: "someone", reason: "triche" }));

  assert.equal(actual, true);
  assert.deepEqual(replies, [BAN_TEXTS.en.userNotFound]);
});

test("banTexts_newKeys_differBetweenLanguages", () => {
  assert.notEqual(BAN_TEXTS.fr.missingParameter, BAN_TEXTS.en.missingParameter);
  assert.notEqual(BAN_TEXTS.fr.userNotFound, BAN_TEXTS.en.userNotFound);
  assert.notEqual(BAN_TEXTS.fr.missingUsernameParameter, BAN_TEXTS.en.missingUsernameParameter);
  assert.doesNotMatch(BAN_TEXTS.fr.missingUsernameParameter, /serveur/);
});
