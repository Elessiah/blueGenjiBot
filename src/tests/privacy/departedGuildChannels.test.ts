import test from "node:test";
import assert from "node:assert/strict";
import type { Client } from "discord.js";

import { rememberDepartedGuildChannels, takeDepartedGuildChannels } from "../../privacy/departedGuildChannels.js";

/**
 * Client dont le cache tient un serveur et ses salons, tel qu'au paquet
 * `GUILD_DELETE`, avant que discord.js ne les retire.
 */
function clientWithGuild(guildId: string, channelIds: string[]): Client {
  return {
    guilds: {
      cache: new Map([[guildId, { id: guildId, channels: { cache: new Map(channelIds.map((id) => [id, { id }])) } }]]),
    },
  } as unknown as Client;
}

test("rememberDepartedGuildChannels_guildDeletePacketCachedGuild_takeReturnsItsChannels", () => {
  const client = clientWithGuild("g-left", ["c-1", "c-2"]);

  rememberDepartedGuildChannels(client, { t: "GUILD_DELETE", d: { id: "g-left" } });

  assert.deepEqual(takeDepartedGuildChannels("g-left"), ["c-1", "c-2"]);
});

test("rememberDepartedGuildChannels_unavailablePacket_takeReturnsEmpty", () => {
  const client = clientWithGuild("g-outage", ["c-1"]);

  rememberDepartedGuildChannels(client, { t: "GUILD_DELETE", d: { id: "g-outage", unavailable: true } });

  assert.deepEqual(takeDepartedGuildChannels("g-outage"), []);
});

test("rememberDepartedGuildChannels_otherPacketType_takeReturnsEmpty", () => {
  const client = clientWithGuild("g-other", ["c-1"]);

  rememberDepartedGuildChannels(client, { t: "GUILD_UPDATE", d: { id: "g-other" } });

  assert.deepEqual(takeDepartedGuildChannels("g-other"), []);
});

test("rememberDepartedGuildChannels_guildNotCached_takeReturnsEmpty", () => {
  const client = clientWithGuild("g-cached", ["c-1"]);

  rememberDepartedGuildChannels(client, { t: "GUILD_DELETE", d: { id: "g-unknown" } });

  assert.deepEqual(takeDepartedGuildChannels("g-unknown"), []);
});

test("takeDepartedGuildChannels_secondCall_returnsEmpty", () => {
  rememberDepartedGuildChannels(clientWithGuild("g-twice", ["c-1"]), { t: "GUILD_DELETE", d: { id: "g-twice" } });
  takeDepartedGuildChannels("g-twice");

  assert.deepEqual(takeDepartedGuildChannels("g-twice"), []);
});
