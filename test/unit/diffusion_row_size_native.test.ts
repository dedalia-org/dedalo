/**
 * A MariaDB row may declare at most 65535 bytes of in-row width (errno 1118 at
 * CREATE TABLE). A VARCHAR(n) in utf8mb4 reserves 4n bytes whatever it holds,
 * so an ontology table of 17 `varchar: 1024` fields (tch177 'documentation',
 * ~71.9 KB) could never be created: the run died in ensureSchema as an untyped
 * `diffusion.run_failed`, and took every OTHER table of the element with it.
 *
 * The plan compile now refuses such a table by name, before any DDL
 * (`tableRowSizeViolation`, sql_generator.ts) — the fix is an ontology edit.
 *
 * WHAT IS HELD:
 *   PURE — compileElementPlan on a synthetic tree: an over-wide sql table is a
 *          `diffusion.plan_compile_failed` naming the table and its widest
 *          columns; the same columns as field_text compile.
 *   LIVE — the byte formula IS the server's: on the suite MariaDB (PUB-05), a
 *          table the formula sizes at exactly 65535 bytes is CREATED and one at
 *          65536 is REFUSED with errno 1118. Every SQL type sqlTypeFor emits is
 *          present in both, so a mis-sized type moves the boundary and reds a leg.
 *          DDL on scratch tables (dropped after); rows in one of them only
 *          (VALUES_TABLE).
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { failedJobResult } from '../../src/diffusion/jobs/queue.ts';
import type { ParserClassifier } from '../../src/diffusion/plan/compile.ts';
import { compileElementPlan, PlanCompileError } from '../../src/diffusion/plan/compile.ts';
import type { FieldPlan, PublicationPlan, SectionPlan } from '../../src/diffusion/plan/types.ts';
import type {
	VirtualDiffusionTree,
	VirtualTreeNode,
} from '../../src/diffusion/plan/virtual_tree.ts';
import {
	closeAllTargetPools,
	getTargetPool,
	valueRejection,
} from '../../src/diffusion/targets/mariadb/db.ts';
import {
	generateBatchUpsert,
	generateCreateTable,
	MARIADB_MAX_ROW_BYTES,
	MAX_STATEMENT_PLACEHOLDERS,
	planUpsertBatches,
	tableRowBytes,
} from '../../src/diffusion/targets/mariadb/sql_generator.ts';
import { mariadbSqlWriter } from '../../src/diffusion/writers/mariadb_sql.ts';
import { dropSuiteScratchTables, requireSuiteMariadb } from '../helpers/suite_mariadb.ts';
import { zzdTargetDatabases } from '../helpers/zzd_diffusion_fixture.ts';

// ---------------------------------------------------------------------------
// PURE: the compile refuses an over-wide sql table, by name.
// ---------------------------------------------------------------------------

const testClassifier: ParserClassifier = () => 'runtime';
const WIDE_COUNT = 17; // the reported table's count of varchar:1024 fields

function syntheticTree(fieldModel: 'field_varchar' | 'field_text'): VirtualDiffusionTree {
	const fieldTipos = Array.from({ length: WIDE_COUNT }, (_, i) => `wide_${i + 1}`);
	const models: Record<string, string> = {
		dom: 'diffusion_domain',
		el: 'diffusion_element',
		db: 'database',
		tbl: 'table',
		...Object.fromEntries(fieldTipos.map((tipo) => [tipo, fieldModel])),
	};
	const labels: Record<string, string> = {
		db: 'web_synthetic',
		tbl: 'documentation',
		...Object.fromEntries(fieldTipos.map((tipo) => [tipo, tipo])),
	};
	const children: Record<string, string[]> = { tbl: fieldTipos };
	const index = {
		nodeOf: async (tipo: string) =>
			models[tipo] === undefined
				? null
				: {
						tipo,
						parent: null,
						model: models[tipo],
						term: labels[tipo] === undefined ? null : { 'lg-eng': labels[tipo] },
						properties: tipo.startsWith('wide_') ? { varchar: 1024 } : null,
						relations: null,
					},
		childTipos: async (tipo: string) => children[tipo] ?? [],
		relatedByModel: async () => [],
		relationTipos: async () => [],
		resolveAlias: async () => null,
	};
	const pathOf = (...tipos: string[]) =>
		tipos.map((tipo) => ({
			tipo,
			model: models[tipo],
			label: labels[tipo] ?? tipo,
			realTipo: null,
		}));
	const nodeOf = (tipo: string, parents: string[], extra: Partial<VirtualTreeNode> = {}) =>
		({
			tipo,
			model: models[tipo],
			label: labels[tipo] ?? tipo,
			properties: tipo === 'el' ? { diffusion: { type: 'sql' } } : null,
			realTipo: null,
			isAlias: false,
			parents: pathOf(...parents),
			childrenTipos: children[tipo] ?? [],
			directChildrenTipos: children[tipo] ?? [],
			relatedSections: [],
			...extra,
		}) as VirtualTreeNode;
	return {
		domainName: 'synthetic',
		domainTipo: 'dom',
		index,
		nodes: [
			nodeOf('dom', []),
			nodeOf('el', ['dom']),
			nodeOf('db', ['el', 'dom']),
			nodeOf('tbl', ['db', 'el', 'dom'], { relatedSections: ['sec1'] }),
		],
	} as unknown as VirtualDiffusionTree;
}

describe('plan compile refuses a MariaDB table wider than the row ceiling', () => {
	test('17 × VARCHAR(1024) → plan_compile_failed naming the table and its columns', async () => {
		let caught: unknown = null;
		try {
			await compileElementPlan('el', {
				tree: syntheticTree('field_varchar'),
				classifyParserFn: testClassifier,
			});
		} catch (error) {
			caught = error;
		}
		expect(caught).toBeInstanceOf(PlanCompileError);
		const errors = (caught as PlanCompileError).compileErrors;
		expect(errors).toHaveLength(1);
		expect(errors[0]).toContain("table 'documentation' (tbl)");
		expect(errors[0]).toContain(`exceeds MariaDB's ${MARIADB_MAX_ROW_BYTES}`);
		expect(errors[0]).toContain('wide_1 VARCHAR(1024)');
		expect((caught as PlanCompileError).code).toBe('diffusion.plan_compile_failed');
	});

	test('the same fields as field_text compile (TEXT lives off-row)', async () => {
		const plan = await compileElementPlan('el', {
			tree: syntheticTree('field_text'),
			classifyParserFn: testClassifier,
		});
		expect(plan.sections).toHaveLength(1);
	});
});

// ---------------------------------------------------------------------------
// LIVE: the formula's boundary is the server's boundary.
// ---------------------------------------------------------------------------

const TARGET_DATABASE = zzdTargetDatabases()[0] as string;
const AT_LIMIT_TABLE = 'dedalo_ts_test_rowsize_at';
const OVER_LIMIT_TABLE = 'dedalo_ts_test_rowsize_over';

function column(id: string, fieldModel: string, varcharLength?: number): FieldPlan {
	return {
		id,
		columnName: id,
		sourceChain: [],
		transform: [],
		column: varcharLength === undefined ? { fieldModel } : { fieldModel, varcharLength },
		policy: {},
		outputFormat: 'string',
	};
}

/** One column of every type sqlTypeFor emits — each one's width is on trial. */
const EVERY_TYPE: FieldPlan[] = [
	column('c_text', 'field_text'),
	column('c_mediumtext', 'field_mediumtext'),
	column('c_point', 'field_point'),
	column('c_enum', 'field_enum'),
	column('c_date', 'field_date'),
	column('c_datetime', 'field_datetime'),
	column('c_year', 'field_year'),
	column('c_boolean', 'field_boolean'),
	column('c_decimal', 'field_decimal'),
	column('c_int', 'field_int'),
	column('c_short_varchar', 'field_varchar', 40), // 160 bytes: 1-byte length prefix
];

