import test from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { randomUUID } from "node:crypto";

/**
 * Couche de données `Bdd` sur une base SQLite jetable : cycle de vie du
 * singleton, écritures génériques, salons partenaires, rôle arbitre, et
 * chemins d'échec (transaction annulée, table absente, base fermée).
 */

const TMP_DIR = path.join(os.tmpdir(), `bgenji-bdd-methods-${randomUUID()}`);
fs.mkdirSync(TMP_DIR, { recursive: true });
process.env.BDD_PATH = path.join(TMP_DIR, "singleton.sqlite");

import { Bdd, closeBddInstance, forgetStuckDedicatedConnections, getBddInstance, resetBddInstance, resolveBddPath } from "../../bdd/Bdd.js";
import { Database, open } from "sqlite";
import sqlite3 from "sqlite3";

/** Schéma bâti une fois ; chaque test en ouvre une copie (la rouvrir ne resème rien). */
const TEMPLATE = path.join(TMP_DIR, "template.sqlite");
let templateReady: Promise<void> | null = null;

function buildTemplate(): Promise<void> {
  templateReady ??= (async () => {
    const log = console.log;
    console.log = () => {};
    try {
      await (await Bdd.create(TEMPLATE)).close();
    } finally {
      console.log = log;
    }
  })();
  return templateReady;
}

/** Base dédiée à un test, fermée à sa fin (sous Windows un fichier ouvert bloque le nettoyage). */
async function freshBdd(t: test.TestContext): Promise<Bdd> {
  await buildTemplate();
  const file = path.join(TMP_DIR, `${randomUUID()}.sqlite`);
  fs.copyFileSync(TEMPLATE, file);
  const bdd = await Bdd.create(file);
  t.after(() => bdd.close());
  return bdd;
}

/** Base jamais ouverte : les chemins « base fermée » sans schéma à bâtir. */
function closedBdd(): Bdd {
  return new Bdd(path.join(TMP_DIR, "jamais-ouverte.sqlite"));
}

async function count(bdd: Bdd, query: string, values: unknown[] = []): Promise<number> {
  const [row] = await bdd.raw<{ n: number }>(query, values);
  return Number(row.n);
}

test.after(async () => {
  await resetBddInstance();
  fs.rmSync(TMP_DIR, { recursive: true, force: true });
});

// --- Singleton ----------------------------------------------------------------

test("fermer ou réinitialiser sans instance ouverte rend false", async () => {
  assert.equal(await closeBddInstance(), false);
  assert.equal(await resetBddInstance(), false);
});

test("resolveBddPath : BDD_PATH absolu, sinon repli sur ./data/database.sqlite", (t) => {
  const previous = process.env.BDD_PATH;
  t.after(() => { process.env.BDD_PATH = previous; });
  process.env.BDD_PATH = "  relatif/base.sqlite  ";
  assert.equal(resolveBddPath(), path.resolve("relatif/base.sqlite"));
  process.env.BDD_PATH = "   ";
  assert.equal(resolveBddPath(), path.resolve("./data/database.sqlite"));
  delete process.env.BDD_PATH;
  assert.equal(resolveBddPath(), path.resolve("./data/database.sqlite"));
});

test("getBddInstance rend le même objet ; closeBddInstance le garde fermé, resetBddInstance l'oublie", async (t) => {
  t.mock.method(console, "log", () => {});
  t.mock.method(console, "warn", () => {});
  const first = await getBddInstance();
  assert.equal(await getBddInstance(), first);

  assert.equal(await closeBddInstance(), true);
  assert.equal(await getBddInstance(), first, "l'instance fermée reste en place");
  assert.deepEqual(await first.raw("SELECT 1 AS x"), [], "une base fermée ne lit plus rien");

  assert.equal(await resetBddInstance(), true);
  const second = await getBddInstance();
  assert.notEqual(second, first);
  assert.deepEqual(await second.raw<{ x: number }>("SELECT 1 AS x"), [{ x: 1 }]);
});

