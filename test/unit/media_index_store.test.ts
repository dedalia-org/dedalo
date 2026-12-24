/**
 * Native media_index marker store (S2-31 port — oracle:
 * v7_php_frozen/master_dedalo/diffusion/api/v1/lib/media_index.ts + its
 * test/media_index.test.ts). The .publication/ filesystem allowlist the web
 * server stats to authorize anonymous media access:
 *
 *   pub/{section_tipo}_{section_id}   union across all dbs/tables
 *   dbs/{db}/{table}/{key}            ground truth per publication target
 *   auth/{cookie}                     PHP-owned, NEVER touched here
 *
 * Everything runs against a per-test temp dir via the guarded
 * overrideMediaIndexBaseForTests seam — no real media tree, no MariaDB
 * (rebuild's SELECT is injected through its fetchIds test seam).
 */
// MIGRATED TO THE GENERIC `test` TLD, 2026-08-19: every install tipo this gate
// spelled is now its generic twin (sections on the `test` TLD, storing in
// matrix_test). A pure rename — the tipo is an identifier in a path, a filename
// or a locator here, so no corpus and no DB round-trip were added.

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sql } from '../../src/core/db/postgres.ts';
import { MARKER_COUNT_CAP } from '../../src/core/media/protection.ts';
import { MEDIA_INDEX_RECONCILE } from '../../src/diffusion/api/reconcile.ts';
import {
	applyTableState,
	getMediaIndexStatus,
	makeMarkerKey,
	overrideMediaIndexBaseForTests,
	rebuildMediaIndexStore,
	reconcileMediaIndex,
	validateRebuildTargets,
} from '../../src/diffusion/targets/mediastore/media_index.ts';

let base: string;

async function fileExists(path: string): Promise<boolean> {
	try {
		await fs.access(path);
		return true;
	} catch {
		return false;
	}
}

beforeEach(async () => {
	base = await fs.mkdtemp(join(tmpdir(), 'dedalo_ts_media_index_'));
	overrideMediaIndexBaseForTests(base);
});

afterEach(async () => {
	overrideMediaIndexBaseForTests(null);
	await fs.rm(base, { recursive: true, force: true });
});