/**
 * A section whose formula width is EXACTLY `target`: every-type columns, wide
 * VARCHAR filler (off-page capable, so InnoDB's own page check stays out of
 * the way), then a searched last VARCHAR + 1-byte boolean pads.
 */
function sectionAtWidth(tableName: string, target: number): SectionPlan {
	const make = (fields: FieldPlan[]): SectionPlan => ({
		sectionTipo: 'test1',
		tableName,
		tableTipo: 'testdd0',
		fields,
	});
	const base = [...EVERY_TYPE];
	let filler = 0;
	while (
		tableRowBytes(make([...base, column(`f_${filler}`, 'field_varchar', 1000)])).total <
		target - 600
	) {
		base.push(column(`f_${filler}`, 'field_varchar', 1000));
		filler++;
	}
	for (let last = 64; last <= 1300; last++) {
		for (let pads = 0; pads <= 12; pads++) {
			const fields = [
				...base,
				column('f_last', 'field_varchar', last),
				...Array.from({ length: pads }, (_, i) => column(`p_${i}`, 'field_boolean')),
			];
			if (tableRowBytes(make(fields)).total === target) return make(fields);
		}
	}
	throw new Error(`sectionAtWidth: no column mix sums to ${target} bytes`);
}

async function createErrno(section: SectionPlan): Promise<number | null> {
	try {
		await getTargetPool(TARGET_DATABASE).unsafe(generateCreateTable(section), []);
		return null;
	} catch (error) {
		return (error as { errno?: number }).errno ?? -1;
	}
}

