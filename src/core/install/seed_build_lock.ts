/**
 * THE SEED COMPILE'S CLUSTER LOCK — one psql session holding
 * `pg_try_advisory_lock(hashtext('dedalo_seed_build'))` for the whole compile.
 *
 * The lock is cluster-wide, so a session that outlives its build blocks every
 * other compile on the cluster (and every shard of the suite sharing it). A
 * build stopped at its first phase once left the session alive for 87 min in
 * CI: the release waited on psql's exit after an EOF that never arrived. So
 * every door here SETTLES within a bound, whatever psql does:
 *
 *  - an already-stopped build never opens the session (`signal` checked first);
 *  - every read of the session's answers has a deadline, and a stop while
 *    waiting settles too — either ends the session before the refusal;
 *  - the end UNLOCKS and quits explicitly (`\q`, not EOF alone), and a session
 *    still alive past its deadline is SIGKILLed — the backend then loses its
 *    client and drops the lock with it.
 *
 * The session's application_name carries this process's pid, so a gate can
 * see its own build's lock row among other processes' (pg_stat_activity).
 */

import type { Subprocess } from 'bun';
import { pgLiteral } from '../db/pg_quote.ts';
import { DedaloError } from '../errors/index.ts';
import { resolvePgBinary } from './pg_bin.ts';
import { connArgs, type DbConnDescriptor, pgClientEnv } from './pg_exec.ts';

export const SEED_BUILD_LOCK_KEY = 'dedalo_seed_build';

/** The lock session's application_name: this process's own, among other processes' builds. */
export const SEED_LOCK_APP_NAME = `dedalo_seed_lock_${process.pid}`;

/** How long one answer of the lock session may take. */
export const LOCK_READ_DEADLINE_MS = 15_000;

/** How long an ended lock session may take to exit before it is killed. */
export const LOCK_END_DEADLINE_MS = 5_000;

export type LockSession = Subprocess<'pipe', 'pipe', 'pipe'>;

/**
 * GATE SEAMS of the lock session — production passes none. A gate supplies its
 * own session (a child that answers and then ignores stdin, or never answers),
 * short deadlines, or a key of its own so it never contends with a sibling
 * shard's compile on the shared cluster (the key is cluster-wide).
 */
export interface LockSessionOptions {
	/** The advisory key name (`[a-z_][a-z0-9_]*`). Default: SEED_BUILD_LOCK_KEY. */
	key?: string;
	/** Opens the session. Default: psql on `postgres` as this process's lock session. */
	spawn?: (conn: DbConnDescriptor) => LockSession;
	/** Default: LOCK_READ_DEADLINE_MS. */
	readDeadlineMs?: number;
	/** Default: LOCK_END_DEADLINE_MS. */
	endDeadlineMs?: number;
}

/** A lock key is a NAME, spliced into `hashtext('<key>')`: never quoted text. */
export const LOCK_KEY_NAME = /^[a-z_][a-z0-9_]*$/;

/** How long one teardown step under the lock (a scratch DROP) may take. */
export const TEARDOWN_STEP_DEADLINE_MS = 60_000;

/** Held until `release()`: a psql session owning the cluster-wide advisory lock. */
export interface ClusterLock {
	/** The backend holding the lock — re-checked before the seed is replaced. */
	pid: string;
	/** Ends the session; always settles within the end deadline (+ the kill). */
	release: () => Promise<void>;
	/**
	 * True only for THE compile lock taken by the engine's own session — the
	 * only state in which "every scratch-named database is an orphan" holds, so
	 * the only one in which the orphan sweep may drop anything. A gate's key or
	 * session (LockSessionOptions) is never authoritative.
	 */
	authoritative: boolean;
}

/** One teardown step that runs while the lock is still held. */
export interface TeardownStep {
	what: string;
	/** `signal` aborts at the step's deadline: a step kills its own child (a stalled DROP's psql) on it. */
	run: (signal: AbortSignal) => Promise<void>;
}

