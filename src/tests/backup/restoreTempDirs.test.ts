import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { sweepStaleRestoreDirs } from "../../backup/restoreTempDirs.js";

/** Dossier temporaire isolé, effacé après le test. */
function withTmpRoot(run: (root: string) => Promise<void>): Promise<void> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "bluegenji-sweep-test-"));
  return run(root).finally(() => fs.rmSync(root, { recursive: true, force: true }));
}

const silent = (): void => {};

test("sweepStaleRestoreDirs_ownDirs_removed", () => withTmpRoot(async (root) => {
  fs.mkdirSync(path.join(root, "bluegenji-restore-abc"));
  fs.writeFileSync(path.join(root, "bluegenji-restore-abc", "database.sqlite"), "clair");
  fs.mkdirSync(path.join(root, "bluegenji-restore-def"));

  const actual = await sweepStaleRestoreDirs({ tmpRoot: root, uid: undefined, logError: silent });

  assert.equal(actual, 2);
  assert.deepEqual(fs.readdirSync(root), []);
}));

test("sweepStaleRestoreDirs_otherPrefixAndFiles_kept", () => withTmpRoot(async (root) => {
  fs.mkdirSync(path.join(root, "autre-dossier"));
  fs.writeFileSync(path.join(root, "bluegenji-restore-fichier"), "x");

  const actual = await sweepStaleRestoreDirs({ tmpRoot: root, uid: undefined, logError: silent });

  assert.equal(actual, 0);
  assert.deepEqual(fs.readdirSync(root).sort(), ["autre-dossier", "bluegenji-restore-fichier"]);
}));

test("sweepStaleRestoreDirs_otherUid_kept", () => withTmpRoot(async (root) => {
  fs.mkdirSync(path.join(root, "bluegenji-restore-autre"));
  const otherUid = fs.statSync(path.join(root, "bluegenji-restore-autre")).uid + 1;

  const actual = await sweepStaleRestoreDirs({ tmpRoot: root, uid: otherUid, logError: silent });

  assert.equal(actual, 0);
  assert.deepEqual(fs.readdirSync(root), ["bluegenji-restore-autre"]);
}));

test("sweepStaleRestoreDirs_missingTmpRoot_returnsZeroNoThrow", async () => {
  const actual = await sweepStaleRestoreDirs({ tmpRoot: path.join(os.tmpdir(), "bluegenji-absent-" + Date.now()), uid: undefined, logError: silent });
  assert.equal(actual, 0);
});