test("delete() ferme la connexion sans attendre", async (t) => {
  const bdd = await freshBdd(t);
  bdd.delete();
  assert.deepEqual(await bdd.raw("SELECT 1"), []);
});

test("backupTo écrase une copie existante par un instantané lisible", async (t) => {
  const bdd = await freshBdd(t);
  await bdd.set("ServerInvite", ["id_guild", "invite_url"], ["g1", "https://discord.gg/a"]);
  const dest = path.join(TMP_DIR, `backup-${randomUUID()}.sqlite`);
  fs.writeFileSync(dest, "ancienne copie");
  await bdd.backupTo(dest);
  const copy = await Bdd.create(dest);
  try {
    assert.equal(await copy.getServerInvite("g1"), "https://discord.gg/a");
  } finally {
    await copy.close();
  }
});

// --- Écritures génériques -----------------------------------------------------

test("set : colonnes et valeurs de longueurs différentes refusées sans écrire", async (t) => {
  const bdd = await freshBdd(t);
  const status = await bdd.set("ServerInvite", ["id_guild", "invite_url"], ["g1"]);
  assert.deepEqual(status, { success: false, message: "ElemName and value must be the same length." });
  assert.equal(await count(bdd, "SELECT COUNT(*) AS n FROM ServerInvite"), 0);
});

test("set : une contrainte violée rend un statut d'échec nommant la table", async (t) => {
  const bdd = await freshBdd(t);
  await bdd.set("ServerInvite", ["id_guild", "invite_url"], ["g1", "a"]);
  const status = await bdd.set("ServerInvite", ["id_guild", "invite_url"], ["g1", "b"]);
  assert.equal(status.success, false);
  assert.match(status.message, /^Error while adding "ServerInvite": .*UNIQUE/);
});

test("set : null et undefined deviennent NULL, les autres valeurs restent liées", async (t) => {
  const bdd = await freshBdd(t);
  const status = await bdd.set("ServerInvite", ["id_guild", "invite_url", "set_by"], ["g1", "https://x", null]);
  assert.equal(status.success, true);
  const [row] = await bdd.raw<{ set_by: string | null }>("SELECT set_by FROM ServerInvite WHERE id_guild = 'g1'");
  assert.equal(row.set_by, null);
});

test("get : tri ascendant, descendant, ou aucun quand le sens n'est pas donné", async (t) => {
  const bdd = await freshBdd(t);
  for (const id of ["b", "a", "c"]) {
    await bdd.set("ServerInvite", ["id_guild", "invite_url"], [id, "u"]);
  }
  const ids = async (asc?: boolean) =>
    ((await bdd.get("ServerInvite", ["id_guild"], {}, undefined, asc, "id_guild")) as { id_guild: string }[]).map((r) => r.id_guild);
  assert.deepEqual(await ids(true), ["a", "b", "c"]);
  assert.deepEqual(await ids(false), ["c", "b", "a"]);
  assert.deepEqual((await ids(undefined)).sort(), ["a", "b", "c"]);
});

test("queryBuilder : jointures puis clause WHERE et valeurs liées", async (t) => {
  const bdd = await freshBdd(t);
  const query = await bdd.queryBuilder(
    "SELECT * FROM ChannelPartner",
    { ChannelPartnerService: "ChannelPartner.id_channel = ChannelPartnerService.id_channel" },
    { query: "id_guild = ?", values: ["g1"] },
  );
  assert.equal(query.query, "SELECT * FROM ChannelPartner JOIN ChannelPartnerService ON ChannelPartner.id_channel = ChannelPartnerService.id_channel WHERE id_guild = ?");
  assert.deepEqual(query.ret_array, ["g1"]);
});

// --- Salons partenaires -------------------------------------------------------

