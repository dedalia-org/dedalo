/**
 * THE SEED COMPILE LOCK ALWAYS ENDS (seed_build_lock.ts).
 *
 * CI 2026-12-04: a build handed an already-aborted signal TOOK the cluster-wide
 * lock, failed at its first phase, and its release waited on a psql that never
 * exited — 87 min, every shard sharing the cluster blocked behind it. The legs:
 *
 *  - the end door settles on a session that never reads its stdin (killed past
 *    the deadline) — the old `stdin.end(); await exited` hangs here;
 *  - an aborted signal refuses BEFORE any session opens: with the lock held
 *    elsewhere the refusal is the stop, never "advisory lock held";
 *  - a stop mid-run (inside prepareRelease, under the lock — seen holding it)
 *    rejects within a bound and leaves no session and no lock of this process.
 *
 * The lock session is found by its application_name (`dedalo_seed_lock_<pid>`):
 * other shards' compiles on the same cluster are not this process's.
 */

import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sql } from '../../src/core/db/postgres.ts';
import { isDedaloError } from '../../src/core/errors/index.ts';
import { connFromConfig } from '../../src/core/install/pg_exec.ts';
import { buildInstallVersion } from '../../src/core/install/seed_build.ts';
import {
	endLockSession,
	SEED_LOCK_APP_NAME,
	settleWithin,
} from '../../src/core/install/seed_build_lock.ts';
import { holdSeedBuildLock } from '../helpers/seed_lock_holder.ts';

const workDir = mkdtempSync(join(tmpdir(), 'dedalo_seed_lock_gate_'));
afterAll(() => rmSync(workDir, { recursive: true, force: true }));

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
	test('settleWithin rejects past its deadline, and on a stop', async () => {
		const never = new Promise<never>(() => {});
		await expect(settleWithin(never, 50, 'x')).rejects.toThrow('no answer within 50 ms');
		const stop = new AbortController();
		const pending = settleWithin(never, 60_000, 'x', stop.signal);
		stop.abort(new Error('stopped here'));
		await expect(pending).rejects.toThrow('stopped here');
		expect(await settleWithin(Promise.resolve(7), 50, 'x')).toBe(7);
	});

	test('the end door settles on a session that never reads its stdin (killed)', async () => {
		const deaf = Bun.spawn(['sleep', '600'], { stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' });
		const started = Date.now();
		await settleWithin(endLockSession(deaf, 300), 5_000, 'endLockSession');
		expect(Date.now() - started).toBeLessThan(5_000);
		expect(deaf.signalCode).toBe('SIGKILL');
	});
});

describe('the compile lock on the real cluster', () => {
	test('an aborted signal refuses before any session opens (the lock held elsewhere)', async () => {
		const holder = await holdSeedBuildLock(connFromConfig(), 'try');
		try {
			expect(holder.answer).toBe('t'); // anti-vacuity: a session would be refused as "held"
			const stop = new AbortController();
			stop.abort();
			let prepared = 0;
			const refusal = await settleWithin(
				buildInstallVersion({
					outFile: join(workDir, 'aborted.pgsql.gz'),
					signal: stop.signal,
					prepareRelease: async () => {
						prepared++;
						return null;
					},
				}).then(
					() => null,
					(error: unknown) => error,
				),
				20_000,
				'the aborted build',
			);
			const sentence = isDedaloError(refusal) ? (refusal.publicMessage ?? '') : '';
			expect(sentence).toContain('stopped');
			expect(sentence).not.toContain('advisory lock held');
			expect(prepared).toBe(0);
			expect(await ownLockSessions()).toEqual([0, 0]);
		} finally {
			await holder.release();
		}
	});

	test('a stop mid-run (under the lock) rejects within a bound; no session, no lock left', async () => {
		const stop = new AbortController();
		const out = join(workDir, 'stopped.pgsql.gz');
		let seenUnderLock: [number, number] = [-1, -1];
		const started = Date.now();
		const refusal = await settleWithin(
			buildInstallVersion({
				outFile: out,
				signal: stop.signal,
				prepareRelease: async () => {
					seenUnderLock = await ownLockSessions();
					stop.abort();
					return null;
				},
			}).then(
				() => null,
				(error: unknown) => error,
			),
			20_000,
			'the stopped build',
		);
		expect(seenUnderLock).toEqual([1, 1]); // anti-vacuity: the gate sees this process's lock
		expect(isDedaloError(refusal) ? refusal.publicMessage : '').toContain('stopped');
		expect(Date.now() - started).toBeLessThan(20_000);
		expect(await ownLockSessionsSettled()).toEqual([0, 0]);
		expect(() => readFileSync(out)).toThrow();
	});
});