describe('the row-width formula matches the live MariaDB boundary', () => {
	beforeAll(async () => {
		await requireSuiteMariadb('test/unit/diffusion_row_size_native.test.ts', [TARGET_DATABASE]);
		await dropSuiteScratchTables(TARGET_DATABASE, [AT_LIMIT_TABLE, OVER_LIMIT_TABLE]);
	}, 120_000); // a cold suite MariaDB lane installs and starts a server
	afterAll(async () => {
		await dropSuiteScratchTables(TARGET_DATABASE, [AT_LIMIT_TABLE, OVER_LIMIT_TABLE]);
		await closeAllTargetPools();
	});

	test(`a table sized at ${MARIADB_MAX_ROW_BYTES} bytes is created`, async () => {
		const section = sectionAtWidth(AT_LIMIT_TABLE, MARIADB_MAX_ROW_BYTES);
		expect(await createErrno(section)).toBeNull();
	});

	test(`a table sized at ${MARIADB_MAX_ROW_BYTES + 1} bytes is refused (errno 1118)`, async () => {
		const section = sectionAtWidth(OVER_LIMIT_TABLE, MARIADB_MAX_ROW_BYTES + 1);
		expect(await createErrno(section)).toBe(1118);
	});
});

// ---------------------------------------------------------------------------
// RCZ-181 — LIVE: a published table only grows; its retired columns count.
// ---------------------------------------------------------------------------

const EVOLVE_TABLE = 'dedalo_ts_test_rowsize_evolve';

/** A plan for EVOLVE_TABLE (the writer's own ensureSchema runs it). */
function evolvePlan(section: SectionPlan): PublicationPlan {
	return {
		planId: 'zzrowsz181',
		elementTipo: 'testdd_element',
		format: 'sql',
		serviceName: null,
		target: { kind: 'table', database: TARGET_DATABASE },
		sections: [section],
		recursion: { maxLevels: 1 },
		langPolicy: { langs: ['lg-eng'], mainLang: 'lg-eng' },
		warnings: [],
	};
}

async function liveColumnNames(): Promise<string[]> {
	const rows = (await getTargetPool(TARGET_DATABASE).unsafe(
		'SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? ORDER BY COLUMN_NAME',
		[TARGET_DATABASE, EVOLVE_TABLE],
	)) as { COLUMN_NAME: string }[];
	return rows.map((row) => row.COLUMN_NAME);
}

