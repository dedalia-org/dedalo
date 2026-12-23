/**
 * THE SEED COMPILE LOCK ALWAYS ENDS (seed_build_lock.ts).
 *
 * CI 2026-12-04: a build handed an already-aborted signal TOOK the cluster-wide
 * lock, failed at its first phase, and its release waited on a psql that never
 * exited — 87 min, every shard sharing the cluster blocked behind it.
 *
 * FAKE SESSIONS (the `lockSession.spawn` seam) make the bounds observable — a
 * healthy psql exits on EOF, so only a session that will NOT can tell a bounded
 * door from an unbounded one:
 *  - ANSWERS_THEN_DEAF writes both answers in ONE chunk, then ignores stdin
 *    (`\q` and EOF alike): acquire reads both lines (one buffer per session),
 *    and every release of it ends in SIGKILL;
 *  - SILENT never answers: the read deadline and a stop while waiting both
 *    settle acquire, ending (killing) the session first.
 * The build legs run on an UNREACHABLE cluster (port 9): the fake "lock" is no
 * lock, so the build must never reach sweepOrphans on a real cluster (it would
 * drop a sibling shard's live scratch database). The failure right after the
 * lock is what sends the build through its finally.
 *
 * REAL-CLUSTER legs: the aborted-before leg holds a GATE-SCOPED key (no sibling
 * shard contends for it; the build is refused before it reads the key). The
 * mid-run leg needs the real key — sweepOrphans is safe only under it — so it
 * retries, bounded, while a sibling shard's compile holds it. The lock session
 * is found by its application_name (`dedalo_seed_lock_<pid>`).
 */

import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { randomInt } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sql } from '../../src/core/db/postgres.ts';
import { isDedaloError } from '../../src/core/errors/index.ts';
import { resolvePgBinary } from '../../src/core/install/pg_bin.ts';
import {
	connArgs,
	connFromConfig,
	type DbConnDescriptor,
	pgClientEnv,
	runPsqlScript,
} from '../../src/core/install/pg_exec.ts';
import {
	buildInstallVersion,
	createScratch,
	dropDatabaseIfPresent,
	dropScratch,
	PROBE_RETRIES,
	PROBE_RETRY_MS,
	SCRATCH_DROP_APP_NAME,
	type Scratch,
	scratchTeardownStep,
	sweepOrphan,
} from '../../src/core/install/seed_build.ts';
import {
	acquireClusterLock,
	endLockSession,
	type LockSession,
	lineReader,
	SEED_LOCK_APP_NAME,
	settleWithin,
	teardownThenRelease,
} from '../../src/core/install/seed_build_lock.ts';
import { SEED_BUILD_MARKER_TABLE } from '../../src/core/install/seed_sources.ts';
import { assertTestDatabase } from '../../src/core/test_data/test_database_marker.ts';
import { holdSeedBuildLock } from '../helpers/seed_lock_holder.ts';

const workDir = mkdtempSync(join(tmpdir(), 'dedalo_seed_lock_gate_'));
afterAll(() => rmSync(workDir, { recursive: true, force: true }));

const ANSWERS_THEN_DEAF = `printf 't\\n4242\\n'; exec sleep 600`;
const SILENT = 'exec sleep 600';
/** Nothing listens there: every psql the build runs after the lock fails at once. */
const UNREACHABLE: DbConnDescriptor = {
	database: 'postgres',
	host: '127.0.0.1',
	port: 9,
	user: 'nobody',
	password: '',
};

/** Every fake session of the file: whatever a red leg left alive is killed after it. */
const allFakes: LockSession[] = [];
afterEach(() => {
	for (const session of allFakes.splice(0))
		if (session.exitCode === null && session.signalCode === null) session.kill('SIGKILL');
});

/** A fake lock session running `script`; `spawned` holds it for the assertions. */
function fakeSession(script: string): { spawn: () => LockSession; spawned: LockSession[] } {
	const spawned: LockSession[] = [];
	const spawn = () => {
		const session = Bun.spawn(['sh', '-c', script], {
			stdin: 'pipe',
			stdout: 'pipe',
			stderr: 'pipe',
		});
		spawned.push(session);
		allFakes.push(session);
		return session;
	};
	return { spawn, spawned };
}

/** Settled outcome (the error, or null) within `ms` — a hang is a red, never a stuck suite. */
function outcome(work: Promise<unknown>, ms: number, what: string): Promise<unknown> {
	return settleWithin(
		work.then(
			() => null,
			(error: unknown) => error,
		),
		ms,
		what,
	);
}

const sentence = (error: unknown) => (isDedaloError(error) ? (error.publicMessage ?? '') : '');

