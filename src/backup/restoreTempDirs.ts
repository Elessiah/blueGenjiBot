/**
 * Ménage des dossiers de travail de `/restore-backup` laissés par un arrêt brutal.
 *
 * Une restauration déchiffre l'archive dans `<tmp>/bluegenji-restore-*` : la base
 * y est **en clair**, et seul le `finally` de la commande l'efface. Un bot tué
 * pendant la restauration (déploiement, `pm2 restart`, manque de mémoire) laisse
 * le dossier, qui survivrait alors aux 30 jours de conservation annoncés. Il est
 * donc effacé au démarrage du bot et avant chaque restauration — jamais pendant
 * une restauration (verrou `restore`, `operationLock.ts`), et seulement les
 * dossiers de ce compte (un autre compte de la machine n'est pas touché).
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/** Préfixe des dossiers de travail de `/restore-backup` (`mkdtemp`). */
export const RESTORE_TMP_PREFIX = "bluegenji-restore-";

/** Dépendances injectables (tests). */
export interface RestoreSweepDeps {
  /** Dossier temporaire (défaut : `os.tmpdir()`). */
  tmpRoot?: string;
  /** Compte courant ; `undefined` (Windows) : tout dossier du préfixe est pris. */
  uid?: number;
  /** Journal (pm2). */
  logError?: (...args: unknown[]) => void;
}

/**
 * Efface les dossiers `bluegenji-restore-*` de ce compte. Ne lève jamais.
 * À n'appeler que lorsqu'aucune restauration ne tourne dans le processus.
 * @param deps Dépendances injectables.
 * @returns Le nombre de dossiers effacés.
 */
export async function sweepStaleRestoreDirs(deps: RestoreSweepDeps = {}): Promise<number> {
  const tmpRoot = deps.tmpRoot ?? os.tmpdir();
  const uid = "uid" in deps ? deps.uid : process.getuid?.();
  const logError = deps.logError ?? console.error;
  let entries: fs.Dirent[];
  try {
    entries = await fs.promises.readdir(tmpRoot, { withFileTypes: true });
  } catch {
    return 0;
  }
  let removed = 0;
  for (const entry of entries) {
    if (!entry.isDirectory() || !entry.name.startsWith(RESTORE_TMP_PREFIX)) { continue; }
    const dir = path.join(tmpRoot, entry.name);
    try {
      const stat = await fs.promises.lstat(dir);
      if (!stat.isDirectory() || (uid !== undefined && stat.uid !== uid)) { continue; }
      await fs.promises.rm(dir, { recursive: true, force: true });
      removed += 1;
    } catch (error) {
      logError("[restore-backup] dossier de travail d'une restauration interrompue non effacé :", (error as Error).message);
    }
  }
  if (removed > 0) {
    logError(`[restore-backup] ${removed} dossier(s) de travail d'une restauration interrompue effacé(s).`);
  }
  return removed;
}