describe('RCZ-181: ALTER ADD is judged on the LIVE row, retired columns included', () => {
	beforeAll(async () => {
		await requireSuiteMariadb('test/unit/diffusion_row_size_native.test.ts', [TARGET_DATABASE]);
		await dropSuiteScratchTables(TARGET_DATABASE, [EVOLVE_TABLE]);
	}, 120_000);
	afterAll(async () => {
		await dropSuiteScratchTables(TARGET_DATABASE, [EVOLVE_TABLE]);
		await closeAllTargetPools();
	});

	test('a field renamed in a near-full table: refused typed and named BEFORE any ALTER; a column that fits is added', async () => {
		// published: a legal table ~2 KB under the ceiling, one wide column to retire
		const published = sectionAtWidth(EVOLVE_TABLE, MARIADB_MAX_ROW_BYTES - 2000);
		const retiredName = 'f_0';
		await (await mariadbSqlWriter.open(evolvePlan(published))).ensureSchema();
		const before = await liveColumnNames();
		expect(before).toContain(retiredName); // floor: the table was really created

		// the ontology renames f_0 → f_renamed: the PLAN still fits (compile accepts it) …
		const renamed: SectionPlan = {
			...published,
			fields: published.fields.map((field) =>
				field.columnName === retiredName
					? { ...field, id: 'f_renamed', columnName: 'f_renamed' }
					: field,
			),
		};
		expect(tableRowBytes(renamed).total).toBeLessThanOrEqual(MARIADB_MAX_ROW_BYTES);
		// … but the LIVE table keeps f_0: adding f_renamed is past 65535
		const refusal = await (await mariadbSqlWriter.open(evolvePlan(renamed))).ensureSchema().then(
			() => null,
			(error: unknown) => error as { code?: string; message?: string },
		);
		expect(refusal?.code).toBe('diffusion.table_too_wide');
		expect(refusal?.message).toContain(`${retiredName} varchar(1000)`);
		// what the job PERSISTS (runner: failedJobResult → toFailureRecord) names the cause
		const persisted = failedJobResult(refusal, 'Error. Diffusion run failed');
		expect(persisted.ok).toBe(false);
		const body = (persisted as { error: { code: string; message: string } }).error;
		expect(body.code).toBe('diffusion.table_too_wide');
		expect(body.message).toContain(`${retiredName} varchar(1000)`);
		expect(await liveColumnNames()).toEqual(before); // nothing half-applied

		// the formula is the server's: the same ALTER sent raw is errno 1118
		const raw = await getTargetPool(TARGET_DATABASE)
			.unsafe(`ALTER TABLE \`${EVOLVE_TABLE}\` ADD COLUMN \`f_renamed\` VARCHAR(1000) NULL`, [])
			.then(
				() => null,
				(error: unknown) => (error as { errno?: number }).errno ?? -1,
			);
		expect(raw).toBe(1118);

		// control: a new column that fits beside the retired one is added
		const grown: SectionPlan = {
			...published,
			fields: [...published.fields, column('c_small', 'field_varchar', 40)],
		};
		await (await mariadbSqlWriter.open(evolvePlan(grown))).ensureSchema();
		expect(await liveColumnNames()).toContain('c_small');
	});
});

// ---------------------------------------------------------------------------
// RDA-503 / RDA-468: what a column is declared as takes what the writer binds.
// ---------------------------------------------------------------------------

const VALUES_TABLE = 'dedalo_ts_test_field_values';

/** One value of every field_* model, as the projector hands it over. */
const VALUE_BY_COLUMN: Record<string, string> = {
	c_text: 'text',
	c_mediumtext: 'long text',
	c_point: '41.3,2.1',
	c_enum: 'yes',
	c_date: '2026-12-23',
	c_datetime: '2026-12-23 10:11:12',
	c_year: '2026',
	c_boolean: '1',
	c_decimal: '12.5',
	c_int: '7',
	c_short_varchar: 'short',
};

