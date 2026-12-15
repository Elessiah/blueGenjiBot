import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// Le singleton lit BDD_PATH à sa première ouverture : il doit pointer sur une
// base jetable avant tout import du module testé.
const WORK_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "bluegenji-restore-"));
process.env.BDD_PATH = path.join(WORK_DIR, "database.sqlite");

const sqlite3 = (await import("sqlite3")).default;
const { open } = await import("sqlite");
const { getBddInstance, reopenBddAfterRestore, resetBddInstance, setBddRestoring, BDD_RESTORING_ERROR } = await import("../../bdd/Bdd.js");
const { drainWalBeforeOverwrite, ForeignConnectionError, purgeOldRollbacks, replaceFileAtomically, restoreDatabase, rollbackTimestamp, selectExpiredRollbacks, validateSqliteFile } =
  await import("../../backup/restoreDatabase.js");

/** Crée une base SQLite jetable portant une valeur repère. */
async function makeSqliteFile(marker: string): Promise<string> {
  const file = path.join(WORK_DIR, `candidate-${marker}.sqlite`);
  const db = await open({ filename: file, driver: sqlite3.Database });
  await db.exec("CREATE TABLE Repere (valeur TEXT)");
  await db.run("INSERT INTO Repere (valeur) VALUES (?)", [marker]);
  await db.close();
  return file;
}

/** Relit la valeur repère d'une base SQLite. */
async function readMarker(file: string): Promise<string | undefined> {
  const db = await open({ filename: file, driver: sqlite3.Database });
  const row = await db.get<{ valeur: string }>("SELECT valeur FROM Repere LIMIT 1");
  await db.close();
  return row?.valeur;
}

test("validateSqliteFile rejette un fichier absent", async () => {
  const reason = await validateSqliteFile(path.join(WORK_DIR, "absent.sqlite"));

  assert.match(reason ?? "", /illisible/);
});

test("validateSqliteFile rejette une archive encore chiffrée", async () => {
  const file = path.join(WORK_DIR, "archive.tar.age");
  await fs.promises.writeFile(file, "age-encryption.org/v1\nbinaire...");

  assert.match((await validateSqliteFile(file)) ?? "", /pas une base SQLite/);
});

test("validateSqliteFile accepte une base SQLite saine", async () => {
  assert.equal(await validateSqliteFile(await makeSqliteFile("sain")), null);
});

test("restoreDatabase refuse un fichier qui n'est pas une base", async () => {
  const file = path.join(WORK_DIR, "texte.sqlite");
  await fs.promises.writeFile(file, "ceci n'est pas une base");

  const result = await restoreDatabase(file, process.env.BDD_PATH!);

  assert.equal(result.success, false);
  assert.match(result.message, /Restauration refusée/);
  assert.match(result.summary, /^Restauration refusée : /);
  assert.ok(!result.summary.includes(file));
});

test("restoreDatabase remplace la base et conserve l'ancienne", async () => {
  // Base de départ : ouverte par le singleton, comme en production.
  await getBddInstance();
  const dbPath = process.env.BDD_PATH!;
  const candidate = await makeSqliteFile("restauree");

  const result = await restoreDatabase(candidate, dbPath);

  assert.equal(result.success, true, result.message);
  assert.equal(result.summary, result.message);
  assert.equal(await readMarker(dbPath), "restauree");
  assert.ok(result.rollbackPath, "un filet de sécurité doit être écrit");
  assert.ok(fs.existsSync(result.rollbackPath!), "l'ancienne base doit rester sur disque");
});

test("restoreDatabase laisse le singleton utilisable après restauration", async () => {
  const bdd = await getBddInstance();

  // Le singleton a été fermé puis rouvert : une requête doit encore aboutir.
  assert.notEqual(await bdd.get("Repere", ["*"], {}), undefined);
});

