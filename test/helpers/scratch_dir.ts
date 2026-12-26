/**
 * SCRATCH DIRECTORIES FOR GATES AND SCRIPTS — the ONE way a test, a drill or a
 * probe asks the OS temp directory for room.
 *
 * WHY THIS EXISTS. The tree's old idiom was a NAMED path under the shared temp
 * dir — `${tmpdir()}/dedalo_<name>_${process.pid}` — then `mkdirSync` and
 * writes under it. On Linux `/tmp` is shared and sticky: a local user who
 * pre-creates that name (pids and `Date.now()` are guessable), or plants a
 * symlink there, redirects the gate's writes or feeds it bytes (CodeQL
 * js/insecure-temporary-file, js/file-system-race). `mkdtempSync` closes it
 * structurally: the directory is created ATOMICALLY with a random suffix and
 * mode 0700, so nobody else can have prepared it and nobody else can enter it.
 * Everything a caller then builds BENEATH it is private by inheritance.
 *
 * THE LAW. `predictable_tmp_tripwire` refuses any path built under the temp root
 * with a caller-chosen name outside a `mkdtemp` call (measured on the AST by
 * scripts/lib/predictable_tmp_census.ts). Route through here.
 *
 * NOT FOR THE SUITE MEDIA ROOT. `../private/test_media/<suite db>` is a fixed,
 * marked, rebuildable tree (test/helpers/test_media_root.ts) — not a temp path.
 * A media gate's OWN throwaway root is a scratch dir plus its marker:
 * `markMediaRoot(scratchDir('x'))` or `scratchMediaRoot()` in
 * test/helpers/media_scratch_root.ts.
 *
 * CONFIG-FREE on purpose (node built-ins only): a gate that must not evaluate
 * the engine's config, and the scripts, can import it.
 */

