/**
 * IMPORT SECTION MEMBERSHIP for the RDF and media-file importers — TS-native
 * door gate (RCD-50 siblings).
 *
 * RCD-50 put the membership law (src/core/tools/import_section_members.ts) on
 * the CSV and mapped-record doors; tool_import_rdf and tool_import_files wrote
 * whatever component tipo their mapping named into the record, and a global
 * admin's level 3 on every tipo let the write door pass it — an invisible key
 * in a record no form, list or diffusion of its section reads.
 *
 *  - RDF executor (executeRdfImport): a set / link / intermediate / term whose
 *    component is not a member of the section of the record it writes is
 *    SKIPPED with the membership sentence (`request.invalid_data`) before the
 *    IRI's transaction — a term whose identifier is foreign is never created,
 *    nor a term only a foreign link reaches; the member ops of the same plan
 *    still commit.
 *  - import_files: a write pair the request names statically (role writes, the
 *    media target of a non-portal / match mode, the section-mode portal and its
 *    target) refuses the WHOLE request before any record is created; the pairs
 *    bound at run time (the default-mode portal's target, setComponentsData,
 *    assertPortalTargetWritable) refuse at their write, before it.
 *
 * Controls prove members still write. Scratch: orphan `zzimrf` component nodes
 * (valid components no section carries), test3 records created at runtime
 * (callers, terms, and every record the import user created), dd800 runs —
 * all swept, the sweep asserted.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { deleteTldNodes, upsertDdOntologyNode } from '../../src/core/db/dd_ontology.ts';
import { sql } from '../../src/core/db/postgres.ts';
import { clearOntologyDerivedCaches } from '../../src/core/ontology/cache_invalidation.ts';
import { getMatrixTableFromTipo } from '../../src/core/ontology/resolver.ts';
import { createSectionRecord } from '../../src/core/section/record/create_record.ts';
import type { Principal } from '../../src/core/security/permissions.ts';
import { assertTestDatabase } from '../../src/core/test_data/test_database_marker.ts';
import { getLoadedTool } from '../../src/core/tools/loader.ts';
import {
	assertPortalTargetWritable,
	setComponentsData,
} from '../../tools/tool_import_files/server/index.ts';
import {
	executeRdfImport,
	type RdfImportReport,
} from '../../tools/tool_import_rdf/server/rdf_import_execute.ts';
import type {
	RdfDdoStep,
	RdfFindOrCreateOp,
	RdfImportOp,
	RdfImportPlan,
	RdfIntermediateOp,
	RdfLinkOp,
	RdfSetOp,
	RecordRef,
} from '../../tools/tool_import_rdf/server/rdf_import_plan.ts';
import { sweepActivityRows } from '../helpers/activity_rows.ts';
import { mustGet } from '../helpers/assert.ts';
import { DB_READY } from '../helpers/db_ready.ts';
import { refusalOf } from '../helpers/refusal.ts';
import { cleanScratchRecord } from '../helpers/test_data.ts';

const SECTION = 'test3';
const TABLE = 'matrix_test';
const CODE = 'test162'; // component_input_text, member
const IRI = 'test140'; // component_iri, member
const PORTAL = 'test80'; // component_portal → test3, member
const IMAGE = 'test99'; // component_image, member
const FILENAME = 'test52'; // component_input_text, member
const ROOT: Principal = { userId: -1, isGlobalAdmin: true, isDeveloper: true };
/** The import_files run's user: its staging dir, and the creator of every record it makes. */
const FILES_USER = 987692;
const TLD = 'zzimrf';
const FOREIGN = `${TLD}1`; // orphan component_input_text
const FOREIGN_IMAGE = `${TLD}2`; // orphan component_image
const FOREIGN_PORTAL = `${TLD}3`; // orphan component_portal targeting test3 (on target: only membership refuses it)
const MEMBERSHIP = 'request.invalid_data';
const sentence = (tipo: string): string => `'${tipo}' is not a component of section '${SECTION}'`;

const RUN = `${Date.now()}${Math.floor(Math.random() * 1e6)}`;
const iriOf = (name: string): string => `http://zz.test/rdf-membership/${RUN}/${name}`;
const records = new Set<number>();
const bulkIds = new Set<number>();

// ---------------------------------------------------------------- op builders

const CALLER: RecordRef = { kind: 'caller' };
const ref = (key: string): RecordRef => ({ kind: 'found_or_created', key });
const BASE = { ontology_tipo: 'zzimrf90', rdf_predicate: 'zz:predicate' } as const;