/** One step within its deadline; at the deadline its signal aborts (the step's child is killed). */
async function runTeardownStep(
	step: TeardownStep,
	bounds: TeardownBounds,
	onFailure: (what: string, error: unknown) => void,
): Promise<void> {
	const deadline = new AbortController();
	// Started INSIDE the try: a step that throws synchronously is a failed step
	// (reported, the rest still run), never an escape past the remaining steps.
	let work: Promise<void> | undefined;
	try {
		work = step.run(deadline.signal);
		await settleWithin(work, bounds.stepDeadlineMs, step.what);
	} catch (error) {
		deadline.abort();
		// The step's own cleanup (a stopped DROP terminates its backend) finishes
		// HERE, under the lock — never detached after the release, where a process
		// exit could cut it off. Bounded: a step that ignores its stop is abandoned.
		if (work)
			await settleWithin(
				work.catch(() => {}),
				bounds.stopGraceMs,
				`${step.what} (stopping)`,
			).catch(() => {});
		onFailure(step.what, error);
	}
}

/** How long a stopped teardown step may take to finish its own cleanup. */
export const TEARDOWN_STOP_GRACE_MS = 15_000;

/** The bounds of one teardown step: its run, then — stopped — its own cleanup. */
export interface TeardownBounds {
	stepDeadlineMs: number;
	stopGraceMs: number;
}

/**
 * The end of a build: every teardown step UNDER the lock (so the next compile's
 * orphan sweep never meets this run's scratches mid-DROP), each bounded by
 * `stepDeadlineMs` — a failure or a stall is reported, never waited out — and
 * the lock released LAST, in a finally: it is always freed, within the sum of
 * the bounds.
 */
export async function teardownThenRelease(
	steps: readonly TeardownStep[],
	release: (() => Promise<void>) | undefined,
	onFailure: (what: string, error: unknown) => void,
	bounds: TeardownBounds = {
		stepDeadlineMs: TEARDOWN_STEP_DEADLINE_MS,
		stopGraceMs: TEARDOWN_STOP_GRACE_MS,
	},
): Promise<void> {
	try {
		for (const step of steps) await runTeardownStep(step, bounds, onFailure);
	} finally {
		await release?.();
	}
}

function refuse(sentence: string): never {
	throw new DedaloError('maintenance.action_failed', { publicMessage: `Error. ${sentence}` });
}

/** A stop's rejection: the signal's own AbortError, or one naming `what` (failureSentence maps the name). */
function stopError(signal: AbortSignal, what: string): Error {
	const reason: unknown = signal.reason;
	return reason instanceof Error && reason.name === 'AbortError'
		? reason
		: new DOMException(`${what}: stopped`, 'AbortError');
}

/** A silent peer past its deadline: the operator's sentence, under the registered code. */
function deadlineError(what: string, ms: number): DedaloError {
	return new DedaloError('maintenance.action_failed', {
		publicMessage: `Error. ${what}: no answer within ${ms} ms`,
	});
}

/**
 * `work`, or a rejection once `ms` pass (DedaloError) or `signal` aborts
 * (AbortError; already aborted = at once) — whichever comes first. The timer
 * and the listener never outlive the race.
 */
export async function settleWithin<T>(
	work: Promise<T>,
	ms: number,
	what: string,
	signal?: AbortSignal,
): Promise<T> {
	if (signal?.aborted) throw stopError(signal, what);
	let timer: ReturnType<typeof setTimeout> | undefined;
	let onAbort: (() => void) | undefined;
	const bound = new Promise<never>((_, reject) => {
		timer = setTimeout(() => reject(deadlineError(what, ms)), ms);
		onAbort = () => reject(stopError(signal as AbortSignal, what));
		signal?.addEventListener('abort', onAbort, { once: true });
	});
	try {
		return await Promise.race([work, bound]);
	} finally {
		clearTimeout(timer);
		if (onAbort) signal?.removeEventListener('abort', onAbort);
	}
}

/**
 * Successive `\n`-terminated lines of one stream. ONE buffer for the whole
 * session: a chunk may hold several lines (psql's two answers arrive together
 * under load), and what follows a line is kept for the next call.
 */
export function lineReader(reader: ReadableStreamDefaultReader<Uint8Array>): () => Promise<string> {
	const decoder = new TextDecoder();
	let buffered = '';
	return async () => {
		while (!buffered.includes('\n')) {
			const { value, done } = await reader.read();
			if (done) break;
			buffered += decoder.decode(value, { stream: true });
		}
		const cut = buffered.indexOf('\n');
		const line = cut === -1 ? buffered : buffered.slice(0, cut);
		buffered = cut === -1 ? '' : buffered.slice(cut + 1);
		return line.trim();
	};
}

