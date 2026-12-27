/**
 * The media-name check is answered by an index (RDA-175, owner decision 2026-12-23).
 *
 * "Which records already hold this file name, whatever its letter case or accent form?"
 * is asked for every saved, uploaded, imported or restored image name, and read the whole
 * section each time. Migration 0023 / `all_matrix_name_fold_idx` serve it.
 *
 * What is proven, on a section of thousands of records written and rolled back here, in a
 * private copy of the table (see `ownTable`): the
 * plan of the REAL statement uses the SHIPPED index; the answers are the ones the plain
 * comparison gives, for every kind of stored value; and what the index may not hold is
 * still found.
 */

import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { MIGRATIONS_DIR } from '../../install/db/migrate.ts';
import { parseOnlineMigration } from '../../install/db/online_migration.ts';
import definitions from '../../src/core/db/db_pg_definitions.json';
import { __test, readOtherSectionIdsHoldingValue } from '../../src/core/db/matrix.ts';
import { sql, withTransaction } from '../../src/core/db/postgres.ts';
import { assertTestDatabase } from '../../src/core/test_data/test_database_marker.ts';

const TABLE = 'matrix_test';
const SECTION = 'zzfold1';
const FIELD = 'zzfold2';
const FILE = '0023_media_name_case_fold_index_online.sql';
const PREVIOUS = '0022_media_name_fold_index_online.sql';
const FILLER = 6_000;
const statementsOf = (file: string) =>
	parseOnlineMigration(file, readFileSync(join(MIGRATIONS_DIR, file), 'utf8'));
const statements = statementsOf(FILE);
const declared = definitions.ar_index.find((entry) => entry.name === 'all_matrix_name_fold_idx');

/** The stored values a name must be compared with, by record id. */
const HELD: Record<number, unknown> = {
	900001: 'MI-001',
	900002: 'Ánfora_1'.normalize('NFD'),
	900003: 1234, // a bare JSON number under a text field (legacy)
	900004: 'a, b] [c', // the list's own separators, as text
	900005: 'ᾧ'.normalize('NFD').repeat(64), // 256 stored characters: past what the index holds
	900006: 'ᾧ'.normalize('NFD').repeat(63), // 252: the longest it holds of one 63-character name
	900007: 'say "mi-001"', // left out of the index: no file name holds a quote
	900009: 'ΣΑΣ_straße',
	900008: 'line\n\u0301', // an escape followed by a combining mark
};

/** The shipped statements of one table; CONCURRENTLY cannot run inside a transaction. */
async function runOnTable(file: string): Promise<void> {
	const own = new RegExp(`\\b${TABLE}(_\\w+_idx)?( ON ${TABLE} |$)`);
	for (const statement of statementsOf(file).filter(({ sql: text }) => own.test(text))) {
		await sql.unsafe(statement.sql.replace('CONCURRENTLY ', ''));
	}
}

async function foldIndexes(): Promise<string[]> {
	const rows = (await sql.unsafe(
		`SELECT indexname FROM pg_indexes WHERE tablename = $1 AND indexname LIKE '%fold_idx'
		    AND schemaname = pg_my_temp_schema()::regnamespace::text ORDER BY 1`,
		[TABLE],
	)) as { indexname: string }[];
	return rows.map((row) => row.indexname);
}

/**
 * A copy of the table that only this transaction sees, under the same name, without the
 * fold index. On the shared table the plan depended on the neighbours: an index built in a
 * transaction over rows another one has just updated, while any older snapshot of the
 * database is open (an automatic ANALYZE is enough), may not be used by that transaction
 * (`pg_index.indcheckxmin`), and the planner read the rows instead.
 */
async function ownTable(): Promise<void> {
	await sql.unsafe(`CREATE TEMP TABLE ${TABLE} (LIKE ${TABLE} INCLUDING ALL) ON COMMIT DROP`);
	await sql.unsafe('SET LOCAL search_path = pg_temp');
	const copied = (await sql.unsafe(
		`SELECT indexname FROM pg_indexes WHERE tablename = $1 AND indexdef LIKE '%{1,255}%'
		    AND schemaname = pg_my_temp_schema()::regnamespace::text`,
		[TABLE],
	)) as { indexname: string }[];
	expect(copied.length).toBeGreaterThan(0); // the suite database ships the fold index
	for (const { indexname } of copied) await sql.unsafe(`DROP INDEX "${indexname}"`);
}

