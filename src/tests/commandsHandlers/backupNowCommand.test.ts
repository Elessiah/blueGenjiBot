import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { ChildProcess, SpawnOptions } from "node:child_process";
import type { ChatInputCommandInteraction, Client } from "discord.js";

import { resetBackupNowCooldown, type BackupNowPlan } from "../../backup/backupNow.js";
import { currentOperation, endOperation } from "../../backup/operationLock.js";
import type { BackupStatus } from "../../backup/backupStatus.js";
import {
  BACKUP_NOW_TEXTS,
  INTERACTION_EDIT_WINDOW_MS,
  answerBackupNow,
  formatArchiveSize,
  formatDuration,
  outcomeText,
  type BackupNowCommandDeps,
} from "../../commandsHandlers/admin/backupNow.js";
import { RESTORE_DURING_BACKUP_REFUSAL, RESTORE_DURING_RESTORE_REFUSAL } from "../../commandsHandlers/admin/restoreBackup.js";
import { OWNER_ONLY_REFUSAL } from "../../check/requireOwner.js";

/** `/backup-now` : garde du propriétaire, réponses FR/EN, rien du script sur Discord. */

const PLAN: BackupNowPlan = {
  scriptPath: "/home/elessiah/apps/blueGenjiBot/scripts/backup-onedrive.sh",
  configPath: "/home/elessiah/apps/blueGenjiBot/scripts/backup-onedrive.env",
  statusPath: "/var/lib/bluegenji/backup-status.json",
};
const START = Date.parse("2026-12-15T10:00:00.000Z");
const CLIENT = {} as Client;

class FakeChild extends EventEmitter {
  stdout = new EventEmitter();
  stderr = new EventEmitter();
  pid: number | undefined = undefined;
  kill(): boolean {
    return true;
  }
}

/** Script factice : écrit des chemins sur sa sortie d'erreur, puis sort avec `code`. */
function scriptExiting(code: number) {
  return (_command: string, _args: string[], _options: SpawnOptions): ChildProcess => {
    const child = new FakeChild();
    setImmediate(() => {
      child.stderr.emit("data", "[backup] ÉCHEC : /home/elessiah/.mysql-backup.cnf distant:BlueGenji/backups\n");
      child.emit("close", code);
    });
    return child as unknown as ChildProcess;
  };
}

function status(overrides: Partial<BackupStatus> = {}): BackupStatus {
  return {
    date: "2026-12-15T10:03:12+00:00",
    ok: true,
    remote: "distant:BlueGenji/backups/bluegenji-2026-12-15.tar.age",
    sizeBytes: 13_002_342,
    parts: "sqlite+mysql+images",
    error: "",
    historyFile: "",
    ...overrides,
  };
}

/** Interaction minimale : relève ce qui est répondu. */
function fakeInteraction(userId: string, locale = "fr", createdTimestamp = START, confirm: boolean | null = true) {
  const replies: { content: string; deferred: boolean }[] = [];
  let deferred = false;
  const interaction = {
    user: { id: userId, tag: "proprio" },
    options: { getBoolean: (name: string) => (name === "confirmer" ? confirm : null) },
    locale,
    createdTimestamp,
    client: {},
    deferReply: async () => {
      deferred = true;
    },
    reply: async ({ content }: { content: string }) => {
      replies.push({ content, deferred });
    },
    editReply: async ({ content }: { content: string }) => {
      replies.push({ content, deferred });
    },
  };
  return { interaction: interaction as unknown as ChatInputCommandInteraction, replies, isDeferred: () => deferred };
}

/** Horloge qui rend `first` au premier appel (départ), puis `later`. */
function clock(first: number, later: number): () => number {
  let calls = 0;
  return () => (calls++ === 0 ? first : later);
}

/** Statut relu avant le départ (`before`), puis après l'exécution (`after`). */
function statusSequence(before: BackupStatus | null, after: BackupStatus | null) {
  let calls = 0;
  return async (): Promise<BackupStatus | null> => (calls++ === 0 ? before : after);
}

function deps(overrides: Partial<BackupNowCommandDeps> = {}) {
  const discordLines: string[] = [];
  const privates: string[] = [];
  const value: BackupNowCommandDeps = {
    plan: PLAN,
    now: () => START,
    canRun: async () => true,
    runningSince: async () => null,
    spawnFn: scriptExiting(0),
    readStatus: statusSequence(null, status()),
    log: () => {},
    logError: () => {},
    discordLog: async (_client, line) => {
      discordLines.push(line);
    },
    sendPrivate: async (_client, content) => {
      privates.push(content);
    },
    ...overrides,
  };
  return { value, discordLines, privates };
}

let previousOwner: string | undefined;
beforeEach(() => {
  resetBackupNowCooldown();
  endOperation("backup");
  endOperation("restore");
  previousOwner = process.env.OWNER_ID;
  process.env.OWNER_ID = "1";
});