/** This process's lock sessions: [backends, of them holding an advisory lock]. */
async function ownLockSessions(): Promise<[number, number]> {
	const rows = (await sql.unsafe(
		`SELECT count(DISTINCT a.pid)::int AS sessions,
		        count(l.pid) FILTER (WHERE l.locktype = 'advisory' AND l.granted)::int AS locks
		   FROM pg_stat_activity a LEFT JOIN pg_locks l ON l.pid = a.pid
		  WHERE a.application_name = $1`,
		[SEED_LOCK_APP_NAME],
	)) as { sessions: number; locks: number }[];
	return [rows[0]?.sessions ?? -1, rows[0]?.locks ?? -1];
}

/** The session's backend is gone a moment after psql exits; poll briefly. */
async function ownLockSessionsSettled(): Promise<[number, number]> {
	for (let attempt = 0; attempt < 50; attempt++) {
		const found = await ownLockSessions();
		if (found[0] === 0) return found;
		await Bun.sleep(100);
	}
	return ownLockSessions();
}

describe('the bounds (pure)', () => {
	test('settleWithin: past its deadline a typed refusal; a stop (also an earlier one) an AbortError', async () => {
		const never = new Promise<never>(() => {});
		const late = await outcome(settleWithin(never, 50, 'x'), 5_000, 'deadline');
		expect(isDedaloError(late) && late.code).toBe('maintenance.action_failed');
		expect(sentence(late)).toContain('x: no answer within 50 ms');
		const stop = new AbortController();
		const pending = settleWithin(never, 60_000, 'x', stop.signal);
		stop.abort();
		expect(await outcome(pending, 5_000, 'stop')).toMatchObject({ name: 'AbortError' });
		const early = await outcome(settleWithin(never, 60_000, 'x', stop.signal), 1_000, 'early');
		expect(early).toMatchObject({ name: 'AbortError' });
		expect(await settleWithin(Promise.resolve(7), 50, 'x')).toBe(7);
	});

	test('lineReader: one chunk with both lines yields both; the remainder is kept', async () => {
		const stream = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(new TextEncoder().encode('t\n4242\nrest'));
				controller.close();
			},
		});
		const next = lineReader(stream.getReader());
		expect([await next(), await next(), await next(), await next()]).toEqual([
			't',
			'4242',
			'rest',
			'',
		]);
	});

	test('the end door settles on a session that never reads its stdin (killed)', async () => {
		const deaf = Bun.spawn(['sleep', '600'], { stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' });
		await settleWithin(endLockSession(deaf, 300), 5_000, 'endLockSession');
		expect(deaf.signalCode).toBe('SIGKILL');
	});
});

describe('acquire, on fake sessions', () => {
	test('both answers in one chunk: the lock and its pid are read; its release kills a deaf session', async () => {
		const fake = fakeSession(ANSWERS_THEN_DEAF);
		const lock = await settleWithin(
			acquireClusterLock(UNREACHABLE, undefined, {
				spawn: fake.spawn,
				readDeadlineMs: 2_000,
				endDeadlineMs: 300,
			}),
			5_000,
			'acquire',
		);
		expect(lock.pid).toBe('4242');
		await settleWithin(lock.release(), 5_000, 'release');
		expect(fake.spawned[0]?.signalCode).toBe('SIGKILL');
	});

	test('a silent server: refused (typed) at the read deadline; the session is ended', async () => {
		const fake = fakeSession(SILENT);
		const refusal = await outcome(
			acquireClusterLock(UNREACHABLE, undefined, {
				spawn: fake.spawn,
				readDeadlineMs: 300,
				endDeadlineMs: 300,
			}),
			5_000,
			'acquire',
		);
		expect(sentence(refusal)).toContain('no answer within 300 ms');
		expect(fake.spawned[0]?.signalCode).toBe('SIGKILL');
	});

	test('a stop while waiting for the answers: rejects with it; the session is ended', async () => {
		const fake = fakeSession(SILENT);
		const stop = new AbortController();
		setTimeout(() => stop.abort(), 100);
		const refusal = await outcome(
			acquireClusterLock(UNREACHABLE, stop.signal, {
				spawn: fake.spawn,
				readDeadlineMs: 60_000,
				endDeadlineMs: 300,
			}),
			5_000,
			'acquire',
		);
		expect(refusal).toMatchObject({ name: 'AbortError' });
		expect(fake.spawned[0]?.signalCode).toBe('SIGKILL');
	});
});

