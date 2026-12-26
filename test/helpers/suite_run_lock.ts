/**
 * ONE SUITE RUN AT A TIME per suite database.
 *
 * `bun test` (preload canonical_test3.ts), `bun run test:client` and
 * `bun run test:crawl` all reseed or fixture the same database: test3 is
 * restored wholesale, the crawl's persona records live in it. Two of them at
 * once wiped each other's fixtures and failed with misleading reds (a crawl
 * sweep "removed 0 rows", client suites reading a reseeded test3). Each takes
 * this lock first and refuses loudly while another live process holds it — and so
 * do test:tools:phone, test:pages:phone, test:client:server, test:db:setup (which drops the
 * database) and the update and publication-host drills.
 *
 * The lock is a file named after the suite database (shards and lanes hold
 * different databases, so they never contend). It appears COMPLETE (a filled temp file,
 * hard-linked to its name), so a lock is never read half-written; one whose holder
 * process is dead is stale and reclaimed, by ONE taker at a time (`takeLock`). A child
 * process of the holder (a gate that spawns `bun test`, a runner's own server) inherits
 * the holder's token through the environment and passes without taking the lock again.
 *
 * The lock's DIRECTORY has a fixed name under the shared temp dir, so it is verified
 * (private_tmp_dir.ts): O_EXCL protects the creation of the file, not a directory another
 * account owns — its owner could plant a lock that never goes stale or remove a live one.
 */

import { createHash, randomUUID } from 'node:crypto';
import { linkSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { verifiedPrivateDir } from './private_tmp_dir.ts';
import { atRunEnd } from './run_end.ts';
import { osTmpDir } from './scratch_dir.ts';

const TOKEN_ENV = 'DEDALO_SUITE_RUN_LOCK';

interface LockBody {
	pid: number;
	holder: string;
	started: string;
}

export function suiteRunLockPath(
	suiteDb: string,
	// the machine's, not this run's own: the lock is what another run must find
	dir = join(osTmpDir(), 'dedalo_suite_run_locks'),
): string {
	return join(dir, `${suiteDb.replace(/[^A-Za-z0-9_.-]/g, '_')}.lock`);
}

function alive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === 'EPERM';
	}
}

/** `body` in a file of its own beside `path`, handed to `place`; the temp name is gone after. */
function withFilledTemp<T>(path: string, body: LockBody, place: (temp: string) => T): T {
	const temp = `${path}.${process.pid}.${randomUUID()}.tmp`;
	writeFileSync(temp, JSON.stringify(body), { flag: 'wx', mode: 0o600 });
	try {
		return place(temp);
	} finally {
		rmSync(temp, { force: true });
	}
}

/** Create the lock whole, or answer false: `link` never replaces a name that exists. */
function linkLock(path: string, body: LockBody): boolean {
	return withFilledTemp(path, body, (temp) => {
		try {
			linkSync(temp, path);
			return true;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false;
			throw error;
		}
	});
}

/** The lock file's text, or null when there is none. */
function lockText(path: string): string | null {
	try {
		return readFileSync(path, 'utf8');
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
		throw error;
	}
}

/** The live holder a lock text names; null = stale (its process is dead, or it is no lock body). */
function liveHolder(text: string): LockBody | null {
	try {
		const body = JSON.parse(text) as Partial<LockBody> | null;
		if (typeof body?.pid !== 'number' || !alive(body.pid)) return null;
		return { pid: body.pid, holder: `${body.holder}`, started: `${body.started}` };
	} catch {
		// swallow:probe a file that is no lock body has no live holder: every lock appears whole
		return null;
	}
}

/**
 * Replace the stale lock whose text is `stale`. "Read it, find it dead, delete it" lets two
 * takers delete two different locks — the second one LIVE. So the right to touch THIS text is
 * itself a lock, named after it: whoever holds the claim is the only process that may replace
 * that text, re-reads it, and renames its own lock over it — the name is never free between.
 */
function replaceStaleLock(path: string, stale: string, body: LockBody): boolean {
	const claim = `${path}.${createHash('sha256').update(stale).digest('hex').slice(0, 16)}`;
	if (takeLock(claim, { ...body, pid: process.pid }) !== null) return false;
	try {
		if (lockText(path) !== stale) return false;
		withFilledTemp(path, body, (temp) => renameSync(temp, path));
		return true;
	} finally {
		rmSync(claim, { force: true });
	}
}

const TAKE_ATTEMPTS = 400;
const TAKE_PAUSE_MS = 5;

/** Hold `path` with `body` (null), or answer the live holder that has it. */
function takeLock(path: string, body: LockBody): LockBody | null {
	for (let attempt = 0; attempt < TAKE_ATTEMPTS; attempt++) {
		if (linkLock(path, body)) return null;
		const text = lockText(path);
		if (text === null) continue; // released since: take it
		const holder = liveHolder(text);
		if (holder !== null) return holder;
		if (replaceStaleLock(path, text, body)) return null;
		Bun.sleepSync(TAKE_PAUSE_MS); // another taker is replacing it: read who holds it now
	}
	throw new Error(`could not take the suite run lock ${path}`);
}

/**
 * Take the run lock for `suiteDb`, or throw naming the live holder. Released when
 * the run ends (test/helpers/run_end.ts: a `bun test` run's last afterAll, or a
 * script's `exit`); the returned function releases it earlier.
 */
export function acquireSuiteRunLock(
	suiteDb: string,
	holder: string,
	options: { dir?: string } = {},
): () => void {
	const path = suiteRunLockPath(suiteDb, options.dir);
	verifiedPrivateDir(dirname(path), 'suite run lock');
	// A `bun test --parallel` worker locks on behalf of the run — the parent every sibling
	// shares — and never removes it: the lock goes stale (reclaimed) when that run ends.
	const owner = process.env.BUN_TEST_WORKER_ID ? process.ppid : process.pid;
	const current = takeLock(path, { pid: owner, holder, started: new Date().toISOString() });
	if (current !== null) {
		// a descendant of the holder runs inside the holder's run
		if (process.env[TOKEN_ENV] === `${path}#${current.pid}` || current.pid === owner) {
			process.env[TOKEN_ENV] = `${path}#${current.pid}`; // a sibling worker's children inherit it
			return () => {};
		}
		throw new Error(
			`REFUSED: suite database '${suiteDb}' is in use by ${current.holder} (pid ${current.pid}, since ${current.started}). One suite run at a time — bun test, test:client and test:crawl reseed the same fixtures. Wait for it, or stop it; a dead holder's lock is reclaimed automatically (${path}).`,
		);
	}
	process.env[TOKEN_ENV] = `${path}#${owner}`;
	let released = false;
	const release = () => {
		if (released) return;
		released = true;
		try {
			const held = JSON.parse(readFileSync(path, 'utf8')) as LockBody;
			if (held.pid === process.pid) rmSync(path, { force: true });
		} catch {
			/* already gone */
		}
	};
	// At the RUN's end, not `process.once('exit')`: `bun test` never emits it, so
	// the preload's lock was never released and lived on until reclaimed as stale
	// (RCY-377). The run-end door fires on `exit` in a plain script too.
	atRunEnd('suite run lock', release);
	return release;
}
