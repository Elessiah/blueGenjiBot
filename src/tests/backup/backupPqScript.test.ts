import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { countNonPostQuantumRecipients } from "../../backup/backupCheck.js";

/**
 * Garde post-quantique de `scripts/backup-onedrive.sh` (section « 0 bis ») :
 * l'archive porte le dump complet du site, elle ne part que chiffrée pour des
 * clés `age1pq1…` par un `age` 1.3.0 au moins, sans aucun réglage pour passer
 * outre.
 */
const SCRIPT_PATH = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "scripts", "backup-onedrive.sh");
const SCRIPT = fs.readFileSync(SCRIPT_PATH, "utf8");

const BASH_PRESENT = spawnSync("bash", ["-c", "true"]).status === 0;
/** Exécution complète du script : outils GNU (`stat -c`, `date --iso-8601`) du Linux de la CI et du Raspberry. */
const FULL_RUN = BASH_PRESENT && process.platform !== "win32";

/** Clé publique post-quantique factice, de la longueur d'une vraie. */
const PQ_KEY = "age1pq1" + "q".repeat(1950);
const CLASSIC_KEY = "age1qyqszqgpqyqszqgpqyqszqgpqyqszqgpqyqszqgpqyqszqgpqyqs3290gq";

/** Fonction `status_text` du script, telle quelle. */
function statusTextFunction(): string {
  const start = SCRIPT.indexOf("status_text() {");
  const end = SCRIPT.indexOf("\n}\n", start);
  assert.ok(start > 0 && end > start, "status_text introuvable");
  return SCRIPT.slice(start, end + 2);
}

/** Rend `status_text "<input>"` : le texte d'erreur que le statut porte jusqu'à Discord. */
function runStatusText(input: string): string {
  const result = spawnSync("bash", ["-c", `${statusTextFunction()}\nstatus_text "$1"`, "status_text", input], { encoding: "utf8", timeout: 30_000 });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout;
}

/** Section « 0 bis » seule, de son titre à celui de l'étape 1. */
function pqSection(): string {
  const start = SCRIPT.indexOf("# --- 0 bis. Chiffrement post-quantique");
  const end = SCRIPT.indexOf("# --- 1. Snapshot SQLite");
  assert.ok(start > 0 && end > start, "section 0 bis introuvable");
  return SCRIPT.slice(start, end);
}

function tempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix)).split(path.sep).join("/");
}

