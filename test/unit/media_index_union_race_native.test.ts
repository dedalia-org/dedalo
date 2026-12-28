/**
 * RCY-094 / RCX-061 — THE pub/ UNION RECOMPUTE IS SERIALIZED ACROSS PROCESSES
 * (media_index.ts, "THE UNION LOCK"). Record K published in db1 AND db2; runner X (db1)
 * and runner Y (db2) — two SEPARATE processes, each holding only its own `sql:<db>`
 * fence — unpublish it at once. Without a cross-process lock X can read Y's
 * `dbs/db2/…/K` before Y unlinks it, Y then unlinks `pub/K`, and X touches `pub/K`
 * back: pub/K with no dbs/ truth, the unpublished record's media served anonymously
 * (and mirrored to the copy hosts) until the next media_index reconcile.
 *
 * Two real `bun` processes (test/helpers/media_index_union_race_child.ts) run the REAL
 * door over the same keys. The harness forces the bad interleaving on every key (X's
 * `pub/` check is slow and signals; Y unpublishes inside that gap — see the child), so
 * the gate is deterministic, not a dice roll. The OUTCOME is read from the store: every
 * pub/ marker must be backed by a dbs/ marker (here: none survives).
 *
 * WRITES: a temp marker store only (the children take the same temp base). No database.
 */

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { holdFileLock } from '../../src/core/files/atomic_json.ts';
import {
	applyTableState,
	diffMediaIndex,
	overrideMediaIndexBaseForTests,
	overrideMediaIndexUnionLockBoundForTests,
	overrideMediaIndexUnionWindowForTests,
} from '../../src/diffusion/targets/mediastore/media_index.ts';

const CHILD = join(import.meta.dir, '..', 'helpers', 'media_index_union_race_child.ts');
const FIRST_ID = 1;
const KEYS = 60;

let base: string;

beforeEach(async () => {
	base = await fs.mkdtemp(join(tmpdir(), 'dedalo_ts_media_index_race_'));
});

afterEach(async () => {
	await fs.rm(base, { recursive: true, force: true });
});

async function plantPublishedTwice(): Promise<void> {
	for (const dir of ['dbs/db1/t1', 'dbs/db2/t2', 'pub']) {
		await fs.mkdir(join(base, dir), { recursive: true });
	}
	for (let id = FIRST_ID; id < FIRST_ID + KEYS; id++) {
		const key = `test3_${id}`;
		await fs.writeFile(join(base, 'dbs/db1/t1', key), '');
		await fs.writeFile(join(base, 'dbs/db2/t2', key), '');
		await fs.writeFile(join(base, 'pub', key), '');
	}
}

function spawnRunner(database: string, table: string, goFile: string, role: 'slow' | 'paced') {
	return Bun.spawn(
		[
			process.execPath,
			'run',
			CHILD,
			base,
			database,
			table,
			goFile,
			String(FIRST_ID),
			String(KEYS),
			role,
		],
		{ stdout: 'pipe', stderr: 'pipe', env: process.env },
	);
}

async function finished(child: ReturnType<typeof spawnRunner>): Promise<string> {
	const [stdout, stderr, code] = await Promise.all([
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
		child.exited,
	]);
	if (code !== 0) throw new Error(`race child exited ${code}: ${stderr.slice(-2000)}`);
	return stdout;
}

describe('media_index: the pub/ union recompute is serialized across processes', () => {
	test('two runners on two databases unpublishing the same keys at once leave NO pub/ marker without dbs/ truth', async () => {
		await plantPublishedTwice();
		// The truth and the markers exist before the race: their absence after it is the runners' work.
		for (const dir of ['dbs/db1/t1', 'dbs/db2/t2', 'pub']) {
			expect((await fs.readdir(join(base, dir))).length, dir).toBeGreaterThan(0);
		}
		const goFile = join(base, 'go');
		const runners = [
			spawnRunner('db1', 't1', goFile, 'slow'),
			spawnRunner('db2', 't2', goFile, 'paced'),
		];
		await fs.writeFile(goFile, '');
		const outputs = await Promise.all(runners.map(finished));
		for (const out of outputs) expect(out).toContain('RACE_DONE');

		// Both did their work: no dbs/ truth is left for any key …
		expect(await fs.readdir(join(base, 'dbs/db1/t1'))).toEqual([]);
		expect(await fs.readdir(join(base, 'dbs/db2/t2'))).toEqual([]);
		// … so no pub/ marker may survive (each one is an unpublished record served).
		const orphans = await fs.readdir(join(base, 'pub'));
		expect(orphans.length).toBe(0);
		for (let id = FIRST_ID; id < FIRST_ID + KEYS; id++) {
			expect(orphans, `record ${id} is still served`).not.toContain(`test3_${id}`);
		}
	}, 120_000);
});

