import test from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import fs from "node:fs";

// Isolation BDD : fichier SQLite temporaire propre a ce fichier, pose avant
// le premier appel a getBddInstance().
const TMP_DB = path.join(os.tmpdir(), `bgenji-scrim-${randomUUID()}.sqlite`);
process.env.BDD_PATH = TMP_DB;

import type { Client, ChatInputCommandInteraction } from "discord.js";
import { scrim, SCRIM_GAME, SCRIM_GAME_LABEL, SCRIM_TEXTS } from "../../commandsHandlers/scrim.js";
import { commands } from "../../config/commands.js";
import { getBddInstance, closeBddInstance, resetBddInstance, setBddRestoring } from "../../bdd/Bdd.js";
import { isBddRestoringError } from "../../bdd/restoringError.js";
import { setModuleEnabled } from "../../modules/moduleGuard.js";
import { recrute, RECRUTE_TEXTS } from "../../commandsHandlers/recrute.js";
import { choiceLabel, RECRUIT_ROLE_CHOICES, SCRIM_LEVEL_CHOICES } from "../../config/searchChoices.js";

type Reply = { content: string };

/** Interaction minimale : options lues par nom, reponses capturees. */
function fakeInteraction(options: Record<string, string>, userId: string) {
  const replies: Reply[] = [];
  const interaction = {
    user: { id: userId },
    guild: { name: "Serveur test" },
    client: {},
    options: {
      getString(name: string, required?: boolean): string | null {
        if (name in options) return options[name];
        if (required) throw new Error(`option requise absente : ${name}`);
        return null;
      },
    },
    async reply(payload: Reply) { replies.push(payload); },
    async editReply(payload: Reply) { replies.push(payload); },
  };
  return { interaction: interaction as unknown as ChatInputCommandInteraction, replies };
}

const client = null as unknown as Client;

test("/scrim ne propose plus de choix de jeu", () => {
  const options = (commands.scrim.parameters as { options?: { name: string }[] }).options ?? [];
  assert.deepEqual(options.map((o) => o.name), ["niveau"]);
  assert.match(commands.scrim.parameters.description, /Marvel Rivals/);
});

test("aucune commande ne propose Overwatch", () => {
  assert.doesNotMatch(JSON.stringify(commands), /overwatch/i);
});

test("/recrute annonce Marvel Rivals", () => {
  assert.match(commands.recrute.parameters.description, /Marvel Rivals/);
});

test("/scrim enregistre toujours Marvel Rivals, sans option jeu", async () => {
  const userId = "900000000000000001";
  const { interaction, replies } = fakeInteraction({ niveau: "avance" }, userId);
  await scrim(client, interaction, "910000000000000001");

  const bdd = await getBddInstance();
  const rows = await bdd.raw<{ game: string; level: string }>(
    "SELECT game, level FROM Scrim WHERE id_author = ?",
    [userId]
  );
  assert.deepEqual(rows.map((r) => ({ ...r })), [{ game: SCRIM_GAME, level: "avance" }]);
  assert.equal(SCRIM_GAME, "marvel_rivals");
  assert.equal(replies.length, 1);
  assert.equal(replies[0].content, `Recherche de scrim publiée : **${SCRIM_GAME_LABEL}** (Avancé).`);
});

test("/scrim ignore une ancienne option jeu envoyee par un client en cache", async () => {
  const userId = "900000000000000002";
  const { interaction } = fakeInteraction({ jeu: "overwatch2", niveau: "debutant" }, userId);
  await scrim(client, interaction, "910000000000000001");

  const bdd = await getBddInstance();
  const rows = await bdd.raw<{ game: string }>("SELECT game FROM Scrim WHERE id_author = ?", [userId]);
  assert.deepEqual(rows.map((r) => r.game), [SCRIM_GAME]);
});

test("/scrim refuse d'ecrire quand le module scrims est desactive", async () => {
  const guildId = "910000000000000002";
  const userId = "900000000000000003";
  await setModuleEnabled(guildId, "scrims", false);
  const { interaction, replies } = fakeInteraction({ niveau: "avance" }, userId);
  await scrim(client, interaction, guildId);

  const bdd = await getBddInstance();
  const rows = await bdd.raw<{ game: string }>("SELECT game FROM Scrim WHERE id_author = ?", [userId]);
  assert.equal(rows.length, 0);
  assert.equal(replies[0].content, "Le module Scrims est désactivé sur ce serveur.");
});

test("/scrim niveau et /recrute role sont des choix fermes", () => {
  type Opt = { name: string; choices?: { value: string }[] };
  const niveau = ((commands.scrim.parameters as { options?: Opt[] }).options ?? [])[0];
  const role = ((commands.recrute.parameters as { options?: Opt[] }).options ?? [])[0];
  assert.deepEqual(niveau.choices?.map((c) => c.value), SCRIM_LEVEL_CHOICES.map((c) => c.value));
  assert.deepEqual(role.choices?.map((c) => c.value), RECRUIT_ROLE_CHOICES.map((c) => c.value));
});

test("choiceLabel rend le libelle d'une valeur de la liste, null sinon", () => {
  assert.equal(choiceLabel(SCRIM_LEVEL_CHOICES, "intermediaire"), "Intermédiaire");
  assert.equal(choiceLabel(RECRUIT_ROLE_CHOICES, "Pseudo#1234"), null);
});