describe('the build, on fake sessions (unreachable cluster)', () => {
	test('a build failing after the lock releases it: the deaf session is killed within the bound', async () => {
		const fake = fakeSession(ANSWERS_THEN_DEAF);
		const refusal = await outcome(
			buildInstallVersion({
				conn: UNREACHABLE,
				outFile: join(workDir, 'deaf.pgsql.gz'),
				lockSession: { spawn: fake.spawn, readDeadlineMs: 2_000, endDeadlineMs: 300 },
			}),
			30_000,
			'the build',
		);
		expect(isDedaloError(refusal) && refusal.code).toBe('maintenance.action_failed');
		expect(fake.spawned[0]?.signalCode).toBe('SIGKILL');
	});

	test("a silent lock server: the operator reads the deadline, not 'an unexpected failure'", async () => {
		const fake = fakeSession(SILENT);
		const refusal = await outcome(
			buildInstallVersion({
				conn: UNREACHABLE,
				outFile: join(workDir, 'silent.pgsql.gz'),
				lockSession: { spawn: fake.spawn, readDeadlineMs: 300, endDeadlineMs: 300 },
			}),
			10_000,
			'the build',
		);
		expect(sentence(refusal)).toContain('no answer within 300 ms');
		expect(sentence(refusal)).not.toContain('unexpected failure');
		expect(fake.spawned[0]?.signalCode).toBe('SIGKILL');
	});
});

describe('the lock key and the authority of a lock', () => {
	test('a key that is not a name is refused before any session opens', async () => {
		const fake = fakeSession(ANSWERS_THEN_DEAF);
		const refusal = await outcome(
			acquireClusterLock(UNREACHABLE, undefined, { key: "x'); SELECT 1; --", spawn: fake.spawn }),
			5_000,
			'acquire',
		);
		expect(isDedaloError(refusal) && refusal.code).toBe('maintenance.action_failed');
		expect(sentence(refusal)).toContain('refusing seed compile lock key');
		expect(fake.spawned).toHaveLength(0);
	});

	test('a gate session or a gate key is never authoritative', async () => {
		const fake = fakeSession(ANSWERS_THEN_DEAF);
		const faked = await acquireClusterLock(UNREACHABLE, undefined, {
			spawn: fake.spawn,
			endDeadlineMs: 300,
		});
		expect(faked.authoritative).toBe(false);
		await faked.release();
		const scoped = await acquireClusterLock(connFromConfig(), undefined, {
			key: `seed_lock_scoped_${process.pid}`,
		});
		try {
			expect(scoped.authoritative).toBe(false);
		} finally {
			await scoped.release();
		}
	});

	test('a build under a gate lock never sweeps the cluster (the finding says so)', async () => {
		const fake = fakeSession(ANSWERS_THEN_DEAF);
		const stop = new AbortController();
		let prepared = 0;
		const refusal = await outcome(
			buildInstallVersion({
				outFile: join(workDir, 'gate_lock.pgsql.gz'),
				signal: stop.signal,
				lockSession: { spawn: fake.spawn, readDeadlineMs: 2_000, endDeadlineMs: 300 },
				prepareRelease: async () => {
					prepared++;
					stop.abort();
					return null;
				},
			}),
			30_000,
			'the gate-lock build',
		);
		expect(prepared).toBe(1); // anti-vacuity: the build got past the lock and the sweep step
		const findings = isDedaloError(refusal) ? (refusal.extend?.findings as string[]) : [];
		expect(findings).toContain('orphan sweep skipped: not the compile lock (gate lock session)');
		expect(fake.spawned[0]?.signalCode).toBe('SIGKILL');
	});
});

describe('teardown under the lock, then the release (teardownThenRelease)', () => {
	test('every step runs while the lock is held; the release comes last', async () => {
		const events: string[] = [];
		await teardownThenRelease(
			[
				{ what: 'a', run: async () => void events.push('a') },
				{ what: 'b', run: async () => void events.push('b') },
			],
			async () => void events.push('release'),
			() => events.push('failed'),
		);
		expect(events).toEqual(['a', 'b', 'release']);
	});

	test('a stalled step is reported at its deadline; a throwing one too; the lock is still released', async () => {
		const events: string[] = [];
		const failures: string[] = [];
		let stalledSignal: AbortSignal | undefined;
		const started = Date.now();
		await settleWithin(
			teardownThenRelease(
				[
					{
						what: 'stalls',
						run: (signal) => {
							stalledSignal = signal;
							return new Promise<void>(() => {});
						},
					},
					{
						what: 'throws',
						run: async () => {
							throw new Error('boom');
						},
					},
					{
						what: 'throws at once',
						run: () => {
							throw new Error('sync boom');
						},
					},
					{ what: 'after', run: async () => void events.push('after') },
				],
				async () => void events.push('release'),
				(what, error) => failures.push(`${what}: ${sentence(error) || String(error)}`),
				{ stepDeadlineMs: 200, stopGraceMs: 200 },
			),
			5_000,
			'teardown',
		);
		expect(Date.now() - started).toBeLessThan(5_000);
		expect(failures).toEqual([
			'stalls: Error. stalls: no answer within 200 ms',
			'throws: Error: boom',
			'throws at once: Error: sync boom',
		]);
		expect(events).toEqual(['after', 'release']);
		expect(stalledSignal?.aborted).toBe(true); // the stalled step's child is told to die
	});
});