describe('every field model stores the value its field publishes', () => {
	beforeAll(async () => {
		await requireSuiteMariadb('test/unit/diffusion_row_size_native.test.ts', [TARGET_DATABASE]);
		await dropSuiteScratchTables(TARGET_DATABASE, [VALUES_TABLE]);
	}, 120_000);
	afterAll(async () => {
		await dropSuiteScratchTables(TARGET_DATABASE, [VALUES_TABLE]);
		await closeAllTargetPools();
	});

	const section: SectionPlan = {
		sectionTipo: 'test1',
		tableName: VALUES_TABLE,
		tableTipo: 'testdd0',
		fields: EVERY_TYPE,
	};
	const names = EVERY_TYPE.map((field) => field.columnName);

	test('one real value per model is written and read back', async () => {
		expect(Object.keys(VALUE_BY_COLUMN).sort()).toEqual([...names].sort()); // FLOOR: none left out
		await getTargetPool(TARGET_DATABASE).unsafe(generateCreateTable(section), []);
		const upsert = generateBatchUpsert(VALUES_TABLE, names, [
			{ sectionId: 1, lang: 'lg-eng', columns: VALUE_BY_COLUMN },
		]);
		await getTargetPool(TARGET_DATABASE).unsafe(upsert.sql, upsert.params);
		const rows = (await getTargetPool(TARGET_DATABASE).unsafe(
			`SELECT * FROM \`${VALUES_TABLE}\``,
			[],
		)) as Record<string, unknown>[];
		expect(rows).toHaveLength(1);
		expect(rows[0]?.c_point).toBe('41.3,2.1');
		for (const name of names) expect(rows[0]?.[name], name).not.toBeNull();
	});

	test('a value its column refuses names the column and the row, for a date too', async () => {
		await getTargetPool(TARGET_DATABASE).unsafe(generateCreateTable(section), []);
		const upsert = generateBatchUpsert(
			VALUES_TABLE,
			['c_date'],
			[
				{ sectionId: 2, lang: 'lg-eng', columns: { c_date: '2026-12-23' } },
				{ sectionId: 3, lang: 'lg-eng', columns: { c_date: 'about 1936' } },
			],
		);
		const error = await getTargetPool(TARGET_DATABASE)
			.unsafe(upsert.sql, upsert.params)
			.then(
				() => null,
				(caught: unknown) => caught,
			);
		expect(valueRejection(error)).toMatchObject({ column: 'c_date', row: 2 });
	});

	test('no upsert binds more values than one statement takes, however wide the table', async () => {
		const wide = Array.from({ length: 64 }, (_, n) => `w_${n}`);
		const rows = Array.from({ length: 1000 }, (_, n) => ({
			sectionId: n + 1,
			lang: 'lg-eng',
			columns: {},
		}));
		const limits = { maxRowsPerStatement: 5000, maxBytesPerStatement: 1e9 };
		const batches = planUpsertBatches(rows, wide, limits);
		expect(batches.flat()).toHaveLength(1000);
		for (const batch of batches) {
			expect(generateBatchUpsert('t', wide, batch).params.length).toBeLessThanOrEqual(
				MAX_STATEMENT_PLACEHOLDERS,
			);
		}
		expect(batches).toHaveLength(2); // as few statements as fit, not one row each
		// the setting still rules below the ceiling
		expect(planUpsertBatches(rows, ['a'], { ...limits, maxRowsPerStatement: 400 })).toHaveLength(3);
		// and a table wider than the ceiling still sends a row at a time
		const absurd = Array.from({ length: 70_000 }, (_, n) => `w_${n}`);
		expect(planUpsertBatches(rows.slice(0, 2), absurd, limits)).toHaveLength(2);
	});
});
