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
		['bun', 'run', CHILD, base, database, table, goFile, String(FIRST_ID), String(KEYS), role],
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
	}, 120_000);
});
