/**
 * Regression: MariaDB allows at most 64 keys per table. A wide diffusion element
 * (an image/resource section with 60+ indexable fields) must NOT emit a
 * CREATE TABLE / ALTER chain that overflows the ceiling — otherwise publishing
 * fails with "Too many keys specified; max 64 keys allowed". The oracle
 * (diffusion_mysql::generate_keys) capped secondary indexes at 50; we match it
 * and apply the SAME cap to the additive-ALTER path (which the oracle did not).
 */
// Migrated to the generic `test` TLD 2026-08-19: the plan is fabricated in full
// (no DB, no ontology read), so every tipo here is a generic test-TLD name.

import { describe, expect, test } from 'bun:test';
import type { FieldPlan, SectionPlan } from '../../src/diffusion/plan/types.ts';
import {
	generateAddColumns,
	generateCreateTable,
	type LiveTableKeys,
	liveTableKeys,
} from '../../src/diffusion/targets/mariadb/sql_generator.ts';

/** A table that exists with no secondary key yet (the CREATE-equivalent ALTER budget). */
const EMPTY_TABLE: LiveTableKeys = { secondaryKeyNames: new Set() };

function field(i: number, fieldModel = 'field_varchar'): FieldPlan {
	return {
		id: `test${i}`,
		columnName: `col_${i}`,
		sourceChain: [],
		transform: [],
		column: { fieldModel, varcharLength: 100 },
		policy: {} as FieldPlan['policy'],
		outputFormat: 'string',
	};
}

function wideSection(fieldCount: number): SectionPlan {
	return {
		sectionTipo: 'test6099',
		tableName: 'test_test6099',
		tableTipo: 'testT',
		fields: Array.from({ length: fieldCount }, (_, i) => field(i + 1)),
	};
}

function countKeys(create: string): { secondary: number; primary: number } {
	const secondary = (create.match(/\b(?:FULLTEXT )?KEY `col_/g) ?? []).length;
	const primary = (create.match(/PRIMARY KEY/g) ?? []).length;
	return { secondary, primary };
}

describe('the manual’s CREATE TABLE', () => {
	test('diffusion_data_flow.md prints what the generator emits for its one-column example (RDA-1082)', async () => {
		const page = await Bun.file(
			`${import.meta.dir}/../../docs/diffusion/diffusion_data_flow.md`,
		).text();
		const printed = page
			.split('```sql\n')
			.map((part) => part.split('\n```')[0])
			.find((block) => block?.startsWith('CREATE TABLE'));
		// the provenance COMMENT ends in the page's own ontology node
		const nodeTipo = /'code - (\w+)'/.exec(printed ?? '')?.[1] ?? '';
		const example: FieldPlan = {
			...field(1),
			id: nodeTipo,
			columnName: 'code',
			column: { fieldModel: 'field_varchar', varcharLength: 160 },
		};
		const section = { ...wideSection(0), tableName: 'interview', fields: [example] };
		expect(printed).toBe(generateCreateTable(section));
	});
});

