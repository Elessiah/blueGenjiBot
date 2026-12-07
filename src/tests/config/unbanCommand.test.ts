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

  assert.match(params.description, /BLUEGENJI STAFF/);
  assert.match(params.description_localizations?.fr ?? "", /STAFF BLUEGENJI/);
  assert.doesNotMatch(params.description, /50/);
  assert.doesNotMatch(params.description_localizations?.fr ?? "", /50/);
});
