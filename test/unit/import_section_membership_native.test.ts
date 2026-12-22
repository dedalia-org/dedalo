/**
 * IMPORT SECTION MEMBERSHIP — TS-native door gate (RCD-50).
 *
 * An import writes into ONE target section. A column/field mapped to a
 * component that is NOT a member of that section must refuse the run before
 * its dd800 record is minted and before any write — the write door cannot
 * catch it, because the importing superuser holds level 3 on every tipo, so
 * the foreign tipo used to land as an invisible key in the record's JSONB.
 *
 * Driven through the REAL doors as the superuser:
 *  - tool_import_dedalo_csv import_files (the run) and validate_import (the
 *    preflight, same sentence);
 *  - importMappedRecords (the MARC21 / Zotero executor).
 * Controls prove the doors still write members: a test3 component and, for a
 * global admin, a section-info audit component (dd199).
 *
 * Scratch: test3 records created at runtime, one ORPHAN zz component node
 * (a valid component no section carries), a per-user import dir under the
 * marked test media root. Everything swept after.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { config } from '../../src/config/config.ts';
import { deleteTldNodes, upsertDdOntologyNode } from '../../src/core/db/dd_ontology.ts';
import { sql } from '../../src/core/db/postgres.ts';
import { clearOntologyDerivedCaches } from '../../src/core/ontology/cache_invalidation.ts';
import { createSectionRecord } from '../../src/core/section/record/create_record.ts';
import { resolvePrincipal } from '../../src/core/security/permissions.ts';
import { assertTestDatabase } from '../../src/core/test_data/test_database_marker.ts';
import { importMappedRecords } from '../../src/core/tools/import_execute.ts';
import { foreignComponentTipos } from '../../src/core/tools/import_section_members.ts';
import type { ImportFileReport } from '../../src/core/tools/import_wire.ts';
import { getLoadedTool } from '../../src/core/tools/loader.ts';
import { sweepBulkRuns } from '../helpers/activity_rows.ts';
import { mustGet } from '../helpers/assert.ts';
import { cleanScratchRecord } from '../helpers/test_data.ts';

const SECTION = 'test3';
const TABLE = 'matrix_test';
const USER = 987690; // this gate's own import dir
const TEXT = 'test52'; // component_input_text of test3 (a member)
const CREATED_DATE = 'dd199'; // section-info audit component (member for a global admin)
/** component_input_text parked in a test3 `box elements` container (test115 → test34): a stored key, not in the edit form. */
const BOXED = 'test162';
const TLD = 'zzimem';
/** Orphan scratch component: a valid component_input_text no section carries. */
const FOREIGN = `${TLD}1`;
/** Orphan scratch dataframe slot: no main of test3 declares it. */
const FOREIGN_SLOT = `${TLD}2`;
/** Scratch VIRTUAL of test3 whose exclude_elements names the test45 grouper (TEXT + test100). */
const VIRTUAL = `${TLD}10`;
const EXCLUDED_GROUPER = 'test45';
const EXCLUDED_GEO = 'test100'; // component_geolocation under test45
/** The fixed IRI label slot (component_iri descriptor) — a `dd` node no section carries. */
const IRI_LABEL_SLOT = 'dd560';
/**
 * Scratch REAL section (review of RCD-50): one member component, a grouper
 * holding a component and a box container with a box-parked component, a
 * section_list, a button and a NESTED section with its own component; plus a
 * VIRTUAL of it that excludes the grouper.
 */