test("setNewPartnerChannel : crée le salon, lie le service, refuse le doublon", async (t) => {
  const bdd = await freshBdd(t);
  assert.deepEqual(await bdd.setNewPartnerChannel("chan-1", "g1", "lfs", 2), { success: true, message: "AllWentFine" });
  assert.deepEqual(await bdd.raw("SELECT id_channel, id_guild, region FROM ChannelPartner"), [{ id_channel: "chan-1", id_guild: "g1", region: 2 }]);

  // Un second service sur le même salon : pas de nouvelle ligne ChannelPartner.
  assert.equal((await bdd.setNewPartnerChannel("chan-1", "g1", "lft", 2)).success, true);
  assert.equal(await count(bdd, "SELECT COUNT(*) AS n FROM ChannelPartner"), 1);
  assert.equal(await count(bdd, "SELECT COUNT(*) AS n FROM ChannelPartnerService WHERE id_channel = 'chan-1'"), 2);

  assert.deepEqual(await bdd.setNewPartnerChannel("chan-1", "g1", "lfs", 2), { success: false, message: 'Channel is already linked to "lfs".' });
});

test("setNewPartnerChannel : région hors bornes refusée par la contrainte", async (t) => {
  const bdd = await freshBdd(t);
  const status = await bdd.setNewPartnerChannel("chan-1", "g1", "lfs", 9);
  assert.equal(status.success, false);
  assert.match(status.message, /CHECK constraint/);
  assert.equal(await count(bdd, "SELECT COUNT(*) AS n FROM ChannelPartner"), 0);
});

test("setNewPartnerChannel : service inconnu, statut d'échec sans lien orphelin", async (t) => {
  const bdd = await freshBdd(t);
  const status = await bdd.setNewPartnerChannel("chan-1", "g1", "service-inconnu", 0);
  assert.equal(status.success, false);
  assert.match(status.message, /^I have encountered an error/);
  assert.equal(await count(bdd, "SELECT COUNT(*) AS n FROM ChannelPartnerService"), 0);
});

test("deleteChannelServices retire le salon et ses services, et seulement lui", async (t) => {
  const bdd = await freshBdd(t);
  await bdd.setNewPartnerChannel("chan-1", "g1", "lfs", 0);
  await bdd.setNewPartnerChannel("chan-2", "g1", "lfs", 0);
  assert.deepEqual(await bdd.deleteChannelServices("chan-1"), { success: true, message: "Services deleted." });
  assert.deepEqual(await bdd.raw("SELECT id_channel FROM ChannelPartner"), [{ id_channel: "chan-2" }]);
  assert.deepEqual(await bdd.raw("SELECT id_channel FROM ChannelPartnerService"), [{ id_channel: "chan-2" }]);
});

test("deleteChannelServices : base fermée, statut d'échec au lieu d'une exception", async (t) => {
  const bdd = closedBdd();
  t.mock.method(console, "error", () => {});
  assert.deepEqual(await bdd.deleteChannelServices("chan-1"), { success: false, message: "Failed to delete channel services." });
});

test("deleteChannel : filtres de rang illisibles, échec nommé sans toucher au salon", async (t) => {
  const bdd = await freshBdd(t);
  await bdd.setNewPartnerChannel("chan-1", "g1", "lfs", 0);
  await bdd.raw("DROP TABLE ChannelPartnerRank");
  const status = await bdd.deleteChannel("chan-1");
  assert.equal(status.success, false);
  assert.match(status.message, /^Échec du retrait des filtres de rang : .*ChannelPartnerRank/);
  assert.equal(await count(bdd, "SELECT COUNT(*) AS n FROM ChannelPartner"), 1);
});

test("partnerRankMatcher : aucun rang demandé vaut oui, sinon il faut un filtre correspondant", async (t) => {
  const bdd = await freshBdd(t);
  assert.equal((await bdd.partnerRankMatcher([]))("chan-1"), true);
  assert.equal((await bdd.partnerRankMatcher(["gold"]))("chan-1"), false);
  await bdd.raw("INSERT INTO ChannelPartnerRank (id_channel, id_rank) SELECT 'chan-1', id_rank FROM Ranks WHERE name = 'gold'");
  const matches = await bdd.partnerRankMatcher(["silver", "gold"]);
  assert.equal(matches("chan-1"), true);
  assert.equal(matches("chan-2"), false);
  assert.equal((await bdd.partnerRankMatcher(["gold"]))("chan-2"), false);
  await bdd.close();
  assert.equal((await bdd.partnerRankMatcher(["gold"]))("chan-1"), false, "base fermée : non");
  assert.equal((await bdd.partnerRankMatcher([]))("chan-1"), true, "base fermée, sans rang : oui, comme avant");
});

