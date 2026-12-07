import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Ce qui tient les jetons du CI et les scripts d'installation à distance
 * (`dev-notes/STACK.md`) : `.npmrc` strict, actions épinglées par SHA, jeton
 * jamais laissé dans `.git/config`, liaison sqlite3 compilée en CI.
 */
const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

/**
 * Lit un fichier du dépôt.
 * @param relativePath Chemin depuis la racine du dépôt.
 * @returns Son contenu, fins de ligne ramenées à `\n` (une extraction Windows
 *   en `core.autocrlf=true` les écrit en `\r\n`, que les motifs ne lisent pas).
 */
function readRepoFile(relativePath: string): string {
  return fs.readFileSync(path.join(ROOT, relativePath), "utf8").replace(/\r\n/g, "\n");
}

const ci = readRepoFile(".github/workflows/ci.yml");
const bump = readRepoFile(".github/workflows/version-bump.yml");

/**
 * Versions épinglées dont l'`action.yml` déclare `runs.using: node24` (lu sur
 * GitHub). En épingler une autre, c'est l'ajouter ici après l'avoir lu.
 */
const NODE24_ACTIONS = new Set([
  "actions/checkout@fbc6f3992d24b796d5a048ff273f7fcc4a7b6c09", // v5.1.0
  "actions/setup-node@a0853c24544627f65ddf259abe73b1d18a591444", // v5.0.0
]);

const remoteUses = [...(ci + "\n" + bump).matchAll(/uses:\s*([^\s#]+)/g)]
  .map((match) => match[1] ?? "")
  .filter((target) => !target.startsWith("./"));

test("npmrc_strictAllowScripts_enabled", () => {
  const npmrc = readRepoFile(".npmrc");

  assert.match(npmrc, /^strict-allow-scripts=true$/m);
  assert.doesNotMatch(npmrc, /dangerously-allow-all-scripts/);
});

test("actions_everyUses_pinnedByFullShaOnNode24AllowList", () => {
  assert.ok(remoteUses.length > 0);
  assert.deepEqual(remoteUses.filter((target) => !NODE24_ACTIONS.has(target)), []);
});

test("ci_workflowToken_readOnly", () => {
  assert.match(ci, /^permissions:\n {2}contents: read$/m);
});

test("ci_everyCheckout_persistCredentialsFalse", () => {
  const checkouts = ci.match(/uses: actions\/checkout@/g) ?? [];
  const unpersisted = ci.match(/^\s+persist-credentials: false$/gm) ?? [];

  assert.equal(checkouts.length, 3);
  assert.equal(unpersisted.length, checkouts.length);
});

test("ci_sqlite3Binding_compiledFromSource", () => {
  assert.match(ci, /working-directory: node_modules\/sqlite3\n\s+run: \.\.\/\.bin\/node-gyp rebuild/);
  assert.doesNotMatch(ci, /npm rebuild sqlite3/);
});

test("versionBump_checkout_doesNotPersistToken", () => {
  const checkout = bump.slice(bump.indexOf("uses: actions/checkout@"), bump.indexOf("uses: actions/setup-node@"));

  assert.match(checkout, /persist-credentials: false/);
  assert.doesNotMatch(checkout, /^\s*token:/m);
});

test("versionBump_gitRemoteCalls_goThroughMaskedGitAuth", () => {
  assert.ok(bump.includes('echo "::add-mask::$auth"'));
  assert.ok(bump.includes('git_auth() { git -c "http.https://github.com/.extraheader=AUTHORIZATION: basic $auth" "$@"; }'));
  assert.ok(bump.includes('git_auth push --atomic origin HEAD:main "refs/tags/$version"'));
  assert.doesNotMatch(bump, /^\s*(if\s+)?git (fetch|push)\b/m);
});

test("versionBump_setupNode_noPackageManagerCache", () => {
  assert.match(bump, /package-manager-cache: false/);
});