test("restoreDatabase remet la base precedente en place si la copie echoue", async () => {
  await getBddInstance();
  const dbPath = process.env.BDD_PATH!;
  const candidate = await makeSqliteFile("jamais-appliquee");

  // Le remplacement echoue apres la creation du filet de securite, au renommage
  // (seul instant ou la base change) : la base precedente est remise en place.
  const vraiRename = fs.promises.rename;
  let premiere = true;
  (fs.promises as { rename: typeof vraiRename }).rename = async (...args) => {
    if (premiere) {
      premiere = false;
      throw new Error("disque plein");
    }
    return vraiRename(...(args as Parameters<typeof vraiRename>));
  };

  let result;
  try {
    result = await restoreDatabase(candidate, dbPath);
  } finally {
    (fs.promises as { rename: typeof vraiRename }).rename = vraiRename;
  }

  assert.equal(result.success, false);
  assert.match(result.message, /disque plein/);
  assert.match(result.message, /remise en place/);
  // Le résumé, seul montré sur Discord, garde l'état mais pas l'erreur brute.
  assert.match(result.summary, /^Restauration échouée\./);
  assert.match(result.summary, /remise en place/);
  assert.doesNotMatch(result.summary, /disque plein/);
  assert.ok(!result.summary.includes(dbPath));
  assert.ok(!result.summary.includes(candidate));
  // La base reste celle d'avant, pas celle qu'on tentait de restaurer.
  assert.notEqual(await readMarker(dbPath), "jamais-appliquee");
  assert.ok((await getBddInstance()) !== undefined, "le bot doit rester utilisable");
});

test("restoreDatabase_failureAfterSidecarsWritten_rollbackPutBackWithoutThem", async () => {
  await getBddInstance();
  const dbPath = process.env.BDD_PATH!;
  const candidate = await makeSqliteFile("restauree-puis-echouee");

  // Échec du remplacement après qu'un journal de la base remplacée a été écrit :
  // il ne doit pas survivre à la remise en place de la copie de secours.
  const vraiRename = fs.promises.rename;
  let premiere = true;
  (fs.promises as { rename: typeof vraiRename }).rename = async (...args) => {
    if (premiere) {
      premiere = false;
      fs.writeFileSync(`${dbPath}-journal`, "journal de la base restauree");
      throw new Error("disque plein");
    }
    return vraiRename(...(args as Parameters<typeof vraiRename>));
  };

  let result;
  try {
    result = await restoreDatabase(candidate, dbPath);
  } finally {
    (fs.promises as { rename: typeof vraiRename }).rename = vraiRename;
  }

  assert.equal(result.success, false);
  assert.match(result.message, /remise en place/);
  assert.equal(fs.existsSync(`${dbPath}-journal`), false);
  assert.notEqual(await readMarker(dbPath), "restauree-puis-echouee");
});