test.afterEach(() => {
  if (previousOwner === undefined) delete process.env.OWNER_ID;
  else process.env.OWNER_ID = previousOwner;
});

test("answerBackupNow_nonOwner_refusedFrWithoutDefer", async () => {
  const { interaction, replies, isDeferred } = fakeInteraction("2");
  let spawned = false;
  await answerBackupNow(CLIENT, interaction, deps({ spawnFn: () => { spawned = true; return new FakeChild() as unknown as ChildProcess; } }).value);
  assert.equal(spawned, false);
  assert.equal(isDeferred(), false);
  assert.deepEqual(replies.map((r) => r.content), [OWNER_ONLY_REFUSAL.fr]);
});

test("answerBackupNow_ownerIdUnset_refused", async () => {
  delete process.env.OWNER_ID;
  const { interaction, replies } = fakeInteraction("1");
  await answerBackupNow(CLIENT, interaction, deps().value);
  assert.deepEqual(replies.map((r) => r.content), [OWNER_ONLY_REFUSAL.fr]);
});

test("answerBackupNow_enLocale_refusalInEnglish", async () => {
  const { interaction, replies } = fakeInteraction("2", "en-US");
  await answerBackupNow(CLIENT, interaction, deps().value);
  assert.deepEqual(replies.map((r) => r.content), [OWNER_ONLY_REFUSAL.en]);
});

test("answerBackupNow_owner_defersStartedThenSuccessText", async () => {
  const { interaction, replies, isDeferred } = fakeInteraction("1");
  await answerBackupNow(CLIENT, interaction, deps({ now: clock(START, START + 192_000) }).value);
  assert.equal(isDeferred(), true);
  assert.equal(replies[0].content, BACKUP_NOW_TEXTS.fr.started);
  assert.equal(
    replies[1].content,
    "✅ Sauvegarde terminée en 3 min 12 s : sqlite+mysql+images, 12,4 Mo. L'archive du jour est à jour ; durée de conservation inchangée.",
  );
});

test("answerBackupNow_failureWithPathsInStderr_replyHasNoPathOrStderr", async () => {
  const { interaction, replies } = fakeInteraction("1");
  const d = deps({ spawnFn: scriptExiting(1), readStatus: statusSequence(null, status({ ok: false, error: "fichier d'identifiants MySQL introuvable (.mysql-backup.cnf)" })) });
  await answerBackupNow(CLIENT, interaction, d.value);
  const all = [...replies.map((r) => r.content), ...d.discordLines].join("\n");
  assert.equal(replies[1].content, BACKUP_NOW_TEXTS.fr.failures.failed + BACKUP_NOW_TEXTS.fr.archiveNote.maybe);
  assert.doesNotMatch(all, /\/home|mysql-backup|distant:|BlueGenji\/backups|ÉCHEC|backup-onedrive/);
});

test("answerBackupNow_staleStatus_reportsNoStatusFailure", async () => {
  const { interaction, replies } = fakeInteraction("1");
  await answerBackupNow(CLIENT, interaction, deps({ readStatus: async () => status({ date: "2026-12-13T22:49:00+00:00" }) }).value);
  assert.equal(replies[1].content, BACKUP_NOW_TEXTS.fr.failures["no-status"] + BACKUP_NOW_TEXTS.fr.archiveNote.maybe);
});

test("answerBackupNow_afterEditWindow_sendsPrivateMessage", async () => {
  const { interaction, replies } = fakeInteraction("1", "en-GB");
  const d = deps({ now: clock(START, START + INTERACTION_EDIT_WINDOW_MS) });
  await answerBackupNow(CLIENT, interaction, d.value);
  assert.deepEqual(replies.map((r) => r.content), [BACKUP_NOW_TEXTS.en.started]);
  assert.equal(d.privates.length, 1);
  assert.match(d.privates[0], /^`\/backup-now` : ✅ Backup finished in /);
});

test("answerBackupNow_discordLog_anonymous", async () => {
  const { interaction } = fakeInteraction("123456789012345678");
  process.env.OWNER_ID = "123456789012345678";
  const d = deps();
  await answerBackupNow(CLIENT, interaction, d.value);
  assert.equal(d.discordLines.length, 2);
  assert.doesNotMatch(d.discordLines.join("\n"), /123456789012345678|proprio/);
});

test("answerBackupNow_secondLaunchWithinCooldown_refusedWithCooldownText", async () => {
  await answerBackupNow(CLIENT, fakeInteraction("1").interaction, deps().value);
  const second = fakeInteraction("1");
  await answerBackupNow(CLIENT, second.interaction, deps({ now: () => START + 60_000 }).value);
  assert.equal(second.isDeferred(), true);
  assert.equal(second.replies[0].content, "❌ Une sauvegarde a été lancée il y a moins de 10 min (même échouée). Réessaie dans 9 min.");
});

