import test, { after } from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { randomUUID } from "node:crypto";

const TMP_DB = path.join(os.tmpdir(), `bgenji-search-cooldown-${randomUUID()}.sqlite`);
process.env.BDD_PATH = TMP_DB;

import { closeBddInstance, getBddInstance } from "../../bdd/Bdd.js";
import { postSearchWithCooldown, SEARCH_COOLDOWN_MINUTES } from "../../check/searchCooldown.js";
import { searchCooldownRefusal } from "../../commandsHandlers/searchCooldownText.js";

const OWNER = "owner-1";

after(async () => {
  await closeBddInstance();
  fs.rmSync(TMP_DB, { force: true });
});

/** Une recherche `/scrim` de l'auteur donné. */
function scrimPost(authorId: string) {
  return { kind: "scrim" as const, authorId, game: "marvel_rivals", level: "avance", guildId: "g1" };
}

/** Une recherche `/recrute` de l'auteur donné. */
function recrutePost(authorId: string) {
  return { kind: "recrute" as const, authorId, role: "tank", guildId: "g1" };
}

async function scrimCount(authorId: string): Promise<number> {
  const bdd = await getBddInstance();
  const rows = await bdd.raw<{ n: number }>("SELECT COUNT(*) AS n FROM Scrim WHERE id_author = ?", [authorId]);
  return rows[0].n;
}

test("postSearchWithCooldown_firstScrim_isPosted", async () => {
  const bdd = await getBddInstance();

  const actual = await postSearchWithCooldown(bdd, scrimPost("a1"), OWNER);

  assert.deepEqual(actual, { posted: true });
  assert.equal(await scrimCount("a1"), 1);
});

test("postSearchWithCooldown_secondScrimWithinWindow_isRefusedWithoutWriting", async () => {
  const bdd = await getBddInstance();
  await postSearchWithCooldown(bdd, scrimPost("a2"), OWNER);

  const actual = await postSearchWithCooldown(bdd, scrimPost("a2"), OWNER);

  assert.deepEqual(actual, { posted: false, retryAfterMinutes: SEARCH_COOLDOWN_MINUTES });
  assert.equal(await scrimCount("a2"), 1);
});

test("postSearchWithCooldown_lastScrimNineMinutesAgo_isRefusedWithOneMinuteLeft", async () => {
  const bdd = await getBddInstance();
  await bdd.write("INSERT INTO Scrim (id_author, game, level, id_guild, date) VALUES (?, 'marvel_rivals', 'avance', 'g1', datetime('now', '-9 minutes'))", ["a3"]);

  const actual = await postSearchWithCooldown(bdd, scrimPost("a3"), OWNER);

  assert.deepEqual(actual, { posted: false, retryAfterMinutes: 1 });
});

test("postSearchWithCooldown_lastScrimElevenMinutesAgo_isPosted", async () => {
  const bdd = await getBddInstance();
  await bdd.write("INSERT INTO Scrim (id_author, game, level, id_guild, date) VALUES (?, 'marvel_rivals', 'avance', 'g1', datetime('now', '-11 minutes'))", ["a4"]);

  const actual = await postSearchWithCooldown(bdd, scrimPost("a4"), OWNER);

  assert.deepEqual(actual, { posted: true });
  assert.equal(await scrimCount("a4"), 2);
});

test("postSearchWithCooldown_recruteAfterScrim_hasItsOwnQuota", async () => {
  const bdd = await getBddInstance();
  await postSearchWithCooldown(bdd, scrimPost("a5"), OWNER);

  const actual = await postSearchWithCooldown(bdd, recrutePost("a5"), OWNER);

  assert.deepEqual(actual, { posted: true });
});

test("postSearchWithCooldown_secondRecruteWithinWindow_isRefused", async () => {
  const bdd = await getBddInstance();
  await postSearchWithCooldown(bdd, recrutePost("a6"), OWNER);

  const actual = await postSearchWithCooldown(bdd, recrutePost("a6"), OWNER);

  assert.equal(actual.posted, false);
});

test("postSearchWithCooldown_otherAuthor_hasItsOwnQuota", async () => {
  const bdd = await getBddInstance();
  await postSearchWithCooldown(bdd, scrimPost("a7"), OWNER);

  const actual = await postSearchWithCooldown(bdd, scrimPost("a8"), OWNER);

  assert.deepEqual(actual, { posted: true });
});

test("postSearchWithCooldown_owner_isExempt", async () => {
  const bdd = await getBddInstance();
  await postSearchWithCooldown(bdd, scrimPost(OWNER), OWNER);

  const actual = await postSearchWithCooldown(bdd, scrimPost(OWNER), OWNER);

  assert.deepEqual(actual, { posted: true });
  assert.equal(await scrimCount(OWNER), 2);
});

test("searchCooldownRefusal_frenchOneMinute_singular", () => {
  assert.equal(searchCooldownRefusal("fr", 1), "Une recherche toutes les 10 minutes : réessaie dans 1 minute.");
});

test("searchCooldownRefusal_englishSeveralMinutes_plural", () => {
  assert.equal(searchCooldownRefusal("en", 4), "You can publish one search every 10 minutes: try again in 4 minutes.");
});

test("searchCooldownRefusal_fractionalMinutes_roundsUp", () => {
  assert.equal(searchCooldownRefusal("fr", 2.1), "Une recherche toutes les 10 minutes : réessaie dans 3 minutes.");
});