test("restoreDatabase_copyToTemporaryFails_databaseUntouchedAndNoTemporaryLeft", async () => {
  await getBddInstance();
  const dbPath = process.env.BDD_PATH!;
  const before = await readMarker(dbPath);
  const candidate = await makeSqliteFile("jamais-copiee");
  // La copie vers le temporaire echoue : la base en place n'est jamais ouverte en ecriture.
  const vraieCopie = fs.promises.copyFile;
  let premiere = true;
  (fs.promises as { copyFile: typeof vraieCopie }).copyFile = async (...args) => {
    if (premiere) {
      premiere = false;
      throw new Error("disque plein");
    }
    return vraieCopie(...(args as Parameters<typeof vraieCopie>));
  };

  let result;
  try {
    result = await restoreDatabase(candidate, dbPath);
  } finally {
    (fs.promises as { copyFile: typeof vraieCopie }).copyFile = vraieCopie;
  }

  assert.equal(result.success, false);
  assert.match(result.summary, /n'a pas été modifiée/);
  assert.equal(await readMarker(dbPath), before);
  const leftovers = fs.readdirSync(path.dirname(dbPath)).filter((name) => name.includes(".restauration-"));
  assert.deepEqual(leftovers, []);
});

test("replaceFileAtomically_readerDuringReplace_seesOldOrNewFileWhole", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bg-atomic-"));
  try {
    const dest = path.join(dir, "base.sqlite");
    const src = path.join(dir, "nouvelle.sqlite");
    fs.writeFileSync(dest, "ancienne");
    fs.writeFileSync(src, "nouvelle");
    fs.chmodSync(dest, 0o640);
    let seenBeforeRename: string | null = null;
    await replaceFileAtomically(src, dest, () => {
      // Juste avant le renommage, un lecteur voit encore l'ancienne base entière.
      seenBeforeRename = fs.readFileSync(dest, "utf8");
    });
    assert.equal(seenBeforeRename, "ancienne");
    assert.equal(fs.readFileSync(dest, "utf8"), "nouvelle");
    if (process.platform !== "win32") { assert.equal(fs.statSync(dest).mode & 0o777, 0o640); }
    assert.deepEqual(fs.readdirSync(dir).sort(), ["base.sqlite", "nouvelle.sqlite"]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("restoreDatabase_sidecarStuckAfterRollback_keepsDatabaseClosed", async () => {
  await getBddInstance();
  const dbPath = process.env.BDD_PATH!;
  const candidate = await makeSqliteFile("journal-indelebile");

  // Un ancien journal impossible à effacer (droits), même après la remise en
  // place de la copie de secours : rouvrir la base le rejouerait.
  const vraiUnlink = fs.promises.unlink;
  (fs.promises as { unlink: typeof vraiUnlink }).unlink = async (target) => {
    if (String(target).endsWith("-wal")) {
      throw Object.assign(new Error("permission refusée"), { code: "EACCES" });
    }
    return vraiUnlink(target);
  };

  let result;
  try {
    result = await restoreDatabase(candidate, dbPath);
  } finally {
    (fs.promises as { unlink: typeof vraiUnlink }).unlink = vraiUnlink;
  }

  try {
    assert.equal(result.success, false);
    assert.match(result.message, /permission refusée/);
    assert.match(result.summary, /la base reste fermée/);
    assert.doesNotMatch(result.summary, /remise en place/);
    await assert.rejects(getBddInstance(), (error: Error) => error.message === BDD_RESTORING_ERROR);
  } finally {
    // Journal effacé « à la main » : la base se rouvre pour les tests suivants.
    await reopenBddAfterRestore();
  }
});

test("restoreDatabase_sidecarFailsOnceThenClears_rollbackReopened", async () => {
  await getBddInstance();
  const dbPath = process.env.BDD_PATH!;
  const candidate = await makeSqliteFile("journal-efface-au-second-essai");

  const vraiUnlink = fs.promises.unlink;
  let premier = true;
  (fs.promises as { unlink: typeof vraiUnlink }).unlink = async (target) => {
    if (premier && String(target).endsWith("-wal")) {
      premier = false;
      throw Object.assign(new Error("fichier occupé"), { code: "EBUSY" });
    }
    return vraiUnlink(target);
  };

  let result;
  try {
    result = await restoreDatabase(candidate, dbPath);
  } finally {
    (fs.promises as { unlink: typeof vraiUnlink }).unlink = vraiUnlink;
  }

  assert.equal(result.success, false);
  assert.match(result.summary, /remise en place/);
  assert.notEqual(await readMarker(dbPath), "journal-efface-au-second-essai");
  assert.notEqual(await (await getBddInstance()).get("Repere", ["*"], {}), undefined);
});

const PREFIX = "database.sqlite.avant-";
const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.parse("2026-10-01T12:00:00.000Z");
/** Nom d'une copie ecrite `days` jours avant NOW, au format de `restoreDatabase`. */
function rollbackName(days: number): string {
  return PREFIX + new Date(NOW - days * DAY).toISOString().replace(/[:.]/g, "-");
}

test("rollbackTimestamp relit l'horodatage ecrit par restoreDatabase", () => {
  assert.equal(rollbackTimestamp(rollbackName(3), PREFIX), NOW - 3 * DAY);
  assert.equal(rollbackTimestamp(`${PREFIX}2026-01-01`, PREFIX), null);
  assert.equal(rollbackTimestamp("autre-fichier", PREFIX), null);
});

test("selectExpiredRollbacks : seules les copies de plus de 30 jours partent la nuit", () => {
  const names = [rollbackName(31), rollbackName(30), rollbackName(2), `${PREFIX}illisible`, "database.sqlite"];
  assert.deepEqual(selectExpiredRollbacks(names, PREFIX, NOW, null), [rollbackName(31)]);
});

test("selectExpiredRollbacks : une restauration reussie emporte toutes les copies precedentes", () => {
  const keep = rollbackName(0);
  const names = [rollbackName(10), rollbackName(1), `${PREFIX}illisible`, keep, "database.sqlite"];
  assert.deepEqual(selectExpiredRollbacks(names, PREFIX, NOW, keep), [
    rollbackName(10),
    rollbackName(1),
    `${PREFIX}illisible`,
  ]);
});

test("purgeOldRollbacks supprime les copies perimees et epargne les autres fichiers", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bluegenji-purge-"));
  const dbPath = path.join(dir, "database.sqlite");
  await fs.promises.writeFile(path.join(dir, rollbackName(45)), "copie");
  await fs.promises.writeFile(path.join(dir, rollbackName(5)), "copie");
  await fs.promises.writeFile(dbPath, "base");

  assert.equal(await purgeOldRollbacks(dbPath, undefined, NOW), 1);
  assert.deepEqual((await fs.promises.readdir(dir)).sort(), ["database.sqlite", rollbackName(5)].sort());

  // Restauration reussie : seule la nouvelle copie reste.
  const keep = path.join(dir, rollbackName(0));
  await fs.promises.writeFile(keep, "copie");
  assert.equal(await purgeOldRollbacks(dbPath, keep, NOW), 1);
  assert.deepEqual((await fs.promises.readdir(dir)).sort(), ["database.sqlite", rollbackName(0)].sort());
  await fs.promises.rm(dir, { recursive: true, force: true });
});

test("purgeOldRollbacks ne leve pas sur un dossier absent", async () => {
  assert.equal(await purgeOldRollbacks("/dossier/absent/database.sqlite"), 0);
});

test.after(async () => {
  await resetBddInstance();
  await fs.promises.rm(WORK_DIR, { recursive: true, force: true }).catch(() => {});
});

test("getBddInstance_whileRestoring_rejects", async () => {
  await resetBddInstance();
  setBddRestoring(true);
  try {
    await assert.rejects(getBddInstance(), new RegExp(BDD_RESTORING_ERROR));
  } finally {
    setBddRestoring(false);
  }
  assert.ok(await getBddInstance());
});

test("restoreDatabase_duringCopy_getBddInstanceRejects", async () => {
  await getBddInstance();
  const candidate = await makeSqliteFile("pendant-copie");
  const vraieCopie = fs.promises.copyFile;
  let duringCopy: Promise<unknown> | undefined;
  (fs.promises as { copyFile: typeof vraieCopie }).copyFile = async (...args) => {
    duringCopy ??= getBddInstance().then(() => "ouverte", (e: Error) => e.message);
    return vraieCopie(...(args as Parameters<typeof vraieCopie>));
  };

  let result;
  try {
    result = await restoreDatabase(candidate, process.env.BDD_PATH!);
  } finally {
    (fs.promises as { copyFile: typeof vraieCopie }).copyFile = vraieCopie;
  }

  assert.equal(result.success, true);
  assert.equal(await duringCopy, BDD_RESTORING_ERROR);
  assert.equal(await readMarker(process.env.BDD_PATH!), "pendant-copie");
});

test("restoreDatabase_failedCopy_lockCleared", async () => {
  await getBddInstance();
  const candidate = await makeSqliteFile("echec-verrou");
  const vraieCopie = fs.promises.copyFile;
  let premiere = true;
  (fs.promises as { copyFile: typeof vraieCopie }).copyFile = async (...args) => {
    if (premiere) { premiere = false; throw new Error("disque plein"); }
    return vraieCopie(...(args as Parameters<typeof vraieCopie>));
  };
  try {
    await restoreDatabase(candidate, process.env.BDD_PATH!);
  } finally {
    (fs.promises as { copyFile: typeof vraieCopie }).copyFile = vraieCopie;
  }
  await resetBddInstance();

  assert.ok(await getBddInstance(), "le verrou doit être levé après un échec");
});

test("getBddInstance_concurrentFirstCalls_shareOneInstance", async () => {
  await resetBddInstance();

  const [first, second] = await Promise.all([getBddInstance(), getBddInstance()]);

  assert.equal(first, second);
});

test("reopenBddAfterRestore_whileLocked_reopensThenClearsLock", async () => {
  await resetBddInstance();
  setBddRestoring(true);

  const reopened = await reopenBddAfterRestore();

  assert.equal(await getBddInstance(), reopened);
});

test("reopenBddAfterRestore_inProgress_otherCallersStillRejected", async () => {
  await resetBddInstance();
  setBddRestoring(true);

  const reopening = reopenBddAfterRestore();
  const during = getBddInstance().then(() => "ouverte", (e: Error) => e.message);
  await reopening;

  assert.equal(await during, BDD_RESTORING_ERROR);
});

test("resetBddInstance_openInFlight_closesItBeforeNextOpen", async () => {
  await resetBddInstance();
  const inFlight = getBddInstance();

  await resetBddInstance();
  const next = await getBddInstance();

  assert.notEqual(next, await inFlight);
});

test("restoreDatabase_secondRestoreWhileFirstRuns_refusedAndFirstUnharmed", async () => {
  await getBddInstance();
  const first = await makeSqliteFile("premiere");
  const second = await makeSqliteFile("seconde");
  const vraieCopie = fs.promises.copyFile;
  let secondResult: Awaited<ReturnType<typeof restoreDatabase>> | undefined;
  (fs.promises as { copyFile: typeof vraieCopie }).copyFile = async (...args) => {
    secondResult ??= await restoreDatabase(second, process.env.BDD_PATH!);
    return vraieCopie(...(args as Parameters<typeof vraieCopie>));
  };

  let result;
  try {
    result = await restoreDatabase(first, process.env.BDD_PATH!);
  } finally {
    (fs.promises as { copyFile: typeof vraieCopie }).copyFile = vraieCopie;
  }

  assert.equal(secondResult?.success, false);
  assert.match(secondResult?.message ?? "", /déjà en cours/);
  assert.equal(result.success, true);
  assert.equal(await readMarker(process.env.BDD_PATH!), "premiere");
});

test("restoreDatabase_afterFirstFinished_nextRestoreAccepted", async () => {
  await getBddInstance();
  const candidate = await makeSqliteFile("suivante");

  const result = await restoreDatabase(candidate, process.env.BDD_PATH!);

  assert.equal(result.success, true);
});

/** Base en WAL portant des trames non reportées, et une connexion de lecture ouverte dessus. */
async function walWithFrames(name: string): Promise<{ file: string; writer: Awaited<ReturnType<typeof open>> }> {
  const file = path.join(WORK_DIR, name);
  const writer = await open({ filename: file, driver: sqlite3.Database });
  await writer.exec("PRAGMA journal_mode = WAL");
  await writer.exec("PRAGMA wal_autocheckpoint = 0");
  await writer.exec("CREATE TABLE Repere (valeur TEXT)");
  await writer.run("INSERT INTO Repere (valeur) VALUES ('ancienne')");
  return { file, writer };
}

test("drainWalBeforeOverwrite_missingFile_resolves", async () => {
  await assert.doesNotReject(drainWalBeforeOverwrite(path.join(WORK_DIR, "absente.sqlite"), 0));
});

test("drainWalBeforeOverwrite_walWithFramesNoOtherReader_truncatesWal", async () => {
  const { file, writer } = await walWithFrames("drain-ok.sqlite");
  assert.ok(fs.statSync(`${file}-wal`).size > 0);

  await drainWalBeforeOverwrite(file, 0);

  assert.equal(fs.statSync(`${file}-wal`).size, 0);
  await writer.close();
});

test("drainWalBeforeOverwrite_foreignReadTransactionOpen_throwsForeignConnectionError", async () => {
  const { file, writer } = await walWithFrames("drain-busy.sqlite");
  const reader = await open({ filename: file, driver: sqlite3.Database });
  await reader.exec("BEGIN");
  await reader.get("SELECT COUNT(*) AS n FROM Repere");

  await assert.rejects(drainWalBeforeOverwrite(file, 50), ForeignConnectionError);

  await reader.exec("COMMIT");
  await reader.close();
  await writer.close();
});

test("restoreDatabase_foreignReaderHoldsWal_refusedNothingOverwritten", async () => {
  const dbPath = process.env.BDD_PATH!;
  const bdd = await getBddInstance();
  await bdd.raw("CREATE TABLE IF NOT EXISTS RepereEtranger (valeur TEXT)");
  await bdd.raw("DELETE FROM RepereEtranger");
  await bdd.raw("INSERT INTO RepereEtranger (valeur) VALUES ('avant')");
  // Le `sqlite3 .backup` de nuit : une lecture ouverte, hors du bot.
  const reader = await open({ filename: dbPath, driver: sqlite3.Database });
  await reader.exec("BEGIN");
  await reader.get("SELECT COUNT(*) AS n FROM RepereEtranger");
  const candidate = await makeSqliteFile("etrangere");

  const result = await restoreDatabase(candidate, dbPath);

  await reader.exec("COMMIT");
  await reader.close();
  assert.equal(result.success, false);
  assert.match(result.summary, /autre programme/);
  const rows = await (await getBddInstance()).raw<{ valeur: string }>("SELECT valeur FROM RepereEtranger");
  assert.deepEqual(rows.map((row) => row.valeur), ["avant"]);
});