test("purgeRelayOrphans_messageServiceWithoutOgMsg_deletesOnlyOrphans", async (t) => {
  const bdd = await freshBdd(t);
  await bdd.raw("INSERT INTO OGMsg (id_msg, id_author) VALUES ('m-relayed', 'a-1')");
  await bdd.raw("INSERT INTO MessageService (id_msg, id_service) VALUES ('m-relayed', 1), ('m-never-relayed', 1)");

  const removed = await bdd.purgeRelayOrphans();

  assert.equal(removed, 1);
  assert.deepEqual(await bdd.raw("SELECT id_msg FROM MessageService"), [{ id_msg: "m-relayed" }]);
});

test("purgeRelayOrphans_nullOgMsgKey_stillPurgesOrphans", async (t) => {
  const bdd = await freshBdd(t);
  await bdd.raw("INSERT INTO OGMsg (id_msg, id_author) VALUES (NULL, 'a-1')");
  await bdd.raw("INSERT INTO MessageService (id_msg, id_service) VALUES ('m-never-relayed', 1)");

  const removed = await bdd.purgeRelayOrphans();

  assert.equal(removed, 1);
});

test("purgeRelayOrphans_secondPass_removesNothing", async (t) => {
  const bdd = await freshBdd(t);
  await bdd.raw("INSERT INTO MessageService (id_msg, id_service) VALUES ('m-never-relayed', 1)");
  await bdd.purgeRelayOrphans();

  const removed = await bdd.purgeRelayOrphans();

  assert.equal(removed, 0);
});

test("purgeRelayOrphans_closedDatabase_throws", async () => {
  await assert.rejects(closedBdd().purgeRelayOrphans(), /Database is not open/);
});

test("listUnrelayedRankFilterChannels_mixedFilters_returnsDistinctUnrelayedChannels", async (t) => {
  const bdd = await freshBdd(t);
  await bdd.setNewPartnerChannel("c-partner", "g1", "lfs", 0);
  await bdd.raw("INSERT INTO ChannelPartnerRank (id_channel, id_rank) VALUES ('c-partner', 1), ('c-unrelayed', 1), ('c-unrelayed', 2)");

  const channels = await bdd.listUnrelayedRankFilterChannels();

  assert.deepEqual(channels, ["c-unrelayed"]);
});

test("listUnrelayedRankFilterChannels_insertedOutOfOrder_returnsSorted", async (t) => {
  const bdd = await freshBdd(t);
  await bdd.raw("INSERT INTO ChannelPartnerRank (id_channel, id_rank) VALUES ('c-3', 1), ('c-1', 1), ('c-2', 1)");

  const channels = await bdd.listUnrelayedRankFilterChannels();

  assert.deepEqual(channels, ["c-1", "c-2", "c-3"]);
});

test("listUnrelayedRankFilterChannels_closedDatabase_throws", async () => {
  await assert.rejects(closedBdd().listUnrelayedRankFilterChannels(), /Database is not open/);
});

test("deleteUnrelayedRankFilters_unrelayedChannel_deletesAllItsFilters", async (t) => {
  const bdd = await freshBdd(t);
  await bdd.raw("INSERT INTO ChannelPartnerRank (id_channel, id_rank) VALUES ('c-gone', 1), ('c-gone', 2), ('c-other', 1)");

  const removed = await bdd.deleteUnrelayedRankFilters(["c-gone"]);

  assert.equal(removed, 2);
  assert.equal(await count(bdd, "SELECT COUNT(*) AS n FROM ChannelPartnerRank WHERE id_channel = 'c-other'"), 1);
});