test("BACKUP_NOW_TEXTS_frAndEn_sameKeys", () => {
  const keys = (lang: "fr" | "en") => ({
    top: Object.keys(BACKUP_NOW_TEXTS[lang]).sort(),
    refusals: Object.keys(BACKUP_NOW_TEXTS[lang].refusals).sort(),
    failures: Object.keys(BACKUP_NOW_TEXTS[lang].failures).sort(),
    archiveNote: Object.keys(BACKUP_NOW_TEXTS[lang].archiveNote).sort(),
  });
  assert.deepEqual(keys("fr"), keys("en"));
  assert.deepEqual(Object.keys(OWNER_ONLY_REFUSAL).sort(), ["en", "fr"]);
  assert.deepEqual(Object.keys(RESTORE_DURING_BACKUP_REFUSAL).sort(), ["en", "fr"]);
  assert.deepEqual(Object.keys(RESTORE_DURING_RESTORE_REFUSAL).sort(), ["en", "fr"]);
});

test("formatArchiveSize_belowAndAbove1MiB", () => {
  assert.equal(formatArchiveSize(1024 * 1024 - 1, "fr"), "1024 Ko");
  assert.equal(formatArchiveSize(1024 * 1024, "fr"), "1,0 Mo");
  assert.equal(formatArchiveSize(13_002_342, "en"), "12.4 MB");
});

test("formatDuration_secondsAndMinutes", () => {
  assert.equal(formatDuration(45_000), "45 s");
  assert.equal(formatDuration(192_000), "3 min 12 s");
});

test("restoreBackup_duringBackupNow_lockTakenBeforeRestoreAndReleasedInFinally", () => {
  const source = fs.readFileSync(
    path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "src", "commandsHandlers", "admin", "restoreBackup.ts"),
    "utf8",
  );
  const lock = source.indexOf('tryBeginOperation("restore")');
  assert.ok(lock > 0);
  assert.ok(lock < source.indexOf("fetchArchive(sources"));
  assert.match(source, /finally \{\r?\n\s+endOperation\("restore"\);/);
  // Dernier contrôle du marqueur du cron, juste avant d'écraser la base.
  const recheck = source.indexOf("await cronStartedSinceReserve(interaction)");
  assert.ok(recheck > source.indexOf("decryptDatabase(archivePath"));
  assert.ok(recheck < source.indexOf("await restoreDatabase(dbPath)"));
});

test("answerBackupNow_editFailsInsideWindow_fallsBackToPrivateMessage", async () => {
  const { interaction } = fakeInteraction("1");
  (interaction as unknown as { editReply: () => Promise<void> }).editReply = async () => {
    throw new Error("Unknown interaction");
  };
  (interaction as unknown as { client: unknown }).client = { channels: { cache: { get: () => undefined } }, users: { fetch: async () => { throw new Error("no"); } } };
  const d = deps({ now: clock(START, START + 60_000) });
  await answerBackupNow(CLIENT, interaction, d.value);
  assert.equal(d.privates.length, 1);
  assert.match(d.privates[0], /^`\/backup-now` : ✅ Sauvegarde terminée en /);
});

test("answerBackupNow_outcomeDiscordLogThrows_resultStillDelivered", async () => {
  const { interaction, replies } = fakeInteraction("1");
  let calls = 0;
  const d = deps({
    discordLog: async () => {
      if (calls++ > 0) throw new Error("salon supprimé");
    },
  });
  await answerBackupNow(CLIENT, interaction, d.value);
  assert.match(replies[1].content, /^✅ Sauvegarde terminée en /);
});

test("BACKUP_NOW_TEXTS_startedAndSuccess_noPartsListNoFixedRetention", () => {
  const outcome = { ok: true, reason: "ok" as const, sizeBytes: 1024, parts: "sqlite", durationMs: 1000, archiveReplaced: true };
  assert.doesNotMatch(BACKUP_NOW_TEXTS.fr.started, /site|images/);
  assert.doesNotMatch(BACKUP_NOW_TEXTS.en.started, /site|images/);
  assert.doesNotMatch(BACKUP_NOW_TEXTS.fr.success(outcome), /30/);
  assert.doesNotMatch(BACKUP_NOW_TEXTS.en.success(outcome), /30/);
});

test("answerBackupNow_refusal_deferredBeforeChecksAndAnsweredByEdit", async () => {
  const order: string[] = [];
  const { interaction } = fakeInteraction("1");
  const raw = interaction as unknown as { deferReply: () => Promise<void>; editReply: () => Promise<void>; reply: () => Promise<void> };
  raw.deferReply = async () => { order.push("defer"); };
  raw.editReply = async () => { order.push("edit"); };
  raw.reply = async () => { order.push("reply"); };
  const d = deps({ canRun: async () => { order.push("check"); return false; } });
  await answerBackupNow(CLIENT, interaction, d.value);
  assert.deepEqual(order, ["defer", "check", "edit"]);
});

