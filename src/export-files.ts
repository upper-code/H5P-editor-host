import crypto from 'crypto';
import fs from 'fs/promises';
import path from 'path';

/**
 * Where the host writes the `.h5p` packages it exports (the plain download
 * and the pinned publication export): a directory of this instance's own,
 * `exports/` under its upload staging directory
 * (`H5P_HOST_UPLOAD_TMP_DIR`, by default inside the data directory). The OS
 * temp directory was shared with every other process of the machine — and,
 * mounted into several containers, with other instances whose pids say
 * nothing in this one's namespace —, so a start that removed what "a dead
 * process" left there could remove a live export of another instance.
 * One host runs per data directory (docs/USAGE.md, "Deployment notes"), so
 * nothing else writes here.
 */
export function exportDirectoryOf(uploadStagingDirectory: string): string {
  return path.join(uploadStagingDirectory, 'exports');
}

/**
 * The directory, created private if missing. Every export asks again: the
 * temporary-file janitor sweeps the upload staging directory and removes an
 * empty directory in it.
 */
export async function ensureExportDirectory(directory: string): Promise<void> {
  await fs.mkdir(directory, { recursive: true, mode: 0o700 });
}

/**
 * A random id of this process's run, in the names of its export files: one
 * for the whole process, so several apps in one process never sweep each
 * other's files, and a container's pid 1 is told from the pid 1 that ran
 * before its restart.
 */
export const processRunId = crypto.randomBytes(8).toString('hex');

/** A new export file name of this process's run. */
export function exportFileName(kind: 'publication' | 'export'): string {
  return `h5p-${kind}-${process.pid}-${processRunId}-${crypto.randomUUID()}.h5p`;
}

const exportFilePattern = /^h5p-(?:publication|export)-(\d+)-([0-9a-f]{16})-/;

/**
 * Removes the export files an earlier process left behind (a crash, a kill
 * past the shutdown grace): those of a pid that is gone, and those of an
 * earlier run under this process's own pid (a container restart). A file of
 * a live process — this run's, or another pid that answers — is kept; the
 * janitor removes it by age if it is stale after all. Returns the names
 * removed.
 */
export async function sweepExportFiles(
  directory: string,
  self: { pid: number; runId: string } = {
    pid: process.pid,
    runId: processRunId
  }
): Promise<string[]> {
  const removed: string[] = [];
  let names: string[];
  try {
    names = await fs.readdir(directory);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return removed;
    throw error;
  }
  for (const name of names) {
    const match = exportFilePattern.exec(name);
    if (!match) continue;
    const pid = Number(match[1]);
    if (!Number.isSafeInteger(pid) || pid <= 0) continue;
    if (pid === self.pid) {
      if (match[2] === self.runId) continue;
    } else {
      try {
        process.kill(pid, 0);
        continue;
      } catch (error) {
        // EPERM: alive, another user's.
        if ((error as NodeJS.ErrnoException).code !== 'ESRCH') continue;
      }
    }
    await fs.rm(path.join(directory, name), { force: true });
    removed.push(name);
  }
  return removed;
}

/** Whether `error` is a full volume or an exhausted quota. */
export function isOutOfSpace(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === 'ENOSPC' || code === 'EDQUOT';
}
