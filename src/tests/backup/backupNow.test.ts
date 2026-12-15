import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ChildProcess, SpawnOptions } from "node:child_process";
import type { ChatInputCommandInteraction } from "discord.js";

import {
  BACKUP_NOW_COOLDOWN_MS,
  BUSY_EXIT_CODE,
  MAX_FORWARDED_LINES,
  MAX_FORWARDED_LINE_CHARS,
  DEFAULT_STATUS_PATH,
  backupNowOutcome,
  backupNowPlanFromEnv,
  beginBackupNow,
  executeBackupNow,
  isBackupScriptAlive,
  isStatusFromRun,
  resetBackupNowCooldown,
  runBackupScript,
  type BackupNowPlan,
  type ScriptRun,
} from "../../backup/backupNow.js";
import { currentOperation, endOperation, tryBeginOperation } from "../../backup/operationLock.js";
import type { BackupStatus } from "../../backup/backupStatus.js";
import { isBotOwner } from "../../check/requireOwner.js";
import { RESTORE_DURING_CRON_REFUSAL, cronStartedSinceReserve, reserveRestore } from "../../commandsHandlers/admin/restoreBackup.js";

/**
 * `/backup-now` : verrou partagé avec `/restore-backup`, quota, lancement du
 * script sans shell, délai, et statut relu seulement s'il est de cette exécution.
 * Le vrai script de sauvegarde n'est jamais lancé.
 */

const PLAN: BackupNowPlan = {
  scriptPath: "/srv/bot/scripts/backup-onedrive.sh",
  configPath: "/srv/bot/scripts/backup-onedrive.env",
  statusPath: "/var/lib/bluegenji/backup-status.json",
};

const START = Date.parse("2026-12-15T10:00:00.000Z");

function status(overrides: Partial<BackupStatus> = {}): BackupStatus {
  return {
    date: "2026-12-15T10:03:00+00:00",
    ok: true,
    remote: "distant:BlueGenji/backups/bluegenji-2026-12-15.tar.age",
    sizeBytes: 5 * 1024 * 1024,
    parts: "sqlite+mysql+images",
    error: "",
    historyFile: "",
    ...overrides,
  };
}

/** Processus factice : émet ce que le test lui demande, relève les signaux reçus. */
class FakeChild extends EventEmitter {
  stdout = new EventEmitter();
  stderr = new EventEmitter();
  signals: string[] = [];
  pid: number | undefined = undefined;
  kill(signal?: NodeJS.Signals | number): boolean {
    this.signals.push(String(signal));
    return true;
  }
}

function fakeSpawn(child: FakeChild) {
  const calls: { command: string; args: string[]; options: SpawnOptions }[] = [];
  const spawnFn = (command: string, args: string[], options: SpawnOptions): ChildProcess => {
    calls.push({ command, args, options });
    return child as unknown as ChildProcess;
  };
  return { spawnFn, calls };
}

/** Statut relu avant le départ (`before`), puis après l'exécution (`after`). */
function statusSequence(before: BackupStatus | null, after: BackupStatus | null) {
  let calls = 0;
  return async (): Promise<BackupStatus | null> => (calls++ === 0 ? before : after);
}

const clearDeps = {
  canRun: async () => true,
  runningSince: async () => null,
  log: () => {},
  logError: () => {},
};

beforeEach(() => {
  resetBackupNowCooldown();
  endOperation("backup");
  endOperation("restore");
});

// --- requireOwner.isBotOwner ---------------------------------------------------

test("isBotOwner_matchingOwnerId_returnsTrue", () => {
  assert.equal(isBotOwner("1", { OWNER_ID: "1" }), true);
});

test("isBotOwner_otherUser_returnsFalse", () => {
  assert.equal(isBotOwner("2", { OWNER_ID: "1" }), false);
});

test("isBotOwner_ownerIdUnset_returnsFalse", () => {
  assert.equal(isBotOwner("1", {}), false);
  assert.equal(isBotOwner("", { OWNER_ID: "  " }), false);
});

// --- operationLock -------------------------------------------------------------

test("tryBeginOperation_free_takesLock", () => {
  assert.equal(tryBeginOperation("backup"), null);
  assert.equal(currentOperation(), "backup");
});