/** Chemin absolu vu de bash : sous Windows (Git Bash), « C:/x » devient « /c/x », comme sur le Raspberry. */
function bashPath(file: string): string {
  return process.platform === "win32" ? file.replace(/^([A-Za-z]):\//, (_match, drive: string) => `/${drive.toLowerCase()}/`) : file;
}

/**
 * Joue la section « 0 bis » avec un `age` dont `--version` rend `version` et un
 * fichier de destinataires de contenu `recipients` (absent si `null`).
 * `fail` simulée : écrit le texte du statut (vrai `status_text`) sur la sortie
 * standard, la cause complète sur l'erreur, et sort en 1, comme la vraie.
 */
function runPqSection(version: string, recipients: string | null): { status: number | null; stdout: string; stderr: string } {
  const dir = tempDir("bluegenji-pq-");
  try {
    const file = `${dir}/backup-recipients.txt`;
    if (recipients !== null) {
      fs.writeFileSync(file, recipients);
    }
    const script = [
      "set -euo pipefail",
      `AGE_RECIPIENTS_FILE='${bashPath(file)}'`,
      `WORK_DIR='${bashPath(dir)}'`,
      `age() { printf '%s\\n' '${version}'; }`,
      statusTextFunction(),
      `fail() { echo "STATUT : $(status_text "$1")"; echo "ÉCHEC : $1" >&2; exit 1; }`,
      pqSection(),
      "echo CONTROLES-OK",
    ].join("\n");
    const result = spawnSync("bash", ["-c", script], { encoding: "utf8", timeout: 30_000 });
    return { status: result.status, stdout: result.stdout, stderr: result.stderr };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const skipNoBash = { skip: !BASH_PRESENT && "bash absent" };

test("ageVersion_officialV140_accepted", skipNoBash, () => {
  const result = runPqSection("v1.4.0", `${PQ_KEY}\n`);

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /CONTROLES-OK/);
});

test("ageVersion_130WithoutPrefix_accepted", skipNoBash, () => {
  const result = runPqSection("1.3.0", `${PQ_KEY}\n`);

  assert.equal(result.status, 0, result.stderr);
});

test("ageVersion_v121_refused", skipNoBash, () => {
  const result = runPqSection("v1.2.1", `${PQ_KEY}\n`);

  assert.equal(result.status, 1);
  assert.match(result.stderr, /age v1\.2\.1 refusé : 1\.3\.0 au moins pour les clés post-quantiques/);
  assert.doesNotMatch(result.stdout, /CONTROLES-OK/);
});

test("ageVersion_v200_accepted", skipNoBash, () => {
  const result = runPqSection("v2.0.0", `${PQ_KEY}\n`);

  assert.equal(result.status, 0, result.stderr);
});

test("ageVersion_v1100_comparedNumerically_accepted", skipNoBash, () => {
  const result = runPqSection("v1.10.0", `${PQ_KEY}\n`);

  assert.equal(result.status, 0, result.stderr);
});

test("ageVersion_v0990_refused", skipNoBash, () => {
  const result = runPqSection("v0.99.0", `${PQ_KEY}\n`);

  assert.equal(result.status, 1);
  assert.match(result.stderr, /age v0\.99\.0 refusé : 1\.3\.0 au moins/);
});

test("ageVersion_v129_refused", skipNoBash, () => {
  const result = runPqSection("v1.2.9", `${PQ_KEY}\n`);

  assert.equal(result.status, 1);
  assert.match(result.stderr, /age v1\.2\.9 refusé/);
});

test("ageVersion_preRelease130_refused", skipNoBash, () => {
  // Préversion : le format des clés post-quantiques n'y était pas encore figé.
  const result = runPqSection("v1.3.0-rc.1", `${PQ_KEY}\n`);

  assert.equal(result.status, 1);
  assert.match(result.stderr, /age v1\.3\.0-rc\.1 refusé : 1\.3\.0 au moins/);
});

test("ageVersion_buildMetadata140_refused", skipNoBash, () => {
  const result = runPqSection("v1.4.0+dirty", `${PQ_KEY}\n`);

  assert.equal(result.status, 1);
  assert.match(result.stderr, /age v1\.4\.0\+dirty refusé/);
});

test("ageVersion_trailingText_refused", skipNoBash, () => {
  const result = runPqSection("v1.4.0 (patched)", `${PQ_KEY}\n`);

  assert.equal(result.status, 1);
  assert.match(result.stderr, /age v1\.4\.0 \(patched\) refusé : 1\.3\.0 au moins/);
});

test("ageVersion_devel_refused", skipNoBash, () => {
  const result = runPqSection("(devel)", `${PQ_KEY}\n`);

  assert.equal(result.status, 1);
  assert.match(result.stderr, /age \(devel\) refusé/);
});

test("ageVersion_emptyOutput_refused", skipNoBash, () => {
  const result = runPqSection("", `${PQ_KEY}\n`);

  assert.equal(result.status, 1);
  assert.match(result.stderr, /age de version illisible refusé/);
});

test("checkPqRecipients_pqKeysWithCommentsBlankLinesAndCrlf_accepted", skipNoBash, () => {
  const result = runPqSection("v1.4.0", `# clé principale\r\n${PQ_KEY}\r\n\r\n# secours\r\n${PQ_KEY}`);

  assert.equal(result.status, 0, result.stderr);
});

test("checkPqRecipients_classicKey_refusedWithLineNumberNotContent", skipNoBash, () => {
  const result = runPqSection("v1.4.0", `${PQ_KEY}\n# ancienne clé\n${CLASSIC_KEY}\n`);

  assert.equal(result.status, 1);
  assert.match(result.stderr, /destinataire non post-quantique \([^()]*backup-recipients\.txt, ligne 3\)/);
  assert.equal(result.stderr.includes(CLASSIC_KEY), false);
});

test("checkPqRecipients_sshKey_refused", skipNoBash, () => {
  const result = runPqSection("v1.4.0", "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIM1WpnEswJLPzvXJDiswowy48U+G+G1kmgwUE2eaRHZG\n");

  assert.equal(result.status, 1);
  assert.match(result.stderr, /ligne 1/);
});

test("checkPqRecipients_privateKeyLine_refused", skipNoBash, () => {
  const result = runPqSection("v1.4.0", "AGE-SECRET-KEY-PQ-1K30MYPZAHAXHR22YHH27EGDVLU0QNSUH3DSV7J7NR3X6D9LHXNWSDLTV4T\n");

  assert.equal(result.status, 1);
  assert.match(result.stderr, /destinataire non post-quantique/);
  assert.equal(result.stderr.includes("AGE-SECRET-KEY"), false);
});

test("checkPqRecipients_characterOutsideBech32_refused", skipNoBash, () => {
  const result = runPqSection("v1.4.0", `${PQ_KEY}b\n`);

  assert.equal(result.status, 1);
  assert.match(result.stderr, /ligne 1/);
});

test("checkPqRecipients_onlyComments_refusedNoKey", skipNoBash, () => {
  const result = runPqSection("v1.4.0", "# aucune clé\n\n");

  assert.equal(result.status, 1);
  assert.match(result.stderr, /aucune clé de chiffrement dans/);
});

test("checkPqRecipients_uppercasePrefix_refused", skipNoBash, () => {
  const result = runPqSection("v1.4.0", `${PQ_KEY.toUpperCase()}\n`);

  assert.equal(result.status, 1);
  assert.match(result.stderr, /destinataire non post-quantique \([^()]*backup-recipients\.txt, ligne 1\)/);
});

test("checkPqRecipients_sameVerdictAsBackupCheck_whitespaceBomIndentedComment", skipNoBash, () => {
  // /backup-check (countNonPostQuantumRecipients) et la nuit doivent lire les
  // lignes pareil : sinon ✅ le jour, refus à 23 h 49.
  const cases = [
    `${PQ_KEY}\r\n# note\r\n`,
    `${PQ_KEY} \n`,
    ` ${PQ_KEY}\n`,
    `\uFEFF${PQ_KEY}\n`,
    `  # note\n${PQ_KEY}\n`,
    `\t\n${PQ_KEY}\n`,
    `${PQ_KEY}\n${CLASSIC_KEY}\n`,
  ];
  for (const content of cases) {
    const result = runPqSection("v1.4.0", content);
    const refusedByCheck = countNonPostQuantumRecipients(content) > 0;
    assert.equal(result.status === 1, refusedByCheck, JSON.stringify(content.slice(0, 12)) + result.stderr);
  }
});

test("checkPqRecipients_classicKey_statusFileNameOnlyLogFullPath", skipNoBash, () => {
  // Le statut part tel quel sur Discord : ni compte ni chemin d'installation ;
  // le journal garde le chemin complet, pour le diagnostic.
  const result = runPqSection("v1.4.0", `${CLASSIC_KEY}\n`);

  assert.equal(result.status, 1);
  assert.match(result.stdout, /^STATUT : destinataire non post-quantique \(backup-recipients\.txt, ligne 1\)/m);
  assert.doesNotMatch(result.stdout, /bluegenji-pq-/);
  assert.match(result.stderr, /\([^()]*\/bluegenji-pq-[^()]*\/backup-recipients\.txt, ligne 1\)/);
});

test("checkPqRecipients_noKey_statusFileNameOnly", skipNoBash, () => {
  const result = runPqSection("v1.4.0", "# vide\n");

  assert.equal(result.status, 1);
  assert.match(result.stdout, /^STATUT : aucune clé de chiffrement dans backup-recipients\.txt$/m);
});

test("checkPqRecipients_missingFile_statusFileNameOnly", skipNoBash, () => {
  const result = runPqSection("v1.4.0", null);

  assert.equal(result.status, 1);
  assert.match(result.stdout, /^STATUT : clé de chiffrement absente \(backup-recipients\.txt\)$/m);
  assert.match(result.stderr, /clé de chiffrement absente \([^()]*\/bluegenji-pq-/);
});

/** `status_text` : entrée, texte attendu dans le statut (relayé jusqu'à Discord). */
const STATUS_TEXT_CASES: ReadonlyArray<readonly [name: string, input: string, expected: string]> = [
  ["statusText_absolutePathInParentheses_keepsLastElement", "dossier des images introuvable (/home/u/apps/appbluegenji/public/uploads)", "dossier des images introuvable (uploads)"],
  ["statusText_absolutePathAfterSpace_keepsLastElement", "UPLOADS_DIR non renseigné dans /home/u/bot/scripts/backup-onedrive.env", "UPLOADS_DIR non renseigné dans backup-onedrive.env"],
  ["statusText_trailingSlash_keepsLastDirectoryName", "clé de chiffrement absente (/home/u/scripts/)", "clé de chiffrement absente (scripts)"],
  ["statusText_absolutePathAfterEquals_keepsLastElement", "réglage BACKUP_CONFIG=/home/u/bot/scripts/backup-onedrive.env illisible", "réglage BACKUP_CONFIG=backup-onedrive.env illisible"],
  ["statusText_absolutePathsInQuotes_keepLastElement", `chemins '/home/u/a/base.sqlite' et "/home/u/c/my.cnf"`, "chemins 'base.sqlite' et my.cnf"],
  ["statusText_relativePathAndRemote_unchanged", "voir doc/backup-onedrive.md vers distant:BlueGenji/backups", "voir doc/backup-onedrive.md vers distant:BlueGenji/backups"],
  ["statusText_quotesBackslashControlChars_removedNewlineBecomesSpace", 'a"b\\c\td\ne', "abc d e"],
];

for (const [name, input, expected] of STATUS_TEXT_CASES) {
  test(name, skipNoBash, () => {
    const actual = runStatusText(input);

    assert.equal(actual, expected);
  });
}

test("checkPqRecipients_missingFile_refused", skipNoBash, () => {
  const result = runPqSection("v1.4.0", null);

  assert.equal(result.status, 1);
  assert.match(result.stderr, /clé de chiffrement absente/);
});

test("backupScript_pqChecks_precedeSnapshotAndEncryption", () => {
  const versionCheck = SCRIPT.indexOf('age_version_supports_pq "$AGE_VERSION"');
  const recipientsCheck = SCRIPT.search(/^check_pq_recipients$/m);
  const snapshot = SCRIPT.indexOf(`sqlite3 "$BDD_PATH"`);
  const encrypt = SCRIPT.indexOf("age --encrypt");

  assert.ok(versionCheck > 0 && versionCheck < snapshot);
  assert.ok(recipientsCheck > 0 && recipientsCheck < snapshot);
  assert.ok(snapshot < encrypt);
});

test("backupScript_encryption_usesTheValidatedCopyOfTheRecipients", () => {
  // Le fichier est lu une fois (copié puis validé) : `age` ne relit jamais l'original.
  const encrypt = SCRIPT.slice(SCRIPT.indexOf("age --encrypt"));

  assert.match(SCRIPT, /^cp "\$AGE_RECIPIENTS_FILE" "\$PQ_RECIPIENTS_COPY"/m);
  assert.match(encrypt, /^age --encrypt --recipients-file "\$PQ_RECIPIENTS_COPY"/);
  assert.doesNotMatch(pqSection().replace(/^cp "\$AGE_RECIPIENTS_FILE".*$/m, ""), /< "\$AGE_RECIPIENTS_FILE"/);
});

test("backupScript_pqChecks_noSettingToBypass", () => {
  // Comme le remote `crypt` des images : aucune variable ne rouvre le chiffrement classique.
  const section = pqSection();

  assert.doesNotMatch(section, /\$\{?(ALLOW|SKIP|LEGACY|CLASSIC|AGE_PQ_)[A-Z_]*:-/);
  assert.match(section, /^AGE_PQ_MIN_VERSION="1\.3\.0"$/m);
});

/** Dossier de faux binaires pour une exécution complète du script. */
function writeStubs(dir: string): void {
  const stub = (name: string, body: string): void => {
    fs.writeFileSync(`${dir}/${name}`, `#!/usr/bin/env bash\n${body}\n`, { mode: 0o755 });
  };
  // `sqlite3 <base> ".backup '<cible>'"` : crée la cible.
  stub("sqlite3", `target="\${2#.backup \\'}"; target="\${target%\\'}"; echo snapshot > "$target"`);
  // `age --version` rend AGE_STUB_VERSION ; `--encrypt … --output <sortie> <entrée>` copie.
  stub("age", [
    'if [[ "$1" == "--version" ]]; then echo "$AGE_STUB_VERSION"; exit 0; fi',
    'while [[ $# -gt 1 ]]; do if [[ "$1" == "--output" ]]; then out="$2"; shift; fi; shift; done',
    'cp "$1" "$out"',
  ].join("\n"));
  // Chaque appel rclone est consigné ; aucun remote n'est listé.
  // Verrou partagé avec la synchronisation des images : toujours obtenu.
  stub("flock", 'echo "$*" >> "${FLOCK_STUB_LOG:-/dev/null}"; exit 0');
  // RCLONE_STUB_FAIL=copy fait échouer l'envoi de l'archive ; `listremotes`
  // rend RCLONE_STUB_REMOTES (« nom: type »).
  stub("rclone", [
    'echo "$*" >> "$RCLONE_STUB_LOG"',
    // Contenu du dossier de travail au moment de l'envoi (bases en clair déjà effacées ?).
    'if [[ "$1" == "copyto" && -n "${RCLONE_STUB_LS_LOG:-}" ]]; then ls "$(dirname "$2")" >> "$RCLONE_STUB_LS_LOG"; fi',
    'if [[ "$1" == "listremotes" ]]; then printf \'%s\\n\' "${RCLONE_STUB_REMOTES:-}"; exit 0; fi',
    '[[ "$1" != "${RCLONE_STUB_FAIL:-}" ]]',
  ].join("\n"));
}

/** Exécute le script entier avec de faux binaires ; rend le statut JSON et les appels rclone. */
function runFullBackup(
  version: string,
  recipients: string,
  envOverrides: (dir: string) => Record<string, string> = () => ({}),
  prepare: (dir: string) => void = () => {},
): { status: number | null; stderr: string; statusJson: { ok: boolean; error: string; archiveSent?: boolean | null }; rcloneCalls: string; flockCalls: string; tmpEntries: string[]; workDirAtUpload: string; dirEntries: string[] } {
  const dir = tempDir("bluegenji-pq-full-");
  try {
    fs.mkdirSync(`${dir}/bin`);
    fs.mkdirSync(`${dir}/tmp`);
    fs.writeFileSync(`${dir}/flock.log`, "");
    fs.writeFileSync(`${dir}/ls.log`, "");
    prepare(dir);
    writeStubs(`${dir}/bin`);
    fs.writeFileSync(`${dir}/database.sqlite`, "base");
    fs.writeFileSync(`${dir}/recipients.txt`, recipients);
    fs.writeFileSync(`${dir}/rclone.log`, "");
    fs.mkdirSync(`${dir}/site/public/uploads`, { recursive: true });
    fs.writeFileSync(`${dir}/site/public/uploads/logo.png`, "png");
    const shDir = bashPath(dir);
    const result = spawnSync("bash", [SCRIPT_PATH], {
      encoding: "utf8",
      timeout: 60_000,
      env: {
        ...process.env,
        PATH: `${shDir}/bin:${process.env.PATH ?? ""}`,
        BACKUP_CONFIG: `${shDir}/absent.env`,
        BDD_PATH: `${shDir}/database.sqlite`,
        AGE_RECIPIENTS_FILE: `${shDir}/recipients.txt`,
        STATUS_FILE: `${shDir}/status/backup-status.json`,
        RCLONE_REMOTE: "distant",
        MYSQL_DEFAULTS_FILE: "",
        DB_DATABASE: "",
        UPLOADS_DIR: "",
        AGE_STUB_VERSION: version,
        RCLONE_STUB_LOG: `${shDir}/rclone.log`,
        FLOCK_STUB_LOG: `${shDir}/flock.log`,
        RCLONE_STUB_LS_LOG: `${shDir}/ls.log`,
        TMPDIR: `${shDir}/tmp`,
        ...envOverrides(shDir),
      },
    });
    return {
      status: result.status,
      stderr: result.stderr,
      statusJson: JSON.parse(fs.readFileSync(`${dir}/status/backup-status.json`, "utf8")),
      rcloneCalls: fs.readFileSync(`${dir}/rclone.log`, "utf8"),
      flockCalls: fs.readFileSync(`${dir}/flock.log`, "utf8"),
      tmpEntries: fs.readdirSync(`${dir}/tmp`).sort(),
      workDirAtUpload: fs.readFileSync(`${dir}/ls.log`, "utf8"),
      dirEntries: fs.readdirSync(dir).sort(),
    };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const skipNoFullRun = { skip: !FULL_RUN && "bash GNU absent (Linux seulement)" };

test("backupScript_ageTooOld_failedStatusAndNothingUploaded", skipNoFullRun, () => {
  const result = runFullBackup("v1.1.1", `${PQ_KEY}\n`);

  assert.equal(result.status, 1);
  assert.equal(result.statusJson.ok, false);
  assert.match(result.statusJson.error, /age v1\.1\.1 refusé/);
  assert.equal(result.rcloneCalls, "");
});

test("backupScript_classicRecipient_failedStatusAndNothingUploaded", skipNoFullRun, () => {
  const result = runFullBackup("v1.4.0", `${CLASSIC_KEY}\n`);

  assert.equal(result.status, 1);
  assert.equal(result.statusJson.ok, false);
  assert.match(result.statusJson.error, /destinataire non post-quantique/);
  assert.equal(result.rcloneCalls, "");
});

test("backupScript_pqSetup_archiveUploadedAndStatusOk", skipNoFullRun, () => {
  const result = runFullBackup("v1.4.0", `${PQ_KEY}\n`);

  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.statusJson.ok, true);
  // Envoi sous un nom provisoire, puis renommage côté stockage : jamais d'archive du jour tronquée.
  assert.match(result.rcloneCalls, /^copyto \S+\/bluegenji-\d{4}-\d{2}-\d{2}\.tar\.age distant:BlueGenji\/backups\/bluegenji-\d{4}-\d{2}-\d{2}\.tar\.age\.uploading /m);
  assert.match(result.rcloneCalls, /^moveto distant:BlueGenji\/backups\/(bluegenji-\d{4}-\d{2}-\d{2}\.tar\.age)\.uploading distant:BlueGenji\/backups\/\1 /m);
});

test("backupScript_classicRecipient_statusErrorCarriesNoHostPath", skipNoFullRun, () => {
  // Le statut est relu par /backup-check et le rapport du lundi, sur Discord.
  const result = runFullBackup("v1.4.0", `${CLASSIC_KEY}\n`);

  assert.equal(result.status, 1);
  assert.equal(result.statusJson.ok, false);
  assert.match(result.statusJson.error, /\(recipients\.txt, ligne 1\)/);
  assert.doesNotMatch(result.statusJson.error, /bluegenji-pq-full-/);
});

test("backupScript_missingDatabase_statusErrorNamesFileWithoutPath", skipNoFullRun, () => {
  const result = runFullBackup("v1.4.0", `${PQ_KEY}\n`, (dir) => ({ BDD_PATH: `${dir}/absente.sqlite` }));

  assert.equal(result.statusJson.ok, false);
  assert.match(result.statusJson.error, /base SQLite introuvable \(absente\.sqlite\)/);
  assert.doesNotMatch(result.statusJson.error, /bluegenji-pq-full-/);
});

test("backupScript_missingMysqlDefaults_statusErrorNamesFileWithoutPath", skipNoFullRun, () => {
  const result = runFullBackup("v1.4.0", `${PQ_KEY}\n`, (dir) => ({ MYSQL_DEFAULTS_FILE: `${dir}/my.cnf`, DB_DATABASE: "site" }));

  assert.equal(result.statusJson.ok, false);
  assert.match(result.statusJson.error, /fichier d'identifiants MySQL introuvable \(my\.cnf\)/);
  assert.doesNotMatch(result.statusJson.error, /bluegenji-pq-full-/);
});

test("backupScript_uploadsDirMissing_statusCarriesNoHostPath", skipNoFullRun, () => {
  // Cause relayée du script des images : son chemin ne doit pas atteindre Discord.
  const result = runFullBackup("v1.4.0", `${PQ_KEY}\n`, (dir) => ({ UPLOADS_DIR: `${dir}/images-absentes`, UPLOADS_LOCK_FILE: `${dir}/uploads.lock` }));

  assert.equal(result.status, 1);
  assert.equal(result.statusJson.ok, false);
  assert.match(result.statusJson.error, /images non synchronisées : dossier des images introuvable \(images-absentes\)/);
  assert.doesNotMatch(result.statusJson.error, /bluegenji-pq-full-/);
});

test("backupScript_rcloneCopyFails_statusGenericLogHasDestination", skipNoFullRun, () => {
  const result = runFullBackup("v1.4.0", `${PQ_KEY}\n`, () => ({ RCLONE_STUB_FAIL: "copyto" }));

  assert.equal(result.status, 1);
  assert.equal(result.statusJson.ok, false);
  assert.equal(result.statusJson.error, "envoi rclone de l'archive impossible");
  assert.match(result.stderr, /destination : distant:BlueGenji\/backups/);
});

/** Dossier d'images non vide (créé par runFullBackup) : la synchronisation dépasse son garde-fou du dossier vide. */
function uploadsEnv(dir: string): Record<string, string> {
  return { UPLOADS_DIR: `${dir}/site/public/uploads`, UPLOADS_LOCK_FILE: `${dir}/uploads.lock` };
}

test("backupScript_uploadsRemoteUnknown_statusCarriesNoRemoteName", skipNoFullRun, () => {
  // Cause relayée du script des images : le nom du remote reste au journal.
  const result = runFullBackup("v1.4.0", `${PQ_KEY}\n`, (dir) => ({ ...uploadsEnv(dir), RCLONE_STUB_REMOTES: "" }));

  assert.equal(result.status, 1);
  assert.equal(result.statusJson.error, "bases envoyées, mais images non synchronisées : remote rclone des images inconnu (UPLOADS_RCLONE_REMOTE)");
  assert.match(result.stderr, /\[uploads\] remote : distant$/m);
});

test("backupScript_uploadsSyncFails_statusGenericLogHasDestination", skipNoFullRun, () => {
  const result = runFullBackup("v1.4.0", `${PQ_KEY}\n`, (dir) => ({ ...uploadsEnv(dir), RCLONE_STUB_REMOTES: "distant: crypt", RCLONE_STUB_FAIL: "sync" }));

  assert.equal(result.status, 1);
  assert.equal(result.statusJson.error, "bases envoyées, mais images non synchronisées : synchronisation des images impossible");
  assert.match(result.stderr, /\[uploads\] destination : distant:/);
});

test("backupScript_moveFails_failedStatusGeneric", skipNoFullRun, () => {
  const result = runFullBackup("v1.4.0", `${PQ_KEY}\n`, () => ({ RCLONE_STUB_FAIL: "moveto" }));

  assert.equal(result.status, 1);
  assert.equal(result.statusJson.ok, false);
  assert.equal(result.statusJson.error, "mise en place de l'archive envoyée impossible");
});

test("backupScript_runLock_takenOnScriptDirBeforeWorkDirAndMarker", () => {
  // Une seule exécution à la fois (cron, /backup-now) : le verrou précède tout travail,
  // et il est pris sur le dossier du script, que le déploiement ne remplace pas
  // (le script, lui, est réécrit : un verrou sur lui ne survivrait pas au déploiement).
  const lock = SCRIPT.indexOf('exec 7<"$SCRIPT_DIR"');
  assert.ok(lock > 0);
  assert.doesNotMatch(SCRIPT, /exec 7<"\$\{BASH_SOURCE\[0\]\}"/);
  assert.ok(lock < SCRIPT.indexOf('WORK_DIR="$(mktemp -d'));
  assert.ok(lock < SCRIPT.indexOf("with_running_lock add_running_line"));
  assert.match(SCRIPT, /^BUSY_EXIT_CODE=75$/m);
  assert.match(SCRIPT, /flock -n 7 \|\| \{ [^}]*exit "\$BUSY_EXIT_CODE"; \}/);
});

test("backupScript_busyRun_exitsWithoutStatus", skipNoFullRun, () => {
  // Verrou déjà tenu : sortie 75, ni statut ni envoi.
  const dir = tempDir("bluegenji-busy-");
  try {
    fs.mkdirSync(`${dir}/bin`);
    writeStubs(`${dir}/bin`);
    fs.writeFileSync(`${dir}/bin/flock`, "#!/usr/bin/env bash\nexit 1\n", { mode: 0o755 });
    fs.writeFileSync(`${dir}/rclone.log`, "");
    const shDir = bashPath(dir);
    const result = spawnSync("bash", [SCRIPT_PATH], {
      encoding: "utf8",
      timeout: 60_000,
      env: {
        ...process.env,
        PATH: `${shDir}/bin:${process.env.PATH ?? ""}`,
        BACKUP_CONFIG: `${shDir}/absent.env`,
        STATUS_FILE: `${shDir}/status/backup-status.json`,
        BACKUP_LOCK_WAIT_S: "0",
        RCLONE_STUB_LOG: `${shDir}/rclone.log`,
      },
    });
    assert.equal(result.status, 75);
    assert.equal(fs.existsSync(`${dir}/status/backup-status.json`), false);
    assert.equal(fs.readFileSync(`${dir}/rclone.log`, "utf8"), "");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("backupScript_onedriveRemote_copytoAndMovetoCarryHardDeleteFlags", skipNoFullRun, () => {
  // La copie du jour remplacée est effacée pour de bon, jamais gardée en corbeille.
  const result = runFullBackup("v1.4.0", `${PQ_KEY}\n`, () => ({ RCLONE_STUB_REMOTES: "distant: onedrive" }));

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.rcloneCalls, /^copyto .* --onedrive-hard-delete --onedrive-no-versions$/m);
  assert.match(result.rcloneCalls, /^moveto .* --onedrive-hard-delete --onedrive-no-versions$/m);
});

test("backupScript_pqSetup_statusArchiveSentTrue", skipNoFullRun, () => {
  const result = runFullBackup("v1.4.0", `${PQ_KEY}\n`);

  assert.equal(result.statusJson.archiveSent, true);
});

test("backupScript_moveFails_statusArchiveSentNull", skipNoFullRun, () => {
  // rclone efface la destination avant d'y déplacer : l'archive du jour a pu disparaître.
  const result = runFullBackup("v1.4.0", `${PQ_KEY}\n`, () => ({ RCLONE_STUB_FAIL: "moveto" }));

  assert.equal(result.statusJson.archiveSent, null);
});

test("backupScript_copyFails_statusArchiveSentFalse", skipNoFullRun, () => {
  const result = runFullBackup("v1.4.0", `${PQ_KEY}\n`, () => ({ RCLONE_STUB_FAIL: "copyto" }));

  assert.equal(result.statusJson.archiveSent, false);
});

test("backupScript_envStatusFile_winsOverConfigFile", skipNoFullRun, () => {
  // Le bot relit le statut qu'il passe : la configuration ne le déplace pas.
  const result = runFullBackup("v1.4.0", `${PQ_KEY}\n`, (dir) => ({ BACKUP_CONFIG: `${dir}/config.env` }), (dir) => {
    fs.writeFileSync(`${dir}/config.env`, `STATUS_FILE=${bashPath(dir)}/autre/backup-status.json\n`);
  });

  assert.equal(result.statusJson.ok, true);
  assert.ok(!result.dirEntries.includes("autre"));
});

test("backupScript_afterTar_plaintextDumpsRemovedBeforeUpload", skipNoFullRun, () => {
  const result = runFullBackup("v1.4.0", `${PQ_KEY}\n`);

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.workDirAtUpload, /\.tar\.age$/m);
  assert.doesNotMatch(result.workDirAtUpload, /database\.sqlite|appbluegenji\.sql/);
});

const REAL_FLOCK = FULL_RUN && spawnSync("bash", ["-c", "command -v flock"]).status === 0;

test("backupScript_statusDirIsScriptDir_markerAndHistoryWrittenWithoutWaiting", { skip: !REAL_FLOCK && "flock absent (Linux seulement)" }, () => {
  // Statut rangé dans le dossier du script : le verrou d'exécution est déjà celui du
  // marqueur et de l'historique, qui ne l'attendent pas (sinon : délai puis « non écrit »).
  const dir = tempDir("bluegenji-samedir-");
  try {
    fs.mkdirSync(`${dir}/bin`);
    fs.mkdirSync(`${dir}/scripts`);
    fs.mkdirSync(`${dir}/tmp`);
    writeStubs(`${dir}/bin`);
    fs.rmSync(`${dir}/bin/flock`);
    const scriptsDir = path.dirname(SCRIPT_PATH);
    fs.copyFileSync(SCRIPT_PATH, `${dir}/scripts/backup-onedrive.sh`);
    fs.copyFileSync(path.join(scriptsDir, "rclone-backend.sh"), `${dir}/scripts/rclone-backend.sh`);
    fs.writeFileSync(`${dir}/database.sqlite`, "base");
    fs.writeFileSync(`${dir}/recipients.txt`, `${PQ_KEY}\n`);
    fs.writeFileSync(`${dir}/rclone.log`, "");
    const started = Date.now();
    const result = spawnSync("bash", [`${dir}/scripts/backup-onedrive.sh`], {
      encoding: "utf8",
      timeout: 60_000,
      env: {
        ...process.env,
        PATH: `${dir}/bin:${process.env.PATH ?? ""}`,
        BACKUP_CONFIG: `${dir}/absent.env`,
        BDD_PATH: `${dir}/database.sqlite`,
        AGE_RECIPIENTS_FILE: `${dir}/recipients.txt`,
        STATUS_FILE: `${dir}/scripts/backup-status.json`,
        RCLONE_REMOTE: "distant",
        MYSQL_DEFAULTS_FILE: "",
        DB_DATABASE: "",
        UPLOADS_DIR: "",
        AGE_STUB_VERSION: "v1.4.0",
        RCLONE_STUB_LOG: `${dir}/rclone.log`,
        TMPDIR: `${dir}/tmp`,
      },
    });

    assert.equal(result.status, 0, result.stderr);
    assert.doesNotMatch(result.stderr, /non écrit/);
    assert.ok(fs.existsSync(`${dir}/scripts/backup-status-history.jsonl`));
    assert.ok(Date.now() - started < 10_000);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("backupScript_uploadsSyncFailsAfterMove_statusArchiveSentTrueOkFalse", skipNoFullRun, () => {
  const result = runFullBackup("v1.4.0", `${PQ_KEY}\n`, (dir) => ({ ...uploadsEnv(dir), RCLONE_STUB_REMOTES: "distant: crypt", RCLONE_STUB_FAIL: "sync" }));

  assert.equal(result.statusJson.ok, false);
  assert.equal(result.statusJson.archiveSent, true);
});

test("backupScript_staleWorkDirOfSameUser_sweptWhenLocked", skipNoFullRun, () => {
  // Dossier en clair laissé par une exécution tuée (SIGKILL) : effacé par la suivante.
  const result = runFullBackup("v1.4.0", `${PQ_KEY}\n`, () => ({}), (dir) => {
    fs.mkdirSync(`${dir}/tmp/bluegenji-backup.ancien`);
    fs.writeFileSync(`${dir}/tmp/bluegenji-backup.ancien/appbluegenji.sql`, "dump");
  });

  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.tmpEntries, []);
});

test("backupScript_otherTmpDir_keptBySweep", skipNoFullRun, () => {
  const result = runFullBackup("v1.4.0", `${PQ_KEY}\n`, () => ({}), (dir) => {
    fs.mkdirSync(`${dir}/tmp/autre.dossier`);
  });

  assert.deepEqual(result.tmpEntries, ["autre.dossier"]);
});

test("backupScript_envLockWaitZero_winsOverConfigFile", skipNoFullRun, () => {
  const result = runFullBackup("v1.4.0", `${PQ_KEY}\n`, (dir) => ({ BACKUP_CONFIG: `${dir}/config.env`, BACKUP_LOCK_WAIT_S: "0" }), (dir) => {
    fs.writeFileSync(`${dir}/config.env`, "BACKUP_LOCK_WAIT_S=1800\n");
  });

  assert.match(result.flockCalls, /^-n 7$/m);
  assert.doesNotMatch(result.flockCalls, /^-w 1800 7$/m);
});
