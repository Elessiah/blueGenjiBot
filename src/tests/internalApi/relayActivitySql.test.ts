import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { Bdd } from "../../bdd/Bdd.js";
import { RELAY_ACTIVITY_SQL } from "../../internalApi.js";

/** Ancienne forme de la requête : fenêtre posée sur `date(date)`, qui parcourt la table. */
const FORMER_SQL =
  "SELECT date(date) AS day, COUNT(*) AS count FROM DPMsg WHERE date(date) > date('now', ?) GROUP BY day ORDER BY day ASC";

async function openBdd(t: test.TestContext): Promise<Bdd> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bg-activity-"));
  const log = console.log;
  console.log = () => {};
  const bdd = await Bdd.create(path.join(dir, "bot.sqlite"));
  console.log = log;
  t.after(async () => {
    await bdd.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return bdd;
}

test("relayActivitySql_boundaryRows_sameDaysAsFormerQuery", async (t) => {
  const bdd = await openBdd(t);
  // Bornes de la fenêtre -7 jours : veille de la fenêtre (23:59:59, exclue),
  // premier instant du premier jour retenu (00:00:00), milieu de journée,
  // aujourd'hui et demain.
  const offsets = [
    "datetime('now', '-7 day', 'start of day', '+23 hours', '+59 minutes', '+59 seconds')",
    "datetime('now', '-6 day', 'start of day')",
    "datetime('now', '-6 day', 'start of day', '+12 hours')",
    "datetime('now', '-3 day')",
    "datetime('now')",
    "datetime('now', '+1 day')",
  ];
  for (const [i, expr] of offsets.entries()) {
    await bdd.raw(`INSERT INTO DPMsg (id_msg, id_channel, id_og, date) VALUES ('m${i}', 'c', 'o', ${expr})`);
  }

  for (const days of [1, 7, 30]) {
    const window = [`-${days} day`];
    assert.deepEqual(await bdd.raw(RELAY_ACTIVITY_SQL, window), await bdd.raw(FORMER_SQL, window));
  }
  const rows = await bdd.raw<{ day: string; count: number }>(RELAY_ACTIVITY_SQL, ["-7 day"]);
  assert.equal(rows.reduce((sum, row) => sum + Number(row.count), 0), 5);
});

test("relayActivitySql_queryPlan_usesDateIndex", async (t) => {
  const bdd = await openBdd(t);

  const plan = await bdd.raw<{ detail: string }>(`EXPLAIN QUERY PLAN ${RELAY_ACTIVITY_SQL}`, ["-7 day"]);

  assert.ok(plan.some((row) => /idx_dpmsg_date/.test(row.detail)), plan.map((row) => row.detail).join(" | "));
  assert.ok(!plan.some((row) => /^SCAN DPMsg$/.test(row.detail)));
});
