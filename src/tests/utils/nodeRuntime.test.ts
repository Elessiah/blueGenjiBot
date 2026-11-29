import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Une seule version de Node partout : la version minimale annoncée
 * (`engines`), les types, le CI et le bump à la fusion — comme le site
 * (`docs/features/NODE_RUNTIME.md` du site). Monter de version, c'est changer
 * tous ces endroits ensemble ; ce test signale celui qu'on aurait oublié.
 */
const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

/**
 * Lit un fichier du dépôt.
 * @param relativePath Chemin depuis la racine du dépôt.
 * @returns Son contenu.
 */
function readRepoFile(relativePath: string): string {
  return fs.readFileSync(path.join(ROOT, relativePath), "utf8");
}

/**
 * Relève les valeurs `node-version:` d'un fichier de workflow.
 * @param source Contenu YAML.
 * @returns Les valeurs, telles qu'écrites.
 */
function nodeVersions(source: string): string[] {
  return [...source.matchAll(/node-version:\s*(\S+)/g)].map((match) => match[1] ?? "");
}

type Manifest = { engines?: { node?: string }; devDependencies: Record<string, string> };
type Lockfile = { packages: Record<string, { engines?: { node?: string }; version?: string }> };

const manifest = JSON.parse(readRepoFile("package.json")) as Manifest;
const lockfile = JSON.parse(readRepoFile("package-lock.json")) as Lockfile;

test("engines_packageJson_requiresNode24", () => {
  assert.deepEqual(manifest.engines, { node: ">=24" });
});

test("engines_lockfileRoot_matchesPackageJson", () => {
  assert.deepEqual(lockfile.packages[""]?.engines, { node: ">=24" });
});

test("typesNode_devDependency_targetsNode24", () => {
  assert.equal(manifest.devDependencies["@types/node"], "^24");
  assert.match(lockfile.packages["node_modules/@types/node"]?.version ?? "", /^24\./);
});

test("workflows_everyNodeVersion_is24", () => {
  const workflows = fs.readdirSync(path.join(ROOT, ".github", "workflows")).filter((name) => /\.ya?ml$/.test(name));
  const versions = workflows.flatMap((name) => nodeVersions(readRepoFile(path.join(".github", "workflows", name))));

  assert.ok(versions.length > 0);
  const unquoted = versions.map((version) => version.replace(/^["']|["']$/g, ""));
  assert.deepEqual(unquoted.filter((version) => !/^24(\.|$)/.test(version)), []);
});

test("readme_prerequisite_saysNode24", () => {
  assert.match(readRepoFile("README.md"), /Node\.js 24/);
});