describe('media_index marker store (S2-31 native port)', () => {
	test('makeMarkerKey validates the {tipo}_{id} grammar', () => {
		expect(makeMarkerKey('test3', 90001)).toBe('test3_90001');
		expect(makeMarkerKey('test3', '90001')).toBe('test3_90001');
		expect(makeMarkerKey('../evil', 1)).toBeNull();
		expect(makeMarkerKey('test3', 'DROP TABLE')).toBeNull();
		expect(makeMarkerKey('', 1)).toBeNull();
	});

	test('publish touches dbs/ ground truth + pub/ union; unpublish removes both', async () => {
		const applied = await applyTableState('web_db', 'test3_table', 'test3', [90001, 90002], []);
		expect(applied).toEqual({ applied: 2, skipped: [] });
		expect(await fileExists(join(base, 'dbs/web_db/test3_table/test3_90001'))).toBe(true);
		expect(await fileExists(join(base, 'pub/test3_90001'))).toBe(true);
		expect(await fileExists(join(base, 'pub/test3_90002'))).toBe(true);

		const removed = await applyTableState('web_db', 'test3_table', 'test3', [], [90001]);
		expect(removed.applied).toBe(1);
		expect(await fileExists(join(base, 'dbs/web_db/test3_table/test3_90001'))).toBe(false);
		expect(await fileExists(join(base, 'pub/test3_90001'))).toBe(false);
		// the sibling id is untouched
		expect(await fileExists(join(base, 'pub/test3_90002'))).toBe(true);
	});

	test('pub/ union survives while ANY other table still publishes the key', async () => {
		await applyTableState('web_db', 'table_a', 'test3', [7], []);
		await applyTableState('other_db', 'table_b', 'test3', [7], []);

		await applyTableState('web_db', 'table_a', 'test3', [], [7]);
		// still published through other_db/table_b
		expect(await fileExists(join(base, 'pub/test3_7'))).toBe(true);

		await applyTableState('other_db', 'table_b', 'test3', [], [7]);
		expect(await fileExists(join(base, 'pub/test3_7'))).toBe(false);
	});

	test('scratch tables (dedalo_ts_*) never touch the allowlist — markers only ever widen access', async () => {
		const result = await applyTableState('web_db', 'dedalo_ts_test_writer', 'test3', [1], []);
		expect(result).toEqual({ applied: 0, skipped: [] });
		expect(await fileExists(join(base, 'pub/test3_1'))).toBe(false);
		expect(await fileExists(join(base, 'dbs/web_db/dedalo_ts_test_writer'))).toBe(false);
	});

	test('invalid keys are skipped, never thrown; invalid db/table names refuse the call', async () => {
		const result = await applyTableState('web_db', 't', 'test3', [1, 'DROP'], []);
		expect(result.applied).toBe(1);
		expect(result.skipped).toEqual(['test3_DROP']);

		const bad = await applyTableState('../escape', 't', 'test3', [1], []);
		expect(bad).toEqual({ applied: 0, skipped: ['invalid db/table name: ../escape.t'] });
		expect(await fileExists(join(base, 'pub/test3_1'))).toBe(true); // from the first call only
	});

	test('disabled store (no media path) is a total no-op', async () => {
		overrideMediaIndexBaseForTests(null);
		// config.media.rootPath may be set in this dev env — only assert the
		// no-op contract when the feature is actually off.
		const status = await getMediaIndexStatus();
		if (!status.enabled) {
			expect(await applyTableState('db', 't', 'test3', [1], [])).toEqual({
				applied: 0,
				skipped: [],
			});
			expect(await reconcileMediaIndex()).toBeNull();
		}
	});

	test('reconcile heals pub/ from the dbs/ ground truth in both directions', async () => {
		// ground truth: one real marker; pub/: one stale + missing the real one
		await fs.mkdir(join(base, 'dbs/web_db/t'), { recursive: true });
		await fs.writeFile(join(base, 'dbs/web_db/t/test3_1'), '');
		await fs.mkdir(join(base, 'pub'), { recursive: true });
		await fs.writeFile(join(base, 'pub/test3_999'), '');

		const healed = await reconcileMediaIndex();
		expect(healed).toEqual({ added: 1, removed: 1 });
		expect(await fileExists(join(base, 'pub/test3_1'))).toBe(true);
		expect(await fileExists(join(base, 'pub/test3_999'))).toBe(false);
	});

	test('the reconcile APPLY holds every marker database’s publication-target fence: nothing is healed while a writer holds one (DIFF-2)', async () => {
		await fs.mkdir(join(base, 'dbs/web_db/t'), { recursive: true });
		await fs.writeFile(join(base, 'dbs/web_db/t/test3_7'), '');
		// The fence key is the cross-door contract (jobs/target_fence.ts):
		// (17580002, hashtext('sql:<database>')), held from ANOTHER session.
		const connection = await sql.reserve();
		const lockArgs = [17580002, 'sql:web_db'];
		let healedWhileHeld = true;
		let pending: Promise<unknown> | null = null;
		try {
			await connection.unsafe('SELECT pg_advisory_lock($1::int, hashtext($2))', lockArgs);
			pending = MEDIA_INDEX_RECONCILE.run({ apply: true });
			await Bun.sleep(1_000);
			healedWhileHeld = await fileExists(join(base, 'pub/test3_7'));
		} finally {
			await connection.unsafe('SELECT pg_advisory_unlock($1::int, hashtext($2))', lockArgs);
			connection.release();
		}
		await pending;
		expect(healedWhileHeld, 'the apply wrote pub/ while a writer held a marker database').toBe(
			false,
		);
		expect(await fileExists(join(base, 'pub/test3_7'))).toBe(true);
	}, 30_000);

	test('auth/ (PHP-owned login markers) is never touched', async () => {
		await fs.mkdir(join(base, 'auth'), { recursive: true });
		await fs.writeFile(join(base, 'auth/cookie_abc'), '');

		await applyTableState('web_db', 't', 'test3', [1], []);
		await reconcileMediaIndex();
		await rebuildMediaIndexStore([], async () => []);

		expect(await fileExists(join(base, 'auth/cookie_abc'))).toBe(true);
	});

	test('getMediaIndexStatus reports counts + databases', async () => {
		await applyTableState('web_db', 't', 'test3', [1, 2], []);
		await fs.mkdir(join(base, 'auth'), { recursive: true });
		await fs.writeFile(join(base, 'auth/cookie_abc'), '');

		const status = await getMediaIndexStatus();
		expect(status.enabled).toBe(true);
		expect(status.base).toBe(base);
		expect(status.pub_markers).toBe(2);
		expect(status.auth_markers).toBe(1);
		expect(status.databases).toEqual(['web_db']);
	});

	test('RDA-1233: the status counts stop at the cap and say so', async () => {
		await fs.mkdir(join(base, 'pub'), { recursive: true });
		const names = Array.from({ length: MARKER_COUNT_CAP + 3 }, (_, i) => `test3_${i + 1}`);
		await Promise.all(names.map((name) => fs.writeFile(join(base, 'pub', name), '')));
		const status = await getMediaIndexStatus();
		expect([status.pub_markers, status.pub_markers_capped]).toEqual([MARKER_COUNT_CAP, true]);
		expect([status.auth_markers, status.auth_markers_capped]).toEqual([0, false]);
	});

	test('validateRebuildTargets: shape errors named, empty array valid', () => {
		expect(validateRebuildTargets([])).toBeNull();
		expect(validateRebuildTargets('nope')).toBe('Missing targets array');
		expect(validateRebuildTargets([{ table_name: 't', section_tipo: 'x' }])).toBe(
			'Invalid target: missing database_name',
		);
		expect(
			validateRebuildTargets([{ database_name: 'db', table_name: 't', section_tipo: '' }]),
		).toBe('Invalid target: missing section_tipo for table "t"');
		expect(
			validateRebuildTargets([{ database_name: 'db', table_name: 't', section_tipo: 'test3' }]),
		).toBeNull();
	});

	test('rebuild diff-syncs each target (create missing, unlink extras — never a wipe)', async () => {
		// pre-state: one stale marker + one survivor
		await applyTableState('web_db', 't', 'test3', [1, 999], []);

		const result = await rebuildMediaIndexStore(
			[{ database_name: 'web_db', table_name: 't', section_tipo: 'test3' }],
			async () => [1, 2], // DB truth: 1 stays, 2 is new, 999 is gone
		);
		expect(result.ok).toBe(true);
		expect(result.markers).toBe(2);
		expect(await fileExists(join(base, 'pub/test3_1'))).toBe(true);
		expect(await fileExists(join(base, 'pub/test3_2'))).toBe(true);
		expect(await fileExists(join(base, 'pub/test3_999'))).toBe(false);
	});

	test('rebuild prunes per-table dirs no longer covered by the ontology targets', async () => {
		await applyTableState('web_db', 'stale_table', 'test2', [5], []);

		const result = await rebuildMediaIndexStore(
			[{ database_name: 'web_db', table_name: 't', section_tipo: 'test3' }],
			async () => [1],
		);
		expect(result.ok).toBe(true);
		expect(await fileExists(join(base, 'dbs/web_db/stale_table'))).toBe(false);
		expect(await fileExists(join(base, 'pub/test2_5'))).toBe(false); // union pruned too
		expect(await fileExists(join(base, 'pub/test3_1'))).toBe(true);
	});

	test('rebuild tolerates missing table/db (errno 1146/1049 → empty set) but keeps markers on real errors', async () => {
		await applyTableState('web_db', 'gone', 'test3', [1], []);
		const missingTable = Object.assign(new Error('no table'), { errno: 1146 });
		const cleared = await rebuildMediaIndexStore(
			[{ database_name: 'web_db', table_name: 'gone', section_tipo: 'test3' }],
			async () => {
				throw missingTable;
			},
		);
		expect(cleared.ok).toBe(true);
		expect(await fileExists(join(base, 'pub/test3_1'))).toBe(false); // nothing published there

		await applyTableState('web_db', 'flaky', 'test3', [2], []);
		const failed = await rebuildMediaIndexStore(
			[{ database_name: 'web_db', table_name: 'flaky', section_tipo: 'test3' }],
			async () => {
				throw new Error('connection refused');
			},
		);
		expect(failed.ok).toBe(false);
		// the table, the registered sentence and its code; the driver's own text goes to the
		// server log, never the report (WC-2026-12-20-report-issue-entries)
		expect(failed.errors).toEqual([
			'web_db.flaky: An unexpected error occurred (internal.unexpected)',
		]);
		// fail-closed for CHANGES, not deletions: existing markers survive
		expect(await fileExists(join(base, 'pub/test3_2'))).toBe(true);
	});

	test('empty targets array clears the store (no publication targets in the ontology)', async () => {
		await applyTableState('web_db', 't', 'test3', [1], []);
		const result = await rebuildMediaIndexStore([], async () => []);
		expect(result.ok).toBe(true);
		expect(result.markers).toBe(0);
		expect(await fileExists(join(base, 'pub/test3_1'))).toBe(false);
	});

	test('override seam refuses non-temp paths', () => {
		expect(() => overrideMediaIndexBaseForTests('/Users/someone/media')).toThrow();
	});
});