describe('MariaDB 64-key cap', () => {
	test('CREATE TABLE never exceeds MariaDB 64-key ceiling for wide sections', () => {
		const create = generateCreateTable(wideSection(70));
		const { secondary, primary } = countKeys(create);
		expect(secondary).toBe(50); // oracle cap
		expect(secondary + primary).toBeLessThanOrEqual(64);
	});

	test('a narrow section still indexes every field (no cap side-effect)', () => {
		const create = generateCreateTable(wideSection(10));
		expect(countKeys(create).secondary).toBe(10);
	});

	test('exact boundary: 50 fields → ALL 50 indexed (the cap is not off-by-one low)', () => {
		const create = generateCreateTable(wideSection(50));
		const { secondary, primary } = countKeys(create);
		expect(secondary).toBe(50);
		expect(secondary + primary).toBeLessThanOrEqual(64);
		// every column carries its key — nothing dropped below the cap
		for (let i = 1; i <= 50; i++) {
			expect(create).toContain(`KEY \`col_${i}\``);
		}
	});

	test('exact boundary: 51 fields → exactly 50 indexed (the 51st is the first dropped)', () => {
		const create = generateCreateTable(wideSection(51));
		expect(countKeys(create).secondary).toBe(50);
		// deterministic plan order: the FIRST 50 keep their key, col_51 loses it
		expect(create).toContain('KEY `col_50`');
		expect(create).not.toContain('KEY `col_51`');
		// the column itself still exists — only its index is capped
		expect(create).toContain('`col_51`');
	});

	test('mixed field_text/field_varchar: BOTH key kinds count against the one cap', () => {
		// Alternate FULLTEXT-indexed (field_text) and BTREE-indexed (field_varchar)
		// fields: if either kind escaped the shared budget, the total would
		// exceed 50.
		const section = wideSection(60);
		section.fields = section.fields.map((_f, i) =>
			i % 2 === 0 ? field(i + 1, 'field_text') : field(i + 1, 'field_varchar'),
		);
		const create = generateCreateTable(section);
		const fulltext = (create.match(/FULLTEXT KEY `col_/g) ?? []).length;
		const btree = (create.match(/(?<!FULLTEXT )KEY `col_/g) ?? []).length;
		expect(fulltext).toBe(25); // first 50 fields = 25 text + 25 varchar
		expect(btree).toBe(25);
		expect(fulltext + btree).toBe(50);
		// ALTER path agrees on the same mixed budget
		const alters = generateAddColumns(
			section,
			section.fields.map((f) => f.columnName),
			EMPTY_TABLE,
		);
		const withIndex = alters.filter((s) => /ADD (?:FULLTEXT )?KEY/.test(s)).length;
		expect(withIndex).toBe(50);
	});

	test('additive ALTER path applies the same 50-key cap', () => {
		const section = wideSection(70);
		const alters = generateAddColumns(
			section,
			section.fields.map((f) => f.columnName),
			EMPTY_TABLE,
		);
		const withIndex = alters.filter((s) => /ADD (?:FULLTEXT )?KEY/.test(s)).length;
		expect(alters).toHaveLength(70); // every missing column added
		expect(withIndex).toBe(50); // but only 50 carry an index
	});
	/**
	 * RCX-209: the ALTER budget is the LIVE table's. A table created from a plan
	 * of 60 indexable fields already holds 50 keys; plan v2 puts 14 new indexable
	 * fields AHEAD of them (all inside the plan's first 50) — measured before the
	 * fix: 14 `ADD KEY` → 65 keys, errno 1069, every later run wedged.
	 */
	test('a table already holding 50 keys gains columns but NO key, whatever the new plan orders first', () => {
		const old = wideSection(60);
		const live = liveTableKeys([
			{ INDEX_NAME: 'PRIMARY' },
			...old.fields.slice(0, 50).map((f) => ({ INDEX_NAME: f.columnName })),
		]);
		expect(live.secondaryKeyNames.size).toBe(50);
		const fresh = Array.from({ length: 14 }, (_, i) => field(100 + i));
		const v2: SectionPlan = { ...old, fields: [...fresh, ...old.fields] };
		const alters = generateAddColumns(
			v2,
			fresh.map((f) => f.columnName),
			live,
		);
		expect(alters).toHaveLength(14);
		expect(alters.filter((s) => /ADD (?:FULLTEXT )?KEY/.test(s))).toEqual([]);
	});

	test('a table with room gets keys only up to the cap (live + added ≤ 50)', () => {
		const old = wideSection(45);
		const live = liveTableKeys(old.fields.map((f) => ({ INDEX_NAME: f.columnName })));
		const fresh = Array.from({ length: 10 }, (_, i) => field(200 + i));
		const v2: SectionPlan = { ...old, fields: [...fresh, ...old.fields] };
		const alters = generateAddColumns(
			v2,
			fresh.map((f) => f.columnName),
			live,
		);
		expect(alters.filter((s) => /ADD (?:FULLTEXT )?KEY/.test(s))).toHaveLength(5);
	});

	test('a key already named after the column is never added twice (errno 1061)', () => {
		const section = wideSection(3);
		const live = liveTableKeys([{ INDEX_NAME: 'col_2' }]);
		const alters = generateAddColumns(section, ['col_2', 'col_3'], live);
		expect(alters[0]).not.toMatch(/ADD (?:FULLTEXT )?KEY/);
		expect(alters[1]).toMatch(/ADD KEY `col_3`/);
	});
});