test("deleteUnrelayedRankFilters_channelAssignedMeanwhile_deletesNothing", async (t) => {
  const bdd = await freshBdd(t);
  await bdd.raw("INSERT INTO ChannelPartnerRank (id_channel, id_rank) VALUES ('c-assigned', 1)");
  await bdd.setNewPartnerChannel("c-assigned", "g1", "lfs", 0);

  const removed = await bdd.deleteUnrelayedRankFilters(["c-assigned"]);

  assert.equal(removed, 0);
  assert.equal(await count(bdd, "SELECT COUNT(*) AS n FROM ChannelPartnerRank WHERE id_channel = 'c-assigned'"), 1);
});

test("deleteUnrelayedRankFilters_severalChannels_deletesOnlyUnrelayedListed", async (t) => {
  const bdd = await freshBdd(t);
  await bdd.setNewPartnerChannel("c-relayed", "g1", "lfs", 0);
  await bdd.raw("INSERT INTO ChannelPartnerRank (id_channel, id_rank) VALUES ('c-a', 1), ('c-b', 1), ('c-b', 2), ('c-relayed', 1), ('c-other', 1)");

  const removed = await bdd.deleteUnrelayedRankFilters(["c-a", "c-b", "c-relayed"]);

  assert.equal(removed, 3);
  assert.deepEqual(
    await bdd.raw("SELECT id_channel FROM ChannelPartnerRank ORDER BY id_channel"),
    [{ id_channel: "c-other" }, { id_channel: "c-relayed" }],
  );
});

test("deleteUnrelayedRankFilters_moreThanOneChunk_deletesEveryListedChannel", async (t) => {
  const bdd = await freshBdd(t);
  const channels = Array.from({ length: 501 }, (_, i) => `c-${i}`);
  await bdd.raw(`INSERT INTO ChannelPartnerRank (id_channel, id_rank) VALUES ${channels.map(() => "(?, 1)").join(", ")}`, channels);

  const removed = await bdd.deleteUnrelayedRankFilters(channels);

  assert.equal(removed, 501);
  assert.equal(await count(bdd, "SELECT COUNT(*) AS n FROM ChannelPartnerRank"), 0);
});

test("deleteUnrelayedRankFilters_emptyList_returnsZero", async (t) => {
  const bdd = await freshBdd(t);
  await bdd.raw("INSERT INTO ChannelPartnerRank (id_channel, id_rank) VALUES ('c-kept', 1)");

  const removed = await bdd.deleteUnrelayedRankFilters([]);

  assert.equal(removed, 0);
  assert.equal(await count(bdd, "SELECT COUNT(*) AS n FROM ChannelPartnerRank"), 1);
});

test("deleteUnrelayedRankFilters_closedDatabase_throws", async () => {
  await assert.rejects(closedBdd().deleteUnrelayedRankFilters(["c-1"]), /Database is not open/);
});

test("truncateWal_fileDatabaseAfterWrites_emptiesWalFile", async (t) => {
  await buildTemplate();
  const file = path.join(TMP_DIR, `${randomUUID()}.sqlite`);
  fs.copyFileSync(TEMPLATE, file);
  const bdd = await Bdd.create(file);
  t.after(() => bdd.close());
  await bdd.raw("INSERT INTO MessageService (id_msg, id_service) VALUES ('m-1', 1)");
  await bdd.raw("DELETE FROM MessageService WHERE id_msg = 'm-1'");
  assert.ok(fs.statSync(`${file}-wal`).size > 0, "des pages écrites dans le -wal");

  const emptied = await bdd.truncateWal();

  assert.equal(emptied, true);
  assert.equal(fs.statSync(`${file}-wal`).size, 0);
});