/** Run `body` over the built section and give everything back. */
async function onBuiltSection(body: () => Promise<void>, ran = [PREVIOUS, FILE]): Promise<void> {
	await assertTestDatabase('media_name_index_native');
	const undo = new Error('rolled back on purpose');
	await withTransaction(async () => {
		await ownTable();
		for (const file of ran) await runOnTable(file);
		const insert = `INSERT INTO ${TABLE} (section_tipo, section_id, string)`;
		await sql.unsafe(
			`${insert} SELECT '${SECTION}', n, jsonb_build_object('${FIELD}',
			   jsonb_build_array(jsonb_build_object('id', 1, 'lang', 'lg-nolan', 'value', 'filler-' || n)))
			 FROM generate_series(1, ${FILLER}) AS n`,
		);
		for (const [id, value] of Object.entries(HELD)) {
			await sql.unsafe(`${insert} VALUES ($1, $2, $3::text::jsonb)`, [
				SECTION,
				Number(id),
				JSON.stringify({ [FIELD]: [{ id: 1, lang: 'lg-nolan', value }] }),
			]);
		}
		await sql.unsafe(`ANALYZE ${TABLE}`);
		await body();
		throw undo;
	}).catch((error) => {
		if (error !== undo) throw error;
	});
}

const holders = (name: string, field = FIELD) =>
	readOtherSectionIdsHoldingValue(TABLE, SECTION, 'string', field, name, null, 5, null, true);

async function planOf(name: string): Promise<string> {
	const { text, params } = __test.holdingValueStatement(
		TABLE,
		SECTION,
		'string',
		FIELD,
		name,
		null,
		5,
		null,
		true,
	);
	const rows = (await sql.unsafe(`EXPLAIN ${text}`, params)) as { 'QUERY PLAN': string }[];
	return rows.map((row) => row['QUERY PLAN']).join('\n');
}

describe('the media-name check is served by an index', () => {
	test('the plan of the real statement uses the shipped index, and only for names it must hold', async () => {
		await onBuiltSection(async () => {
			for (const name of ['mi-001', 'Ánfora_1', 'σας_STRASSE', 'ᾧ'.repeat(63)]) {
				expect(await planOf(name)).toContain(`${TABLE}_name_fold_idx`);
			}
			for (const name of ['x'.repeat(64), 'a"b', 'a\\b', 'a\nb']) {
				expect(await planOf(name)).not.toContain('_fold_idx');
			}
		});
	});

	test('every stored spelling of a name is found; no other record is', async () => {
		await onBuiltSection(async () => {
			for (const [name, id] of [
				['mi-001', 900001],
				['MI-001', 900001],
				['ánfora_1', 900002],
				['ÁNFORA_1'.normalize('NFD'), 900002],
				['1234', 900003],
				['A, B] [C', 900004],
				['ᾧ'.repeat(64), 900005],
				['ᾧ'.repeat(63), 900006],
				['SAY "MI-001"', 900007],
				[HELD[900008] as string, 900008],
				['Filler-77', 77],
				['σας_STRASSE', 900009],
			] as const) {
				expect({ name, ids: await holders(name) }).toEqual({ name, ids: [id] });
			}
			expect(await holders('mi-00')).toEqual([]);
			expect(await holders('[')).toEqual([]);
			expect(await holders('mi-001', 'zzfold3')).toEqual([]); // the value of another field
		});
	});

	test('where only the index of 0022 stands the answers are right; the new one then takes its place (RDA-640)', async () => {
		await onBuiltSection(async () => {
			expect(await foldIndexes()).toEqual([`${TABLE}_string_fold_idx`]);
			expect(await planOf('σας_STRASSE')).not.toContain('_fold_idx');
			expect(await holders('σας_STRASSE')).toEqual([900009]);
			expect(await holders('mi-001')).toEqual([900001]);
			await runOnTable(FILE);
			expect(await foldIndexes()).toEqual([`${TABLE}_name_fold_idx`]);
			expect(await planOf('σας_STRASSE')).toContain(`${TABLE}_name_fold_idx`);
			expect(await holders('σας_STRASSE')).toEqual([900009]);
		}, [PREVIOUS]);
	});

	test('a table with no earlier index gets the new one alone', async () => {
		await onBuiltSection(async () => {
			expect(await foldIndexes()).toEqual([`${TABLE}_name_fold_idx`]);
			expect(await planOf('mi-001')).toContain(`${TABLE}_name_fold_idx`);
		}, [FILE]);
	});

	test('the migration, the declared asset and the engine spell one expression', () => {
		const tables = declared?.tables ?? [];
		expect(tables.length).toBeGreaterThanOrEqual(21);
		const wanted = tables.map((table) =>
			(declared?.add ?? '')
				.replaceAll('{$table}', table)
				.replace('CREATE INDEX', 'CREATE INDEX CONCURRENTLY')
				.replace(/;$/, ''),
		);
		const shipped = statements.filter((statement) => statement.kind === 'create_index');
		expect(shipped.map((statement) => statement.sql)).toEqual(wanted);
		// each old index is dropped after its replacement is built
		const kinds = statements.map((statement) => statement.kind);
		expect(kinds).toEqual(tables.flatMap(() => ['create_index', 'analyze', 'drop_index'] as const));
		expect(declared?.add).toContain(__test.FOLDED_VALUES_SQL.replace('m."string"', 'string'));
	});
});