/** A write to a session that may already be gone (EPIPE) is not a failure of the end. */
function tryWrite(session: LockSession, text: string): void {
	try {
		session.stdin.write(text);
		session.stdin.end();
	} catch {
		// the session is gone: its exit is what the caller waits on next
	}
}

/**
 * End a lock session: unlock, `\q`, EOF; still alive after `deadlineMs` →
 * SIGKILL. ALWAYS settles (the kill cannot be ignored), so no caller waits on
 * a psql that never read its EOF.
 */
export async function endLockSession(
	session: LockSession,
	deadlineMs: number = LOCK_END_DEADLINE_MS,
): Promise<void> {
	tryWrite(session, 'SELECT pg_advisory_unlock_all();\n\\q\n');
	try {
		await settleWithin(session.exited, deadlineMs, 'the seed compile lock session');
	} catch {
		session.kill('SIGKILL');
		await session.exited;
	}
}

function spawnLockSession(conn: DbConnDescriptor): LockSession {
	return Bun.spawn(
		[
			resolvePgBinary('psql'),
			'--dbname=postgres',
			...connArgs(conn),
			'-X',
			'-w',
			'-q',
			'-tA',
			'-v',
			'ON_ERROR_STOP=1',
		],
		{
			stdin: 'pipe',
			stdout: 'pipe',
			stderr: 'pipe',
			env: { ...pgClientEnv(conn), PGAPPNAME: SEED_LOCK_APP_NAME },
		},
	);
}

/** The session's two answers (lock taken?, backend pid), each within the read deadline. */
async function readAnswers(
	session: LockSession,
	deadlineMs: number,
	signal: AbortSignal | undefined,
): Promise<{ answer: string; pid: string }> {
	const reader = session.stdout.getReader();
	const next = lineReader(reader);
	try {
		const read = () => settleWithin(next(), deadlineMs, 'the seed compile lock', signal);
		return { answer: await read(), pid: await read() };
	} finally {
		reader.releaseLock();
	}
}

/** Session stderr for the refusal, bounded like every other read. */
async function stderrText(session: LockSession): Promise<string> {
	try {
		return (await settleWithin(new Response(session.stderr).text(), 1_000, 'stderr')).trim();
	} catch {
		return '(no answer from psql)';
	}
}

/** The key's SQL literal: a name only, never quoted text. */
function lockKey(options: LockSessionOptions): string {
	const key = options.key ?? SEED_BUILD_LOCK_KEY;
	if (!LOCK_KEY_NAME.test(key)) refuse(`refusing seed compile lock key '${key}'`);
	return key;
}

/**
 * Take the cluster-wide seed compile lock, or refuse. A stopped `signal`
 * refuses before any session opens; a stop or a silent server while waiting
 * ends the session, then rejects.
 */
export async function acquireClusterLock(
	conn: DbConnDescriptor,
	signal?: AbortSignal,
	options: LockSessionOptions = {},
): Promise<ClusterLock> {
	signal?.throwIfAborted();
	const key = lockKey(options);
	const session = (options.spawn ?? spawnLockSession)(conn);
	const release = () => endLockSession(session, options.endDeadlineMs);
	const answers = await askForLock(session, key, options, signal).catch(async (error: unknown) => {
		await release();
		throw error;
	});
	if (answers.answer === 't') {
		return { pid: answers.pid, release, authoritative: isAuthoritative(key, options) };
	}
	await release();
	refuse(
		answers.answer === 'f'
			? 'another seed compile is running on this cluster (advisory lock held)'
			: `cannot take the seed compile lock: ${await stderrText(session)}`,
	);
}

/** THE compile lock, taken by the engine's own session — never a gate's key or session. */
function isAuthoritative(key: string, options: LockSessionOptions): boolean {
	return key === SEED_BUILD_LOCK_KEY && options.spawn === undefined;
}

/** Send the lock call and read its two answers, within the read deadline or the stop. */
async function askForLock(
	session: LockSession,
	key: string,
	options: LockSessionOptions,
	signal: AbortSignal | undefined,
): Promise<{ answer: string; pid: string }> {
	session.stdin.write(
		`SELECT pg_try_advisory_lock(hashtext(${pgLiteral(key)}));\nSELECT pg_backend_pid();\n`,
	);
	await session.stdin.flush();
	return readAnswers(session, options.readDeadlineMs ?? LOCK_READ_DEADLINE_MS, signal);
}