test("tryBeginOperation_held_returnsHolder", () => {
  tryBeginOperation("restore");
  assert.equal(tryBeginOperation("backup"), "restore");
  assert.equal(currentOperation(), "restore");
});

test("endOperation_otherHolder_keepsLock", () => {
  tryBeginOperation("backup");
  endOperation("restore");
  assert.equal(currentOperation(), "backup");
});

// --- backupNowPlanFromEnv ------------------------------------------------------

test("backupNowPlanFromEnv_defaults_resolvesScriptsDirAndDefaultStatus", () => {
  const cwd = path.resolve("/srv/bot");
  const plan = backupNowPlanFromEnv({}, cwd);
  assert.equal(plan.scriptPath, path.join(cwd, "scripts", "backup-onedrive.sh"));
  assert.equal(plan.configPath, path.join(cwd, "scripts", "backup-onedrive.env"));
  assert.equal(plan.statusPath, DEFAULT_STATUS_PATH);
});

test("backupNowPlanFromEnv_overrides_usesBackupOnedriveEnvAndStatusPath", () => {
  const cwd = path.resolve("/srv/bot");
  const plan = backupNowPlanFromEnv({ BACKUP_ONEDRIVE_ENV: "conf/b.env", BACKUP_STATUS_PATH: "/tmp/s.json" }, cwd);
  assert.equal(plan.configPath, path.join(cwd, "conf", "b.env"));
  assert.equal(plan.statusPath, "/tmp/s.json");
});

// --- beginBackupNow ------------------------------------------------------------

test("beginBackupNow_allClear_startsAndHoldsLock", async () => {
  const start = await beginBackupNow(PLAN, { ...clearDeps, now: () => START });
  assert.deepEqual(start, { started: true, startedAt: START });
  assert.equal(currentOperation(), "backup");
});

test("beginBackupNow_backupAlreadyRunning_refusesRunning", async () => {
  tryBeginOperation("backup");
  const start = await beginBackupNow(PLAN, { ...clearDeps, now: () => START });
  assert.deepEqual(start, { started: false, refusal: "running" });
});

test("beginBackupNow_restoreRunning_refusesRestoring", async () => {
  tryBeginOperation("restore");
  const start = await beginBackupNow(PLAN, { ...clearDeps, now: () => START });
  assert.deepEqual(start, { started: false, refusal: "restoring" });
  assert.equal(currentOperation(), "restore");
});

test("beginBackupNow_withinCooldown_refusesWithRemaining", async () => {
  await beginBackupNow(PLAN, { ...clearDeps, now: () => START });
  endOperation("backup");
  const start = await beginBackupNow(PLAN, { ...clearDeps, now: () => START + BACKUP_NOW_COOLDOWN_MS - 1000 });
  assert.deepEqual(start, { started: false, refusal: "cooldown", retryInMs: 1000 });
  assert.equal(currentOperation(), null);
});

test("beginBackupNow_cooldownElapsed_starts", async () => {
  await beginBackupNow(PLAN, { ...clearDeps, now: () => START });
  endOperation("backup");
  const start = await beginBackupNow(PLAN, { ...clearDeps, now: () => START + BACKUP_NOW_COOLDOWN_MS });
  assert.equal(start.started, true);
});

test("beginBackupNow_scriptMissing_refusesAndReleasesLockWithoutCooldown", async () => {
  const missing = await beginBackupNow(PLAN, { ...clearDeps, canRun: async () => false, now: () => START });
  assert.deepEqual(missing, { started: false, refusal: "script-missing" });
  assert.equal(currentOperation(), null);
  const retry = await beginBackupNow(PLAN, { ...clearDeps, now: () => START + 1000 });
  assert.equal(retry.started, true);
});

test("beginBackupNow_cronMarkerAlive_refusesCronRunning", async () => {
  const start = await beginBackupNow(PLAN, { ...clearDeps, runningSince: async () => START - 60_000, now: () => START });
  assert.deepEqual(start, { started: false, refusal: "cron-running" });
  assert.equal(currentOperation(), null);
});

test("beginBackupNow_simultaneousCalls_onlyOneStarts", async () => {
  const [a, b] = await Promise.all([
    beginBackupNow(PLAN, { ...clearDeps, now: () => START }),
    beginBackupNow(PLAN, { ...clearDeps, now: () => START }),
  ]);
  assert.deepEqual([a.started, b.started].sort(), [false, true]);
});

