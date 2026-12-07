import test, { after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { randomUUID } from "node:crypto";

// Base jetable désignée avant l'import : `broadcast` lit `ChannelPartner`.
const TMP_DIR = path.join(os.tmpdir(), "bgenji-broadcast-" + randomUUID());
fs.mkdirSync(TMP_DIR, { recursive: true });
process.env.BDD_PATH = path.join(TMP_DIR, "bot.sqlite");
process.env.OWNER_ID = "owner-1";
process.env.INFO_SERV = "log-channel";

import type { ChatInputCommandInteraction, Client } from "discord.js";
import { closeBddInstance, getBddInstance, resetBddInstance, setBddRestoring } from "../../bdd/Bdd.js";
import { BDD_RESTORING_ERROR, isBddRestoringError } from "../../bdd/restoringError.js";
import { broadcast, BROADCAST_HEADER } from "../../commandsHandlers/broadcast.js";
import { reserveStaffDm, resetStaffDmQuotaForTests, STAFF_DM_LIMIT } from "../../check/staffDmQuota.js";

/** Faux client : les messages postés dans les salons partenaires vont dans `posted`. */
function fakeClient(posted: string[], channelsFail = false): Client {
  return {
    users: { fetch: async () => ({ send: async () => ({ id: "dm" }) }) },
    channels: {
      fetch: async (id: string) => ({
        guild: { name: "g" },
        id,
        send: async (payload: string | { content?: string }) => {
          if (channelsFail && id !== "log-channel") throw new Error("Missing Access");
          if (id !== "log-channel") posted.push(typeof payload === "string" ? payload : payload.content ?? "");
          return { id: "m" };
        },
      }),
    },
  } as unknown as Client;
}

/** Fausse interaction du titulaire du bot (`checkPermissions` l'accepte). */
function fakeInteraction(replies: string[], locale = "fr"): ChatInputCommandInteraction {
  const record = async (p: { content?: string }) => { replies.push(p.content ?? ""); return {}; };
  return {
    user: { id: "owner-1" },
    member: { id: "owner-1" },
    locale,
    reply: record,
    editReply: record,
    deferReply: async () => ({}),
    options: { getString: () => "Annonce" },
  } as unknown as ChatInputCommandInteraction;
}

beforeEach(async () => {
  resetStaffDmQuotaForTests();
  const bdd = await getBddInstance();
  await bdd.raw("DELETE FROM ChannelPartner", []);
  await bdd.raw("INSERT INTO ChannelPartner (id_channel, id_guild) VALUES ('partner-1', 'g1')", []);
});

after(async () => {
  await closeBddInstance();
  fs.rmSync(TMP_DIR, { recursive: true, force: true });
});

/** Réserve tous les envois du titulaire sauf `left`. */
function useQuota(left: number): void {
  for (let i = 0; i < STAFF_DM_LIMIT - left; i++) reserveStaffDm("owner-1");
}

test("broadcast_overQuota_refusedInLocaleAndNothingPosted", async () => {
  useQuota(0);
  const posted: string[] = [];
  const replies: string[] = [];

  const actual = await broadcast(fakeClient(posted), fakeInteraction(replies, "en-US"));

  assert.equal(actual, false);
  assert.deepEqual(posted, []);
  assert.match(replies[0], /^Limit of 10 sends per hour reached/);
});

test("broadcast_delivered_quotaConsumed", async () => {
  useQuota(1);
  const posted: string[] = [];

  await broadcast(fakeClient(posted), fakeInteraction([]));

  assert.equal(posted.length, 1);
  assert.equal(reserveStaffDm("owner-1").allowed, false);
});

test("broadcast_noChannelReceived_quotaReleased", async () => {
  useQuota(1);

  await broadcast(fakeClient([], true), fakeInteraction([]));

  assert.equal(reserveStaffDm("owner-1").allowed, true);
});

test("broadcast_frenchLocaleDelivered_confirmedInFrench", async () => {
  const replies: string[] = [];

  await broadcast(fakeClient([]), fakeInteraction(replies, "fr"));

  assert.equal(replies.at(-1), "Diffusion effectuée dans 1 salon(s) partenaire(s) !");
});

test("broadcast_englishLocaleDelivered_confirmedInEnglish", async () => {
  const replies: string[] = [];

  await broadcast(fakeClient([]), fakeInteraction(replies, "en-US"));

  assert.equal(replies.at(-1), "Broadcast delivered to 1 partner channel(s)!");
});

test("broadcast_noChannelReceived_repliesNotDeliveredInFrench", async () => {
  const replies: string[] = [];

  await broadcast(fakeClient([], true), fakeInteraction(replies, "fr"));

  assert.equal(replies.at(-1), "Diffusion non effectuée : aucun salon partenaire ne l'a reçue. Elle ne compte pas dans ton quota d'envois.");
});

test("broadcast_noChannelReceived_repliesNotDeliveredInEnglish", async () => {
  const replies: string[] = [];

  await broadcast(fakeClient([], true), fakeInteraction(replies, "en-US"));

  assert.match(replies.at(-1) ?? "", /^Broadcast not delivered: no partner channel received it/);
});

test("broadcast_posted_startsWithBilingualHeader", async () => {
  const posted: string[] = [];

  await broadcast(fakeClient(posted), fakeInteraction([]));

  assert.equal(posted[0], `${BROADCAST_HEADER}\n> Annonce`);
  assert.equal(BROADCAST_HEADER, "# Annonce des développeurs · Developer Announcement");
});

test("broadcast_errorAfterDefer_repliesNotDeliveredAndQuotaReleased", async () => {
  useQuota(1);
  const replies: string[] = [];
  const interaction = {
    ...fakeInteraction(replies, "en-US"),
    options: { getString: () => { throw new Error("option lost"); } },
  } as unknown as ChatInputCommandInteraction;

  const actual = await broadcast(fakeClient([]), interaction);

  assert.equal(actual, true);
  assert.match(replies.at(-1) ?? "", /^Broadcast not delivered/);
  assert.equal(reserveStaffDm("owner-1").allowed, true);
});

test("broadcast_bddRestoringBeforeDefer_rethrownForMain", async () => {
  useQuota(1);
  const posted: string[] = [];
  await resetBddInstance();
  setBddRestoring(true);
  try {
    await assert.rejects(broadcast(fakeClient(posted), fakeInteraction([])), (error: unknown) => isBddRestoringError(error));
  } finally {
    setBddRestoring(false);
  }

  assert.deepEqual(posted, []);
  assert.equal(reserveStaffDm("owner-1").allowed, true);
});

test("broadcast_bddOpenFailsBeforeDefer_directReplyNotDeliveredAndQuotaReleased", async () => {
  useQuota(1);
  const replies: string[] = [];
  const calls: string[] = [];
  const base = fakeInteraction(replies, "en-US");
  const interaction = {
    ...base,
    reply: async (p: { content?: string }) => { calls.push("reply"); replies.push(p.content ?? ""); return {}; },
    editReply: async () => { calls.push("editReply"); throw new Error("InteractionNotReplied"); },
  } as unknown as ChatInputCommandInteraction;
  await resetBddInstance();
  const previous = process.env.BDD_PATH;
  // Un dossier à la place du fichier : SQLite refuse de l'ouvrir.
  process.env.BDD_PATH = TMP_DIR;
  try {
    const actual = await broadcast(fakeClient([]), interaction);
    assert.equal(actual, true);
  } finally {
    process.env.BDD_PATH = previous;
    await resetBddInstance();
  }

  assert.deepEqual(calls, ["reply"]);
  assert.match(replies.at(-1) ?? "", /^Broadcast not delivered/);
  assert.equal(reserveStaffDm("owner-1").allowed, true);
});

test("broadcast_bddRestoringAfterDefer_rethrownAndQuotaReleased", async () => {
  useQuota(1);
  const posted: string[] = [];
  const real = await getBddInstance();
  const get = real.get.bind(real);
  // La restauration commence après le différé : la lecture des salons la rencontre.
  real.get = (async () => { throw new Error(BDD_RESTORING_ERROR); }) as typeof real.get;
  try {
    await assert.rejects(broadcast(fakeClient(posted), fakeInteraction([])), (error: unknown) => isBddRestoringError(error));
  } finally {
    real.get = get;
  }

  assert.deepEqual(posted, []);
  assert.equal(reserveStaffDm("owner-1").allowed, true);
});
