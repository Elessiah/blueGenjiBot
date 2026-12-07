import test, { after } from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { randomUUID } from "node:crypto";

const TMP_DIR = path.join(os.tmpdir(), "bgenji-set-link-" + randomUUID());
fs.mkdirSync(TMP_DIR, { recursive: true });
process.env.BDD_PATH = path.join(TMP_DIR, "bot.sqlite");
process.env.OWNER_ID = "owner-1";
process.env.INFO_SERV = "log-channel";
process.env.SERV_GENJI = "guild-genji";

import type { ChatInputCommandInteraction, Client } from "discord.js";
import { closeBddInstance } from "../../bdd/Bdd.js";
import { setTournamentLink } from "../../commandsHandlers/admin/setTournamentLink.js";

after(async () => {
  await closeBddInstance();
  fs.rmSync(TMP_DIR, { recursive: true, force: true });
});

/** Faux client : tout ce qui part au salon de journal va dans `logs`. */
function fakeClient(logs: string[]): Client {
  const sink = async (payload: unknown) => { logs.push(JSON.stringify(payload)); return { id: "m" }; };
  return {
    users: { fetch: async () => ({ id: "owner-1", send: sink }) },
    channels: { fetch: async () => ({ send: sink }) },
  } as unknown as Client;
}

test("setTournamentLink_success_discordLogHasNoStaffId", async () => {
  const logs: string[] = [];
  const replies: string[] = [];
  const interaction = {
    guildId: "guild-genji",
    user: { id: "owner-1" },
    member: { id: "owner-1" },
    locale: "fr",
    reply: async (p: { content?: string }) => { replies.push(p.content ?? ""); return {}; },
    options: { getString: (name: string) => (name === "lien" ? "cast" : null) },
  } as unknown as ChatInputCommandInteraction;

  await setTournamentLink(fakeClient(logs), interaction);

  assert.match(replies[0] ?? "", /^✅/);
  assert.ok(logs.some((log) => log.includes("par un membre du staff")), JSON.stringify(logs));
  assert.ok(logs.every((log) => !log.includes("owner-1")), JSON.stringify(logs));
});

test("setTournamentLink_englishLocalePartnerGuild_refusalInEnglish", async () => {
  const replies: string[] = [];
  const interaction = {
    guildId: "guild-partner",
    user: { id: "owner-1" },
    member: { id: "owner-1" },
    locale: "en-GB",
    reply: async (p: { content?: string }) => { replies.push(p.content ?? ""); return {}; },
    options: { getString: () => null },
  } as unknown as ChatInputCommandInteraction;

  await setTournamentLink(fakeClient([]), interaction);

  assert.deepEqual(replies, ["❌ Command reserved for BlueGenji admins."]);
});

test("setTournamentLink_englishLocaleSaved_englishLabel", async () => {
  const replies: string[] = [];
  const interaction = {
    guildId: "guild-genji",
    user: { id: "owner-1" },
    member: { id: "owner-1" },
    locale: "en-US",
    reply: async (p: { content?: string }) => { replies.push(p.content ?? ""); return {}; },
    options: { getString: (name: string) => (name === "lien" ? "cast" : null) },
  } as unknown as ChatInputCommandInteraction;

  await setTournamentLink(fakeClient([]), interaction);

  assert.match(replies[0] ?? "", /^✅ Caster form: default link restored/);
});