const REAL = `${TLD}30`;
const REAL_TEXT = `${TLD}31`;
const REAL_GROUPER = `${TLD}32`;
const GROUPED_TEXT = `${TLD}33`;
const REAL_BOX = `${TLD}34`;
const GROUPED_BOXED = `${TLD}35`;
const REAL_LIST = `${TLD}36`;
const REAL_BUTTON = `${TLD}37`;
const NESTED_SECTION = `${TLD}38`;
const NESTED_TEXT = `${TLD}39`;
const REAL_VIRTUAL = `${TLD}40`;
/** [tipo, parent, model] of the scratch real section's tree. */
const REAL_TREE: readonly [string, string, string][] = [
	[REAL, `${TLD}999999`, 'section'],
	[REAL_TEXT, REAL, 'component_input_text'],
	[REAL_GROUPER, REAL, 'section_group'],
	[GROUPED_TEXT, REAL_GROUPER, 'component_input_text'],
	[REAL_BOX, REAL_GROUPER, 'box elements'],
	[GROUPED_BOXED, REAL_BOX, 'component_input_text'],
	[REAL_LIST, REAL, 'section_list'],
	[REAL_BUTTON, REAL, 'button_new'],
	[NESTED_SECTION, REAL, 'section'],
	[NESTED_TEXT, NESTED_SECTION, 'component_input_text'],
];

const dir = resolve(config.media.rootPath ?? '', 'import/files', String(USER));
const created: number[] = [];
const bulkProcessIds: number[] = [];

async function newRecord(): Promise<number> {
	const id = await createSectionRecord(SECTION, -1);
	created.push(id);
	return id;
}

/** The whole stored row as text — a foreign key anywhere in it is a write. */
async function rowText(sectionId: number): Promise<string> {
	const rows = (await sql.unsafe(
		`SELECT row_to_json(t)::text AS j FROM ${TABLE} t WHERE section_tipo = $1 AND section_id = $2`,
		[SECTION, sectionId],
	)) as { j: string }[];
	return rows[0]?.j ?? '';
}

async function storedText(sectionId: number, tipo: string): Promise<unknown> {
	const rows = (await sql.unsafe(
		`SELECT string->$3 AS v FROM ${TABLE} WHERE section_tipo = $1 AND section_id = $2`,
		[SECTION, sectionId, tipo],
	)) as { v: unknown }[];
	return rows[0]?.v ?? null;
}

/** dd800 runs whose source-file component names `file`. */
async function bulkRunsFor(file: string): Promise<number> {
	const rows = (await sql.unsafe(
		`SELECT count(*)::int AS n FROM matrix_notes
		 WHERE section_tipo = 'dd800' AND string->'dd797' @> $1::text::jsonb`,
		[JSON.stringify([{ value: file }])],
	)) as { n: number }[];
	return rows[0]?.n ?? 0;
}

const KEY = { tipo: 'section_id', model: 'section_id' };
function col(tipo: string, model = 'component_input_text'): Record<string, unknown> {
	return { tipo, model, checked: true, map_to: tipo };
}

async function csvAction(
	action: 'import_files' | 'validate_import',
	file: string,
	csv: string,
	columnsMap: Record<string, unknown>[],
): Promise<Record<string, unknown>> {
	writeFileSync(resolve(dir, file), csv);
	const loaded = await getLoadedTool('tool_import_dedalo_csv');
	const res = await mustGet(loaded?.module.apiActions[action], action).handler({
		principal: await resolvePrincipal(-1),
		userId: USER,
		background: false,
		options: {
			files: [
				{ file, section_tipo: SECTION, bulk_process_label: file, ar_columns_map: columnsMap },
			],
		},
	});
	const report = (res.data as { files: Record<string, unknown>[] }).files[0] as Record<
		string,
		unknown
	>;
	const id = (report as Partial<ImportFileReport>).bulk_process_id;
	if (typeof id === 'number') bulkProcessIds.push(id);
	return report;
}