function set(target: RecordRef, componentTipo: string, value: string): RdfSetOp {
	return {
		...BASE,
		op: 'set',
		target,
		section_tipo: SECTION,
		component_tipo: componentTipo,
		model: null,
		lang: 'lg-nolan',
		value: [{ value }],
	};
}

function term(key: string, identifier: string, matchTipo = IRI): RdfFindOrCreateOp {
	return {
		...BASE,
		op: 'find_or_create',
		key,
		class_tipo: 'zzimrf91',
		section_tipo: SECTION,
		match_component_tipo: matchTipo,
		match_model: 'component_iri',
		match_lang: 'lg-nolan',
		match_value: identifier,
		match_item: { iri: identifier },
		needs_fetch_iri: null,
	};
}

function link(componentTipo: string, to: RecordRef): RdfLinkOp {
	return {
		...BASE,
		op: 'link',
		target: CALLER,
		section_tipo: SECTION,
		component_tipo: componentTipo,
		model: null,
		to,
		to_section_tipo: SECTION,
	};
}

function intermediate(key: string, componentTipo: string, resource: string): RdfIntermediateOp {
	const path: RdfDdoStep[] = [
		{ section_tipo: SECTION, component_tipo: componentTipo, parent: SECTION },
		{ section_tipo: SECTION, component_tipo: IRI, parent: componentTipo },
	];
	return {
		...BASE,
		op: 'intermediate',
		key,
		target: CALLER,
		section_tipo: SECTION,
		component_tipo: componentTipo,
		model: null,
		intermediate_section_tipo: SECTION,
		match_value: resource,
		path,
	};
}

function plan(name: string, ops: RdfImportOp[]): RdfImportPlan {
	return { subject: iriOf(name), class_tipo: 'zzimrf91', section_tipo: SECTION, ops };
}

// ---------------------------------------------------------------- helpers

async function newRecord(): Promise<number> {
	const id = await createSectionRecord(SECTION, -1);
	records.add(id);
	return id;
}

async function rdf(callerId: number, plans: RdfImportPlan[]): Promise<RdfImportReport> {
	const report = await executeRdfImport({
		caller: { section_tipo: SECTION, section_id: callerId },
		plans,
		principal: ROOT,
		bulkLabel: 'import_rdf_files_membership_native',
	});
	if (report.bulk_process_id !== null) bulkIds.add(report.bulk_process_id);
	for (const created of report.created) records.add(created.section_id);
	return report;
}

/** The whole stored row as text — a foreign key anywhere in it is a write. */
async function rowText(sectionId: number): Promise<string> {
	const rows = (await sql.unsafe(
		`SELECT row_to_json(t)::text AS j FROM ${TABLE} t WHERE section_tipo = $1 AND section_id = $2`,
		[SECTION, sectionId],
	)) as { j: string }[];
	return rows[0]?.j ?? '';
}

/** test3 records the import_files user created (fresh hosts, portal children). */
async function filesUserRecords(): Promise<number[]> {
	const rows = (await sql.unsafe(
		`SELECT section_id FROM ${TABLE} WHERE section_tipo = $1 AND relation -> 'dd200' @> $2::text::jsonb`,
		[SECTION, JSON.stringify([{ section_tipo: 'dd128', section_id: String(FILES_USER) }])],
	)) as { section_id: number }[];
	return rows.map((row) => Number(row.section_id));
}

/** The test3 ids `tipo` on the record links to. */
async function linkedFrom(sectionId: number, tipo: string): Promise<number[]> {
	const rows = (await sql.unsafe(
		`SELECT (l ->> 'section_id')::int AS id
		   FROM ${TABLE}, jsonb_array_elements(COALESCE(relation -> $3::text, '[]'::jsonb)) AS l
		  WHERE section_tipo = $1 AND section_id = $2`,
		[SECTION, sectionId, tipo],
	)) as { id: number }[];
	return rows.map((row) => Number(row.id));
}

async function importFiles(options: Record<string, unknown>) {
	const loaded = await getLoadedTool('tool_import_files');
	return mustGet(loaded?.module.apiActions.import_files, 'import_files').handler({
		principal: ROOT,
		userId: FILES_USER,
		background: true,
		// A real staging key: the run reaches its records (an unstaged file fails at ingest).
		options: { key_dir: 'kd_import_membership', ...options },
	});
}

function skippedOf(report: RdfImportReport, tipo: string) {
	return report.skipped.filter((entry) => entry.component_tipo === tipo);
}

