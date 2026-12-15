import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

/**
 * Procédure de `doc/backup-onedrive.md` : les blocs d'installation de rclone
 * et d'age s'arrêtent **avant** `sudo install` quand une vérification échoue
 * (joués ici avec des outils simulés), et le retrait de l'ancienne clé
 * (étape 7) garde le propriétaire du fichier et écrase les clés privées.
 */
const DOC_PATH = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "doc", "backup-onedrive.md");
const DOC = fs.readFileSync(DOC_PATH, "utf8").replace(/\r\n/g, "\n");

const BASH_PRESENT = spawnSync("bash", ["-c", "command -v sha256sum >/dev/null"]).status === 0;
const skipNoBash = { skip: !BASH_PRESENT && "bash absent" };

/** Premier bloc `bash` qui suit `marker` dans la procédure. */
function bashBlockAfter(marker: string): string {
  const at = DOC.indexOf(marker);
  assert.ok(at >= 0, `repère introuvable : ${marker}`);
  const start = DOC.indexOf("```bash\n", at);
  const end = DOC.indexOf("\n```", start + 8);
  assert.ok(start > at && end > start, `bloc introuvable après ${marker}`);
  return DOC.slice(start + 8, end);
}

/** Le sous-shell de vérification du bloc (de « ( » à « ) », suite `&& {` exclue), seul. */
function verifiedSubshell(block: string): string {
  const lines = block.split("\n");
  const open = lines.indexOf("(");
  const close = lines.findIndex((line) => line === ")" || line === ") && {");
  assert.ok(open >= 0 && close > open, "sous-shell introuvable");
  return [...lines.slice(open, close), ")"].join("\n");
}

const RCLONE_BLOCK = bashBlockAfter("dig +short key.rclone.org txt");
const AGE_BLOCK = bashBlockAfter("### 1 bis.");
const STEP7_BLOCK = bashBlockAfter("7. **Retirer l'ancienne clé");
const GOOD_FPR = "FBF737ECE9F8AB18604BD2AC93935E02FF3B54FA";

type Outcome = { status: number | null; stdout: string; sudoCalls: string };

/**
 * Joue `subshell` avec des outils simulés (fonctions bash, héritées par le
 * sous-shell) ; `sudo` ne fait que noter ses appels.
 */
