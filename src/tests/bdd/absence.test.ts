import test from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import fs from "node:fs";

const TMP_DB = path.join(os.tmpdir(), `bgenji-absence-${randomUUID()}.sqlite`);
process.env.BDD_PATH = TMP_DB;

import { getBddInstance, closeBddInstance } from "../../bdd/Bdd.js";

const GUILD = "guild-1";
const OTHER_GUILD = "guild-2";

test("setAbsence puis getUserAbsence rend la plage enregistrée", async () => {
  const bdd = await getBddInstance();
  const status = await bdd.setAbsence("alice", GUILD, "2025-12-10", "2025-12-12", "msg-1");
  assert.equal(status.success, true);
  const absence = await bdd.getUserAbsence(GUILD, "alice", "2025-12-05");
  assert.equal(absence?.start_date, "2025-12-10");
  assert.equal(absence?.end_date, "2025-12-12");
  assert.equal(absence?.id_message, "msg-1");
});

test("getUserAbsence ignore une absence terminée", async () => {
  const bdd = await getBddInstance();
  await bdd.setAbsence("carol", GUILD, "2025-11-01", "2025-11-03", null);
  assert.equal(await bdd.getUserAbsence(GUILD, "carol", "2025-11-10"), null);
});

test("getActiveAbsences ne rend que les absences du jour, par serveur", async () => {
  const bdd = await getBddInstance();
  await bdd.setAbsence("dave", GUILD, "2026-01-05", "2026-01-07", null);
  await bdd.setAbsence("erin", OTHER_GUILD, "2026-01-05", "2026-01-07", null);
  const active = await bdd.getActiveAbsences(GUILD, "2026-01-06");
  assert.deepEqual(active.map((row) => row.id_user).sort(), ["dave"]);
  // Hors plage : rien.
  assert.deepEqual(await bdd.getActiveAbsences(GUILD, "2026-01-10"), []);
});

test("getActiveAbsences inclut les bornes (premier et dernier jour)", async () => {
  const bdd = await getBddInstance();
  await bdd.setAbsence("frank", "guild-bornes", "2026-02-10", "2026-02-12", null);
  assert.equal((await bdd.getActiveAbsences("guild-bornes", "2026-02-10")).length, 1);
  assert.equal((await bdd.getActiveAbsences("guild-bornes", "2026-02-12")).length, 1);
  assert.equal((await bdd.getActiveAbsences("guild-bornes", "2026-02-09")).length, 0);
  assert.equal((await bdd.getActiveAbsences("guild-bornes", "2026-02-13")).length, 0);
});

test("cancelAbsence retire l'absence et rend sa ligne, puis null", async () => {
  const bdd = await getBddInstance();
  await bdd.setAbsence("gina", "guild-cancel", "2026-03-10", "2026-03-12", "msg-cancel");
  const removed = await bdd.cancelAbsence("guild-cancel", "gina", "2026-03-05");
  assert.equal(removed?.id_message, "msg-cancel");
  assert.equal(await bdd.getUserAbsence("guild-cancel", "gina", "2026-03-05"), null);
  assert.equal(await bdd.cancelAbsence("guild-cancel", "gina", "2026-03-05"), null);
});

test("purgeEndedAbsences supprime les absences passées, garde les autres", async () => {
  const bdd = await getBddInstance();
  await bdd.setAbsence("hugo", "guild-purge", "2025-10-01", "2025-10-03", null);
  await bdd.setAbsence("ines", "guild-purge", "2025-10-01", "2025-10-20", null);
  const removed = await bdd.purgeEndedAbsences("2025-10-10");
  assert.equal(removed, 1);
  const rows = await bdd.raw<{ id_user: string }>("SELECT id_user FROM Absence WHERE id_guild = ?", ["guild-purge"]);
  assert.deepEqual(rows.map((r) => r.id_user), ["ines"]);
});

test.after(async () => {
  await closeBddInstance();
  if (fs.existsSync(TMP_DB)) {
    fs.unlinkSync(TMP_DB);
  }
});
