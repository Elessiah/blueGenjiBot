/**
 * Sauvegarde à la demande (`/backup-now`) : le bot lance **le même script que
 * le cron système** (`scripts/backup-onedrive.sh`), sans shell, avec des
 * arguments fixes et un environnement minimal, puis relit le statut que
 * **cette** exécution a écrit.
 *
 * - Chemin du script : `scripts/backup-onedrive.sh` relatif au dossier du bot
 *   (celui de `pm2`), comme `$SCRIPT_DIR` dans `backupCheck.ts`. Sa
 *   configuration est celle que relit `/backup-check`
 *   (`BACKUP_ONEDRIVE_ENV`, `BACKUP_CONFIG`, sinon `scripts/backup-onedrive.env`),
 *   transmise au script par `BACKUP_CONFIG`.
 * - Statut : `BACKUP_STATUS_PATH` (défaut du script), transmis au script par
 *   `STATUS_FILE` (sa configuration peut le redéfinir), relu seulement s'il est
 *   **postérieur au lancement** et différent du statut relu avant le départ : le
 *   statut d'une exécution précédente ne passe jamais pour celui-ci.
 * - Exclusion : verrou en mémoire partagé avec `/restore-backup`
 *   (`operationLock.ts`), marqueur du script pour une sauvegarde du cron.
 * - Quota : un lancement toutes les {@link BACKUP_NOW_COOLDOWN_MS}, en mémoire.
 * - Délai : au-delà de {@link BACKUP_NOW_TIMEOUT_MS}, le groupe de processus du
 *   script reçoit `SIGTERM` (son `trap EXIT` retire sa ligne du marqueur), puis
 *   `SIGKILL` après {@link KILL_GRACE_MS} — une ligne laissée par un `SIGKILL`
 *   porte un PID mort, que le bot et le script ignorent. Si le processus ne se
 *   ferme toujours pas (E/S bloquée), l'exécution est rendue en échec après un
 *   second {@link KILL_GRACE_MS} : le verrou ne reste jamais tenu.
 *
 * La sortie du script ne va qu'aux journaux pm2 (préfixe `[backup-now]`) :
 * chemins, noms de remote et messages d'erreur ne partent jamais sur Discord.
 */

import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";

import { commandEnv } from "./archiveSource.js";
import type { SpawnFn } from "./backupCheck.js";
import { readBackupStatus, readRunningSince, type BackupStatus } from "./backupStatus.js";
import { endOperation, tryBeginOperation } from "./operationLock.js";

/** Délai maximal d'une sauvegarde lancée à la demande. */
export const BACKUP_NOW_TIMEOUT_MS = 20 * 60 * 1000;
/** Délai entre `SIGTERM` et `SIGKILL` quand le délai est dépassé. */
export const KILL_GRACE_MS = 10 * 1000;
/** Délai minimal entre deux lancements. */
export const BACKUP_NOW_COOLDOWN_MS = 10 * 60 * 1000;
/** Statut par défaut, le même que celui du script (`STATUS_FILE`). */
export const DEFAULT_STATUS_PATH = "/var/lib/bluegenji/backup-status.json";

/** Chemins d'une sauvegarde à la demande. */
export interface BackupNowPlan {
  /** Script lancé (celui du cron). */
  scriptPath: string;
  /** Configuration du script, passée par `BACKUP_CONFIG`. */
  configPath: string;
  /** Statut que le script écrit, relu après l'exécution. */
  statusPath: string;
}

/**
 * Chemins tirés de l'environnement du bot.
 * @param env Environnement (défaut : `process.env`).
 * @param cwd Dossier du bot (défaut : dossier courant, celui de pm2).
 * @returns Le plan de la sauvegarde.
 */
export function backupNowPlanFromEnv(env: NodeJS.ProcessEnv = process.env, cwd: string = process.cwd()): BackupNowPlan {
  return {
    scriptPath: path.resolve(cwd, "scripts", "backup-onedrive.sh"),
    configPath: path.resolve(cwd, env.BACKUP_ONEDRIVE_ENV?.trim() || env.BACKUP_CONFIG?.trim() || "scripts/backup-onedrive.env"),
    statusPath: env.BACKUP_STATUS_PATH?.trim() || DEFAULT_STATUS_PATH,
  };
}