import { spawnSync } from 'node:child_process';
import {
	existsSync,
	lstatSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmdirSync,
	rmSync,
	writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';

/** The run's own temp directory, and the one the run was started with (test/preload/run_tmp.ts). */
export const RUN_TMP_VAR = 'DEDALO_TEST_RUN_TMP';
export const RUN_TMP_OS_VAR = 'DEDALO_TEST_RUN_TMP_OS';

/** Does TMPDIR name a run's own directory? Not once a caller has pointed TMPDIR elsewhere. */
export function insideRunTmp(): boolean {
	const dir = process.env[RUN_TMP_VAR];
	return dir !== undefined && dir === process.env.TMPDIR && existsSync(dir);
}

/**
 * The temp directory the machine's processes SHARE — `tmpdir()`, except inside a test run,
 * whose TMPDIR is its own. For what one run must find of another: a lock, a dead run's dirs.
 */
export function osTmpDir(): string {
	return insideRunTmp() ? (process.env[RUN_TMP_OS_VAR] ?? tmpdir()) : tmpdir();
}

/** The longest OS temp dir a socket path below a run's directory still fits under. */
const LONG_TMPDIR = 40;

/** Where a run's directory goes: the OS temp dir, or `/tmp` when that one's name is long. */
export function shortTmpParent(): string {
	const os = osTmpDir();
	return os.length > LONG_TMPDIR && existsSync('/tmp') ? '/tmp' : os;
}

/** Every scratch dir name starts with this — what {@link removeScratchDir} checks. */
export const SCRATCH_PREFIX = 'dedalo_';

export interface ScratchDirOptions {
	/**
	 * Return the REAL path (macOS `$TMPDIR` is `/var/…`, a symlink to
	 * `/private/var/…`). For a gate that compares paths a child process resolved,
	 * or hands the root to code that refuses symlinked ancestors.
	 */
	readonly realpath?: boolean;
	/**
	 * Parent directory (default: the OS temp dir). Only `/tmp` is a sensible
	 * alternative — for a unix socket whose path must stay under macOS's 104-byte
	 * cap — and only those two are accepted by {@link removeScratchDir}.
	 */
	readonly parent?: string;
}

/**
 * A FRESH private directory: `<tmp>/dedalo_<name>_XXXXXX`, created atomically,
 * mode 0700, random suffix. `name` is a readable label only — it is sanitized to
 * one path segment and never makes the path predictable.
 */
export function scratchDir(name: string, options: ScratchDirOptions = {}): string {
	// `dedalo_x_` / `dedalo-x-` (the old mkdtemp-prefix spelling) reads as `x`.
	const label =
		name
			.replace(/[^A-Za-z0-9_.-]/g, '_')
			.replace(/^dedalo[_-]/, '')
			.replace(/[_-]+$/, '')
			.slice(0, 48) || 'scratch';
	const dir = mkdtempSync(join(options.parent ?? tmpdir(), `${SCRATCH_PREFIX}${label}_`));
	return options.realpath === true ? realpathSync(dir) : dir;
}

/**
 * A path for ONE file inside its own fresh scratch dir (the dir exists; the file
 * does not). Remove both with `removeScratchDir(dirname(path))`.
 */
export function scratchFile(
	name: string,
	fileName: string,
	options: ScratchDirOptions = {},
): string {
	return join(scratchDir(name, options), basename(fileName));
}

/**
 * A path that is ABSENT and that nobody else can predict: a fresh scratch dir is
 * made (mkdtemp, random suffix) and REMOVED again, and the path under that
 * vanished random name is returned. For refusal gates that need "a directory that
 * does not exist" — a fixed `join(tmpdir(), 'no_such_x')` is one any local user
 * can make exist. Nothing is left behind, so there is nothing to clean up.
 */
export function absentScratchPath(name: string, ...segments: string[]): string {
	const dir = scratchDir(name);
	rmdirSync(dir);
	return join(dir, ...segments);
}

/**
 * Remove a scratch dir this helper created (recursive, idempotent). REFUSES a
 * path that is not a `dedalo_*` entry directly under the OS temp dir or `/tmp` — a cleanup
 * helper that `rm -rf`s whatever it is given is how a mis-joined path deletes a
 * real tree.
 */
export function removeScratchDir(dir: string | undefined): void {
	if (dir === undefined || dir === '') return;
	const target = resolve(dir);
	const parents = new Set<string>();
	for (const base of [tmpdir(), osTmpDir(), '/tmp']) {
		parents.add(resolve(base));
		try {
			parents.add(realpathSync(base));
		} catch {
			// A missing `/tmp` (exotic container) simply is not a parent.
		}
	}
	if (!basename(target).startsWith(SCRATCH_PREFIX) || !parents.has(dirname(target))) {
		throw new Error(
			`removeScratchDir: REFUSED '${target}' — not a ${SCRATCH_PREFIX}* scratch dir directly under the OS temp dir or /tmp. NOTHING WAS DELETED.`,
		);
	}
	rmSync(target, { recursive: true, force: true });
}

/** Make every directory under `dir` removable again (a gate's chmod 000 fixture). */
function openTree(dir: string): void {
	spawnSync('chmod', ['-R', 'u+rwX', dir], { stdio: 'ignore' });
}

/** Remove a run's temp directory, a folder some gate left unreadable included. */
export function removeRunTmp(dir: string): void {
	try {
		rmSync(dir, { recursive: true, force: true });
	} catch {
		openTree(dir);
		rmSync(dir, { recursive: true, force: true });
	}
}

// ---------------------------------------------------------------------------
// RUN SCRATCH — a dir that lives for ONE test process, and the sweep of the ones a
// KILLED run left behind.
//
// A run removes its own scratch at its end (./run_end.ts). A run that is KILLED (a
// timed-out child, a stopped shard, ^C) cannot: its dirs stayed in the temp dir for
// good — 3 797 `dedalo_ts_test_sessions-*` plus ~370 `zzserve_*` on one desk
// (2026-12-13). So each such dir now CARRIES ITS OWNER: a marker file naming the pid
// that made it; and the next run of the same kind removes every dir of that prefix
// whose marker names a pid that is GONE. Nothing else is touched: a dir without the
// marker (another tool's, or one older than the marker), a symlink, or a dir of
// another user's is not provably ours; a marker naming a live pid is a run in
// progress (pids are reused: an orphan whose number now belongs to a live process
// waits until that one exits); this process's own dirs are never candidates.
// ---------------------------------------------------------------------------

/** The file that makes a run-scratch dir provably the suite's: `{ "pid": <owner> }`. */
export const RUN_SCRATCH_MARKER = '.dedalo_test_run_scratch';

/** True when `pid` names a live process (EPERM = alive, just not ours to signal). */
function pidIsAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as { code?: string }).code === 'EPERM';
	}
}

