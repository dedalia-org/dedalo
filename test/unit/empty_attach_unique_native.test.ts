/**
 * EMPTY + ATTACH UNIQUE (RCZ-080, owner rulings 2026-12-17) —
 * install/db/empty_attach_unique.ts, the `dedalo_empty_and_attach_unique`
 * directive of migration 0021.
 *
 * The dd1758 diffusion ledger's rows are TS-era data, so an updated install
 * gets the declared UNIQUE (section_id, section_tipo) by EMPTYING the table and
 * attaching it in one bounded transaction — duplicates or not — with the row
 * count returned for the runner's log. A re-run (or a fresh install, whose seed
 * ships it) is a no-op.
 *
 * Scratch surfaces on the marked suite DB: the `zz_rcz080_*` tables (dropped
 * after); the runner leg works on matrix_activity_diffusion itself, its rows
 * copied aside first and put back after, its constraint left as it was found.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { copyFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { emptyAndAttachUnique } from '../../install/db/empty_attach_unique.ts';
import { MIGRATIONS_DIR, runMigrations, runOnlineMigrations } from '../../install/db/migrate.ts';
import {
	EMPTY_ATTACH_UNIQUE_TARGETS,
	parseOnlineMigration,
} from '../../install/db/online_migration.ts';
import { sql, sqlStateOf } from '../../src/core/db/postgres.ts';
import { assertTestDatabase } from '../../src/core/test_data/test_database_marker.ts';
import { scratchDir } from '../helpers/scratch_dir.ts';

type Reserved = typeof sql;

const TABLE = 'zz_rcz080_attach';
const CONTROL = 'zz_rcz080_control';
const BACKUP = 'zz_rcz080_ledger_backup';
const CONSTRAINT = `${TABLE}_section_id_section_tipo_key`;
const COLUMNS = ['section_id', 'section_tipo'] as const;
const FILE = '0021_activity_diffusion_address_unique_online.sql';
const REAL = 'matrix_activity_diffusion';
const REAL_CONSTRAINT = 'matrix_activity_diffusion_section_id_section_tipo_key';

async function buildTable(name: string): Promise<void> {
	await sql.unsafe(`DROP TABLE IF EXISTS "${name}"`, []);
	await sql.unsafe(
		`CREATE TABLE "${name}" (id bigserial PRIMARY KEY, section_id integer NOT NULL,
		 section_tipo character varying NOT NULL, data jsonb)`,
		[],
	);
}

async function insert(rows: [number, string][]): Promise<void> {
	for (const [sectionId, sectionTipo] of rows) {
		await sql.unsafe(`INSERT INTO "${TABLE}" (section_id, section_tipo) VALUES ($1, $2)`, [
			sectionId,
			sectionTipo,
		]);
	}
}

async function rowCount(table: string): Promise<number> {
	const [row] = (await sql.unsafe(`SELECT count(*)::int AS n FROM "${table}"`, [])) as {
		n: number;
	}[];
	return row?.n ?? -1;
}

async function constraintDef(table: string, name: string): Promise<string | null> {
	const rows = (await sql.unsafe(
		`SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conrelid = to_regclass($1) AND conname = $2`,
		[`public.${table}`, name],
	)) as { def: string }[];
	return rows[0]?.def ?? null;
}

async function indexDef(name: string): Promise<string | null> {
	const rows = (await sql.unsafe(
		`SELECT pg_get_indexdef(c.oid) AS def FROM pg_class c WHERE c.relname = $1 AND c.relkind = 'i'`,
		[name],
	)) as { def: string }[];
	return rows[0]?.def ?? null;
}

/** The directive on a reserved connection, as the online runner does. */
async function emptyAttach() {
	const reserved = (await sql.reserve()) as unknown as Reserved & { release(): void };
	try {
		return await emptyAndAttachUnique(reserved, {
			table: TABLE,
			constraint: CONSTRAINT,
			columns: COLUMNS,
		});
	} finally {
		reserved.release();
	}
}