// --- runBackupScript -----------------------------------------------------------

test("runBackupScript_spawnArgs_noShellFixedArgvMinimalEnv", async () => {
  const previous = process.env.DISCORD_TOKEN;
  process.env.DISCORD_TOKEN = "secret-token";
  try {
    const child = new FakeChild();
    const { spawnFn, calls } = fakeSpawn(child);
    const run = runBackupScript(PLAN, { ...clearDeps, spawnFn });
    child.emit("close", 0);
    await run;
    assert.equal(calls[0].command, PLAN.scriptPath);
    assert.deepEqual(calls[0].args, []);
    assert.equal(calls[0].options.shell, false);
    assert.equal(calls[0].options.env?.BACKUP_CONFIG, PLAN.configPath);
    assert.equal(calls[0].options.env?.STATUS_FILE, PLAN.statusPath);
    assert.equal(calls[0].options.env?.PATH, "/usr/local/bin:/usr/bin:/bin");
    assert.equal(calls[0].options.env?.DISCORD_TOKEN, undefined);
  } finally {
    if (previous === undefined) delete process.env.DISCORD_TOKEN;
    else process.env.DISCORD_TOKEN = previous;
  }
});

test("runBackupScript_exitZero_returnsCode0AndForwardsOutputToLog", async () => {
  const child = new FakeChild();
  const { spawnFn } = fakeSpawn(child);
  const logged: string[] = [];
  const run = runBackupScript(PLAN, { ...clearDeps, spawnFn, log: (line) => logged.push(line) });
  child.stdout.emit("data", Buffer.from("[backup] Sauvegarde envoyée.\n"));
  child.emit("close", 0);
  assert.deepEqual(await run, { code: 0, timedOut: false, spawnFailed: false });
  assert.deepEqual(logged, ["[backup-now] [backup] Sauvegarde envoyée."]);
});

test("runBackupScript_timeout_sendsSigtermThenSigkill_reportsTimedOut", async () => {
  const child = new FakeChild();
  const { spawnFn } = fakeSpawn(child);
  const run = runBackupScript(PLAN, { ...clearDeps, spawnFn, timeoutMs: 10, killGraceMs: 50 });
  // Attente bornée du SIGKILL, sans délai fixe (une machine chargée retarde les minuteurs).
  for (let waited = 0; child.signals.length < 2 && waited < 2000; waited += 5) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.deepEqual(child.signals, ["SIGTERM", "SIGKILL"]);
  child.emit("close", null);
  assert.deepEqual(await run, { code: null, timedOut: true, spawnFailed: false });
});

test("runBackupScript_spawnError_reportsSpawnFailed", async () => {
  const child = new FakeChild();
  const { spawnFn } = fakeSpawn(child);
  const run = runBackupScript(PLAN, { ...clearDeps, spawnFn });
  child.emit("error", Object.assign(new Error("spawn EACCES"), { code: "EACCES" }));
  assert.deepEqual(await run, { code: null, timedOut: false, spawnFailed: true });
});

