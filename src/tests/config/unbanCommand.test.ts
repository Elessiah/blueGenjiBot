import test from "node:test";
import assert from "node:assert/strict";
import { commands } from "../../config/commands.js";

type UnbanParameters = {
  description_localizations?: Record<string, string>;
  options: { name: string; description: string; description_localizations?: Record<string, string> }[];
};

test("unbanCommand_idOption_describesDiscordIdInEnglishAndFrench", () => {
  const params = commands.unban.parameters as unknown as UnbanParameters;
  const option = params.options.find((o) => o.name === "id_ban");

  // /ban-list est fermée aux administrateurs partenaires : l'option ne doit plus y renvoyer.
  assert.equal(option?.description, "Discord ID of the banned player");
  assert.equal(option?.description_localizations?.fr, "Identifiant Discord du joueur exclu");
  assert.doesNotMatch(option?.description ?? "", /ban-list/);
});

test("unbanCommand_description_hasFrenchLocalization", () => {
  const params = commands.unban.parameters as unknown as UnbanParameters;

  assert.match(params.description_localizations?.fr ?? "", /^Lève une exclusion/);
});

test("unbanCommand_description_namesBlueGenjiStaffWithoutMemberThreshold", () => {
  const params = commands.unban.parameters as unknown as UnbanParameters & { description: string };

  assert.match(params.description, /BlueGenji staff/);
  assert.match(params.description_localizations?.fr ?? "", /staff BlueGenji/);
  assert.doesNotMatch(params.description, /50/);
  assert.doesNotMatch(params.description_localizations?.fr ?? "", /50/);
});

test("unbanCommand_description_ownerPresidencyFromAnyServer", () => {
  const params = commands.unban.parameters as unknown as UnbanParameters & { description: string };

  // Comme les conditions d'utilisation : titulaire et présidence depuis tout serveur.
  assert.match(params.description, /owner\/presidency anywhere, admins from a BlueGenji server/);
  assert.match(params.description_localizations?.fr ?? "", /titulaire\/présidence partout, admins d'un serveur BlueGenji/);
});

test("banListCommand_description_englishWithFrenchLocalization", () => {
  const params = commands["ban-list"].parameters as unknown as UnbanParameters & { description: string };

  assert.equal(params.description, "Show the network-wide ban list (BlueGenji staff)");
  assert.equal(params.description_localizations?.fr, "Affiche la liste des exclusions de tout le réseau (STAFF BLUEGENJI)");
});