test("/scrim refuse un niveau hors liste (client en cache, texte libre) sans rien ecrire", async () => {
  const userId = "900000000000000004";
  const { interaction, replies } = fakeInteraction({ niveau: "cherche MonPseudo" }, userId);
  await scrim(client, interaction, "910000000000000001");
  const bdd = await getBddInstance();
  const rows = await bdd.raw("SELECT 1 FROM Scrim WHERE id_author = ?", [userId]);
  assert.equal(rows.length, 0);
  assert.match(replies[0].content, /Niveau inconnu/);
});

test("/recrute enregistre la valeur et affiche le libelle ; refuse un role hors liste", async () => {
  const userId = "900000000000000005";
  const ok = fakeInteraction({ role: "heal" }, userId);
  await recrute(client, ok.interaction, "910000000000000001");
  const bdd = await getBddInstance();
  const rows = await bdd.raw<{ role: string }>("SELECT role FROM Recrute WHERE id_author = ?", [userId]);
  assert.deepEqual(rows.map((r) => r.role), ["heal"]);
  assert.equal(ok.replies[0].content, "Recherche publiée : **Heal**.");

  const ko = fakeInteraction({ role: "n'importe quoi" }, userId);
  await recrute(client, ko.interaction, "910000000000000001");
  assert.equal((await bdd.raw("SELECT 1 FROM Recrute WHERE id_author = ?", [userId])).length, 1);
  assert.match(ko.replies[0].content, /Rôle inconnu/);
});

test("scrim_secondPostWithinTenMinutes_repliesCooldownWithoutWriting", async () => {
  const userId = "900000000000000006";
  await scrim(client, fakeInteraction({ niveau: "avance" }, userId).interaction, "910000000000000001");
  const second = fakeInteraction({ niveau: "debutant" }, userId);

  await scrim(client, second.interaction, "910000000000000001");

  const bdd = await getBddInstance();
  assert.equal((await bdd.raw("SELECT 1 FROM Scrim WHERE id_author = ?", [userId])).length, 1);
  assert.equal(second.replies[0].content, "Une recherche toutes les 10 minutes : réessaie dans 10 minutes.");
});

test("recrute_secondPostWithinTenMinutesEnglishClient_repliesEnglishCooldown", async () => {
  const userId = "900000000000000007";
  await recrute(client, fakeInteraction({ role: "heal" }, userId).interaction, "910000000000000001");
  const second = fakeInteraction({ role: "tank" }, userId);
  (second.interaction as unknown as { locale: string }).locale = "en-US";

  await recrute(client, second.interaction, "910000000000000001");

  const bdd = await getBddInstance();
  assert.equal((await bdd.raw("SELECT 1 FROM Recrute WHERE id_author = ?", [userId])).length, 1);
  assert.equal(second.replies[0].content, "You can publish one search every 10 minutes: try again in 10 minutes.");
});

test("scrim_englishClient_successAndModuleRefusalInEnglish", async () => {
  const userId = "900000000000000008";
  const ok = fakeInteraction({ niveau: "avance" }, userId);
  (ok.interaction as unknown as { locale: string }).locale = "en-US";

  await scrim(client, ok.interaction, "910000000000000001");

  assert.equal(ok.replies[0].content, `Scrim search posted: **${SCRIM_GAME_LABEL}** (Avancé).`);
  const guildId = "910000000000000003";
  await setModuleEnabled(guildId, "scrims", false);
  const off = fakeInteraction({ niveau: "avance" }, "900000000000000009");
  (off.interaction as unknown as { locale: string }).locale = "en-GB";
  await scrim(client, off.interaction, guildId);
  assert.equal(off.replies[0].content, SCRIM_TEXTS.en.moduleDisabled);
});

test("recrute_englishClient_successAndUnknownRoleInEnglish", async () => {
  const userId = "900000000000000010";
  const ok = fakeInteraction({ role: "heal" }, userId);
  (ok.interaction as unknown as { locale: string }).locale = "en-US";

  await recrute(client, ok.interaction, "910000000000000001");

  assert.equal(ok.replies[0].content, "Search posted: **Heal**.");
  const ko = fakeInteraction({ role: "n'importe quoi" }, "900000000000000011");
  (ko.interaction as unknown as { locale: string }).locale = "en-US";
  await recrute(client, ko.interaction, "910000000000000001");
  assert.equal(ko.replies[0].content, RECRUTE_TEXTS.en.unknownRole);
});

test("searchTexts_everyKey_differsBetweenLanguages", () => {
  for (const key of ["unknownLevel", "moduleDisabled", "failed"] as const) assert.notEqual(SCRIM_TEXTS.fr[key], SCRIM_TEXTS.en[key]);
  for (const key of ["unknownRole", "moduleDisabled", "failed"] as const) assert.notEqual(RECRUTE_TEXTS.fr[key], RECRUTE_TEXTS.en[key]);
});

test("scrimAndRecrute_bddRestoring_rethrownForMainWithoutReply", async () => {
  await resetBddInstance();
  setBddRestoring(true);
  const s = fakeInteraction({ niveau: "avance" }, "900000000000000012");
  const r = fakeInteraction({ role: "heal" }, "900000000000000012");
  try {
    await assert.rejects(scrim(client, s.interaction, null), (error: unknown) => isBddRestoringError(error));
    await assert.rejects(recrute(client, r.interaction, null), (error: unknown) => isBddRestoringError(error));
  } finally {
    setBddRestoring(false);
  }

  assert.deepEqual(s.replies, []);
  assert.deepEqual(r.replies, []);
});

test.after(async () => {
  await closeBddInstance();
  await new Promise((r) => setTimeout(r, 50));
  try { fs.unlinkSync(TMP_DB); } catch { /* noop */ }
});
