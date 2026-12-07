import test, { after } from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { randomUUID } from "node:crypto";

// `fillBlueCommands` lit la base (choix des serveurs) : une base jetable.
const TMP_DIR = path.join(os.tmpdir(), "bgenji-cmd-desc-" + randomUUID());
fs.mkdirSync(TMP_DIR, { recursive: true });
process.env.BDD_PATH = path.join(TMP_DIR, "bot.sqlite");

import type { Client } from "discord.js";
import { closeBddInstance } from "../../bdd/Bdd.js";
import { commands } from "../../config/commands.js";
import { fillBlueCommands } from "../../config/fillBlueCommands.js";

after(async () => {
  await closeBddInstance();
  fs.rmSync(TMP_DIR, { recursive: true, force: true });
});

/** Plafond de Discord pour une description et chacune de ses traductions. */
const DISCORD_DESCRIPTION_MAX = 100;

type Described = {
  description?: string;
  description_localizations?: Record<string, string>;
  options?: Described[];
};

/** Toutes les descriptions d'une commande et de ses options, avec leur chemin. */
function descriptions(path: string, node: Described): [string, string][] {
  const own: [string, string][] = node.description === undefined ? [] : [[path, node.description]];
  const localized = Object.entries(node.description_localizations ?? {})
    .map(([lang, text]): [string, string] => [`${path} (${lang})`, text]);
  const nested = (node.options ?? []).flatMap((option, i) => descriptions(`${path}.options[${i}]`, option));
  return [...own, ...localized, ...nested];
}

/** Descriptions qui dépassent le plafond de Discord. */
function tooLong(table: Record<string, { parameters: unknown }>): [string, number][] {
  return Object.entries(table)
    .flatMap(([name, command]) => descriptions(name, command.parameters as Described))
    .filter(([, text]) => text.length > DISCORD_DESCRIPTION_MAX)
    .map(([where, text]): [string, number] => [where, text.length]);
}

// Une seule description trop longue fait refuser par Discord tout l'envoi
// groupé des commandes d'un serveur (`rest.put`) : aucune n'est mise à jour.
test("commands_allDescriptions_atMost100Chars", () => {
  assert.deepEqual(tooLong(commands as unknown as Record<string, { parameters: unknown }>), []);
});

test("fillBlueCommands_allDescriptions_atMost100Chars", async () => {
  const client = {
    users: { fetch: async () => ({ username: "x", send: async () => ({ id: "dm" }) }) },
    channels: { fetch: async () => ({ send: async () => ({ id: "log" }) }) },
    guilds: { fetch: async () => ({ name: "g" }) },
  } as unknown as Client;

  const blue = await fillBlueCommands(client);

  assert.deepEqual(tooLong(blue as unknown as Record<string, { parameters: unknown }>), []);
});

test("fillBlueCommands_broadcastAndContactAdmin_haveFrenchLocalizations", async () => {
  const client = {
    users: { fetch: async () => ({ username: "x", send: async () => ({ id: "dm" }) }) },
    channels: { fetch: async () => ({ send: async () => ({ id: "log" }) }) },
    guilds: { fetch: async () => ({ name: "g" }) },
  } as unknown as Client;

  const blue = await fillBlueCommands(client);
  const broadcast = blue.broadcast.parameters as unknown as Described;
  const contact = blue["contact-admin-server"].parameters as unknown as Described;

  assert.match(broadcast.description_localizations?.fr ?? "", /^Envoie un message dans tous les salons partenaires/);
  assert.equal(broadcast.options?.[0].description_localizations?.fr, "Message à diffuser");
  assert.match(contact.description_localizations?.fr ?? "", /^Envoie un message aux administrateurs d'un serveur/);
  assert.deepEqual(contact.options?.map((o) => o.description_localizations?.fr), ["Serveur visé", "Contenu de ton message"]);
});
