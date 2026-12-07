import test from "node:test";
import assert from "node:assert/strict";
import type { Client, TextChannel } from "discord.js";
import { BANLIST_LOOKUP_BUDGET_MS, describeBan, mapWithConcurrency, newBanLookups } from "../../commandsHandlers/ban/banlist.js";
import type { Ban } from "../../bdd/types.js";

/** Exclusion de test : joueur, modérateur et motif paramétrables. */
function ban(user: string, moderator = "mod", reason = "r"): Ban {
  return { id_user: user, id_moderator: moderator, id_reason: reason, date: new Date("2026-12-01T00:00:00.000Z") };
}

/** Client dont `users.fetch` compte ses appels. */
function countingClient(failIds: string[] = []): { client: Client; fetched: string[] } {
  const fetched: string[] = [];
  const client = {
    users: {
      fetch: async (id: string) => {
        fetched.push(id);
        if (failIds.includes(id)) throw new Error("inconnu");
        return { username: "nom-" + id };
      },
    },
  } as unknown as Client;
  return { client, fetched };
}

test("mapWithConcurrency_items_keepsOrderOfResults", async () => {
  const actual = await mapWithConcurrency([30, 10, 20], 2, async (ms) => {
    await new Promise((resolve) => setTimeout(resolve, ms));
    return ms;
  });

  assert.deepEqual(actual, [30, 10, 20]);
});

test("mapWithConcurrency_limit_neverExceeded", async () => {
  let running = 0;
  let peak = 0;

  await mapWithConcurrency(Array.from({ length: 12 }, (_, i) => i), 3, async () => {
    running++;
    peak = Math.max(peak, running);
    await new Promise((resolve) => setTimeout(resolve, 5));
    running--;
  });

  assert.equal(peak, 3);
});

test("mapWithConcurrency_emptyList_returnsEmpty", async () => {
  assert.deepEqual(await mapWithConcurrency([], 5, async () => 1), []);
});

test("describeBan_sameModeratorManyBans_fetchedOnce", async () => {
  const { client, fetched } = countingClient();
  const lookups = newBanLookups();

  await describeBan(client, null, ban("u1"), "fr", lookups);
  await describeBan(client, null, ban("u2"), "fr", lookups);
  await describeBan(client, null, ban("u3"), "fr", lookups);

  assert.equal(fetched.filter((id) => id === "mod").length, 1);
});

test("describeBan_unknownAccount_notAskedAgainAndLabelled", async () => {
  const { client, fetched } = countingClient(["mod"]);
  const lookups = newBanLookups();

  const first = await describeBan(client, null, ban("u1"), "fr", lookups);
  await describeBan(client, null, ban("u2"), "fr", lookups);

  assert.match(first, /Unknown Moderator/);
  assert.equal(fetched.filter((id) => id === "mod").length, 1);
});

test("describeBan_afterDeadline_noDiscordCallAndIdKept", async () => {
  const { client, fetched } = countingClient();
  const lookups = newBanLookups(Date.now() - BANLIST_LOOKUP_BUDGET_MS - 1000);

  const line = await describeBan(client, null, ban("500000000000000009"), "fr", lookups);

  assert.deepEqual(fetched, []);
  assert.match(line, /Identifiant Discord : 500000000000000009\n$/);
});

test("describeBan_unreadableReason_countedWithoutLogging", async () => {
  const { client } = countingClient();
  const channel = { messages: { fetch: async () => { throw new Error("supprimé"); } } } as unknown as TextChannel;
  const lookups = newBanLookups();

  const line = await describeBan(client, channel, ban("u1"), "en", lookups);
  await describeBan(client, channel, ban("u2"), "en", lookups);

  assert.equal(lookups.reasonFailures, 2);
  assert.match(line, /UnknownReason/);
});

test("describeBan_readableReason_usedAndNotCounted", async () => {
  const { client } = countingClient();
  const channel = { messages: { fetch: async () => ({ content: "triche" }) } } as unknown as TextChannel;
  const lookups = newBanLookups();

  const line = await describeBan(client, channel, ban("u1"), "fr", lookups);

  assert.match(line, /pour `triche`/);
  assert.equal(lookups.reasonFailures, 0);
});
