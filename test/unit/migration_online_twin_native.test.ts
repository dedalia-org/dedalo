/**
 * E10 / RCY-178 — 0006's blocking index builds never run pre-listen again.
 *
 * 0006_declared_indexes.sql (sealed) builds four matrix_activity /
 * matrix_time_machine indexes NON-concurrently; on a v6-migrated database it is
 * still pending at the first v7 boot, so the socket stayed closed for a full
 * heap build per index. Its ONLINE twin 0017_declared_indexes_online.sql builds
 * the same indexes CONCURRENTLY post-listen, and the boot runner SUPERSEDES the
 * sealed file (install/db/migrate.ts SUPERSEDED_BY_ONLINE): recorded, never run.
 *
 * Legs:
 *   T1 the twin declares EXACTLY 0006's indexes (names + definitions, modulo
 *      CONCURRENTLY) — a drift between them would leave an install without
 *      an index the other one has;
 *   T2 the boot run RECORDS a pending superseded file WITHOUT running it (a
 *      probe body that would throw), defers the twin, and applies nothing else;
 *      control: without the twin in the directory the same file RUNS (throws) —
 *      the supersession needs its twin;
 *   T3 every superseded file names a twin that ships, is ONLINE, and is later.
 *
 * Mutants (each red): bootLaneOf never answers 'supersede' (T2); the twin
 * missing an index (T1); the map naming an absent twin (T3).
 *
 * Scratch: a temp migrations dir + a dedalo_ts_test_* version table, dropped.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MIGRATIONS_DIR, runMigrations, SUPERSEDED_BY_ONLINE } from '../../install/db/migrate.ts';
import { migrationSha256 } from '../../install/db/migration_ledger.ts';
import {
	isOnlineMigration,
	parseOnlineMigration,
	stripSqlComments,
} from '../../install/db/online_migration.ts';
import { sql } from '../../src/core/db/postgres.ts';
import { assertTestDatabase } from '../../src/core/test_data/test_database_marker.ts';

const SEALED = '0006_declared_indexes.sql';
const TWIN = '0017_declared_indexes_online.sql';
const VERSION_TABLE = `dedalo_ts_test_twin_${process.pid}`;
const dirs: string[] = [];

/** Every CREATE INDEX statement of a file, normalized (no CONCURRENTLY, single spaces). */
function indexStatements(file: string): string[] {
	const body = stripSqlComments(readFileSync(join(MIGRATIONS_DIR, file), 'utf8'));
	return body
		.split(';')
		.map((statement) => statement.replace(/\s+/g, ' ').trim())
		.filter((statement) => /^CREATE (UNIQUE )?INDEX/i.test(statement))
		.map((statement) => statement.replace(/\bCONCURRENTLY /i, ''))
		.sort();
}

function scratchDir(files: Record<string, string>): string {
	const dir = mkdtempSync(join(tmpdir(), 'dedalo_twin_'));
	dirs.push(dir);
	for (const [name, content] of Object.entries(files)) writeFileSync(join(dir, name), content);
	return dir;
}

beforeAll(async () => {
	await assertTestDatabase('migration_online_twin_native');
	await sql.unsafe(`DROP TABLE IF EXISTS "${VERSION_TABLE}"`, []);
});

afterAll(async () => {
	for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
	await sql.unsafe(`DROP TABLE IF EXISTS "${VERSION_TABLE}"`, []);
});

describe('E10: the sealed boot index file is superseded by its ONLINE twin', () => {
	test('T1 the twin declares exactly the sealed file’s indexes', () => {
		const sealed = indexStatements(SEALED);
		expect(sealed.length).toBe(4);
		expect(indexStatements(TWIN)).toEqual(sealed);
		const twin = readFileSync(join(MIGRATIONS_DIR, TWIN), 'utf8');
		expect(isOnlineMigration(twin)).toBe(true);
		expect(parseOnlineMigration(TWIN, twin).filter((s) => s.kind === 'create_index')).toHaveLength(
			4,
		);
	});

	test('T2 a pending superseded file is RECORDED without running; without its twin it runs', async () => {
		const probe = 'SELECT 1 / 0; -- would throw if run';
		const twin = readFileSync(join(MIGRATIONS_DIR, TWIN), 'utf8');
		const dir = scratchDir({ [SEALED]: probe, [TWIN]: twin });
		const run = await runMigrations({ dir, versionTable: VERSION_TABLE, ledger: null });
		expect(run.applied).toEqual([]);
		expect(run.superseded).toEqual([SEALED]);
		expect(run.deferred).toEqual([TWIN]);
		const rows = (await sql.unsafe(`SELECT version, sha256 FROM "${VERSION_TABLE}"`, [])) as {
			version: string;
			sha256: string;
		}[];
		expect(rows).toEqual([{ version: SEALED, sha256: migrationSha256(probe) }]);
		// Recorded: a second boot skips it.
		const again = await runMigrations({ dir, versionTable: VERSION_TABLE, ledger: null });
		expect(again.skipped).toBe(1);
		expect(again.superseded).toEqual([]);
		// Control: the same file with no twin shipped RUNS (and the probe throws).
		await sql.unsafe(`DROP TABLE IF EXISTS "${VERSION_TABLE}"`, []);
		const alone = scratchDir({ [SEALED]: probe });
		await expect(
			runMigrations({ dir: alone, versionTable: VERSION_TABLE, ledger: null }),
		).rejects.toThrow();
	});

	test('T3 every superseded file names a later ONLINE twin that ships', () => {
		const entries = Object.entries(SUPERSEDED_BY_ONLINE);
		expect(entries.length).toBeGreaterThan(0);
		for (const [sealed, twin] of entries) {
			expect(twin > sealed, `${twin} after ${sealed}`).toBe(true);
			const content = readFileSync(join(MIGRATIONS_DIR, twin), 'utf8');
			expect(isOnlineMigration(content), twin).toBe(true);
			expect(isOnlineMigration(readFileSync(join(MIGRATIONS_DIR, sealed), 'utf8')), sealed).toBe(
				false,
			);
		}
	});
});