function runWithStubs(subshell: string, stubs: string): Outcome {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bluegenji-runbook-"));
  try {
    const home = dir.split(path.sep).join("/");
    fs.mkdirSync(path.join(dir, ".local", "bin"), { recursive: true });
    const script = [
      `export HOME='${home}'`,
      `SUDO_LOG='${home}/sudo.log'`,
      ": > \"$SUDO_LOG\"",
      "sudo() { printf '%s\\n' \"$*\" >> \"$SUDO_LOG\"; }",
      "curl() { local url=\"${@: -1}\"; if [[ \"$1\" == -fsSL ]]; then echo 'rclone v1.99.0'; else printf 'faux' > \"${url##*/}\"; fi; }",
      "unzip() { :; }",
      "tar() { :; }",
      "go() { :; }",
      "rclone() { :; }",
      stubs,
      subshell,
      "echo \"FIN $?\"",
      "printf 'SUDO:%s' \"$(cat \"$SUDO_LOG\")\"",
    ].join("\n");
    const result = spawnSync("bash", ["-c", script], { encoding: "utf8", timeout: 30_000 });
    const sudoCalls = /SUDO:([\s\S]*)$/.exec(result.stdout)?.[1] ?? "";
    return { status: result.status, stdout: result.stdout, sudoCalls };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * `gpg` simulée : VALIDSIG de l'empreinte `fpr`, texte signé « somme  fichier »
 * (`signedFile` : le fichier que nomme la somme signée).
 */
function gpgStub(fpr: string, signedFile = "rclone-v1.99.0-linux-arm64.zip"): string {
  return [
    "gpg() {",
    "  case \"$*\" in",
    "    *--recv-keys*) return 0 ;;",
    `    *--verify*) echo '[GNUPG:] VALIDSIG ${fpr} 2026-12-01 0 0 4 0 1 10 01 ${fpr}' ;;`,
    `    *--decrypt*) echo "0000  ${signedFile}" ;;`,
    "  esac",
    "}",
  ].join("\n");
}

/** `sigsum-verify` simulée, appelée par son chemin : code de sortie `code`. */
function sigsumStub(code: number): string {
  return `printf '#!/bin/sh\\nexit ${code}\\n' > "$HOME/.local/bin/sigsum-verify"; chmod +x "$HOME/.local/bin/sigsum-verify"`;
}

const SHA_OK = "sha256sum() { cat > /dev/null; echo 'fichier: OK'; }";
const SHA_FAIL = "sha256sum() { cat > /dev/null; echo 'fichier: FAILED'; return 1; }";

test("runbookRclone_signatureFromOtherKey_stopsBeforeSudoInstall", skipNoBash, () => {
  const outcome = runWithStubs(verifiedSubshell(RCLONE_BLOCK), `${gpgStub("0".repeat(40))}\n${SHA_OK}`);

  assert.match(outcome.stdout, /SIGNATURE INVALIDE/);
  assert.match(outcome.stdout, /FIN 1/);
  assert.equal(outcome.sudoCalls, "");
});

test("runbookRclone_checksumMismatch_stopsBeforeSudoInstall", skipNoBash, () => {
  const outcome = runWithStubs(verifiedSubshell(RCLONE_BLOCK), `${gpgStub(GOOD_FPR)}\n${SHA_FAIL}`);

  assert.match(outcome.stdout, /SIGNATURE-OK/);
  assert.match(outcome.stdout, /SOMME FAUSSE/);
  assert.match(outcome.stdout, /FIN 1/);
  assert.equal(outcome.sudoCalls, "");
});

test("runbookRclone_archiveMissingFromSignedSums_stopsBeforeSudoInstall", skipNoBash, () => {
  const outcome = runWithStubs(verifiedSubshell(RCLONE_BLOCK), `${gpgStub(GOOD_FPR, "rclone-v1.99.0-linux-amd64.zip")}
${SHA_OK}`);

  assert.match(outcome.stdout, /SIGNATURE-OK/);
  assert.match(outcome.stdout, /SOMME FAUSSE/);
  assert.match(outcome.stdout, /FIN 1/);
  assert.equal(outcome.sudoCalls, "");
});

test("runbookRclone_allChecksPass_installs", skipNoBash, () => {
  const outcome = runWithStubs(verifiedSubshell(RCLONE_BLOCK), `${gpgStub(GOOD_FPR)}\n${SHA_OK}`);

  assert.match(outcome.stdout, /FIN 0/);
  assert.match(outcome.sudoCalls, /install -m 755 rclone-\*\/rclone \/usr\/local\/bin\/rclone/);
});

test("runbookAge_checksumMismatch_stopsBeforeSudoInstall", skipNoBash, () => {
  const outcome = runWithStubs(verifiedSubshell(AGE_BLOCK), `${SHA_FAIL}\n${sigsumStub(0)}`);

  assert.match(outcome.stdout, /SOMME FAUSSE/);
  assert.match(outcome.stdout, /FIN 1/);
  assert.equal(outcome.sudoCalls, "");
});

test("runbookAge_sigsumProofInvalid_stopsBeforeSudoInstall", skipNoBash, () => {
  const outcome = runWithStubs(verifiedSubshell(AGE_BLOCK), `${SHA_OK}\n${sigsumStub(1)}`);

  assert.match(outcome.stdout, /PREUVE INVALIDE/);
  assert.doesNotMatch(outcome.stdout, /PREUVE-OK/);
  assert.match(outcome.stdout, /FIN 1/);
  assert.equal(outcome.sudoCalls, "");
});

test("runbookAge_allChecksPass_installsAgeAndKeygen", skipNoBash, () => {
  const outcome = runWithStubs(verifiedSubshell(AGE_BLOCK), `${SHA_OK}\n${sigsumStub(0)}`);

  assert.match(outcome.stdout, /PREUVE-OK/);
  assert.match(outcome.stdout, /FIN 0/);
  assert.match(outcome.sudoCalls, /install -m 755 age\/age age\/age-keygen \/usr\/local\/bin\//);
});

test("runbookAge_pinnedDigestAndSigsumKeys_present", () => {
  assert.match(AGE_BLOCK, /2d6f8a8c3eb30f365103993601a71fce71e57eeccf6a4c43c42192f899eab436 {2}\$AGE_TGZ/);
  assert.match(AGE_BLOCK, /AAAAC3NzaC1lZDI1NTE5AAAAIM1WpnEswJLPzvXJDiswowy48U\+G\+G1kmgwUE2eaRHZG/);
  assert.match(AGE_BLOCK, /AAAAC3NzaC1lZDI1NTE5AAAAIAz2WM5CyPLqiNjk7CLl4roDXwKhQ0QExXLebukZEZFS/);
  assert.match(AGE_BLOCK, /-P sigsum-generic-2025-1/);
});

test("runbookAge_cleanupGatedOnVerifiedInstall_keepsAptAgeOnFailure", () => {
  const lines = AGE_BLOCK.split("\n");
  const gate = lines.indexOf(") && {");
  const removal = lines.findIndex((line) => line.includes("apt remove -y age"));
  assert.ok(gate >= 0, "le ménage doit dépendre du sous-shell vérifié");
  assert.ok(removal > gate, "le retrait de l'ancien age doit suivre la vérification");
  assert.equal(lines.at(-1), "}");
});

test("runbookAge_goRemoval_onlyInstalledPackagesNoSilencedError", () => {
  assert.doesNotMatch(AGE_BLOCK, /apt remove[^\n]*2>\/dev\/null/);
  assert.match(AGE_BLOCK, /dpkg-query[^\n]*'golang-\*'/);
  assert.match(AGE_BLOCK, /xargs -r sudo apt remove -y/);
});

test("runbookStep7_keepsOwnerAndShredsPrivateKeys", () => {
  const chown = STEP7_BLOCK.indexOf("chown --reference=");
  const mv = STEP7_BLOCK.indexOf("mv ~/.bluegenji-backup.key.new ~/.bluegenji-backup.key");
  assert.ok(chown > 0 && mv > chown, "chown --reference avant le mv");
  assert.match(STEP7_BLOCK, /shred -u ~\/\.bluegenji-backup-classique\.key ~\/\.bluegenji-backup-pq\.key/);
  assert.doesNotMatch(STEP7_BLOCK, /\brm [^\n]*\.key\b/);
});

test("runbookStep5_lastClassicDateReadFromStorage_notGuessed", () => {
  assert.doesNotMatch(DOC, /la veille : l'étape 7/);
  assert.match(DOC, /rclone lsf distant:BlueGenji\/backups --include 'bluegenji-\*\.tar\.age' \| sort \| tail -n 1/);
});

test("runbookRollback_neverRedeployOlderBotAfterPqRecipients", () => {
  assert.match(DOC, /ne jamais redéployer une version\s+du bot antérieure à celle-ci/);
});