test("truncateWal_writeLockHeldElsewhere_returnsFalseWithoutWaiting", async (t) => {
  await buildTemplate();
  const file = path.join(TMP_DIR, `${randomUUID()}.sqlite`);
  fs.copyFileSync(TEMPLATE, file);
  const bdd = await Bdd.create(file);
  t.after(() => bdd.close());
  const other = await open({ filename: file, driver: sqlite3.Database });
  t.after(() => other.close());
  await other.exec("BEGIN IMMEDIATE");
  await other.run("INSERT INTO MessageService (id_msg, id_service) VALUES ('m-held', 1)");

  const started = Date.now();
  const emptied = await bdd.truncateWal();
  const elapsed = Date.now() - started;
  await other.exec("ROLLBACK");

  assert.equal(emptied, false);
  assert.ok(elapsed < 2000, `rendu sans attendre le délai de 5 s (${elapsed} ms)`);
});

test("truncateWal_lockReleasedBeforeLastAttempt_returnsTrue", async (t) => {
  await buildTemplate();
  const file = path.join(TMP_DIR, `${randomUUID()}.sqlite`);
  fs.copyFileSync(TEMPLATE, file);
  const bdd = await Bdd.create(file);
  t.after(() => bdd.close());
  const other = await open({ filename: file, driver: sqlite3.Database });
  t.after(() => other.close());
  await other.exec("BEGIN IMMEDIATE");
  await other.run("INSERT INTO MessageService (id_msg, id_service) VALUES ('m-brief', 1)");
  // Écriture brève d'un relais : le verrou part pendant les essais.
  setTimeout(() => { void other.exec("COMMIT"); }, 100);

  const emptied = await bdd.truncateWal({ attempts: 20, delayMs: 50 });

  assert.equal(emptied, true);
  assert.equal(fs.statSync(`${file}-wal`).size, 0);
});

/** Fait échouer les `failures` prochaines fermetures d'une connexion, sans rien fermer. */
function failClosings(t: test.TestContext, failures: number): Set<Database> {
  const realClose = Database.prototype.close;
  const kept = new Set<Database>();
  let remaining = failures;
  t.mock.method(Database.prototype, "close", async function (this: Database) {
    if (remaining > 0) {
      remaining--;
      kept.add(this);
      throw new Error("fermeture refusée");
    }
    await realClose.call(this);
  });
  t.after(async () => {
    // Celles que `Bdd` a fini par fermer (seconde tentative) le sont déjà.
    for (const db of kept) { await realClose.call(db).catch(() => undefined); }
  });
  return kept;
}