/** A process that no longer runs on this host. */
function processGone(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return false;
	} catch (error) {
		return (error as { code?: string }).code === 'ESRCH';
	}
}

/** Is a `dedalo_seed_gate_<pid>_<n>` plant an earlier, killed run's? */
async function stalePlant(
	conn: DbConnDescriptor,
	name: string,
	connLimit: number,
): Promise<boolean> {
	const pid = Number(name.split('_')[3]);
	if (pid === process.pid) return false;
	if (connLimit === -2) return processGone(pid);
	const run = await runPsqlScript(
		conn,
		`SELECT created_at < now() - interval '1 hour' FROM ${SEED_BUILD_MARKER_TABLE}`,
		{ flags: ['-q', '-tA'], database: name, signal: AbortSignal.timeout(10_000) },
	);
	return run.exitCode === 0 && run.stdout.trim() === 't';
}

describe('the orphan sweep: gone, invalid, and a DROP in progress', () => {
	/** Every database these legs create: whatever a red leg left is dropped after the file. */
	const planted = new Set<string>();
	/**
	 * A killed earlier run never reached its afterAll, and these plants are off
	 * the compile sweep's pattern: sweep THEM here — marked or invalid ones only
	 * (sweepOrphan leaves an unmarked one), and only a stale run's: its marker
	 * older than an hour, or (invalid, no marker readable) its process gone.
	 */
	beforeAll(async () => {
		await assertTestDatabase('seed_build_lock_native');
		const conn = connFromConfig();
		const rows = (await sql.unsafe(
			`SELECT datname, datconnlimit FROM pg_database WHERE datname ~ '^dedalo_seed_gate_[0-9]+_[0-9]+$'`,
			[],
		)) as { datname: string; datconnlimit: number }[];
		for (const { datname, datconnlimit } of rows) {
			// Best-effort housekeeping: a plant that cannot be judged or dropped is
			// REPORTED, never a red for this file's legs (which plant their own).
			const findings: string[] = [];
			try {
				if (await stalePlant(conn, datname, datconnlimit))
					await sweepOrphan(conn, datname, findings);
				for (const finding of findings) console.warn(`[seed_build_lock_native] ${finding}`);
			} catch (error) {
				console.warn(`[seed_build_lock_native] stale plant '${datname}' left: ${String(error)}`);
			}
		}
	});
	afterAll(async () => {
		for (const name of planted)
			await sql.unsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`, []);
	});

	/** A scratch-named database name unique to this run (shards share the cluster). */
	const uniqueName = () => {
		// NOT the scratch pattern (`<prefix><digits>`): a sibling shard's sweep never
		// meets these plants; the legs point sweepOrphan at them by name.
		const name = `dedalo_seed_gate_${process.pid}_${randomInt(1_000_000_000)}`;
		planted.add(name);
		return name;
	};
	const listed = async (name: string) =>
		((await sql.unsafe('SELECT 1 FROM pg_database WHERE datname = $1', [name])) as unknown[])
			.length;

	/** The scratch DROP backends of this process (their wait events). */
	const dropping = async () =>
		(
			(await sql.unsafe(
				'SELECT wait_event_type FROM pg_stat_activity WHERE application_name = $1',
				[SCRATCH_DROP_APP_NAME],
			)) as { wait_event_type: string | null }[]
		).map((row) => row.wait_event_type);

	/**
	 * Block every DROP of `name`: a session on `postgres` (FORCE terminates only
	 * the target's sessions) holds a lock on the database object in an open
	 * transaction. Answers its end (the transaction goes with it).
	 */
	async function blockDrops(conn: DbConnDescriptor, name: string): Promise<() => Promise<void>> {
		const blocker = Bun.spawn(
			[resolvePgBinary('psql'), '--dbname=postgres', ...connArgs(conn), '-X', '-w', '-q', '-tA'],
			{ stdin: 'pipe', stdout: 'pipe', stderr: 'pipe', env: pgClientEnv(conn) },
		);
		allFakes.push(blocker);
		blocker.stdin.write(`BEGIN;\nCOMMENT ON DATABASE "${name}" IS 'gate';\nSELECT 1;\n`);
		await blocker.stdin.flush();
		const reader = blocker.stdout.getReader();
		expect(await settleWithin(lineReader(reader)(), 10_000, 'the blocker')).toBe('1');
		reader.releaseLock();
		return () => endLockSession(blocker, 2_000);
	}

	/** Mark `name` INVALID, as an interrupted DROP leaves it (the suite role is superuser). */
	async function invalidate(name: string): Promise<void> {
		await sql.unsafe('UPDATE pg_database SET datconnlimit = -2 WHERE datname = $1', [name]);
		const [row] = (await sql.unsafe('SELECT datconnlimit FROM pg_database WHERE datname = $1', [
			name,
		])) as { datconnlimit: number }[];
		expect(row?.datconnlimit).toBe(-2); // anti-vacuity: the database really is invalid
	}

	test('a listed scratch gone by the time of its probe is skipped, not a failure', async () => {
		await assertTestDatabase('seed_build_lock_native');
		const name = uniqueName();
		const findings: string[] = [];
		expect(await listed(name)).toBe(0); // anti-vacuity: the probe really meets a missing database
		expect(
			await outcome(sweepOrphan(connFromConfig(), name, findings), 30_000, 'sweep'),
		).toBeNull();
		expect(findings).toHaveLength(0);
	});

	test('RDA-702: a failure between CREATE DATABASE and the marker leaves no database, and the name builds again', async () => {
		await assertTestDatabase('seed_build_lock_native');
		const conn = connFromConfig();
		const name = uniqueName();
		let existedAtMark = -1;
		const refusal = await outcome(
			createScratch(conn, name, 'gate', async () => {
				existedAtMark = await listed(name);
				throw new Error('the marker write died');
			}),
			30_000,
			'the half-made scratch',
		);
		expect(String(refusal)).toContain('the marker write died');
		expect(existedAtMark).toBe(1);
		expect(await listed(name)).toBe(0);
		const scratch = await createScratch(conn, name, 'gate');
		expect(await outcome(dropScratch(conn, scratch), 30_000, 'drop')).toBeNull();
	});

	test('an INVALID scratch (an interrupted DROP) is dropped by the sweep, never skipped', async () => {
		await assertTestDatabase('seed_build_lock_native');
		const conn = connFromConfig();
		const name = uniqueName();
		await createScratch(conn, name, 'gate');
		await invalidate(name);
		const findings: string[] = [];
		expect(await outcome(sweepOrphan(conn, name, findings), 30_000, 'sweep')).toBeNull();
		expect(findings).toHaveLength(0);
		expect(await listed(name)).toBe(0);
	});

	test('an INVALID scratch of this run is dropped by its teardown, not reported as dropped while it stays', async () => {
		await assertTestDatabase('seed_build_lock_native');
		const conn = connFromConfig();
		const name = uniqueName();
		const scratch = await createScratch(conn, name, 'gate');
		await invalidate(name);
		expect(await outcome(dropScratch(conn, scratch), 30_000, 'drop')).toBeNull();
		expect(await listed(name)).toBe(0);
	});

	test('a probe that fails because a DROP raced it is judged by the re-list: gone = skipped, invalid = dropped, valid = fails', async () => {
		await assertTestDatabase('seed_build_lock_native');
		const conn = connFromConfig();
		const terminated = () => new Error('terminating connection due to administrator command');
		const dropped = uniqueName();
		await createScratch(conn, dropped, 'gate');
		const findings: string[] = [];
		const droppedOutcome = await outcome(
			sweepOrphan(conn, dropped, findings, async () => {
				await sql.unsafe(`DROP DATABASE "${dropped}" WITH (FORCE)`, []);
				throw terminated();
			}),
			30_000,
			'sweep (dropped)',
		);
		expect(droppedOutcome).toBeNull();
		const halfDropped = uniqueName();
		await createScratch(conn, halfDropped, 'gate');
		const invalidOutcome = await outcome(
			sweepOrphan(conn, halfDropped, findings, async () => {
				await invalidate(halfDropped);
				throw terminated();
			}),
			30_000,
			'sweep (invalid)',
		);
		expect(invalidOutcome).toBeNull();
		expect(await listed(halfDropped)).toBe(0);
		const valid = uniqueName();
		await createScratch(conn, valid, 'gate');
		let probes = 0;
		const validOutcome = await outcome(
			sweepOrphan(conn, valid, findings, async () => {
				probes++;
				throw terminated();
			}),
			30_000,
			'sweep (valid)',
		);
		expect(String(validOutcome)).toContain('terminating connection');
		expect(await listed(valid)).toBe(1); // a failure on a live database never drops it
		expect(findings).toHaveLength(0);
		// the re-judge budget is pinned: it must outlast a FORCE drop's terminate → mark-invalid gap
		expect(probes).toBe(PROBE_RETRIES + 1);
		expect(PROBE_RETRIES * PROBE_RETRY_MS).toBeGreaterThanOrEqual(2_000);
	});

	test('a stop DURING the DROP (blocked on a lock) kills its psql AND its backend; the scratch stays', async () => {
		await assertTestDatabase('seed_build_lock_native');
		const conn = connFromConfig();
		const scratch = await createScratch(conn, uniqueName(), 'gate');
		const unblock = await blockDrops(conn, scratch.name);
		try {
			const stop = new AbortController();
			const pending = outcome(dropScratch(conn, scratch, stop.signal), 20_000, 'the stopped DROP');
			let waits: (string | null)[] = [];
			for (let poll = 0; poll < 200 && !waits.includes('Lock'); poll++) {
				await Bun.sleep(25);
				waits = await dropping();
			}
			expect(waits).toContain('Lock'); // anti-vacuity: the DROP really is waiting
			const stoppedAt = Date.now();
			stop.abort();
			const result = await pending;
			expect(isDedaloError(result) || result instanceof Error).toBe(true);
			expect(sentence(result)).not.toContain('no answer within'); // settled by the stop, not the gate bound
			expect(Date.now() - stoppedAt).toBeLessThan(5_000);
			expect(await dropping()).toHaveLength(0); // no backend left waiting to DROP later
		} finally {
			await unblock();
		}
		await Bun.sleep(200);
		expect(await listed(scratch.name)).toBe(1); // the stopped DROP never happened
	});

	test('a teardown step stopped at its deadline finishes its cleanup UNDER the lock: no DROP backend at release', async () => {
		await assertTestDatabase('seed_build_lock_native');
		const conn = connFromConfig();
		const scratch = await createScratch(conn, uniqueName(), 'gate');
		const unblock = await blockDrops(conn, scratch.name);
		let atRelease = null as (string | null)[] | null;
		let sawWaiting = false;
		const failures: string[] = [];
		try {
			const teardown = teardownThenRelease(
				[scratchTeardownStep(conn, scratch)],
				async () => {
					atRelease = await dropping();
				},
				(what) => failures.push(what),
				{ stepDeadlineMs: 3_000, stopGraceMs: 15_000 },
			);
			// While the step runs: its DROP backend must be SEEN waiting, or an empty
			// list at release proves nothing (a DROP that never started leaves none).
			// Bounded (~5 s); the teardown's settle is observed even if the poll throws.
			const settled = teardown.then(
				() => null,
				(error: unknown) => error,
			);
			// The teardown's settle is awaited whether or not the poll threw; a teardown
			// failure wins over the poll's own error (thrown after the settle, never from
			// a `finally`).
			let pollError: { error: unknown } | null = null;
			try {
				for (let poll = 0; poll < 200 && atRelease === null && !sawWaiting; poll++) {
					sawWaiting = (await dropping()).includes('Lock');
					if (!sawWaiting) await Bun.sleep(25);
				}
			} catch (error) {
				pollError = { error };
			}
			const failure = await settleWithin(settled, 30_000, 'the teardown');
			if (failure !== null) throw failure;
			if (pollError !== null) throw pollError.error;
		} finally {
			await unblock();
		}
		expect(sawWaiting).toBe(true); // anti-vacuity: the DROP really was waiting under the step
		expect(failures).toEqual([`drop the scratch database '${scratch.name}'`]); // the deadline really hit
		expect(atRelease).not.toBeNull(); // the release ran and looked
		expect(atRelease ?? ['unseen']).toHaveLength(0); // the stopped DROP's backend was already terminated
		await Bun.sleep(200);
		expect(await listed(scratch.name)).toBe(1);
	});

	test('a stopped teardown kills the DROP: rejects at once, the scratch stays, no DROP left running', async () => {
		await assertTestDatabase('seed_build_lock_native');
		const conn = connFromConfig();
		const stopped = AbortSignal.abort();
		const doors: [string, (scratch: Scratch) => Promise<void>][] = [
			['the teardown step', (scratch) => scratchTeardownStep(conn, scratch).run(stopped)],
			['dropScratch', (scratch) => dropScratch(conn, scratch, stopped)],
			['the DROP itself', (scratch) => dropDatabaseIfPresent(conn, scratch.name, 'drop', stopped)],
		];
		for (const [door, drop] of doors) {
			const scratch = await createScratch(conn, uniqueName(), 'gate');
			const started = Date.now();
			const result = await outcome(drop(scratch), 10_000, door);
			expect(result, door).not.toBeNull(); // rejected: the psql was killed, not waited for
			expect(Date.now() - started, door).toBeLessThan(5_000);
			expect(await listed(scratch.name), door).toBe(1);
			const running = (await sql.unsafe(
				`SELECT 1 FROM pg_stat_activity WHERE query ILIKE $1 AND pid <> pg_backend_pid()`,
				[`%DROP DATABASE%${scratch.name}%`],
			)) as unknown[];
			expect(running, door).toHaveLength(0);
		}
	});

	test('a DROP that fails on an INVALID scratch is reported, never taken for done', async () => {
		await assertTestDatabase('seed_build_lock_native');
		const conn = connFromConfig();
		const name = uniqueName();
		const scratch = await createScratch(conn, name, 'gate');
		await invalidate(name);
		// A template cannot be dropped: the DROP fails and the database stays, invalid.
		await sql.unsafe('UPDATE pg_database SET datistemplate = true WHERE datname = $1', [name]);
		try {
			const refusal = await outcome(dropScratch(conn, scratch), 30_000, 'drop');
			expect(sentence(refusal)).toContain('drop the scratch database');
			expect(await listed(name)).toBe(1);
		} finally {
			await sql.unsafe('UPDATE pg_database SET datistemplate = false WHERE datname = $1', [name]);
		}
	});

	test('an orphan the sweep cannot drop is refused naming the by-hand DROP', async () => {
		await assertTestDatabase('seed_build_lock_native');
		const conn = connFromConfig();
		const name = uniqueName();
		await createScratch(conn, name, 'gate');
		await invalidate(name);
		await sql.unsafe('UPDATE pg_database SET datistemplate = true WHERE datname = $1', [name]);
		try {
			const refusal = await outcome(sweepOrphan(conn, name, []), 30_000, 'sweep');
			expect(sentence(refusal)).toContain(
				`drop it by hand as a superuser: DROP DATABASE "${name}" WITH (FORCE)`,
			);
		} finally {
			await sql.unsafe('UPDATE pg_database SET datistemplate = false WHERE datname = $1', [name]);
		}
	});

	test('sweeping a marked scratch while its own run drops it: neither fails nor reports', async () => {
		await assertTestDatabase('seed_build_lock_native');
		const conn = connFromConfig();
		let overlapped = 0;
		// The drop starts at a different moment of the sweep each round, so some
		// round lands while the probe is connected (DROP … WITH (FORCE) terminates
		// it) and some while the DROP holds the database invalid.
		for (let round = 0; round < 24; round++) {
			const name = uniqueName();
			const scratch = await createScratch(conn, name, 'gate');
			const findings: string[] = [];
			let sweepEnded = Number.POSITIVE_INFINITY;
			const sweep = sweepOrphan(conn, name, findings).finally(() => {
				sweepEnded = performance.now();
			});
			await Bun.sleep((round % 12) * 4);
			const dropStarted = performance.now();
			const settled = await Promise.allSettled([dropScratch(conn, scratch), sweep]);
			if (dropStarted < sweepEnded) overlapped++;
			const reasons = settled.map((result) =>
				result.status === 'rejected' ? sentence(result.reason) || String(result.reason) : 'ok',
			);
			expect(reasons, `round ${round}`).toEqual(['ok', 'ok']);
			expect(findings, `round ${round}`).toHaveLength(0);
			expect(await listed(name), `round ${round}`).toBe(0);
		}
		expect(overlapped).toBeGreaterThan(0); // anti-vacuity: the two really ran at once
	}, 240_000);
});

describe('the build tears down UNDER the lock (the call site)', () => {
	test('a build failing after its scratch exists: the scratch is gone before the lock session ends', async () => {
		await assertTestDatabase('seed_build_lock_native');
		const conn = connFromConfig();
		// `<pid><six random digits>` (seed_build.ts scratchName).
		const scratchPattern = `^dedalo_seed_build_${process.pid}[0-9]{6}$`;
		let scratchName = '';
		const seenAtRelease = join(workDir, 'seen_at_release');
		const psql = [resolvePgBinary('psql'), '--dbname=postgres', ...connArgs(conn), '-X', '-tA']
			.map((arg) => `'${arg.replaceAll("'", `'\\''`)}'`)
			.join(' ');
		// Answers, skips acquire's own two lines, then at the release's first line
		// (the unlock) records whether the compile scratch still exists, then turns
		// deaf (the release kills it).
		const script = `printf 't\\n4242\\n'; read lock_call; read pid_call; read unlock; ${psql} -c "SELECT count(*) FROM pg_database WHERE datname ~ '${scratchPattern}'" > '${seenAtRelease}'; exec sleep 600`;
		const spawned: LockSession[] = [];
		const spawn = () => {
			const session = Bun.spawn(['sh', '-c', script], {
				stdin: 'pipe',
				stdout: 'pipe',
				stderr: 'pipe',
				env: pgClientEnv(conn),
			});
			spawned.push(session);
			allFakes.push(session);
			return session;
		};
		const refusal = await outcome(
			buildInstallVersion({
				outFile: join(workDir, 'teardown_order.pgsql.gz'),
				lockSession: { spawn, readDeadlineMs: 5_000, endDeadlineMs: 5_000 },
				onStep: (line) => {
					const named = /into '(dedalo_seed_build_\d+)'/.exec(line)?.[1];
					if (named === undefined) return;
					scratchName = named;
					throw new Error('stop once the scratch exists');
				},
			}),
			120_000,
			'the build',
		);
		expect(isDedaloError(refusal) && refusal.code).toBe('maintenance.action_failed');
		expect(scratchName).toMatch(new RegExp(scratchPattern));
		expect(readFileSync(seenAtRelease, 'utf8').trim()).toBe('0'); // the scratch was dropped first
		expect(spawned[0]?.signalCode).toBe('SIGKILL');
		const left = (await sql.unsafe('SELECT 1 FROM pg_database WHERE datname = $1', [
			scratchName,
		])) as unknown[];
		expect(left).toHaveLength(0);
	}, 150_000);
});

