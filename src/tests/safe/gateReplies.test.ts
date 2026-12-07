import test from "node:test";
import assert from "node:assert/strict";
import { BANNED_REPLY, UNKNOWN_COMMAND_REPLY } from "../../safe/gateReplies.js";

test("bannedReply_frenchAndEnglish_bothPresent", () => {
  assert.match(BANNED_REPLY.fr, /^Les membres exclus ne peuvent pas utiliser les commandes/);
  assert.match(BANNED_REPLY.en, /^Banned members cannot use commands/);
});

test("unknownCommandReply_frenchAndEnglish_bothPresent", () => {
  assert.equal(UNKNOWN_COMMAND_REPLY.fr, "Commande introuvable.");
  assert.equal(UNKNOWN_COMMAND_REPLY.en, "Command not found");
});