test("truncateWal_closeFailsTwice_keepsResultAndBlocksRestore", async (t) => {
  t.mock.method(console, "log", () => {});
  const errors = t.mock.method(console, "error", () => {});
  const bdd = await getBddInstance();
  failClosings(t, 2);
  t.after(() => forgetStuckDedicatedConnections());

  const emptied = await bdd.truncateWal();

  assert.equal(emptied, true, "le résultat du point de contrôle est gardé");
  assert.equal(errors.mock.callCount(), 2);
  await assert.rejects(resetBddInstance(), /n'a pas pu être fermée/);
});

test("truncateWal_closeFailsOnce_retriedAndRestoreStaysAllowed", async (t) => {
  t.mock.method(console, "log", () => {});
  const errors = t.mock.method(console, "error", () => {});
  const bdd = await getBddInstance();
  failClosings(t, 1);

  const emptied = await bdd.truncateWal();

  assert.equal(emptied, true);
  assert.equal(errors.mock.callCount(), 1);
  assert.equal(await resetBddInstance(), true);
});

test("resetBddInstance_dedicatedWorkInFlight_waitsForIt", async (t) => {
  t.mock.method(console, "log", () => {});
  t.mock.method(console, "warn", () => {});
  const bdd = await getBddInstance();
  const blocker = await open({ filename: resolveBddPath(), driver: sqlite3.Database });
  await blocker.exec("BEGIN IMMEDIATE");
  // Le repli de nuit attend le verrou d'écriture (busy_timeout 5 s) : il est en cours.
  const fold = bdd.anonymizeActivityAuthors(30);
  let foldDone = false;
  void fold.then(() => { foldDone = true; }, () => { foldDone = true; });
  setTimeout(() => { void blocker.exec("COMMIT").then(() => blocker.close()); }, 300);

  await resetBddInstance();

  assert.equal(foldDone, true);
  await fold;
});

test("truncateWal_closedDatabase_returnsFalse", async () => {
  assert.equal(await closedBdd().truncateWal(), false);
});

test("init_fileDatabase_walModeAndZeroJournalSizeLimit", async (t) => {
  const bdd = await freshBdd(t);

  assert.deepEqual(await bdd.raw("PRAGMA journal_mode"), [{ journal_mode: "wal" }]);
  assert.deepEqual(await bdd.raw("PRAGMA journal_size_limit"), [{ journal_size_limit: 0 }]);
});

test("init_fileDatabaseInWal_synchronousNormal", async (t) => {
  const bdd = await freshBdd(t);

  assert.deepEqual(await bdd.raw("PRAGMA synchronous"), [{ synchronous: 1 }]);
});

test("enableWal_modeRefused_keepsDefaultSynchronousAndLogs", async (t) => {
  const errors: string[] = [];
  t.mock.method(console, "error", (...parts: unknown[]) => { errors.push(String(parts[0])); });
  const execs: string[] = [];
  const bdd = new Bdd("/tmp/refused.sqlite");
  Object.assign(bdd, {
    Database: {
      get: async () => ({ journal_mode: "delete" }),
      exec: async (sql: string) => { execs.push(sql); },
    },
  });

  await (bdd as unknown as { enableWal(): Promise<void> }).enableWal();

  assert.deepEqual(execs, []);
  assert.equal(errors.length, 1);
  assert.match(errors[0], /journal_mode error/);
});

test("partnerRankMatcher_everyChannelAndRankSet_sameAnswerAsFormerPerChannelQuery", async (t) => {
  const bdd = await freshBdd(t);
  await bdd.raw(`INSERT INTO ChannelPartnerRank (id_channel, id_rank)
    SELECT 'c-gold', id_rank FROM Ranks WHERE name = 'gold'
    UNION ALL SELECT 'c-gold-silver', id_rank FROM Ranks WHERE name IN ('gold', 'silver')
    UNION ALL SELECT 'c-diam', id_rank FROM Ranks WHERE name = 'diam'`);
  const channels = ["c-gold", "c-gold-silver", "c-diam", "c-none"];
  const rankSets = [["gold"], ["silver"], ["gold", "diam"], ["bronze"], ["gold", "gold"]];

  for (const ranks of rankSets) {
    const matches = await bdd.partnerRankMatcher(ranks);
    for (const channel of channels) {
      // Requête par salon d'avant `partnerRankMatcher`, gardée comme référence.
      const former = await bdd.raw(
        `SELECT 1 FROM ChannelPartnerRank JOIN Ranks ON ChannelPartnerRank.id_rank = Ranks.id_rank
         WHERE ChannelPartnerRank.id_channel = ? AND Ranks.name IN (${ranks.map(() => "?").join(", ")})`,
        [channel, ...ranks],
      );
      assert.equal(matches(channel), former.length > 0, `${channel} / ${ranks.join(",")}`);
    }
  }
});

test("dropTable : succès, puis échec nommant la table absente", async (t) => {
  const bdd = await freshBdd(t);
  assert.deepEqual(await bdd.dropTable("DailySnapshot"), { success: true, message: "Table dropped successfully." });
  const again = await bdd.dropTable("DailySnapshot");
  assert.equal(again.success, false);
  assert.match(again.message, /^Failed to drop table DailySnapshot\nError: .*no such table/);
});

test("getCurrentTimestamp rend une date valide proche de maintenant", async (t) => {
  const bdd = await freshBdd(t);
  const now = await bdd.getCurrentTimestamp();
  assert.ok(!Number.isNaN(now.getTime()));
  // CURRENT_TIMESTAMP est de l'UTC lu comme heure locale (voir manageMsgExpiration) :
  // l'écart reste borné par le décalage horaire.
  assert.ok(Math.abs(now.getTime() - Date.now()) < 15 * 3600 * 1000);
});

// --- Invitation et rôle arbitre -----------------------------------------------

test("setServerInvite : base fermée, statut d'échec", async () => {
  const bdd = closedBdd();
  const status = await bdd.setServerInvite("g1", "https://discord.gg/a", "u1");
  assert.equal(status.success, false);
  assert.match(status.message, /^Error while setting server invite: /);
});

test("rôle arbitre : absent, posé, remplacé sans doublon, retiré", async (t) => {
  const bdd = await freshBdd(t);
  assert.equal(await bdd.getRefereeRole("g1"), null);
  assert.equal((await bdd.setRefereeRole("g1", "role-1", "u1")).success, true);
  assert.equal(await bdd.getRefereeRole("g1"), "role-1");
  assert.deepEqual(await bdd.setRefereeRole("g1", "role-2", "u2"), { success: true, message: "Referee role updated." });
  assert.equal(await bdd.getRefereeRole("g1"), "role-2");
  assert.equal(await count(bdd, "SELECT COUNT(*) AS n FROM RefereeRole WHERE id_guild = 'g1'"), 1);
  const [row] = await bdd.raw<{ set_by: string; updated_at: string }>("SELECT set_by, updated_at FROM RefereeRole");
  assert.equal(row.set_by, "u2");
  assert.ok(row.updated_at);

  assert.equal(await bdd.removeRefereeRole("g1"), true);
  assert.equal(await bdd.getRefereeRole("g1"), null);
  assert.equal(await bdd.removeRefereeRole("g1"), false);
});

test("setRefereeRole : base fermée, statut d'échec", async () => {
  const bdd = closedBdd();
  const status = await bdd.setRefereeRole("g1", "r", "u");
  assert.equal(status.success, false);
  assert.match(status.message, /^Error while setting referee role: /);
});

// --- Rétention : transactions annulées -----------------------------------------

test("anonymizeActivityAuthors : une étape en échec annule tout le repli", async (t) => {
  const bdd = await freshBdd(t);
  await bdd.raw("INSERT INTO Scrim (id_author, game, level, id_guild, date) VALUES ('u', 'ow', 'gold', 'g', datetime('now', '-60 day'))");
  await bdd.raw("DROP TABLE ActivityDaily");
  await assert.rejects(bdd.anonymizeActivityAuthors(30), /no such table: ActivityDaily/);
  assert.equal(await count(bdd, "SELECT COUNT(*) AS n FROM Scrim"), 1, "rien d'effacé");
});

test("anonymizeActivityAuthors / normalizeLegacyActivityDetails : base fermée, refus explicite", async () => {
  const bdd = closedBdd();
  await assert.rejects(bdd.anonymizeActivityAuthors(30), /Base fermée/);
  await assert.rejects(bdd.normalizeLegacyActivityDetails(), /Base fermée/);
});

test("normalizeLegacyActivityDetails : une table absente annule toute la normalisation", async (t) => {
  const bdd = await freshBdd(t);
  await bdd.raw("INSERT INTO Scrim (id_author, game, level, id_guild) VALUES ('u', 'ow', 'texte libre', 'g')");
  await bdd.raw("DROP TABLE Recrute");
  await assert.rejects(bdd.normalizeLegacyActivityDetails(), /no such table: Recrute/);
  const [row] = await bdd.raw<{ level: string }>("SELECT level FROM Scrim");
  assert.equal(row.level, "texte libre", "réécriture des scrims annulée");
});

test("forgetGuild et claimOwnerApplication : base fermée, rien de fait", async () => {
  const bdd = closedBdd();
  assert.deepEqual(await bdd.forgetGuild("g1"), {});
  assert.equal(await bdd.claimOwnerApplication("app"), null);
  await assert.rejects(bdd.listConfiguredGuildIds(), /Base fermée/);
});