let realHadConstraint = true;

beforeAll(async () => {
	await assertTestDatabase('empty_attach_unique_native');
	realHadConstraint = (await constraintDef(REAL, REAL_CONSTRAINT)) !== null;
});

afterAll(async () => {
	await sql.unsafe(`DROP TABLE IF EXISTS "${TABLE}"`, []);
	await sql.unsafe(`DROP TABLE IF EXISTS "${CONTROL}"`, []);
	// the runner leg leaves the real ledger as it found it (a failed leg too)
	const present = (await constraintDef(REAL, REAL_CONSTRAINT)) !== null;
	if (realHadConstraint && !present) {
		await sql.unsafe(`DROP INDEX IF EXISTS "${REAL_CONSTRAINT}"`, []);
		await sql.unsafe(
			`ALTER TABLE "${REAL}" ADD CONSTRAINT "${REAL_CONSTRAINT}" UNIQUE (section_id, section_tipo)`,
			[],
		);
	}
	if (!realHadConstraint && present) {
		await sql.unsafe(`ALTER TABLE "${REAL}" DROP CONSTRAINT "${REAL_CONSTRAINT}"`, []);
	}
	// the suite ledger back EXACTLY as it was (whatever the leg left in it)
	const [backup] = (await sql.unsafe(`SELECT to_regclass($1) AS t`, [`public.${BACKUP}`])) as {
		t: string | null;
	}[];
	if (backup?.t !== null && backup?.t !== undefined) {
		await sql.unsafe(`DELETE FROM "${REAL}"`, []);
		await sql.unsafe(`INSERT INTO "${REAL}" SELECT * FROM "${BACKUP}"`, []);
		await sql.unsafe(`DROP TABLE "${BACKUP}"`, []);
	}
});

