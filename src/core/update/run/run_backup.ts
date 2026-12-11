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
import { copyFile, link, lstat, mkdir, readdir, rename, rm, stat, utimes } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { DedaloError } from '../../errors/dedalo_error.ts';
import { syncPathAsync } from '../../files/durable_async.ts';
import { tempPathFor } from '../../files/temp_path.ts';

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

/** The filesystem doors ownRunBackup uses — a gate plants a refused link or a short copy. */
export interface RunBackupFs {
	link: (source: string, target: string) => Promise<void>;
	copyFile: (source: string, target: string, mode: number) => Promise<void>;
	/** fsync a path (`directory`: a rename/link/mkdir in it survives a power cut). */
	sync: (path: string, directory: boolean) => Promise<void>;
}

const NODE_FS: RunBackupFs = { link, copyFile, sync: syncPathAsync };

/** The source's identity a resumed step and a copy are judged against. */
interface SourceFacts {
	atime: Date;
	mtime: Date;
	ino: number;
	size: number;
}

/**
 * Give the run `runId` its own name for the verified dump `source`; returns it.
 * A link where the filesystem allows one (no bytes copied), else a copy that
 * keeps the source's times (the loss window is the DUMP's age, never the copy's).
 * The size is read back: a short copy (ENOSPC mid-write) is a failed step.
 *
 * DURABLE before it returns (AB2): the executor writes the BACKED_UP journal —
 * temp + fsync + rename + directory fsync — naming this path right after, so the
 * name must survive a power cut too: every directory level the mkdir created is
 * fsynced in its parent, a link's directory is fsynced, and a copy is published
 * the journal's way (temp sibling → fsync → size read back → rename → directory fsync).
 */
export async function ownRunBackup(
	source: string,
	runId: string,
	fs: RunBackupFs = NODE_FS,
): Promise<string> {
	assertRunId(runId);
	const target = runBackupPath(source, runId);
	const created = await mkdir(dirname(target), { recursive: true, mode: 0o700 });
	await syncCreatedLevels(dirname(target), created, fs);
	const original = await stat(source);
	await linkOrCopy(source, target, original, fs);
	await fs.sync(dirname(target), true);
	return target;
}

/** Each directory level `mkdir -p` created lives in its parent: fsync every such parent. */
async function syncCreatedLevels(
	dir: string,
	first: string | undefined,
	fs: RunBackupFs,
): Promise<void> {
	if (first === undefined) return;
	const stop = dirname(resolve(first));
	for (let level = resolve(dir); level !== stop; level = dirname(level)) {
		await fs.sync(dirname(level), true);
	}
}

async function linkOrCopy(
	source: string,
	target: string,
	original: SourceFacts,
	fs: RunBackupFs,
): Promise<void> {
	try {
		await fs.link(source, target);
		return;
	} catch (error) {
		if (await ownedAlready(error, target, original)) return;
		if (!LINK_REFUSED.has((error as { code?: string }).code ?? '')) throw error;
	}
	await publishCopy(source, target, original, fs);
}

/** The filesystem refuses a hard link here (another device, no link support): copy instead. */
const LINK_REFUSED: ReadonlySet<string> = new Set(['EXDEV', 'EPERM', 'ENOTSUP']);

/**
 * A resumed step: the run's own name is already this dump — the very file (a
 * link), or a PUBLISHED copy (only a complete, size-checked copy is ever renamed
 * to the name, so a present one with the dump's size and mtime is it).
 */
async function ownedAlready(
	error: unknown,
	target: string,
	original: SourceFacts,
): Promise<boolean> {
	if ((error as { code?: string }).code !== 'EEXIST') return false;
	const present = await stat(target);
	if (present.ino === original.ino) return true;
	return present.size === original.size && present.mtimeMs === original.mtime.getTime();
}

/** Copy to a temp sibling with the dump's times, fsync it, read its size back, rename it in. */
async function publishCopy(
	source: string,
	target: string,
	original: SourceFacts,
	fs: RunBackupFs,
): Promise<void> {
	const temp = tempPathFor(target);
	try {
		await fs.copyFile(source, temp, fsConstants.COPYFILE_EXCL);
		await utimes(temp, original.atime, original.mtime);
		await fs.sync(temp, false);
		const copied = await stat(temp);
		if (copied.size !== original.size) {
			throw new DedaloError('internal.invariant', {
				message: `run backup: the copy of ${source} holds ${copied.size} bytes, the dump ${original.size}`,
			});
		}
		await rename(temp, target);
	} finally {
		await rm(temp, { force: true });
	}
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