test("answerBackupNow_throwBeforeExecute_releasesLock", async () => {
  const { interaction } = fakeInteraction("1");
  (interaction as unknown as { user: unknown }).user = { id: "1", get tag(): string { throw new Error("tag"); } };
  await assert.rejects(answerBackupNow(CLIENT, interaction, deps().value), /tag/);
  assert.equal(currentOperation(), null);
});

test("answerBackupNow_confirmFalse_refusedFrNothingLaunched", async () => {
  const { interaction, replies, isDeferred } = fakeInteraction("1", "fr", START, false);
  let spawned = false;
  await answerBackupNow(CLIENT, interaction, deps({ spawnFn: () => { spawned = true; return new FakeChild() as unknown as ChildProcess; } }).value);
  assert.equal(spawned, false);
  assert.equal(isDeferred(), false);
  assert.deepEqual(replies.map((r) => r.content), [BACKUP_NOW_TEXTS.fr.confirmRequired]);
});

test("answerBackupNow_confirmMissing_refusedEnNoLock", async () => {
  const { interaction, replies } = fakeInteraction("1", "en-US", START, null);
  await answerBackupNow(CLIENT, interaction, deps().value);
  assert.deepEqual(replies.map((r) => r.content), [BACKUP_NOW_TEXTS.en.confirmRequired]);
  assert.equal(currentOperation(), null);
});

test("answerBackupNow_busyOutcome_replyFrBusyText", async () => {
  const { interaction, replies } = fakeInteraction("1");
  await answerBackupNow(CLIENT, interaction, deps({ spawnFn: scriptExiting(75) }).value);
  assert.equal(replies[1].content, BACKUP_NOW_TEXTS.fr.failures.busy);
});

test("BACKUP_NOW_TEXTS_confirmAndBusy_frAndEnDistinct", () => {
  assert.notEqual(BACKUP_NOW_TEXTS.fr.confirmRequired, BACKUP_NOW_TEXTS.en.confirmRequired);
  assert.match(BACKUP_NOW_TEXTS.en.confirmRequired, /confirmer: true/);
  assert.match(BACKUP_NOW_TEXTS.en.failures.busy, /scheduled backup/);
});

const FAILED_OUTCOME = { ok: false, reason: "failed" as const, sizeBytes: 0, parts: "", durationMs: 1000 };

test("outcomeText_failedArchiveReplaced_appendsReplacedNoteFr", () => {
  const actual = outcomeText({ ...FAILED_OUTCOME, archiveReplaced: true }, "fr");
  assert.equal(actual, "❌ Sauvegarde échouée (détail dans les journaux pm2). L'archive des bases a toutefois été envoyée : c'est désormais l'archive du jour (elle a remplacé celle d'aujourd'hui, s'il y en avait une).");
});

test("outcomeText_failedArchiveReplaced_appendsReplacedNoteEn", () => {
  const actual = outcomeText({ ...FAILED_OUTCOME, archiveReplaced: true }, "en");
  assert.equal(actual, "❌ Backup failed (details in the pm2 logs). The databases archive was sent all the same: it is now today's archive (it replaced today's archive, if there was one).");
});

test("outcomeText_timeoutArchiveUnknown_appendsMaybeNote", () => {
  const actual = outcomeText({ ...FAILED_OUTCOME, reason: "timeout", archiveReplaced: null }, "fr");
  assert.equal(actual, BACKUP_NOW_TEXTS.fr.failures.timeout + " L'archive d'aujourd'hui, s'il y en avait une, a pu être remplacée ou effacée : vérifie avec `/backup-check`.");
});

test("outcomeText_failedArchiveUnknown_mentionsMaybeDeletedAndBackupCheckEn", () => {
  const actual = outcomeText({ ...FAILED_OUTCOME, archiveReplaced: null }, "en");
  assert.equal(actual, "❌ Backup failed (details in the pm2 logs). Today's archive, if there was one, may have been replaced or deleted: check with `/backup-check`.");
});

test("outcomeText_spawnArchiveNotReplaced_noNote", () => {
  const actual = outcomeText({ ...FAILED_OUTCOME, reason: "spawn", archiveReplaced: false }, "en");
  assert.equal(actual, BACKUP_NOW_TEXTS.en.failures.spawn);
});

test("BACKUP_NOW_TEXTS_stuckRefusal_frAndEnPointToHostNotWaiting", () => {
  assert.match(BACKUP_NOW_TEXTS.fr.refusals.stuck(0), /aucun résultat n'en viendra/);
  assert.match(BACKUP_NOW_TEXTS.en.refusals.stuck(0), /no result will come from it/);
});