beforeAll(async () => {
	await assertTestDatabase('import_section_membership_native');
	mkdirSync(dir, { recursive: true });
	await deleteTldNodes(TLD);
	await upsertDdOntologyNode({
		tipo: FOREIGN,
		parent: `${TLD}999999`, // orphan: a valid tipo no node carries (SURF-1 grammar)
		model: 'component_input_text',
		tld: TLD,
		term: { 'lg-spa': 'scratch import membership foreign text' },
		is_model: false,
		is_translatable: false,
		is_main: false,
	});
	await upsertDdOntologyNode({
		tipo: FOREIGN_SLOT,
		parent: `${TLD}999999`,
		model: 'component_dataframe',
		tld: TLD,
		term: { 'lg-spa': 'scratch import membership foreign dataframe' },
		is_model: false,
		is_translatable: false,
		is_main: false,
	});
	await upsertDdOntologyNode({
		tipo: VIRTUAL,
		parent: `${TLD}999999`,
		model: 'section',
		tld: TLD,
		term: { 'lg-spa': 'scratch import membership virtual of test3' },
		is_model: false,
		is_translatable: false,
		is_main: false,
		relations: [{ tipo: SECTION }],
	});
	await upsertDdOntologyNode({
		tipo: `${TLD}11`,
		parent: VIRTUAL,
		model: 'exclude_elements',
		tld: TLD,
		term: { 'lg-spa': 'excluir' },
		is_model: false,
		is_translatable: false,
		is_main: false,
		relations: [{ tipo: EXCLUDED_GROUPER }],
	});
	for (const [order, [tipo, parent, model]] of REAL_TREE.entries()) {
		await upsertDdOntologyNode({
			tipo,
			parent,
			model,
			tld: TLD,
			term: { 'lg-spa': `scratch import membership ${model}` },
			is_model: false,
			is_translatable: false,
			is_main: false,
			order_number: order + 1,
		});
	}
	await upsertDdOntologyNode({
		tipo: REAL_VIRTUAL,
		parent: `${TLD}999999`,
		model: 'section',
		tld: TLD,
		term: { 'lg-spa': 'scratch import membership virtual of the scratch real' },
		is_model: false,
		is_translatable: false,
		is_main: false,
		relations: [{ tipo: REAL }],
	});
	await upsertDdOntologyNode({
		tipo: `${TLD}41`,
		parent: REAL_VIRTUAL,
		model: 'exclude_elements',
		tld: TLD,
		term: { 'lg-spa': 'excluir' },
		is_model: false,
		is_translatable: false,
		is_main: false,
		relations: [{ tipo: REAL_GROUPER }],
	});
	await clearOntologyDerivedCaches();
}, 30000);

afterAll(async () => {
	rmSync(dir, { recursive: true, force: true });
	await deleteTldNodes(TLD);
	await clearOntologyDerivedCaches();
	for (const id of created) await cleanScratchRecord(SECTION, id, TABLE);
	await sweepBulkRuns(bulkProcessIds);
	const residue = (await sql.unsafe(
		`SELECT count(*)::int AS n FROM ${TABLE} WHERE section_tipo = $1 AND section_id = ANY(string_to_array($2, ',')::int[])`,
		[SECTION, created.join(',') || '0'],
	)) as { n: number }[];
	expect(residue[0]?.n).toBe(0);
});

/** The executor's sentence (importMappedRecords). */
const SENTENCE = `'${FOREIGN}' is not a component of section '${SECTION}'`;
/** The CSV doors' sentence (validate_import and import_files: one wording). */
const CSV_SENTENCE = `Column '${FOREIGN}' maps to '${FOREIGN}', which is not a component of section '${SECTION}'`;

