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

import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sql } from '../../src/core/db/postgres.ts';
import { isDedaloError } from '../../src/core/errors/index.ts';
import { connFromConfig, type DbConnDescriptor } from '../../src/core/install/pg_exec.ts';
import {
	buildInstallVersion,
	createScratch,
	dropScratch,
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

	test('a gate session or a gate key is never authoritative; the engine session on the real key is', async () => {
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
		const started = Date.now();
		await settleWithin(
			teardownThenRelease(
				[
					{ what: 'stalls', run: () => new Promise<void>(() => {}) },
					{
						what: 'throws',
						run: async () => {
							throw new Error('boom');
						},
					},
					{ what: 'after', run: async () => void events.push('after') },
				],
				async () => void events.push('release'),
				(what, error) => failures.push(`${what}: ${sentence(error) || String(error)}`),
				200,
			),
			5_000,
			'teardown',
		);
		expect(Date.now() - started).toBeLessThan(5_000);
		expect(failures).toEqual([
			'stalls: Error. stalls: no answer within 200 ms',
			'throws: Error: boom',
		]);
		expect(events).toEqual(['after', 'release']);
	});
});

describe('the orphan sweep meets a DROP in progress (two runs, one scratch)', () => {
	test('a listed scratch gone by the time of its probe is skipped, not a failure', async () => {
		await assertTestDatabase('seed_build_lock_native');
		const name = `dedalo_seed_verify_9${process.pid}99`;
		const findings: string[] = [];
		const gone = (await sql.unsafe('SELECT 1 FROM pg_database WHERE datname = $1', [
			name,
		])) as unknown[];
		expect(gone).toHaveLength(0); // anti-vacuity: the probe really meets a missing database
		expect(
			await outcome(sweepOrphan(connFromConfig(), name, findings), 30_000, 'sweep'),
		).toBeNull();
		expect(findings).toHaveLength(0);
	});

	test('sweeping a marked scratch while its own run drops it: neither fails nor reports', async () => {
		await assertTestDatabase('seed_build_lock_native');
		const conn = connFromConfig();
		// The drop starts at a different moment of the sweep's probe each round, so
		// some round lands while the probe is connected (DROP … WITH (FORCE)
		// terminates it) and some while the DROP holds the database invalid.
		for (let round = 0; round < 24; round++) {
			const name = `dedalo_seed_verify_9${process.pid}${round}`;
			const scratch = await createScratch(conn, name, 'gate');
			const findings: string[] = [];
			const sweep = sweepOrphan(conn, name, findings);
			await Bun.sleep((round % 12) * 4);
			const settled = await Promise.allSettled([dropScratch(conn, scratch), sweep]);
			const reasons = settled.map((result) =>
				result.status === 'rejected' ? sentence(result.reason) || String(result.reason) : 'ok',
			);
			expect(reasons, `round ${round}`).toEqual(['ok', 'ok']);
			expect(findings, `round ${round}`).toHaveLength(0);
			const left = (await sql.unsafe('SELECT 1 FROM pg_database WHERE datname = $1', [
				name,
			])) as unknown[];
			expect(left, `round ${round}`).toHaveLength(0);
		}
	}, 240_000);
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
		expect(sentence(refusal)).toContain('stopped');
		expect(await ownLockSessionsSettled()).toEqual([0, 0]);
		expect(() => readFileSync(out)).toThrow();
	}, 330_000);
});