describe('media_index: a union-lock timeout leaves the dbs/ truth the reconcile heals from', () => {
	test('publish under a held union lock → target_busy, dbs/ marker written, pub/ absent and owed by the diff', async () => {
		overrideMediaIndexBaseForTests(base);
		overrideMediaIndexUnionLockBoundForTests(40);
		await fs.mkdir(base, { recursive: true });
		const held = holdFileLock(join(base, '.union.lock'));
		expect(held).not.toBeNull();
		try {
			let caught: unknown;
			try {
				await applyTableState('db1', 't1', 'test3', [7], []);
			} catch (error) {
				caught = error;
			}
			expect((caught as { code?: string } | undefined)?.code).toBe('diffusion.target_busy');
			// The ground truth landed; the union did not (no recompute ran).
			expect(await fs.readdir(join(base, 'dbs/db1/t1'))).toEqual(['test3_7']);
			expect(await fs.readdir(join(base, 'pub')).catch(() => [])).toHaveLength(0);
			// The periodic reconcile's diff now owes it — healable, not lost.
			expect((await diffMediaIndex())?.toAdd).toEqual(['test3_7']);
		} finally {
			held?.release();
			overrideMediaIndexUnionLockBoundForTests(null);
			overrideMediaIndexBaseForTests(null);
		}
		// Control: lock free → a call lands both halves for ITS key; test3_7 stays owed
		// to the reconcile (a batch recomputes only the keys it touched).
		overrideMediaIndexBaseForTests(base);
		try {
			await applyTableState('db1', 't1', 'test3', [8], []);
			expect(await fs.readdir(join(base, 'pub'))).toEqual(['test3_8']);
			expect((await diffMediaIndex())?.toAdd).toEqual(['test3_7']);
		} finally {
			overrideMediaIndexBaseForTests(null);
		}
	});
});

describe('RCZ-182: the union lock is held per WINDOW of keys, never for a whole batch', () => {
	test('a one-record publish takes the lock between the windows of a big unpublish, inside its bound', async () => {
		const BIG = 3000;
		const BOUND_MS = 600;
		const ids = Array.from({ length: BIG }, (_, i) => i + 1);
		overrideMediaIndexBaseForTests(base);
		try {
			await applyTableState('db1', 't1', 'test3', ids, []); // published: the unpublish has work
			overrideMediaIndexUnionWindowForTests(50);
			overrideMediaIndexUnionLockBoundForTests(BOUND_MS);
			const startedAt = Date.now();
			let bigDoneAt = 0;
			const big = applyTableState('db1', 't1', 'test3', [], ids).then((result) => {
				bigDoneAt = Date.now();
				return result;
			});
			// wait until the big batch HOLDS the union lock (its recompute phase began)
			const lockFile = join(base, '.union.lock');
			for (let tries = 0; ; tries++) {
				const probe = holdFileLock(lockFile);
				if (probe === null) break;
				probe.release();
				// a throw, not an expect: how often it polls is the machine's speed
				if (tries >= 20_000) throw new Error('the big batch never took the union lock');
				await Bun.sleep(1);
			}
			let singleDoneAt = 0;
			const single = await applyTableState('db2', 't2', 'test3', [900001], []).then((result) => {
				singleDoneAt = Date.now();
				return result;
			});
			expect(single.applied).toBe(1); // never diffusion.target_busy
			expect((await big).applied).toBe(BIG);
			// non-vacuity: the big batch outlasted the waiter's bound, so ONE hold would have timed it out
			expect(bigDoneAt - startedAt).toBeGreaterThan(BOUND_MS);
			expect(singleDoneAt).toBeLessThan(bigDoneAt); // it got in between windows
			expect(await fs.readdir(join(base, 'pub'))).toEqual(['test3_900001']);
		} finally {
			overrideMediaIndexUnionWindowForTests(null);
			overrideMediaIndexUnionLockBoundForTests(null);
			overrideMediaIndexBaseForTests(null);
		}
	}, 60_000);
});