describe('CSV import_files — a column outside the target section', () => {
	test('A: refuses the whole file before the dd800 mint; nothing written', async () => {
		const host = await newRecord();
		const file = 'membership_foreign.csv';
		const report = await csvAction(
			'import_files',
			file,
			`section_id;${TEXT};${FOREIGN}\n${host};"member value";"foreign value"\n`,
			[KEY, col(TEXT), col(FOREIGN)],
		);
		expect(report.ok).toBe(false);
		expect(report.bulk_process_id).toBeNull();
		// Positive control for B's `errors: []`: the same channel CARRIES the refusal here.
		const errors = report.errors as { code?: string; message?: string }[];
		expect(errors.length).toBeGreaterThan(0);
		// a REPORT ISSUE (P2-23) under the CSV door's PUBLIC refusal code: its
		// engine-authored sentence is the message, nothing of the throw beside it
		const [issue] = errors;
		expect(issue?.code).toBe('request.invalid_options');
		expect(String(issue?.message)).toContain(CSV_SENTENCE);
		expect(await bulkRunsFor(file)).toBe(0);
		const row = await rowText(host);
		expect(row).not.toContain(FOREIGN);
		expect(row).not.toContain('foreign value');
		// The member column of the refused file is NOT written either.
		expect(row).not.toContain('member value');
	}, 60000);

	test('B (control): member columns import — an edit-form one and a box-parked one', async () => {
		const host = await newRecord();
		const report = await csvAction(
			'import_files',
			'membership_member.csv',
			`section_id;${TEXT};${BOXED}\n${host};"member only";"boxed member"\n`,
			[KEY, col(TEXT), col(BOXED)],
		);
		expect(report.errors).toEqual([]);
		expect(report.bulk_process_id).toEqual(expect.any(Number));
		expect(JSON.stringify(await storedText(host, TEXT))).toContain('member only');
		// A box-parked component is a stored key of the section: a member.
		expect(JSON.stringify(await storedText(host, BOXED))).toContain('boxed member');
	}, 60000);

	test('C: validate_import reports the same sentence', async () => {
		const host = await newRecord();
		const report = await csvAction(
			'validate_import',
			'membership_validate.csv',
			`section_id;${FOREIGN}\n${host};"x"\n`,
			[KEY, col(FOREIGN)],
		);
		expect(report.ok).toBe(false);
		expect((report.errors as string[]).join(' ')).toContain(CSV_SENTENCE);
	}, 60000);
});

describe('importMappedRecords (MARC21 / Zotero executor) — a field outside the target section', () => {
	const IMPORTER = { userId: -1, isGlobalAdmin: true, isDeveloper: true } as const;

	test('D: refuses the run before any write (mixed record: the member field is not written)', async () => {
		const host = await newRecord();
		let refusal: unknown = null;
		try {
			const report = await importMappedRecords(
				[
					{
						sectionId: host,
						fields: [
							{ component_tipo: TEXT, values: ['mapped member'] },
							{ component_tipo: FOREIGN, values: ['mapped foreign'] },
						],
					},
				],
				SECTION,
				IMPORTER,
			);
			if (report.bulkProcessId !== null) bulkProcessIds.push(report.bulkProcessId);
		} catch (error) {
			refusal = error;
		}
		expect(refusal).not.toBeNull();
		expect((refusal as { code?: string }).code).toBe('request.invalid');
		expect(String((refusal as Error).message)).toContain(SENTENCE);
		const row = await rowText(host);
		expect(row).not.toContain(FOREIGN);
		expect(row).not.toContain('mapped member');
	}, 60000);

	test('E: a new record whose field is foreign is not created', async () => {
		const marker = `membership-new-${Date.now()}`;
		await expect(
			importMappedRecords(
				[{ sectionId: null, fields: [{ component_tipo: FOREIGN, values: [marker] }] }],
				SECTION,
				IMPORTER,
			),
		).rejects.toThrow(SENTENCE);
		const rows = (await sql.unsafe(
			`SELECT count(*)::int AS n FROM ${TABLE} t WHERE section_tipo = $1 AND row_to_json(t)::text LIKE $2`,
			[SECTION, `%${marker}%`],
		)) as { n: number }[];
		expect(rows[0]?.n).toBe(0);
	}, 60000);

	test('F (control): member fields — a test3 component and the dd199 audit field — are written', async () => {
		const host = await newRecord();
		const report = await importMappedRecords(
			[
				{
					sectionId: host,
					fields: [
						{ component_tipo: TEXT, values: ['mapped member ok'] },
						{ component_tipo: CREATED_DATE, values: ['2001-02-03'] },
						{ component_tipo: BOXED, values: ['mapped boxed ok'] },
					],
				},
			],
			SECTION,
			IMPORTER,
		);
		if (report.bulkProcessId !== null) bulkProcessIds.push(report.bulkProcessId);
		expect(report.failed).toEqual([]);
		expect(report.updated).toBe(1);
		expect(await rowText(host)).toContain('"year": 2001');
		expect(JSON.stringify(await storedText(host, TEXT))).toContain('mapped member ok');
		expect(JSON.stringify(await storedText(host, BOXED))).toContain('mapped boxed ok');
	}, 60000);

	test('I: a LINK slot outside the section refuses the run too', async () => {
		const host = await newRecord();
		await expect(
			importMappedRecords(
				[
					{
						sectionId: host,
						fields: [{ component_tipo: TEXT, values: ['linked member'] }],
						links: [
							{
								component_tipo: FOREIGN,
								target: { sectionTipo: SECTION, componentTipo: TEXT },
								text: 'membership link name',
							},
						],
					},
				],
				SECTION,
				IMPORTER,
			),
		).rejects.toThrow(SENTENCE);
		expect(await rowText(host)).not.toContain('linked member');
	}, 60000);

	test('G: a non-admin importer: the section-info field is not a member (refused, nothing written)', async () => {
		const host = await newRecord();
		const NON_ADMIN = { userId: USER, isGlobalAdmin: false, isDeveloper: false } as const;
		await expect(
			importMappedRecords(
				[{ sectionId: host, fields: [{ component_tipo: CREATED_DATE, values: ['2001-02-03'] }] }],
				SECTION,
				NON_ADMIN,
			),
		).rejects.toThrow(`'${CREATED_DATE}' is not a component of section '${SECTION}'`);
	}, 60000);
});