test("runBackupScript_realFakeScript_runsAndForwardsOutputToLog", { skip: process.platform === "win32" }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "backup-now-test-"));
  try {
    const script = path.join(dir, "fake-backup.sh");
    fs.writeFileSync(script, "#!/bin/sh\necho \"config=$BACKUP_CONFIG\"\necho oops >&2\nexit 3\n", { mode: 0o755 });
    const out: string[] = [];
    const err: string[] = [];
    const run = await runBackupScript({ ...PLAN, scriptPath: script, configPath: "/x/conf.env" }, {
      log: (line) => out.push(line),
      logError: (line) => err.push(line),
    });
    assert.deepEqual(run, { code: 3, timedOut: false, spawnFailed: false });
    assert.deepEqual(out, ["[backup-now] config=/x/conf.env"]);
    assert.deepEqual(err, ["[backup-now] oops"]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("runBackupScript_realFakeScriptTooSlow_killsGroup", { skip: process.platform === "win32" }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "backup-now-test-"));
  try {
    const script = path.join(dir, "slow-backup.sh");
    fs.writeFileSync(script, "#!/bin/sh\nsleep 30\n", { mode: 0o755 });
    const run = await runBackupScript({ ...PLAN, scriptPath: script }, { ...clearDeps, timeoutMs: 200, killGraceMs: 200 });
    assert.equal(run.timedOut, true);
    assert.notEqual(run.code, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// --- isStatusFromRun / backupNowOutcome -----------------------------------------

test("isStatusFromRun_statusBeforeStart_false", () => {
  assert.equal(isStatusFromRun(status({ date: "2026-12-15T09:59:59+00:00" }), START), false);
});

test("isStatusFromRun_sameSecondAsStart_true", () => {
  assert.equal(isStatusFromRun(status({ date: "2026-12-15T11:00:00+01:00" }), START + 400), true);
});

test("isStatusFromRun_null_false", () => {
  assert.equal(isStatusFromRun(null, START), false);
});

const ENDED = START + 192_000;
const OK_RUN: ScriptRun = { code: 0, timedOut: false, spawnFailed: false };

test("backupNowOutcome_freshOkCode0_ok", () => {
  assert.deepEqual(backupNowOutcome(OK_RUN, status(), START, ENDED), {
    ok: true, reason: "ok", sizeBytes: 5 * 1024 * 1024, parts: "sqlite+mysql+images", durationMs: 192_000, archiveReplaced: true,
  });
});

test("backupNowOutcome_staleOkStatus_noStatusFailure", () => {
  const outcome = backupNowOutcome(OK_RUN, status({ date: "2026-12-13T22:49:00+00:00" }), START, ENDED);
  assert.equal(outcome.ok, false);
  assert.equal(outcome.reason, "no-status");
  assert.equal(outcome.sizeBytes, 0);
});

test("backupNowOutcome_freshFailedStatus_failed", () => {
  assert.equal(backupNowOutcome({ ...OK_RUN, code: 1 }, status({ ok: false }), START, ENDED).reason, "failed");
});

test("backupNowOutcome_nonZeroExitWithOkStatus_failed", () => {
  assert.equal(backupNowOutcome({ ...OK_RUN, code: 1 }, status(), START, ENDED).reason, "failed");
});

test("backupNowOutcome_timedOut_timeout", () => {
  assert.equal(backupNowOutcome({ code: null, timedOut: true, spawnFailed: false }, status(), START, ENDED).reason, "timeout");
});

test("backupNowOutcome_spawnFailed_spawn", () => {
  assert.equal(backupNowOutcome({ code: null, timedOut: false, spawnFailed: true }, null, START, ENDED).reason, "spawn");
});

// --- executeBackupNow ----------------------------------------------------------

test("executeBackupNow_anyOutcome_releasesLock", async () => {
  tryBeginOperation("backup");
  const child = new FakeChild();
  const { spawnFn } = fakeSpawn(child);
  const pending = executeBackupNow(PLAN, START, { ...clearDeps, spawnFn, readStatus: async () => null, now: () => ENDED });
  await new Promise(setImmediate);
  child.emit("close", 1);
  assert.equal((await pending).reason, "no-status");
  assert.equal(currentOperation(), null);
});

test("executeBackupNow_failure_logsStatusErrorToPm2Only", async () => {
  tryBeginOperation("backup");
  const child = new FakeChild();
  const { spawnFn } = fakeSpawn(child);
  const errors: string[] = [];
  const pending = executeBackupNow(PLAN, START, {
    ...clearDeps,
    spawnFn,
    logError: (line) => errors.push(line),
    readStatus: statusSequence(null, status({ ok: false, error: "envoi rclone de l'archive impossible" })),
    now: () => ENDED,
  });
  await new Promise(setImmediate);
  child.emit("close", 1);
  assert.equal((await pending).reason, "failed");
  assert.match(errors.join("\n"), /envoi rclone de l'archive impossible/);
});

test("isStatusFromRun_sameDateAsPreStartStatus_false", () => {
  assert.equal(isStatusFromRun(status({ date: "2026-12-15T10:00:00+00:00" }), START + 400, "2026-12-15T10:00:00+00:00"), false);
});

test("isStatusFromRun_newDateDifferentFromPrevious_true", () => {
  assert.equal(isStatusFromRun(status(), START, "2026-12-13T22:49:00+00:00"), true);
});

test("backupNowOutcome_cronStatusSameSecondUnchanged_noStatusFailure", () => {
  const cron = status({ date: "2026-12-15T10:00:00+00:00" });
  const outcome = backupNowOutcome(OK_RUN, cron, START + 400, ENDED, cron.date);
  assert.equal(outcome.reason, "no-status");
  assert.equal(outcome.sizeBytes, 0);
});

test("executeBackupNow_statusUnchangedAcrossRun_noStatus", async () => {
  tryBeginOperation("backup");
  const child = new FakeChild();
  const { spawnFn } = fakeSpawn(child);
  const same = status({ date: "2026-12-15T10:00:00+00:00" });
  const pending = executeBackupNow(PLAN, START, { ...clearDeps, spawnFn, readStatus: async () => same, now: () => ENDED });
  await new Promise(setImmediate);
  child.emit("close", 0);
  assert.equal((await pending).reason, "no-status");
  assert.equal(currentOperation(), null);
});

test("executeBackupNow_statusReadBeforeSpawnThenFresh_ok", async () => {
  tryBeginOperation("backup");
  const child = new FakeChild();
  const order: string[] = [];
  const spawnFn = (_command: string, _args: string[], _options: SpawnOptions): ChildProcess => {
    order.push("spawn");
    return child as unknown as ChildProcess;
  };
  const sequence = statusSequence(status({ date: "2026-12-13T22:49:00+00:00" }), status());
  const readStatus = async () => {
    order.push("read");
    return sequence();
  };
  const pending = executeBackupNow(PLAN, START, { ...clearDeps, spawnFn, readStatus, now: () => ENDED });
  await new Promise(setImmediate);
  child.emit("close", 0);
  assert.equal((await pending).reason, "ok");
  assert.deepEqual(order, ["read", "spawn", "read"]);
});

test("runBackupScript_noCloseAfterSigkill_resolvesTimedOutAfterGrace", async () => {
  const child = new FakeChild();
  const { spawnFn } = fakeSpawn(child);
  const errors: string[] = [];
  const actual = await runBackupScript(PLAN, { ...clearDeps, spawnFn, logError: (line) => errors.push(line), timeoutMs: 10, killGraceMs: 10 });
  assert.deepEqual(actual, { code: null, timedOut: true, spawnFailed: false });
  assert.deepEqual(child.signals, ["SIGTERM", "SIGKILL"]);
  assert.match(errors.join("\n"), /ne s'est pas fermé après SIGKILL/);
});

// --- restoreBackup.reserveRestore ----------------------------------------------

test("reserveRestore_free_takesRestoreLock", async () => {
  assert.equal(await reserveRestore(PLAN.statusPath, async () => null), null);
  assert.equal(currentOperation(), "restore");
});

test("reserveRestore_backupHeld_returnsBackup", async () => {
  tryBeginOperation("backup");
  assert.equal(await reserveRestore(PLAN.statusPath, async () => null), "backup");
  assert.equal(currentOperation(), "backup");
});

test("reserveRestore_cronMarker_returnsCronRunningAndReleases", async () => {
  assert.equal(await reserveRestore(PLAN.statusPath, async () => START), "cron-running");
  assert.equal(currentOperation(), null);
});

test("reserveRestore_markerReadThrows_releasesAndRethrows", async () => {
  await assert.rejects(reserveRestore(PLAN.statusPath, async () => { throw new Error("EACCES"); }), /EACCES/);
  assert.equal(currentOperation(), null);
});

test("RESTORE_DURING_CRON_REFUSAL_frAndEn", () => {
  assert.match(RESTORE_DURING_CRON_REFUSAL.fr, /sauvegarde planifiée/);
  assert.match(RESTORE_DURING_CRON_REFUSAL.en, /scheduled backup/);
});

function runWithOutput(chunks: (string | Buffer)[], endStream = false) {
  const child = new FakeChild();
  const { spawnFn } = fakeSpawn(child);
  const logged: string[] = [];
  const run = runBackupScript(PLAN, { ...clearDeps, spawnFn, log: (line) => logged.push(line) });
  for (const chunk of chunks) child.stdout.emit("data", chunk);
  if (endStream) child.stdout.emit("end");
  child.emit("close", 0);
  return { run, logged };
}

test("forwardOutput_lineSplitAcrossChunks_loggedAsOneLine", async () => {
  const { run, logged } = runWithOutput(["[backup] envoi en ", "cours\nsuite\n"]);
  await run;
  assert.deepEqual(logged, ["[backup-now] [backup] envoi en cours", "[backup-now] suite"]);
});

test("forwardOutput_multibyteSplitAcrossChunks_noReplacementChar", async () => {
  const bytes = Buffer.from("é\n", "utf8");
  const { run, logged } = runWithOutput([bytes.subarray(0, 1), bytes.subarray(1)]);
  await run;
  assert.deepEqual(logged, ["[backup-now] é"]);
});

test("forwardOutput_overLongLine_truncated", async () => {
  const { run, logged } = runWithOutput(["x".repeat(MAX_FORWARDED_LINE_CHARS + 500) + "\n"]);
  await run;
  assert.equal(logged[0].length, "[backup-now] ".length + MAX_FORWARDED_LINE_CHARS);
});

test("forwardOutput_moreThanMaxLines_truncatedWithOneNotice", async () => {
  const lines = Array.from({ length: MAX_FORWARDED_LINES + 50 }, (_, i) => `l${i}`).join("\n") + "\n";
  const { run, logged } = runWithOutput([lines]);
  await run;
  assert.equal(logged.length, MAX_FORWARDED_LINES + 1);
  assert.match(logged[MAX_FORWARDED_LINES], /sortie tronquée/);
});

test("forwardOutput_trailingPartialLine_flushedOnEnd", async () => {
  const { run, logged } = runWithOutput(["dernière ligne"], true);
  await run;
  assert.deepEqual(logged, ["[backup-now] dernière ligne"]);
});

test("runBackupScript_forcedFinishAfterSigkill_releasesStreams", async () => {
  const child = new FakeChild();
  let destroyed = 0;
  let unrefd = false;
  Object.assign(child.stdout, { destroy: () => { destroyed++; } });
  Object.assign(child.stderr, { destroy: () => { destroyed++; } });
  Object.assign(child, { unref: () => { unrefd = true; } });
  const { spawnFn } = fakeSpawn(child);
  const run = await runBackupScript(PLAN, { ...clearDeps, spawnFn, timeoutMs: 5, killGraceMs: 5 });
  assert.deepEqual(run, { code: null, timedOut: true, spawnFailed: false });
  assert.equal(destroyed, 2);
  assert.equal(unrefd, true);
});

test("runBackupScript_errorAfterStart_waitsForClose", async () => {
  const child = new FakeChild();
  child.pid = 4242;
  const { spawnFn } = fakeSpawn(child);
  const run = runBackupScript(PLAN, { ...clearDeps, spawnFn });
  child.emit("error", new Error("kill EPERM"));
  let settled = false;
  void run.then(() => { settled = true; });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(settled, false);
  child.emit("close", 0);
  assert.deepEqual(await run, { code: 0, timedOut: false, spawnFailed: false });
});

test("executeBackupNow_spawnFailure_refundsCooldown", async () => {
  resetBackupNowCooldown();
  const child = new FakeChild();
  const { spawnFn } = fakeSpawn(child);
  const start = await beginBackupNow(PLAN, { ...clearDeps, now: () => ENDED });
  assert.equal(start.started, true);
  const pending = executeBackupNow(PLAN, START, { ...clearDeps, spawnFn, readStatus: async () => null, now: () => ENDED });
  await new Promise((resolve) => setImmediate(resolve));
  child.emit("error", Object.assign(new Error("spawn EACCES"), { code: "EACCES" }));
  assert.equal((await pending).reason, "spawn");
  const again = await beginBackupNow(PLAN, { ...clearDeps, now: () => ENDED + 1000 });
  assert.equal(again.started, true);
  endOperation("backup");
});

// --- cycle sécurité 1 ------------------------------------------------------------

test("backupNowPlanFromEnv_configDefinesAbsoluteStatusFile_usesConfigValue", () => {
  const cwd = path.resolve("/srv/bot");
  const warnings: string[] = [];
  const plan = backupNowPlanFromEnv({}, cwd, () => "STATUS_FILE=/srv/bg/status.json\n", (line) => warnings.push(line));
  assert.equal(plan.statusPath, path.resolve("/srv/bg/status.json"));
  assert.deepEqual(warnings, []);
});

test("backupNowPlanFromEnv_configAndEnvDiffer_configWinsAndWarns", () => {
  const warnings: string[] = [];
  const plan = backupNowPlanFromEnv({ BACKUP_STATUS_PATH: "/tmp/s.json" }, path.resolve("/srv/bot"), () => "STATUS_FILE=/srv/bg/status.json", (line) => warnings.push(line));
  assert.equal(plan.statusPath, path.resolve("/srv/bg/status.json"));
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /diffère de BACKUP_STATUS_PATH/);
});

test("backupNowPlanFromEnv_configStatusUnresolvable_keepsEnvAndWarns", () => {
  const warnings: string[] = [];
  const plan = backupNowPlanFromEnv({ BACKUP_STATUS_PATH: "/tmp/s.json" }, path.resolve("/srv/bot"), () => "STATUS_FILE=$AUTRE/s.json", (line) => warnings.push(line));
  assert.equal(plan.statusPath, "/tmp/s.json");
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /illisible/);
});

test("backupNowPlanFromEnv_configWithScriptDirPrefix_resolvesAgainstScriptsDir", () => {
  const cwd = path.resolve("/srv/bot");
  const plan = backupNowPlanFromEnv({}, cwd, () => "STATUS_FILE=$SCRIPT_DIR/statut.json", () => {});
  assert.equal(plan.statusPath, path.join(cwd, "scripts", "statut.json"));
});

test("runBackupScript_spawn_passesLockWaitZero", async () => {
  const child = new FakeChild();
  const { spawnFn, calls } = fakeSpawn(child);
  const run = runBackupScript(PLAN, { ...clearDeps, spawnFn });
  child.emit("close", 0);
  await run;
  assert.equal(calls[0].options.env?.BACKUP_LOCK_WAIT_S, "0");
});

test("executeBackupNow_scriptExitsBusyCode_busyOutcomeAndCooldownRefunded", async () => {
  const child = new FakeChild();
  const { spawnFn } = fakeSpawn(child);
  const start = await beginBackupNow(PLAN, { ...clearDeps, now: () => START });
  assert.equal(start.started, true);
  // Le statut relu est celui du cron qui tient le verrou : il ne passe pas pour le nôtre.
  const pending = executeBackupNow(PLAN, START, { ...clearDeps, spawnFn, readStatus: statusSequence(null, status()), now: () => START + 1000 });
  await new Promise((resolve) => setImmediate(resolve));
  child.emit("close", BUSY_EXIT_CODE);
  const outcome = await pending;
  assert.equal(outcome.reason, "busy");
  assert.equal(outcome.ok, false);
  assert.equal(outcome.sizeBytes, 0);
  const again = await beginBackupNow(PLAN, { ...clearDeps, now: () => START + 2000 });
  assert.equal(again.started, true);
  endOperation("backup");
});

test("runBackupScript_logErrorThrowsOnTimeout_stillSignalsAndResolves", async () => {
  const child = new FakeChild();
  const { spawnFn } = fakeSpawn(child);
  const throwingLog = (): void => { throw new Error("journal indisponible"); };
  const actual = await runBackupScript(PLAN, { ...clearDeps, spawnFn, logError: throwingLog, timeoutMs: 10, killGraceMs: 10 });
  assert.deepEqual(actual, { code: null, timedOut: true, spawnFailed: false });
  assert.deepEqual(child.signals, ["SIGTERM", "SIGKILL"]);
});

/** Lance puis abandonne un script qui ne se ferme jamais (PID 4242) : il reste « bloqué ». */
async function strandScript(): Promise<void> {
  const child = new FakeChild();
  child.pid = 4242;
  const { spawnFn } = fakeSpawn(child);
  await runBackupScript(PLAN, { ...clearDeps, spawnFn, timeoutMs: 10, killGraceMs: 10 });
}

test("beginBackupNow_strandedPidAlive_refusesStuckLockReleased", async () => {
  await strandScript();
  const actual = await beginBackupNow(PLAN, { ...clearDeps, now: () => START, isAlive: (pid) => pid === 4242 });
  assert.deepEqual(actual, { started: false, refusal: "stuck" });
  assert.equal(currentOperation(), null);
});

test("beginBackupNow_strandedScriptDead_startsNormally", async () => {
  await strandScript();
  const actual = await beginBackupNow(PLAN, { ...clearDeps, now: () => START, isAlive: () => false });
  assert.deepEqual(actual, { started: true, startedAt: START });
  endOperation("backup");
});

// --- restoreBackup.cronStartedSinceReserve -----------------------------------------

/** Interaction différée minimale : relève les réponses. */
function restoreInteraction(locale = "fr") {
  const replies: string[] = [];
  const interaction = {
    locale,
    editReply: async ({ content }: { content: string }) => { replies.push(content); },
    reply: async ({ content }: { content: string }) => { replies.push(content); },
  };
  return { interaction: interaction as unknown as ChatInputCommandInteraction, replies };
}

test("cronStartedSinceReserve_markerLive_cronRefusalFrReturnsTrue", async () => {
  const { interaction, replies } = restoreInteraction("fr");
  const actual = await cronStartedSinceReserve(interaction, async () => START, PLAN.statusPath);
  assert.equal(actual, true);
  assert.deepEqual(replies, [RESTORE_DURING_CRON_REFUSAL.fr]);
});

test("cronStartedSinceReserve_markerLiveEnglish_cronRefusalEn", async () => {
  const { interaction, replies } = restoreInteraction("en-US");
  await cronStartedSinceReserve(interaction, async () => START, PLAN.statusPath);
  assert.deepEqual(replies, [RESTORE_DURING_CRON_REFUSAL.en]);
});

test("cronStartedSinceReserve_readerThrows_cancelledReplyReturnsTrue", async () => {
  const { interaction, replies } = restoreInteraction("fr");
  const actual = await cronStartedSinceReserve(interaction, async () => { throw new Error("EACCES /var/lib/bluegenji"); }, PLAN.statusPath);
  assert.equal(actual, true);
  assert.deepEqual(replies, ["❌ Restauration annulée : détail dans les journaux pm2."]);
});

test("cronStartedSinceReserve_noMarker_returnsFalseNoReply", async () => {
  const { interaction, replies } = restoreInteraction("fr");
  const actual = await cronStartedSinceReserve(interaction, async () => null, PLAN.statusPath);
  assert.equal(actual, false);
  assert.deepEqual(replies, []);
});

// --- backupNowOutcome.archiveReplaced ---------------------------------------------

test("backupNowOutcome_failedWithArchiveSentTrue_archiveReplacedTrue", () => {
  const actual = backupNowOutcome({ ...OK_RUN, code: 1 }, status({ ok: false, archiveSent: true }), START, ENDED);
  assert.equal(actual.archiveReplaced, true);
});

test("backupNowOutcome_failedWithArchiveSentFalse_archiveReplacedFalse", () => {
  const actual = backupNowOutcome({ ...OK_RUN, code: 1 }, status({ ok: false, archiveSent: false }), START, ENDED);
  assert.equal(actual.archiveReplaced, false);
});

test("backupNowOutcome_failedWithoutArchiveSentField_archiveReplacedNull", () => {
  const actual = backupNowOutcome({ ...OK_RUN, code: 1 }, status({ ok: false }), START, ENDED);
  assert.equal(actual.archiveReplaced, null);
});

test("backupNowOutcome_timeout_archiveReplacedNull", () => {
  const actual = backupNowOutcome({ code: null, timedOut: true, spawnFailed: false }, null, START, ENDED);
  assert.equal(actual.archiveReplaced, null);
});

test("backupNowOutcome_busy_archiveReplacedFalse", () => {
  const actual = backupNowOutcome({ ...OK_RUN, code: BUSY_EXIT_CODE }, null, START, ENDED);
  assert.equal(actual.archiveReplaced, false);
});

test("isBackupScriptAlive_deadPid_false", () => {
  const actual = isBackupScriptAlive(4242, () => "bash\0/srv/bot/scripts/backup-onedrive.sh\0", () => false);
  assert.equal(actual, false);
});

test("isBackupScriptAlive_cmdlineNamesScript_true", () => {
  const actual = isBackupScriptAlive(4242, () => "bash\0/srv/bot/scripts/backup-onedrive.sh\0", () => true);
  assert.equal(actual, true);
});

test("isBackupScriptAlive_pidReusedByOtherProcess_false", () => {
  const actual = isBackupScriptAlive(4242, () => "/usr/sbin/sshd\0-D\0", () => true);
  assert.equal(actual, false);
});

test("isBackupScriptAlive_cmdlineUnreadable_fallsBackToAlive", () => {
  const actual = isBackupScriptAlive(4242, () => null, () => true);
  assert.equal(actual, true);
});
