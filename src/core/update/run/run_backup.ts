/**
 * THE RUN OWNS ITS RESTORE ARTIFACT (RCY-081).
 *
 * The run's backup step makes no dump of its own: it adopts the newest PROVEN
 * dump in the backup directory (preconditions.ts backupFreshness) — on a default
 * install a dump of the nightly series (`deploy/dedalo-db-backup.sh --label
 * timer --keep <n> --keep-monthly <m>`). That series is PRUNED: after <n> more
 * nightly dumps the adopted one drops out of it and is deleted — while an
 * unclosed NEEDS_DB_RESTORE run still tells the human to restore exactly that
 * file (rollback.ts dbRestoreReport).
 *
 * So the step gives the run its OWN name for the bytes: a hard link (same
 * directory tree, so the same filesystem) — or, where a link is refused, a copy
 * with the source's times — at `<dump dir>/update_runs/<run_id>/<dump name>`, and
 * the journal names THAT path. A directory below the dump directory is outside
 * every pruner by construction: the script's series is
 * `"$DIR"/*.<db>.postgresql_<label>.custom.backup` and its orphan sweep is
 * `find "$DIR" -maxdepth 1` (top level only); the engine's own scanners
 * (backup.ts statableBackups) read the top level too. The timer deleting its
 * name for the file leaves the run's name — and the bytes — in place.
 *
 * Lifetime: until the NEXT run's backup step, which reclaims every earlier run's
 * artifact except one an unclosed NEEDS_DB_RESTORE run still names (the start
 * door refuses a new run while one exists; the exception is fail-safe, not a
 * path). At most one run's artifact is pinned beyond the series between runs.
 */

import { constants as fsConstants } from 'node:fs';
import { copyFile, link, lstat, mkdir, readdir, rm, stat, utimes } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { DedaloError } from '../../errors/dedalo_error.ts';

/** The directory (below the dump directory) that holds every run's own artifact. */
export const RUN_BACKUP_DIR = 'update_runs';

/** Where the run `runId`'s own name for `source` lives. */
export function runBackupPath(source: string, runId: string): string {
	return join(dirname(source), RUN_BACKUP_DIR, runId, basename(source));
}

/** A run id is a journal file stem: never a path. */
function assertRunId(runId: string): void {
	if (!/^[A-Za-z0-9_-]+$/.test(runId)) {
		throw new DedaloError('internal.invariant', {
			message: `run backup: '${runId}' is not a run id`,
		});
	}
}

/**
 * Give the run `runId` its own name for the verified dump `source`; returns it.
 * A link where the filesystem allows one (no bytes copied), else a copy that
 * keeps the source's times (the loss window is the DUMP's age, never the copy's).
 * The size is read back: a short copy (ENOSPC mid-write) is a failed step.
 */
export async function ownRunBackup(source: string, runId: string): Promise<string> {
	assertRunId(runId);
	const target = runBackupPath(source, runId);
	await mkdir(dirname(target), { recursive: true, mode: 0o700 });
	const original = await stat(source);
	await linkOrCopy(source, target, original);
	const owned = await stat(target);
	if (owned.size !== original.size) {
		throw new DedaloError('internal.invariant', {
			message: `run backup: ${target} holds ${owned.size} bytes, the dump ${source} ${original.size}`,
		});
	}
	return target;
}

async function linkOrCopy(
	source: string,
	target: string,
	original: { atime: Date; mtime: Date; ino: number },
): Promise<void> {
	try {
		await link(source, target);
		return;
	} catch (error) {
		if (await linkedAlready(error, target, original.ino)) return;
		if (!LINK_REFUSED.has((error as { code?: string }).code ?? '')) throw error;
	}
	await copyFile(source, target, fsConstants.COPYFILE_EXCL);
	await utimes(target, original.atime, original.mtime);
}

/** The filesystem refuses a hard link here (another device, no link support): copy instead. */
const LINK_REFUSED: ReadonlySet<string> = new Set(['EXDEV', 'EPERM', 'ENOTSUP']);

/** A resumed step: the run's own name is already this very file. */
async function linkedAlready(error: unknown, target: string, ino: number): Promise<boolean> {
	return (error as { code?: string }).code === 'EEXIST' && (await stat(target)).ino === ino;
}

/**
 * Reclaim every run's artifact in the dump directory `dumpDir` except the runs
 * in `keep`. Only `update_runs/<run id>` directories are touched; anything else
 * there (a symlink, a file) is left and named — never followed.
 */
export async function reclaimRunBackups(
	dumpDir: string,
	keep: ReadonlySet<string>,
): Promise<string[]> {
	const root = join(dumpDir, RUN_BACKUP_DIR);
	let names: string[];
	try {
		names = await readdir(root);
	} catch (error) {
		if ((error as { code?: string }).code === 'ENOENT') return [];
		throw error;
	}
	const reclaimed: string[] = [];
	for (const name of names) {
		if (keep.has(name)) continue;
		const path = join(root, name);
		if (!(await lstat(path)).isDirectory()) {
			console.warn(`[update run] ${path} is not a run's backup directory — left in place`);
			continue;
		}
		await rm(path, { recursive: true, force: true });
		reclaimed.push(name);
	}
	return reclaimed;
}