async function orphan(tipo: string, model: string, properties?: Record<string, unknown>) {
	await upsertDdOntologyNode({
		tipo,
		parent: `${TLD}999999`, // orphan: a valid tipo no section carries
		model,
		tld: TLD,
		term: { 'lg-spa': `scratch import membership ${model}` },
		is_model: false,
		is_translatable: false,
		is_main: false,
		...(properties === undefined ? {} : { properties }),
	});
}

describe.if(DB_READY)('RDF + media-file importers — the section membership law', () => {
	beforeAll(async () => {
		await assertTestDatabase('import_rdf_files_membership_native');
		await deleteTldNodes(TLD);
		await orphan(FOREIGN, 'component_input_text');
		await orphan(FOREIGN_IMAGE, 'component_image');
		await orphan(FOREIGN_PORTAL, 'component_portal', {
			source: {
				request_config: [{ sqo: { section_tipo: [{ value: [SECTION], source: 'section' }] } }],
			},
		});
		await clearOntologyDerivedCaches();
	}, 30000);

	afterAll(async () => {
		await assertTestDatabase('import_rdf_files_membership_native');
		await deleteTldNodes(TLD);
		await clearOntologyDerivedCaches();
		for (const id of await filesUserRecords()) records.add(id);
		for (const id of records) await cleanScratchRecord(SECTION, id, TABLE);
		const bulkTable = (await getMatrixTableFromTipo('dd800')) ?? 'matrix_notes';
		for (const id of bulkIds) await cleanScratchRecord('dd800', id, bulkTable);
		await sweepActivityRows(SECTION, [...records]);
		await sweepActivityRows('dd800', [...bulkIds]);
		const left = (await sql.unsafe(
			`SELECT count(*)::int AS n FROM ${TABLE} WHERE section_tipo = $1 AND section_id = ANY(string_to_array($2, ',')::int[])`,
			[SECTION, [...records].join(',') || '0'],
		)) as { n: number }[];
		expect(left[0]?.n ?? -1).toBe(0);
		expect(await filesUserRecords()).toHaveLength(0);
	}, 60000);

	describe('tool_import_rdf executor', () => {
		test('R1: a foreign set on the caller is skipped with the sentence; the member set commits', async () => {
			const caller = await newRecord();
			const report = await rdf(caller, [
				plan('r1', [set(CALLER, FOREIGN, 'foreign r1'), set(CALLER, CODE, 'member r1')]),
			]);
			const row = await rowText(caller);
			expect(row).not.toContain(FOREIGN);
			expect(row).not.toContain('foreign r1');
			expect(row).toContain('member r1');
			const skipped = skippedOf(report, FOREIGN);
			expect(skipped).toHaveLength(1);
			expect(skipped[0]?.code).toBe(MEMBERSHIP);
			expect(skipped[0]?.reason).toContain(sentence(FOREIGN));
			expect(report.written.map((entry) => entry.component_tipo)).toEqual([CODE]);
		}, 60000);

		test('R2: a term whose identifier is foreign is never created, and its link is skipped as depending on it', async () => {
			const caller = await newRecord();
			const report = await rdf(caller, [
				plan('r2', [term('t2', iriOf('t2'), FOREIGN), link(PORTAL, ref('t2'))]),
			]);
			expect(report.created).toHaveLength(0);
			expect(report.bulk_process_id).toBeNull();
			expect(await linkedFrom(caller, PORTAL)).toHaveLength(0);
			expect(skippedOf(report, FOREIGN)[0]?.reason).toContain(sentence(FOREIGN));
			const dependent = skippedOf(report, PORTAL);
			expect(dependent).toHaveLength(1);
			expect(dependent[0]?.reason).toContain('depends on t2');
		}, 60000);

		test('R3: a link through a foreign (on-target) portal is skipped, and the term only it reached is not created', async () => {
			const caller = await newRecord();
			const report = await rdf(caller, [
				plan('r3', [term('t3', iriOf('t3')), link(FOREIGN_PORTAL, ref('t3'))]),
			]);
			expect(report.created).toHaveLength(0);
			expect(await rowText(caller)).not.toContain(FOREIGN_PORTAL);
			const skipped = skippedOf(report, FOREIGN_PORTAL);
			expect(skipped).toHaveLength(1);
			expect(skipped[0]?.code).toBe(MEMBERSHIP);
			expect(skipped[0]?.reason).toContain(sentence(FOREIGN_PORTAL));
		}, 60000);

		test('R4: a foreign set on a found-or-created term is skipped; the term is still created and linked (control)', async () => {
			const caller = await newRecord();
			const report = await rdf(caller, [
				plan('r4', [
					term('t4', iriOf('t4')),
					set(ref('t4'), FOREIGN, 'foreign r4'),
					link(PORTAL, ref('t4')),
				]),
			]);
			expect(report.created).toHaveLength(1);
			const termId = mustGet(report.created[0], 'created term').section_id;
			expect(await linkedFrom(caller, PORTAL)).toEqual([termId]);
			const termRow = await rowText(termId);
			expect(termRow).toContain(iriOf('t4'));
			expect(termRow).not.toContain(FOREIGN);
			expect(skippedOf(report, FOREIGN)[0]?.code).toBe(MEMBERSHIP);
		}, 60000);

		test('R5: an intermediate through a foreign portal is never created', async () => {
			const caller = await newRecord();
			const report = await rdf(caller, [
				plan('r5', [
					intermediate('i5', FOREIGN_PORTAL, iriOf('i5')),
					{ ...set(ref('i5'), IRI, 'x'), value: [{ iri: iriOf('i5') }] },
				]),
			]);
			expect(report.created).toHaveLength(0);
			expect(await rowText(caller)).not.toContain(FOREIGN_PORTAL);
			expect(skippedOf(report, FOREIGN_PORTAL)[0]?.reason).toContain(sentence(FOREIGN_PORTAL));
		}, 60000);

		test("R6: a caller op is judged against the CALLER record's section, never the op's section_tipo", async () => {
			const caller = await newRecord();
			// test2 carries no test162: judged by the op's section it would be foreign.
			const report = await rdf(caller, [
				plan('r6', [{ ...set(CALLER, CODE, 'member r6'), section_tipo: 'test2' }]),
			]);
			expect(await rowText(caller)).toContain('member r6');
			expect(report.skipped.filter((entry) => entry.code === MEMBERSHIP)).toHaveLength(0);
		}, 60000);
	});

	describe('tool_import_files', () => {
		test('F1: setComponentsData refuses a foreign role write before writing; a member writes (control)', async () => {
			const host = await newRecord();
			const call = (tipo: string) =>
				setComponentsData({
					ddoMap: [{ role: 'input_component', tipo, section_tipo: SECTION }],
					sectionTipo: SECTION,
					sectionId: host,
					targetSectionTipo: SECTION,
					targetSectionId: host,
					currentFileName: 'f1.jpg',
					mediaFilePath: null,
					targetComponentModel: '',
					componentsTempData: [
						{ tipo, section_tipo: SECTION, value: [{ value: `typed ${tipo}` }] },
					],
					userId: -1,
					principal: ROOT,
					dataLang: 'lg-eng',
				});
			const refusal = await refusalOf(call(FOREIGN));
			expect(refusal.code).toBe(MEMBERSHIP);
			expect(refusal.message).toContain(sentence(FOREIGN));
			expect(await rowText(host)).not.toContain(FOREIGN);
			await call(CODE);
			expect(await rowText(host)).toContain(`typed ${CODE}`);
		}, 60000);

		const statics: [string, Record<string, unknown>, string][] = [
			[
				'F2: no ddo_map — the caller media component',
				{
					tool_config: { import_file_name_mode: 'named' },
					section_tipo: SECTION,
					tipo: FOREIGN_IMAGE,
					files_data: [{ name: 'f2-a.jpg' }],
				},
				FOREIGN_IMAGE,
			],
			[
				'F3: section_resource — a role write',
				{
					tool_config: {
						import_mode: 'section_resource',
						import_file_name_mode: 'named',
						ddo_map: [
							{ role: 'target_component', tipo: IMAGE, section_tipo: SECTION },
							{ role: 'input_component', tipo: FOREIGN, section_tipo: SECTION },
						],
					},
					section_tipo: SECTION,
					tipo: IMAGE,
					files_data: [{ name: 'f3-a.jpg' }],
				},
				FOREIGN,
			],
			[
				'F4: section mode — the component_option portal',
				{
					tool_config: {
						import_mode: 'section',
						ddo_map: [
							{ role: 'target_component', tipo: IMAGE, section_tipo: SECTION },
							{ role: 'component_option', tipo: FOREIGN_PORTAL, section_tipo: 'self' },
						],
					},
					section_tipo: SECTION,
					tipo: PORTAL,
					files_data: [{ name: 'f4-a.jpg', component_option: FOREIGN_PORTAL }],
				},
				FOREIGN_PORTAL,
			],
			[
				'F5: section mode — the media target of the portal',
				{
					tool_config: {
						import_mode: 'section',
						ddo_map: [
							{ role: 'target_component', tipo: FOREIGN_IMAGE, section_tipo: SECTION },
							{ role: 'component_option', tipo: PORTAL, section_tipo: 'self' },
						],
					},
					section_tipo: SECTION,
					tipo: PORTAL,
					files_data: [{ name: 'f5-a.jpg', component_option: PORTAL }],
				},
				FOREIGN_IMAGE,
			],
			[
				'F6: match mode — the matched record media component',
				{
					tool_config: {
						import_mode: 'section_resource',
						import_file_name_mode: 'match_freename',
						ddo_map: [
							{ role: 'target_component', tipo: FOREIGN_IMAGE, section_tipo: SECTION },
							{ role: 'target_filename', tipo: FILENAME, section_tipo: SECTION },
						],
					},
					section_tipo: SECTION,
					tipo: IMAGE,
					files_data: [{ name: 'f6-a.jpg' }],
				},
				FOREIGN_IMAGE,
			],
		];
		for (const [name, options, foreign] of statics) {
			test(`${name}: the whole request is refused before any record is created`, async () => {
				const refusal = await refusalOf(importFiles(options));
				expect(refusal.code).toBe(MEMBERSHIP);
				expect(refusal.publicMessage).toContain(sentence(foreign));
				expect(await filesUserRecords()).toHaveLength(0);
			}, 60000);
		}

		test('F7: default mode — the portal target media component is refused at the portal, before its child is born', async () => {
			const caller = await newRecord();
			const res = await importFiles({
				tool_config: {
					import_mode: 'default',
					ddo_map: [{ role: 'target_component', tipo: FOREIGN_IMAGE, section_tipo: SECTION }],
				},
				section_tipo: SECTION,
				tipo: PORTAL,
				section_id: caller,
				files_data: [{ name: 'f7-a.jpg' }],
			});
			const report = res.data as { errors: string[]; imported: number };
			expect(report.imported).toBe(0);
			expect(report.errors.join(' ')).toContain(sentence(FOREIGN_IMAGE));
			expect(await linkedFrom(caller, PORTAL)).toHaveLength(0);
			expect(await filesUserRecords()).toHaveLength(0);
		}, 60000);

		test('F10: default mode — a foreign calling portal is refused at its write, nothing linked', async () => {
			const caller = await newRecord();
			const res = await importFiles({
				tool_config: {
					import_mode: 'default',
					ddo_map: [{ role: 'target_component', tipo: IMAGE, section_tipo: SECTION }],
				},
				section_tipo: SECTION,
				tipo: FOREIGN_PORTAL,
				section_id: caller,
				files_data: [{ name: 'f10-a.jpg' }],
			});
			const report = res.data as { errors: string[]; imported: number };
			expect(report.imported).toBe(0);
			expect(report.errors.join(' ')).toContain(sentence(FOREIGN_PORTAL));
			expect(await rowText(caller)).not.toContain(FOREIGN_PORTAL);
			expect(await filesUserRecords()).toHaveLength(0);
		}, 60000);

		test('F8 (control): default mode with a member target reaches the portal (its child is born; the unstaged file fails later)', async () => {
			const caller = await newRecord();
			const res = await importFiles({
				tool_config: {
					import_mode: 'default',
					ddo_map: [{ role: 'target_component', tipo: IMAGE, section_tipo: SECTION }],
				},
				section_tipo: SECTION,
				tipo: PORTAL,
				section_id: caller,
				files_data: [{ name: 'f8-a.jpg' }],
			});
			const report = res.data as { errors: string[] };
			expect(report.errors.join(' ')).toContain('f8-a.jpg');
			expect(report.errors.join(' ')).not.toContain('is not a component of section');
			const children = await linkedFrom(caller, PORTAL);
			expect(children).toHaveLength(1);
			for (const id of children) records.add(id);
		}, 60000);

		test('F9: assertPortalTargetWritable refuses a foreign media component; a member passes (control)', async () => {
			const refusal = await refusalOf(assertPortalTargetWritable(ROOT, SECTION, FOREIGN_IMAGE));
			expect(refusal.code).toBe(MEMBERSHIP);
			expect(refusal.message).toContain(sentence(FOREIGN_IMAGE));
			expect(await assertPortalTargetWritable(ROOT, SECTION, IMAGE)).toBeUndefined();
		}, 60000);
	});
});