describe('membership of dataframe slots', () => {
	test('H: a slot a member main declares (component_iri → dd560) is a member; an undeclared slot is not', async () => {
		const admin = await resolvePrincipal(-1);
		expect(
			await foreignComponentTipos([IRI_LABEL_SLOT, FOREIGN_SLOT, TEXT], SECTION, admin),
		).toEqual([FOREIGN_SLOT]);
	}, 60000);
});

describe('membership of a VIRTUAL section', () => {
	test("J: the real section's stored keys minus the excluded grouper's whole subtree", async () => {
		const admin = await resolvePrincipal(-1);
		expect(
			await foreignComponentTipos([TEXT, EXCLUDED_GEO, BOXED, CREATED_DATE], VIRTUAL, admin),
		).toEqual([TEXT, EXCLUDED_GEO]);
	}, 60000);
});

describe('membership is components only; exclusion reaches box-parked nodes', () => {
	test('K: groupers, box containers, lists, buttons and a nested section (and its components) are not members', async () => {
		const admin = await resolvePrincipal(-1);
		expect(
			await foreignComponentTipos(
				[
					REAL_TEXT,
					GROUPED_TEXT,
					GROUPED_BOXED,
					REAL_GROUPER,
					REAL_BOX,
					REAL_LIST,
					REAL_BUTTON,
					NESTED_SECTION,
					NESTED_TEXT,
				],
				REAL,
				admin,
			),
		).toEqual([REAL_GROUPER, REAL_BOX, REAL_LIST, REAL_BUTTON, NESTED_SECTION, NESTED_TEXT]);
	}, 60000);

	test("L: a virtual's excluded grouper takes its box-parked component with it", async () => {
		const admin = await resolvePrincipal(-1);
		expect(
			await foreignComponentTipos([REAL_TEXT, GROUPED_TEXT, GROUPED_BOXED], REAL_VIRTUAL, admin),
		).toEqual([GROUPED_TEXT, GROUPED_BOXED]);
	}, 60000);
});