describe('empty + attach UNIQUE (RCZ-080)', () => {
	test('E1 rows (duplicates included) are removed and counted; the constraint = the seed-declared one, and it holds', async () => {
		await buildTable(TABLE);
		await insert([
			[1, 'test3'],
			[1, 'test3'],
			[2, 'test3'],
			[1, 'test4'],
		]);
		expect(await emptyAttach()).toEqual({ state: 'attached', removed: 4 });
		expect(await rowCount(TABLE)).toBe(0);
		await buildTable(CONTROL);
		await sql.unsafe(
			`ALTER TABLE "${CONTROL}" ADD CONSTRAINT "${CONTROL}_section_id_section_tipo_key" UNIQUE (section_id, section_tipo)`,
			[],
		);
		expect(await constraintDef(TABLE, CONSTRAINT)).toBe(
			(await constraintDef(CONTROL, `${CONTROL}_section_id_section_tipo_key`)) as string,
		);
		const attached = await indexDef(CONSTRAINT);
		const declared = await indexDef(`${CONTROL}_section_id_section_tipo_key`);
		expect(attached).not.toBeNull();
		expect(attached?.replaceAll(TABLE, 'T')).toBe(declared?.replaceAll(CONTROL, 'T') as string);
		await insert([[3, 'test3']]);
		const refused = await insert([[3, 'test3']]).then(
			() => null,
			(error: unknown) => sqlStateOf(error),
		);
		expect(refused).toBe('23505');
	}, 60_000);

	test('E2 a re-run is a no-op: already_attached, the rows kept', async () => {
		await buildTable(TABLE);
		await insert([[1, 'test3']]);
		expect(await emptyAttach()).toEqual({ state: 'attached', removed: 1 });
		await insert([[2, 'test3']]);
		expect(await emptyAttach()).toEqual({ state: 'already_attached', removed: 0 });
		expect(await rowCount(TABLE)).toBe(1);
	}, 60_000);

	test('E3 a constraint of that name with ANOTHER definition is refused, nothing removed', async () => {
		await buildTable(TABLE);
		await insert([[1, 'test3']]);
		await sql.unsafe(
			`ALTER TABLE "${TABLE}" ADD CONSTRAINT "${CONSTRAINT}" UNIQUE (section_id)`,
			[],
		);
		const refusal = await emptyAttach().then(
			() => null,
			(error: unknown) => String(error),
		);
		expect(refusal).toMatch(/exists as 'UNIQUE \(section_id\)'/);
		expect(await rowCount(TABLE)).toBe(1);
		expect(await constraintDef(TABLE, CONSTRAINT)).toBe('UNIQUE (section_id)');
	}, 60_000);

	test('E4 a leftover index of the constraint name (an attach that never finished) is replaced', async () => {
		await buildTable(TABLE);
		await insert([[1, 'test3']]);
		await sql.unsafe(`CREATE INDEX "${CONSTRAINT}" ON "${TABLE}" (section_id)`, []);
		expect(await emptyAttach()).toEqual({ state: 'attached', removed: 1 });
		expect(await constraintDef(TABLE, CONSTRAINT)).toBe('UNIQUE (section_id, section_tipo)');
	}, 60_000);

	test('E5 the grammar: the 0021 directive resolves to the declared columns; anything else is refused', () => {
		const text = readFileSync(join(MIGRATIONS_DIR, FILE), 'utf8');
		expect(parseOnlineMigration(FILE, text)).toEqual([
			{
				kind: 'empty_attach_unique',
				table: REAL,
				constraint: REAL_CONSTRAINT,
				columns: ['section_id', 'section_tipo'],
				sql: `SELECT dedalo_empty_and_attach_unique('${REAL}', '${REAL_CONSTRAINT}')`,
			},
		]);
		expect(EMPTY_ATTACH_UNIQUE_TARGETS[`${REAL}.${REAL_CONSTRAINT}`]).toEqual(COLUMNS);
		for (const foreign of [
			`SELECT dedalo_empty_and_attach_unique('matrix_test', 'matrix_test_section_id_section_tipo_key')`,
			`SELECT dedalo_empty_and_attach_unique('${REAL}', 'matrix_activity_diffusion_pkey')`,
		]) {
			expect(() =>
				parseOnlineMigration('x.sql', `-- ONLINE MIGRATION: probe\n${foreign};`),
			).toThrow(/EMPTY_ATTACH_UNIQUE_TARGETS/);
		}
	});

	test('E6 the online RUNNER dispatches the directive (never sent to Postgres): the real ledger is emptied and regains its constraint', async () => {
		const versionTable = `dedalo_ts_test_migrations_rcz080_${process.pid}`;
		const runDir = scratchDir('rcz080_runner');
		copyFileSync(join(MIGRATIONS_DIR, FILE), join(runDir, FILE));
		await sql.unsafe(`DROP TABLE IF EXISTS "${versionTable}"`, []);
		await sql.unsafe(`DROP TABLE IF EXISTS "${BACKUP}"`, []);
		// the suite ledger's rows go aside (afterAll puts them back)
		await sql.unsafe(`CREATE TABLE "${BACKUP}" AS SELECT * FROM "${REAL}"`, []);
		await sql.unsafe(
			`INSERT INTO "${REAL}" (section_id, section_tipo) VALUES (999999901, 'test3')`,
			[],
		);
		try {
			// an updated install's state: the ledger without its address constraint
			await sql.unsafe(`ALTER TABLE "${REAL}" DROP CONSTRAINT IF EXISTS "${REAL_CONSTRAINT}"`, []);
			expect((await runMigrations({ dir: runDir, versionTable })).deferred).toEqual([FILE]);
			const result = await runOnlineMigrations({ dir: runDir, versionTable });
			expect(result.applied).toEqual([FILE]);
			expect(await constraintDef(REAL, REAL_CONSTRAINT)).toBe('UNIQUE (section_id, section_tipo)');
			expect(await rowCount(REAL)).toBe(0);
		} finally {
			await sql.unsafe(`DROP TABLE IF EXISTS "${versionTable}"`, []);
		}
	}, 120_000);
});