/** True for a real directory (not a symlink) owned by this process's user. */
function isOwnDirectory(path: string): boolean {
	try {
		const stat = lstatSync(path);
		return stat.isDirectory() && (process.getuid === undefined || stat.uid === process.getuid());
	} catch {
		return false;
	}
}

/**
 * A FRESH run-scratch dir `<parent>/<prefix>XXXXXX` (mkdtemp: atomic, 0700, random),
 * marked with THIS process as its owner. The caller removes it at the run's end;
 * {@link sweepDeadRunScratch} removes it if this process dies first.
 */
export function runScratchDir(prefix: string, parent: string = tmpdir()): string {
	const dir = mkdtempSync(join(parent, prefix));
	markRunScratch(dir);
	return dir;
}

/** Name THIS process as the owner of `dir`: the next run removes it once we are gone. */
export function markRunScratch(dir: string): void {
	writeFileSync(join(dir, RUN_SCRATCH_MARKER), JSON.stringify({ pid: process.pid }));
}

/** The owner pid a dir's marker names, or null (no marker, unreadable, not a pid). */
export function runScratchOwner(dir: string): number | null {
	const marker = join(dir, RUN_SCRATCH_MARKER);
	if (!existsSync(marker)) return null;
	try {
		const pid = (JSON.parse(readFileSync(marker, 'utf8')) as { pid?: unknown }).pid;
		return typeof pid === 'number' && Number.isInteger(pid) && pid > 0 ? pid : null;
	} catch {
		return null;
	}
}

/** Is `dir` nobody's: its owner is gone, or it has had no owner for `unownedMs`? */
function isAbandoned(dir: string, alive: (pid: number) => boolean, unownedMs: number): boolean {
	const owner = runScratchOwner(dir);
	if (owner !== null) return owner !== process.pid && !alive(owner);
	return Date.now() - lstatSync(dir).mtimeMs > unownedMs;
}

/**
 * Remove every `<parent>/<prefix>*` dir whose marker names a pid that is no longer
 * alive (see the section header). Returns what it removed. Never throws: a dir that
 * vanishes or resists removal mid-sweep is someone else's race, not this run's error.
 * A dir with NO marker is left alone, unless the caller says after how long (`unownedMs`)
 * one of its prefix is nobody's.
 */
export function sweepDeadRunScratch(
	prefix: string,
	parent: string = tmpdir(),
	alive: (pid: number) => boolean = pidIsAlive,
	unownedMs = Number.POSITIVE_INFINITY,
): string[] {
	const removed: string[] = [];
	let names: string[];
	try {
		names = readdirSync(parent);
	} catch {
		return removed;
	}
	for (const name of names) {
		if (!name.startsWith(prefix)) continue;
		const dir = join(parent, name);
		// only a real directory of this user's (a planted symlink or another user's dir
		// in a shared /tmp is never followed, whatever marker it shows)
		if (!isOwnDirectory(dir)) continue;
		try {
			if (!isAbandoned(dir, alive, unownedMs)) continue;
			openTree(dir);
			rmSync(dir, { recursive: true, force: true });
			removed.push(dir);
		} catch {
			// raced or unremovable: the next sweep tries again
		}
	}
	return removed;
}