/**
 * Teste que le script existe, est un fichier ordinaire et est exécutable.
 * @param scriptPath Chemin du script.
 * @returns `true` s'il peut être lancé.
 */
export async function isRunnableScript(scriptPath: string): Promise<boolean> {
  try {
    const stat = await fs.promises.stat(scriptPath);
    if (!stat.isFile()) { return false; }
    await fs.promises.access(scriptPath, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** Raison d'un refus de lancement. */
export type BackupNowRefusal = "running" | "restoring" | "cooldown" | "script-missing" | "cron-running";

/** Dépendances du lancement, injectables pour les tests. */
export interface BackupNowDeps {
  /** Horloge, en millisecondes. */
  now?: () => number;
  /** Test du script. */
  canRun?: (scriptPath: string) => Promise<boolean>;
  /** Départ d'une sauvegarde du cron en cours (marqueur du script). */
  runningSince?: (statusPath: string) => Promise<number | null>;
  /** Lancement d'un processus. */
  spawnFn?: SpawnFn;
  /** Lecture du statut. */
  readStatus?: (statusPath: string) => Promise<BackupStatus | null>;
  /** Délai maximal de l'exécution. */
  timeoutMs?: number;
  /** Délai entre `SIGTERM` et `SIGKILL`. */
  killGraceMs?: number;
  /** Journal (pm2). */
  log?: (line: string) => void;
  /** Journal d'erreur (pm2). */
  logError?: (line: string) => void;
}

/** Dernier lancement accepté (ms), pour le quota. */
let lastLaunchAt: number | null = null;

/** Remet le quota à zéro (tests seulement). */
export function resetBackupNowCooldown(): void {
  lastLaunchAt = null;
}

/** Refus, ou départ accepté (le verrou `backup` est alors tenu). */
export type BackupNowStart =
  | { started: false; refusal: BackupNowRefusal; retryInMs?: number }
  | { started: true; startedAt: number };

/**
 * Prend le verrou puis vérifie le reste. Le test du verrou et du quota, puis la
 * prise du verrou, se font **sans attente** : deux commandes simultanées ne
 * partent jamais toutes deux. Un refus ultérieur (script absent, cron en cours)
 * rend le verrou et ne compte pas dans le quota.
 * @param plan Chemins de la sauvegarde.
 * @param deps Dépendances injectables.
 * @returns Le refus, ou l'instant du départ.
 */
export async function beginBackupNow(plan: BackupNowPlan, deps: BackupNowDeps = {}): Promise<BackupNowStart> {
  const now = deps.now ?? Date.now;
  const held = tryBeginOperation("backup");
  if (held !== null) {
    return { started: false, refusal: held === "restore" ? "restoring" : "running" };
  }
  const at = now();
  if (lastLaunchAt !== null && at - lastLaunchAt < BACKUP_NOW_COOLDOWN_MS) {
    endOperation("backup");
    return { started: false, refusal: "cooldown", retryInMs: BACKUP_NOW_COOLDOWN_MS - (at - lastLaunchAt) };
  }
  // Le quota est réservé avant toute attente : un second appel pendant les
  // vérifications serait de toute façon refusé par le verrou.
  const previousLaunch = lastLaunchAt;
  lastLaunchAt = at;
  try {
    if (!(await (deps.canRun ?? isRunnableScript)(plan.scriptPath))) {
      (deps.logError ?? console.error)(`[backup-now] script introuvable ou non exécutable : ${plan.scriptPath}`);
      lastLaunchAt = previousLaunch;
      endOperation("backup");
      return { started: false, refusal: "script-missing" };
    }
    if ((await (deps.runningSince ?? readRunningSince)(plan.statusPath)) !== null) {
      lastLaunchAt = previousLaunch;
      endOperation("backup");
      return { started: false, refusal: "cron-running" };
    }
  } catch (error) {
    lastLaunchAt = previousLaunch;
    endOperation("backup");
    throw error;
  }
  return { started: true, startedAt: at };
}

/** Fin d'une exécution du script. */
export interface ScriptRun {
  /** Code de sortie, `null` si tué par un signal. */
  code: number | null;
  /** `true` si le délai a été dépassé (processus arrêté). */
  timedOut: boolean;
  /** `true` si le script n'a pas pu être lancé. */
  spawnFailed: boolean;
}

/**
 * Envoie un signal au groupe du script (`detached` : le script et ses
 * enfants — `rclone`, `age` — forment un groupe), sinon au seul script. Ne
 * lève jamais : un processus déjà terminé n'a rien à arrêter.
 * @param child Processus du script.
 * @param signal Signal à envoyer.
 */
export function signalScript(child: ChildProcess, signal: NodeJS.Signals): void {
  try {
    if (child.pid !== undefined && process.platform !== "win32") {
      process.kill(-child.pid, signal);
      return;
    }
  } catch {
    // Groupe introuvable : on retombe sur le processus seul.
  }
  try {
    child.kill(signal);
  } catch {
    // Déjà terminé.
  }
}

/**
 * Libère les poignées du script quand son exécution est rendue : tubes
 * fermés, processus détaché du compte des poignées du bot. Un script resté
 * vivant après `SIGKILL` (E/S bloquée) ne garde alors ni descripteur ni
 * écouteur ouverts. Ne lève jamais.
 * @param child Processus du script (absent si le lancement a échoué).
 */
function releaseHandles(child: ChildProcess | undefined): void {
  if (!child) { return; }
  for (const stream of [child.stdout, child.stderr]) {
    try { stream?.destroy?.(); } catch { /* déjà fermé */ }
  }
  try { child.unref?.(); } catch { /* déjà terminé */ }
}

/** Longueur maximale d'une ligne recopiée dans pm2 (le reste est coupé). */
export const MAX_FORWARDED_LINE_CHARS = 2000;
/** Lignes recopiées au plus, par sortie et par exécution (le reste est écarté). */
export const MAX_FORWARDED_LINES = 2000;

/**
 * Recopie une sortie du script dans pm2, ligne à ligne, préfixée. Mémoire et
 * journal bornés : une ligne coupée entre deux morceaux est recomposée (jamais
 * plus de {@link MAX_FORWARDED_LINE_CHARS} caractères gardés), un caractère
 * multi-octets coupé aussi (`StringDecoder`), et au-delà de
 * {@link MAX_FORWARDED_LINES} lignes la sortie est lue mais écartée — un script
 * bavard (progression d'`rclone`) n'inonde ni pm2 ni la boucle d'événements.
 * @param stream Sortie du script.
 * @param write Journal visé.
 */
function forwardOutput(stream: NodeJS.ReadableStream | null | undefined, write: (line: string) => void): void {
  if (!stream) { return; }
  const decoder = new StringDecoder("utf8");
  let pending = "";
  let forwarded = 0;
  let overflowNoted = false;
  const emit = (line: string): void => {
    if (line.trim() === "") { return; }
    if (forwarded >= MAX_FORWARDED_LINES) {
      if (!overflowNoted) {
        overflowNoted = true;
        write(`[backup-now] sortie tronquée après ${MAX_FORWARDED_LINES} lignes.`);
      }
      return;
    }
    forwarded += 1;
    write(`[backup-now] ${line.trimEnd()}`);
  };
  stream.on("data", (chunk: Buffer | string) => {
    pending += typeof chunk === "string" ? chunk : decoder.write(chunk);
    const lines = pending.split("\n");
    pending = (lines.pop() ?? "").slice(0, MAX_FORWARDED_LINE_CHARS);
    for (const line of lines) { emit(line.slice(0, MAX_FORWARDED_LINE_CHARS)); }
  });
  stream.on("end", () => {
    emit(pending + decoder.end());
    pending = "";
  });
}

/**
 * Lance le script **sans shell**, arguments fixes (aucun), environnement
 * minimal (`commandEnv` : `PATH` figé comme la ligne `PATH` du cron, ni jeton
 * Discord ni secret du `.env`) plus `BACKUP_CONFIG`. Dossier courant : celui
 * du bot, où le défaut `BDD_PATH=./data/database.sqlite` du script désigne la
 * même base que le bot.
 * @param plan Chemins de la sauvegarde.
 * @param deps Dépendances injectables.
 * @returns La fin de l'exécution ; ne lève jamais.
 */
export function runBackupScript(plan: BackupNowPlan, deps: BackupNowDeps = {}): Promise<ScriptRun> {
  const log = deps.log ?? console.log;
  const logError = deps.logError ?? console.error;
  const timeoutMs = deps.timeoutMs ?? BACKUP_NOW_TIMEOUT_MS;
  const graceMs = deps.killGraceMs ?? KILL_GRACE_MS;
  return new Promise((resolve) => {
    let settled = false;
    let timedOut = false;
    let killTimer: NodeJS.Timeout | null = null;
    let timer: NodeJS.Timeout | null = null;
    const finish = (run: ScriptRun): void => {
      if (settled) { return; }
      settled = true;
      if (timer) { clearTimeout(timer); }
      if (killTimer) { clearTimeout(killTimer); }
      releaseHandles(child);
      resolve(run);
    };
    let child: ChildProcess | undefined;
    try {
      child = (deps.spawnFn ?? spawn)(plan.scriptPath, [], {
        cwd: process.cwd(),
        env: { ...commandEnv(), BACKUP_CONFIG: plan.configPath, STATUS_FILE: plan.statusPath },
        stdio: ["ignore", "pipe", "pipe"],
        detached: process.platform !== "win32",
        shell: false,
      });
    } catch (error) {
      logError(`[backup-now] lancement impossible : ${(error as Error).message}`);
      finish({ code: null, timedOut: false, spawnFailed: true });
      return;
    }
    const running: ChildProcess = child;
    forwardOutput(running.stdout, log);
    forwardOutput(running.stderr, logError);
    running.on("error", (error) => {
      if (running.pid !== undefined && !timedOut) {
        // Erreur après le départ (envoi de signal, canal) : le script tourne
        // encore, le verrou reste tenu jusqu'à sa fermeture ou au délai.
        logError(`[backup-now] erreur du processus : ${error.message}`);
        return;
      }
      logError(`[backup-now] lancement impossible : ${error.message}`);
      finish({ code: null, timedOut, spawnFailed: !timedOut });
    });
    running.on("close", (code) => {
      finish({ code: typeof code === "number" ? code : null, timedOut, spawnFailed: false });
    });
    timer = setTimeout(() => {
      timedOut = true;
      logError(`[backup-now] délai de ${Math.round(timeoutMs / 60000)} min dépassé : arrêt du script.`);
      signalScript(running, "SIGTERM");
      killTimer = setTimeout(() => {
        signalScript(running, "SIGKILL");
        // Un processus qui ne se ferme pas (E/S bloquée, sortie gardée par un
        // petit-enfant hors du groupe) ne garde pas le verrou indéfiniment.
        killTimer = setTimeout(() => {
          logError("[backup-now] le script ne s'est pas fermé après SIGKILL : exécution rendue en échec.");
          finish({ code: null, timedOut: true, spawnFailed: false });
        }, graceMs);
        killTimer.unref?.();
      }, graceMs);
      killTimer.unref?.();
    }, timeoutMs);
    timer.unref?.();
  });
}

/** Issue d'une sauvegarde à la demande. */
export interface BackupNowOutcome {
  /** `true` si l'archive est partie et que le statut de cette exécution le dit. */
  ok: boolean;
  /** Cause d'un échec (`ok` seulement en cas de succès). */
  reason: "ok" | "timeout" | "spawn" | "no-status" | "failed";
  /** Taille de l'archive (statut de cette exécution), 0 sinon. */
  sizeBytes: number;
  /** Parties sauvegardées (`sqlite+mysql+images`), vide sinon. */
  parts: string;
  /** Durée de l'exécution. */
  durationMs: number;
}

/**
 * Dit si un statut a été écrit par l'exécution partie à `startedAt` : sa date
 * (à la seconde, écrite en fin d'exécution) n'est pas antérieure au départ, et
 * ce n'est pas le statut déjà présent avant le départ (une exécution du cron
 * finie dans la même seconde).
 * @param status Statut lu, ou `null`.
 * @param startedAt Départ de l'exécution (ms).
 * @param previousDate Date du statut relu juste avant le départ, s'il y en avait un.
 * @returns `true` si le statut est celui de cette exécution.
 */
export function isStatusFromRun(status: BackupStatus | null, startedAt: number, previousDate?: string | null): status is BackupStatus {
  if (!status) { return false; }
  if (previousDate && status.date === previousDate) { return false; }
  const date = Date.parse(status.date);
  return Number.isFinite(date) && date >= Math.floor(startedAt / 1000) * 1000;
}

/**
 * Tire l'issue de la fin du script et du statut relu.
 * @param run Fin de l'exécution.
 * @param status Statut relu après l'exécution.
 * @param startedAt Départ (ms).
 * @param endedAt Fin (ms).
 * @param previousDate Date du statut présent avant le départ, s'il y en avait un.
 * @returns L'issue ; un succès exige un code 0 **et** un statut réussi de cette exécution.
 */
export function backupNowOutcome(
  run: ScriptRun,
  status: BackupStatus | null,
  startedAt: number,
  endedAt: number,
  previousDate?: string | null,
): BackupNowOutcome {
  const durationMs = Math.max(0, endedAt - startedAt);
  const fresh = isStatusFromRun(status, startedAt, previousDate) ? status : null;
  const base = { sizeBytes: fresh?.sizeBytes ?? 0, parts: fresh?.parts ?? "", durationMs };
  if (run.spawnFailed) { return { ...base, ok: false, reason: "spawn" }; }
  if (run.timedOut) { return { ...base, ok: false, reason: "timeout" }; }
  if (!fresh) { return { ...base, ok: false, reason: "no-status" }; }
  if (run.code !== 0 || !fresh.ok) { return { ...base, ok: false, reason: "failed" }; }
  return { ...base, ok: true, reason: "ok" };
}

/**
 * Exécute la sauvegarde (après {@link beginBackupNow}) et rend le verrou,
 * quoi qu'il arrive. La cause d'un échec (`error` du statut) ne va qu'à pm2.
 * @param plan Chemins de la sauvegarde.
 * @param startedAt Départ rendu par {@link beginBackupNow}.
 * @param deps Dépendances injectables.
 * @returns L'issue.
 */
export async function executeBackupNow(plan: BackupNowPlan, startedAt: number, deps: BackupNowDeps = {}): Promise<BackupNowOutcome> {
  const now = deps.now ?? Date.now;
  const readStatus = deps.readStatus ?? readBackupStatus;
  try {
    const previous = await readStatus(plan.statusPath);
    const run = await runBackupScript(plan, deps);
    const status = await readStatus(plan.statusPath);
    const outcome = backupNowOutcome(run, status, startedAt, now(), previous?.date ?? null);
    // Script jamais parti : rien n'a été sauvegardé ni écrasé, le quota n'est pas consommé.
    if (outcome.reason === "spawn") { lastLaunchAt = null; }
    if (!outcome.ok) {
      const cause = isStatusFromRun(status, startedAt, previous?.date ?? null) && status.error ? ` — ${status.error}` : "";
      (deps.logError ?? console.error)(`[backup-now] échec (${outcome.reason}, code ${run.code ?? "aucun"})${cause}`);
    }
    return outcome;
  } finally {
    endOperation("backup");
  }
}