describe('the compile lock on the real cluster', () => {
	test('an aborted signal refuses before any session opens (the lock held elsewhere)', async () => {
		const key = `seed_lock_gate_${process.pid}`;
		const holder = await holdSeedBuildLock(connFromConfig(), 'try', key);
		try {
			expect(holder.answer).toBe('t'); // anti-vacuity: a session would be refused as "held"
			const stop = new AbortController();
			stop.abort();
			let prepared = 0;
			const refusal = await outcome(
				buildInstallVersion({
					outFile: join(workDir, 'aborted.pgsql.gz'),
					signal: stop.signal,
					lockSession: { key },
					prepareRelease: async () => {
						prepared++;
						return null;
					},
				}),
				20_000,
				'the aborted build',
			);
			expect(sentence(refusal)).toContain('stopped');
			expect(sentence(refusal)).not.toContain('advisory lock held');
			expect(prepared).toBe(0);
			expect(await ownLockSessions()).toEqual([0, 0]);
		} finally {
			await holder.release();
		}
	});

	test('a stop mid-run (under the lock) rejects within a bound; no session, no lock left', async () => {
		const out = join(workDir, 'stopped.pgsql.gz');
		// A MARKED orphan on the real scratch pattern: the authoritative build must sweep
		// it (a killed run leaving it is harmless — the next real compile sweeps it).
		await assertTestDatabase('seed_build_lock_native');
		const orphan = `dedalo_seed_verify_8${process.pid}${randomInt(1_000_000_000)}`;
		await createScratch(connFromConfig(), orphan, 'gate orphan');
		let seenUnderLock: [number, number] = [-1, -1];
		let refusal: unknown = null;
		// The real key is cluster-wide: a sibling shard's compile may hold it for minutes.
		const until = Date.now() + 300_000;
		do {
			const stop = new AbortController();
			refusal = await outcome(
				buildInstallVersion({
					outFile: out,
					signal: stop.signal,
					prepareRelease: async () => {
						seenUnderLock = await ownLockSessions();
						stop.abort();
						return null;
					},
				}),
				20_000,
				'the stopped build',
			);
			if (!sentence(refusal).includes('advisory lock held')) break;
			await Bun.sleep(2_000);
		} while (Date.now() < until);
		expect(seenUnderLock).toEqual([1, 1]); // anti-vacuity: the gate sees this process's lock
		// the production shape (real key, engine session) is AUTHORITATIVE: the orphan sweep ran
		const findings = isDedaloError(refusal) ? ((refusal.extend?.findings as string[]) ?? []) : [];
		expect(isDedaloError(refusal)).toBe(true);
		expect(findings.filter((line) => line.startsWith('orphan sweep skipped'))).toHaveLength(0);
		const steps = isDedaloError(refusal) ? ((refusal.extend?.steps as string[]) ?? []) : [];
		expect(steps.filter((line) => line.startsWith('orphan sweep:'))).toHaveLength(1);
		const orphanLeft = (await sql.unsafe('SELECT 1 FROM pg_database WHERE datname = $1', [
			orphan,
		])) as unknown[];
		expect(orphanLeft).toHaveLength(0); // the sweep RAN: the planted orphan is gone
		expect(sentence(refusal)).toContain('stopped');
		expect(await ownLockSessionsSettled()).toEqual([0, 0]);
		expect(() => readFileSync(out)).toThrow();
	}, 330_000);
});
