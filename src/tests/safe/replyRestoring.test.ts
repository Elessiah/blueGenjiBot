import test from "node:test";
import assert from "node:assert/strict";
import type { ChatInputCommandInteraction } from "discord.js";
import { replyRestoring, RESTORING_REPLY, UNAVAILABLE_REPLY } from "../../safe/replyRestoring.js";

type Call = { via: string; content: string };

/** Fausse interaction : chaque réponse est notée avec la méthode employée. */
function fakeInteraction(calls: Call[], state: { locale?: string; deferred?: boolean; replied?: boolean; fails?: boolean } = {}): ChatInputCommandInteraction {
  const record = (via: string) => async (p: { content: string }) => {
    if (state.fails) throw new Error("Unknown interaction");
    calls.push({ via, content: p.content });
    return {};
  };
  return {
    locale: state.locale ?? "fr",
    deferred: state.deferred ?? false,
    replied: state.replied ?? false,
    client: { channels: { fetch: async () => ({ send: async () => ({ id: "log" }) }) } },
    reply: record("reply"),
    editReply: record("editReply"),
    followUp: record("followUp"),
  } as unknown as ChatInputCommandInteraction;
}

test("replyRestoring_notReplied_repliesFrench", async () => {
  const calls: Call[] = [];

  await replyRestoring(fakeInteraction(calls));

  assert.deepEqual(calls, [{ via: "reply", content: RESTORING_REPLY.fr }]);
});

test("replyRestoring_deferred_lateReplyEnglish", async () => {
  const calls: Call[] = [];

  await replyRestoring(fakeInteraction(calls, { locale: "en-GB", deferred: true }));

  assert.deepEqual(calls, [{ via: "editReply", content: RESTORING_REPLY.en }]);
});

test("replyRestoring_replyThrows_doesNotThrow", async () => {
  await assert.doesNotReject(replyRestoring(fakeInteraction([], { fails: true })));
});

test("replyRestoring_alreadyReplied_ephemeralFollowUpWithoutEditingReply", async () => {
  // Une réponse déjà donnée (publique, peut-être) n'est pas remplacée par l'avis.
  const calls: Call[] = [];

  await replyRestoring(fakeInteraction(calls, { replied: true }));

  assert.deepEqual(calls, [{ via: "followUp", content: RESTORING_REPLY.fr }]);
});

test("replyRestoring_deferredAndReplied_followUpEnglish", async () => {
  const calls: Call[] = [];

  await replyRestoring(fakeInteraction(calls, { locale: "en-US", deferred: true, replied: true }));

  assert.deepEqual(calls, [{ via: "followUp", content: RESTORING_REPLY.en }]);
});

test("unavailableReply_frenchAndEnglishDiffer", () => {
  assert.match(UNAVAILABLE_REPLY.fr, /^Service momentanément indisponible/);
  assert.match(UNAVAILABLE_REPLY.en, /^Service temporarily unavailable/);
});
