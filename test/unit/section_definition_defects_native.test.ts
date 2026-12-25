/**
 * TWO ONTOLOGY DEFINITION DEFECTS A SECTION LIST MUST SURVIVE (feature crawl #3, #4).
 *
 *  #4 — a section_list relation naming a model='label' node (dd1500/dd1560 list dd1478 and
 *       dd1543): the implicit column builder resolved the label node's term and the label
 *       guard refused it — internal.invariant on a dev server, a blank column in production.
 *       Label nodes are inert program strings: never a column.
 *  #3 — a section whose matrix_table is not a v7 record table (rsc370 → the v6
 *       `matrix_structurations`, never migrated): the search assembler's identifier gate
 *       answered internal.invariant (an engine bug). It is a DEFINITION defect the install
 *       must correct: ontology.invalid_node.
 *
 * Scratch TLDs zzlcol (situation) and zzbt (one node, torn down by TLD — dropSituation would
 * sweep the node's nonexistent table). dd1478 / dd489 are seed ontology, read only.
 *
 * #3's other half (P2-11): the resolver now REFUSES such a section at every record door, so
 * the doors that CLASSIFY sections across the install must skip it instead of aborting the
 * walk. Driven where the walk can be reached with zzbt1 alone (dashboard count, MCP
 * list_sections, missing defaults, the children-orphan census, the observer reconcile's
 * table IO); the remaining classifying doors (relation targets, stem peers, the wiped-filter /
 * declared-order / RAG / media-counter reconciles) need structure zzbt1 does not carry, so
 * an AST leg pins them all to the classifying read (findRecordTable / getSectionTableVerdict),
 * never the refusing one — planted control included.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { listSections } from '../../src/ai/mcp/tools/discovery.ts';
import { dispatchRqo } from '../../src/core/api/dispatch.ts';
import { buildPortalGridValue } from '../../src/core/components/component_info/widgets/grid.ts';
import { readWidgetRecord } from '../../src/core/components/component_info/widgets/widget_common.ts';
import { buildTagsInfo } from '../../src/core/components/component_text_area/tags_info.ts';
import { getTagPersonLabel } from '../../src/core/components/component_text_area/tags_persons.ts';
import { sanitizeClientSqo } from '../../src/core/concepts/sqo.ts';
import { deleteTldNodes, upsertDdOntologyNode } from '../../src/core/db/dd_ontology.ts';
import { encodeForJsonb } from '../../src/core/db/json_codec.ts';
import type { MatrixRecord } from '../../src/core/db/matrix.ts';
import { sql } from '../../src/core/db/postgres.ts';
import {
	findRecordTable,
	getMatrixTableFromTipo,
	getModelByTipo,
	getSectionTableVerdict,
} from '../../src/core/ontology/resolver.ts';
import { sweepRelationChildrenOrphans } from '../../src/core/relations/children_orphan_sweep.ts';
import { readStoredComponentData } from '../../src/core/relations/component_data_walk.ts';
import { equivalenceClassOf, memoizedGraphIO } from '../../src/core/relations/related.ts';
import { buildImplicitComponentListConfig } from '../../src/core/relations/request_config/implicit.ts';
import { buildDdInfoChain } from '../../src/core/resolve/dd_info.ts';
import { buildRelationList, resolveCellValue } from '../../src/core/resolve/relation_list.ts';
import { countSectionRecords } from '../../src/core/search/count.ts';
import { findInverseReferences } from '../../src/core/search/search_related.ts';
import { buildSearchSql } from '../../src/core/search/sql_assembler.ts';
import { prefetchGridRecords } from '../../src/core/section/indexation_grid.ts';
import { readSection } from '../../src/core/section/read.ts';
import { scanMissingDefaults } from '../../src/core/section/record/missing_default_check.ts';
import { defaultReconcileIO } from '../../src/core/section/record/observer_reconcile.ts';
import { getPermissions, type Principal } from '../../src/core/security/permissions.ts';
import { filterLocatorsInScope, scopeRecords } from '../../src/core/security/record_scope.ts';
import {
	dropSituation,
	ensureSituation,
	situation,
} from '../../src/core/test_data/situations/situation.ts';
import { assertTestDatabase } from '../../src/core/test_data/test_database_marker.ts';
import { openExportGrid } from '../../src/diffusion/export/grid.ts';
import type {
	FieldPlan,
	PublicationPlan,
	ResolveStep,
	SectionPlan,
} from '../../src/diffusion/plan/types.ts';
import { type ResolvedBatch, resolvePublication } from '../../src/diffusion/resolve/resolver.ts';
import { type AstNode, nameOf, walkAst } from '../helpers/ast_walk.ts';
import { DB_READY } from '../helpers/db_ready.ts';
import { parseSource } from '../helpers/matrix_table_brand_census.ts';
import { asPrincipal, type Grant, profileIdentities } from '../helpers/profile_identities.ts';
import { WRITE_PATH_CORPUS_FLOOR, writePathSourceFiles } from '../helpers/write_path_corpus.ts';

const LABEL_NODE = 'dd1478';
const LEGACY_TABLE_NODE = 'dd489'; // matrix_table 'matrix_structurations'

const LIST_SITUATION = situation({
	name: 'section_list with a label node',
	tld: 'zzlcol',
	nodes: [
		{ tipo: 'zzlcol1', parent: 'test1', model: 'section', term: { 'lg-eng': 'zzlcol section' } },
		{ tipo: 'zzlcol2', parent: 'zzlcol1', model: 'component_input_text', order_number: 1 },
		{
			tipo: 'zzlcol3',
			parent: 'zzlcol1',
			model: 'section_list',
			order_number: 2,
			relations: [{ tipo: 'zzlcol2' }, { tipo: LABEL_NODE }],
		},
	],
});

describe.if(DB_READY)('#4 a label node in a section_list is never a column', () => {
	beforeAll(async () => {
		await assertTestDatabase('section_definition_defects_native #4');
		await ensureSituation(LIST_SITUATION);
	});
	afterAll(async () => {
		expect(await dropSituation(LIST_SITUATION)).toBe(0);
	});

	test('the label node is dropped; the component column stays', async () => {
		expect(await getModelByTipo(LABEL_NODE)).toBe('label'); // non-vacuity
		const config = await buildImplicitComponentListConfig('zzlcol3', {
			ownerTipo: 'zzlcol1',
			ownerSectionTipo: 'zzlcol1',
			mode: 'list',
			ownerIsSection: true,
		});
		expect(config[0]?.show?.ddo_map.map((ddo) => ddo.tipo)).toEqual(['zzlcol2']);
	});
});

describe.if(DB_READY)('#3 a section naming a non-record table is an ontology defect', () => {
	beforeAll(async () => {
		await assertTestDatabase('section_definition_defects_native #3');
		await deleteTldNodes('zzbt');
		await upsertDdOntologyNode({
			tipo: 'zzbt1',
			parent: 'test1',
			model: 'section',
			tld: 'zzbt',
			term: { 'lg-eng': 'zzbt legacy-table section' },
			relations: [{ tipo: LEGACY_TABLE_NODE }],
		});
	});
	afterAll(async () => {
		await assertTestDatabase('section_definition_defects_native #3 teardown');
		await deleteTldNodes('zzbt');
	});

	test('a list read answers ontology.invalid_node, not internal.invariant', async () => {
		// non-vacuity: the ontology really names the legacy table…
		expect(await getSectionTableVerdict('zzbt1')).toEqual({
			kind: 'unrecognized',
			name: 'matrix_structurations',
		});
		// …and the resolver refuses it at the source with the same code (P2-11)
		const resolved = await getMatrixTableFromTipo('zzbt1').then(
			() => null,
			(e: unknown) => e as { code?: string; message?: string },
		);
		expect(resolved?.code).toBe('ontology.invalid_node');
		expect(resolved?.message).toContain('matrix_structurations');
		const sqo = sanitizeClientSqo({ section_tipo: ['zzbt1'], limit: 1 });
		const error = await buildSearchSql(sqo).then(
			() => null,
			(e: unknown) => e as { code?: string; message?: string },
		);
		expect(error?.code).toBe('ontology.invalid_node');
		expect(error?.message).toContain('matrix_structurations');
	});

	test('the census doors SKIP it — one misdeclared section never aborts a whole-install walk (P2-11)', async () => {
		const superuser: Principal = { userId: -1, isGlobalAdmin: true, isDeveloper: true };
		// the classifying read: no record table here, no throw
		expect(await findRecordTable('zzbt1')).toBeNull();
		// the area dashboard count: "not countable"
		expect(await countSectionRecords(superuser, 'zzbt1')).toBeNull();
		// MCP list_sections walks EVERY section: it answers, without zzbt1, with the rest
		const listed = (await listSections(superuser, {})).sections.map((section) => section.tipo);
		expect(listed).not.toContain('zzbt1');
		expect(listed).toContain('test3');
		// the missing-defaults scan reaches the section's table first: it completes —
		// over zzbt1 AND a test section that declares defaults (test1137 → test1146), so
		// the scan's census is non-empty and its empty `unreadable` is a measurement
		const scan = await scanMissingDefaults({ scope: ['zzbt1', 'test1137'] });
		expect(scan.scanned).toBeGreaterThan(0);
		expect(scan.unreadable).toEqual([]);
		// the children-orphan census names the table as skipped and finishes
		const sweep = await sweepRelationChildrenOrphans({
			apply: false,
			actor: -1,
			onlySections: ['zzbt1'],
		});
		expect(sweep.skippedTables).toEqual(['matrix_structurations']);
		expect(sweep.found).toEqual([]);
		// the permission rule itself, for a reader with no grant there: level 0, never a throw
		// (RDA-346 — one such section refused the whole area dashboard)
		const nobody: Principal = { userId: 999_999_946, isGlobalAdmin: false, isDeveloper: false };
		expect(await getPermissions(nobody, 'zzbt1', 'zzbt1')).toBe(0);
		expect(await countSectionRecords(nobody, 'zzbt1')).toBeNull();
		// the observer reconcile's host-table IO: an unprovisioned-style SKIP, not a throw
		expect(await defaultReconcileIO.matrixTableFor('zzbt1')).toBeNull();
	});
});

/**
 * RDA-359 — a HEALTHY host section whose portal names the misdeclared section as a
 * target. Its own definition and data are valid, so it opens, for root and for a
 * reader; the target is described without a table and its links show nothing.
 */
const HOST = situation({
	name: 'a portal into a section whose table this version does not hold',
	tld: 'zzbth',
	nodes: [
		{ tipo: 'zzbth1', parent: 'test1', model: 'section', relations: [{ tipo: 'test24' }] },
		{ tipo: 'zzbth2', parent: 'zzbth1', model: 'component_input_text' },
		{
			tipo: 'zzbth4',
			parent: 'zzbth1',
			model: 'component_text_area',
			properties: { tags_index: { tipo: 'zzbth5' } },
		},
		{ tipo: 'zzbth5', parent: 'zzbth1', model: 'component_portal' },
		{ tipo: 'zzbth7', parent: 'zzbth1', model: 'component_relation_index' },
		{
			tipo: 'zzbth6',
			parent: 'zzbth1',
			model: 'section_map',
			properties: { thesaurus: { term: 'zzbth2' } },
		},
		{
			tipo: 'zzbth3',
			parent: 'zzbth1',
			model: 'component_portal',
			properties: {
				source: {
					request_config: [
						{
							sqo: { section_tipo: [{ value: ['zzbti1'], source: 'section' }] },
							show: { ddo_map: [{ tipo: 'zzbti2', parent: 'self', section_tipo: 'zzbti1' }] },
						},
					],
				},
			},
		},
	],
	records: [
		{
			section_tipo: 'zzbth1',
			section_id: 1,
			columns: {
				string: { zzbth2: [{ id: 1, lang: 'lg-nolan', value: 'host text' }] },
				relation: {
					zzbth3: [
						{
							id: 1,
							type: 'dd151',
							section_tipo: 'zzbti1',
							section_id: 1,
							from_component_tipo: 'zzbth3',
						},
					],
					// an index tag on such a record, and one on a healthy record
					zzbth5: ['zzbti3', 'zzbth1'].map((section_tipo, index) => ({
						id: index + 1,
						type: 'dd96',
						tag_id: String(index + 1),
						section_tipo,
						section_id: 1,
						from_component_tipo: 'zzbth5',
					})),
				},
			},
		},
	],
});

describe.if(DB_READY)('RDA-359: a host section survives a target of an unrecognised table', () => {
	const identities = profileIdentities('zzbth', {
		reader: {
			userId: 975_651,
			project: 975_652,
			grants: ['zzbth1', 'zzbth2', 'zzbth3'].map((tipo): Grant => ['zzbth1', tipo, 2]),
		},
		// a scoped user who may also read the misdeclared section's components
		linker: {
			userId: 975_653,
			project: 975_654,
			grants: [
				...['zzbth1', 'zzbth2', 'zzbth3', 'zzbth7'].map((tipo): Grant => ['zzbth1', tipo, 2]),
				...['zzbti1', 'zzbti2'].map((tipo): Grant => ['zzbti1', tipo, 2]),
			],
		},
	});
	let reader: Principal;
	let linker: Principal;
	beforeAll(async () => {
		await deleteTldNodes('zzbti');
		for (const node of [
			{
				tipo: 'zzbti1',
				parent: 'test1',
				model: 'section',
				relations: [{ tipo: LEGACY_TABLE_NODE }],
			},
			{ tipo: 'zzbti2', parent: 'zzbti1', model: 'component_input_text' },
			// the same defect in a section that names its term (the label readers' other arm)
			{
				tipo: 'zzbti3',
				parent: 'test1',
				model: 'section',
				relations: [{ tipo: LEGACY_TABLE_NODE }],
			},
			{ tipo: 'zzbti4', parent: 'zzbti3', model: 'component_input_text' },
			{
				tipo: 'zzbti5',
				parent: 'zzbti3',
				model: 'section_map',
				properties: { thesaurus: { term: 'zzbti4' } },
			},
		]) {
			await upsertDdOntologyNode({ ...node, tld: 'zzbti', term: { 'lg-eng': node.tipo } });
		}
		await ensureSituation(HOST);
		({ reader, linker } = await identities.install());
	}, 60_000);
	afterAll(async () => {
		await identities.sweep();
		expect(await dropSituation(HOST)).toBe(0);
		await deleteTldNodes('zzbti');
	}, 60_000);

	test.each(['edit', 'list'])('%s: root and a reader open the record', async (mode) => {
		expect((await getSectionTableVerdict('zzbti1')).kind).toBe('unrecognized');
		const root: Principal = { userId: -1, isGlobalAdmin: true, isDeveloper: true };
		for (const principal of [root, reader]) {
			const { context, data } = await asPrincipal(principal, () =>
				readSection(
					{
						action: 'read',
						source: {
							action: 'search',
							model: 'section',
							tipo: 'zzbth1',
							section_tipo: 'zzbth1',
							mode,
						},
						sqo: { section_tipo: ['zzbth1'], limit: 10 },
						show: {
							ddo_map: ['zzbth2', 'zzbth3'].map((tipo) => ({
								tipo,
								parent: 'self',
								section_tipo: 'zzbth1',
							})),
						},
					} as never,
					principal,
				),
			);
			expect(JSON.stringify(data)).toContain('host text');
			const portal = (context as { tipo: string; request_config?: unknown }[]).find(
				(entry) => entry.tipo === 'zzbth3',
			);
			// the target is described, with no table
			expect(JSON.stringify(portal?.request_config)).toContain('"matrix_table":null');
			expect(JSON.stringify(portal?.request_config)).toContain('zzbti1');
			// the flat cell of the relation panels: the link shows nothing, as a gone record does
			expect(
				await asPrincipal(principal, () => resolveCellValue('zzbth1', 1, 'zzbth3', 'lg-nolan', [])),
			).toBeNull();
		}
	});

	test('the inverse side: a section of an unrecognised table pointing here keeps its pointer, no cells (RDA-648)', async () => {
		const list = await withPointerFromMisdeclared(() =>
			buildRelationList('zzbth1', 1, { limit: 10, lang: 'lg-nolan' }),
		);
		expect(JSON.stringify(list.data)).toContain('zzbti1');
	});

	test('a reader GRANTED the misdeclared section opens the host too: index, related records, scope (RDA-1567)', async () => {
		expect(await getPermissions(linker, 'zzbti1', 'zzbti1'), 'FLOOR: granted').toBe(2);
		const pointer = { section_tipo: 'zzbti1', section_id: 1 };
		const host = { section_tipo: 'zzbth1', section_id: 1 };
		await withPointerFromMisdeclared(() =>
			asPrincipal(linker, async () => {
				const { data } = await readSection(
					{
						action: 'read',
						source: {
							action: 'search',
							model: 'section',
							tipo: 'zzbth1',
							section_tipo: 'zzbth1',
							mode: 'edit',
						},
						sqo: { section_tipo: ['zzbth1'], limit: 10 },
						show: {
							ddo_map: ['zzbth2', 'zzbth7'].map((tipo) => ({
								tipo,
								parent: 'self',
								section_tipo: 'zzbth1',
							})),
						},
					} as never,
					linker,
				);
				expect(JSON.stringify(data)).toContain('host text');
				const index = (data as { tipo: string; entries?: Record<string, unknown>[] }[]).find(
					(item) => item.tipo === 'zzbth7',
				);
				// the pointer stays an entry (inverse relations are always complete), without content
				expect(index?.entries?.map((entry) => entry.section_tipo)).toContain('zzbti1');
				await buildRelationList('zzbth1', 1, {
					limit: 10,
					lang: 'lg-nolan',
					principal: linker,
				});
				expect(await scopeRecords(linker, [pointer, host])).toEqual([host]);
				expect(await filterLocatorsInScope([pointer, host], linker, 'dd128')).toEqual([host]);
			}),
		);
	});

	test('a speaker, an index tag, a graph label, a grid row and a widget cell of such a record are empty (RDA-1568)', async () => {
		const speaker = (section_tipo: string) =>
			getTagPersonLabel({ section_tipo, section_id: 1, component_tipo: 'zzbth3' });
		const linked = (section_tipo: string) => ({ section_tipo, section_id: 1 });
		const graph = await dispatchRqo(
			{
				action: 'get_section_terms',
				dd_api: 'dd_core_api',
				locators: [linked('zzbti3'), linked('zzbth1')],
				scope: null,
				lang: 'lg-nolan',
			} as never,
			{
				requestId: 'rda-1568',
				clientIp: '127.0.0.1',
				session: { userId: -1, username: 'root', isGlobalAdmin: true, csrfToken: 'tok' },
				csrfCandidate: 'tok',
				principal: { userId: -1, isGlobalAdmin: true, isDeveloper: true },
			} as never,
		);
		const gridRows = new Map<string, null | MatrixRecord>();
		await prefetchGridRecords(gridRows, [
			{ section_tipo: 'zzbti1', section_id: '1' },
			{ section_tipo: 'zzbth1', section_id: '1' },
		]);
		const { tags_info } = await buildTagsInfo(
			['index'],
			{ tipo: 'zzbth4', section_tipo: 'zzbth1', section_id: 1 },
			'lg-nolan',
			undefined,
		);
		const widget = await buildPortalGridValue('zzbth3', 'zzbth1', 1, 'lg-nolan', {});
		expect({
			legacy_name: (await speaker('zzbti1')).full_name,
			term_name: (await speaker('zzbti3')).full_name,
			graph: [graph.status, (graph.body as { data?: unknown }).data],
			// the healthy row beside it is still served
			grid: [gridRows.get('zzbti1_1'), gridRows.get('zzbth1_1')?.section_id],
			tags: tags_info.tags_index?.map((tag) => tag.label),
			widget_rows: widget.rows.length,
			widget_record: await readWidgetRecord('zzbti1', 1),
			walk: await readStoredComponentData('zzbti2', linked('zzbti1')),
		}).toEqual({
			legacy_name: '',
			term_name: '',
			graph: [200, { zzbti3_1: '', zzbth1_1: 'host text' }],
			grid: [null, 1],
			tags: ['', 'host text'],
			widget_rows: 1,
			widget_record: null,
			walk: [],
		});
	});

	/** What the misdeclared section wrote before its table was retired: a pointer at the host. */
	async function withPointerFromMisdeclared<T>(run: () => Promise<T>): Promise<T> {
		await assertTestDatabase('section_definition_defects_native pointer');
		const pointer = {
			id: 1,
			type: 'dd151',
			section_tipo: 'zzbth1',
			section_id: 1,
			from_component_tipo: 'zzbti2',
		};
		await sql.unsafe(
			`INSERT INTO matrix_test (section_tipo, section_id, relation) VALUES ('zzbti1', 1, $1::text::jsonb)`,
			[encodeForJsonb({ zzbti2: [pointer, { ...pointer, id: 2, type: 'dd96' }] })],
		);
		try {
			return await run();
		} finally {
			await sql.unsafe(`DELETE FROM matrix_test WHERE section_tipo = 'zzbti1'`);
		}
	}

	test('publication: a pointer from, a link to and a queued record of such a section never hold the host back (RDA-1535)', async () => {
		const field = (id: string, sourceChain: ResolveStep[]): FieldPlan => ({
			id,
			columnName: id,
			sourceChain,
			transform: [],
			column: { fieldModel: 'field_text' },
			policy: {},
		});
		const hop = (tipo: string, model: string): ResolveStep => ({
			kind: 'relation-hop',
			tipo,
			model,
			sectionTipo: 'zzbth1',
		});
		const text = (tipo: string, sectionTipo: string, parent?: string): ResolveStep => ({
			kind: 'component',
			tipo,
			model: 'component_input_text',
			sectionTipo,
			...(parent === undefined ? {} : { parent }),
		});
		const section = (sectionTipo: string, fields: FieldPlan[]): SectionPlan => ({
			sectionTipo,
			tableName: `${sectionTipo}_unused`,
			tableTipo: `${sectionTipo}_table`,
			fields,
		});
		const plan: PublicationPlan = {
			planId: 'rda-1535',
			elementTipo: 'test_element',
			format: 'sql',
			serviceName: null,
			target: { kind: 'table', database: 'scratch_unused' },
			sections: [
				section('zzbth1', [
					field('title', [text('zzbth2', 'zzbth1')]),
					field('linked', [hop('zzbth3', 'component_portal'), text('zzbti2', 'zzbti1', 'zzbth3')]),
					field('pointed_by', [hop('zzbth2', 'relation_list')]),
				]),
				section('zzbti1', [field('name', [text('zzbti2', 'zzbti1')])]),
			],
			recursion: { maxLevels: 1 },
			langPolicy: { langs: ['lg-nolan'], mainLang: 'lg-nolan' },
			warnings: [],
		};
		const resolve = async (sectionTipo: string) => {
			const batches: ResolvedBatch[] = [];
			for await (const batch of resolvePublication(plan, {
				sectionTipo,
				runStartedAt: 1_754_900_000,
				skipPublicationStateCheck: true,
				maxLevels: 1,
			})) {
				batches.push(batch);
			}
			return batches;
		};
		const batches = await withPointerFromMisdeclared(async () => {
			// control: the pointer is really in the inverse index
			const hits = await findInverseReferences([{ section_tipo: 'zzbth1', section_id: 1 }], {
				sectionTipos: 'all',
				limit: false,
				order: 'section_id',
			});
			expect(hits.map((hit) => hit.section_tipo)).toContain('zzbti1');
			return resolve('zzbth1');
		});
		expect(batches).toHaveLength(1);
		expect(batches[0]?.skipped).toEqual([]);
		expect(batches[0]?.errors).toEqual([]);
		expect(batches[0]?.rows.map((row) => row.sectionId)).toEqual([1]);
		expect(JSON.stringify(batches[0]?.rows)).toContain('host text');
		// the misdeclared section ITSELF is still refused, by name
		await expect(resolve('zzbti1')).rejects.toMatchObject({ code: 'ontology.invalid_node' });
	});

	test('export: a column that crosses into such a section is empty, the export runs (RDA-1535)', async () => {
		const segment = (tipo: string, model: string, section_tipo: string) => ({
			component_tipo: tipo,
			section_tipo,
			model,
			name: tipo,
		});
		const column = (...path: ReturnType<typeof segment>[]) => ({
			id: path[0]?.component_tipo,
			path,
		});
		const root: Principal = { userId: -1, isGlobalAdmin: true, isDeveloper: true };
		for (const principal of [root, linker]) {
			const lines: unknown[] = [];
			const grid = await openExportGrid({
				principal,
				applicationLang: 'lg-eng',
				options: {
					section_tipo: 'zzbth1',
					model: 'section',
					data_format: 'value',
					ar_ddo_to_export: [
						column(segment('zzbth2', 'component_input_text', 'zzbth1')),
						column(
							segment('zzbth3', 'component_portal', 'zzbth1'),
							segment('zzbti2', 'component_input_text', 'zzbti1'),
						),
					],
					sqo: { section_tipo: ['zzbth1'], limit: 10 },
				},
			});
			for await (const line of grid.lines) lines.push(line);
			expect(JSON.stringify(lines)).toContain('host text');
			expect(lines.at(-1)).toMatchObject({ t: 'end' });
		}
	});

	test('a link hop, a breadcrumb and a cell of such a record are empty, never a refusal (RDA-634)', async () => {
		const root: Principal = { userId: -1, isGlobalAdmin: true, isDeveloper: true };
		expect({
			hop: await memoizedGraphIO().readStored('zzbti2', 'zzbti1', 1),
			breadcrumb: await buildDdInfoChain('zzbti1', 1, 'lg-eng', { principal: root }),
			cell: await resolveCellValue('zzbti1', 1, 'zzbti2', 'lg-nolan', []),
		}).toEqual({ hop: [], breadcrumb: [], cell: null });
		// the observers' class walk still REFUSES it: a class must not be narrowed by it
		await expect(
			equivalenceClassOf(
				'zzbti2',
				{ section_tipo: 'zzbti1', section_id: 1, from_component_tipo: 'zzbti2' },
				'lg-nolan',
				new Map(),
			),
		).rejects.toMatchObject({ code: 'ontology.invalid_node' });
	});
});

/**
 * The CLASSIFYING doors — each walks many sections and must skip one whose declared table
 * is outside the set. Each reaches a section's table ONLY through the classifying read;
 * a call to the refusing record door (getMatrixTableFromTipo) in any of them is the
 * abort-the-walk regression the outcome legs above cannot all reach.
 */
const CLASSIFYING_DOORS: readonly string[] = [
	'src/ai/mcp/tools/discovery.ts',
	'src/ai/rag/reconcile.ts',
	'src/core/area_maintenance/widgets/counters_status.ts',
	'src/core/media/counter_reconcile.ts',
	'src/core/media/stem_address.ts',
	'src/core/relations/children_orphan_sweep.ts',
	'src/core/relations/declared_order_reconcile.ts',
	// the display readers of LINKED records (portal, frame and sibling-bag targets,
	// pointing sections, breadcrumb rows, relation-list cells): RDA-634 / RDA-648
	'src/core/relations/models/relation_index.ts',
	'src/core/relations/relation_core.ts',
	'src/core/resolve/dd_info.ts',
	'src/core/resolve/relation_list.ts',
	'src/core/search/count.ts',
	'src/core/search/hop_scope.ts',
	'src/core/security/record_scope.ts',
	'src/core/search/relation_targets.ts',
	'src/core/section/record/missing_default_check.ts',
	'src/core/section/record/observer_reconcile.ts',
	'src/core/section/record/wiped_filter_reconcile.ts',
	// a label or cell of a LINKED record: tags, speakers, indexing rows, info widgets (RDA-1568)
	'src/core/components/component_info/widgets/grid.ts',
	'src/core/components/component_info/widgets/widget_common.ts',
	'src/core/components/component_text_area/tags_info.ts',
	'src/core/components/component_text_area/tags_persons.ts',
	'src/core/relations/component_data_walk.ts',
	'src/core/section/indexation_grid.ts',
	// markers and files of every section, published today or not (RDF-2)
	'src/diffusion/targets/mariadb/public_tier_reconcile.ts',
];

const CLASSIFYING_READS = new Set(['findRecordTable', 'getSectionTableVerdict']);

/** The resolver calls of one source: plain or namespace-member callee names. */
function resolverCalls(source: string): { refusing: number; classifying: number } {
	const program = parseSource(source);
	expect(program).not.toBeNull();
	let refusing = 0;
	let classifying = 0;
	walkAst(program, [], (node: AstNode) => {
		if (node.type !== 'CallExpression') return;
		const callee = node.callee as AstNode;
		const name = callee.type === 'MemberExpression' ? nameOf(callee.property) : nameOf(callee);
		if (name === 'getMatrixTableFromTipo') refusing++;
		if (CLASSIFYING_READS.has(name)) classifying++;
	});
	return { refusing, classifying };
}

/**
 * Calls of the refusing door whose answer is only compared, tested (`.has(table)`) or put in
 * an object literal — also through `?? 'matrix'` and through a const whose EVERY use is one of
 * those (RDA-1535: the publication walk held its answer in a const and passed unseen). A const
 * compared with null alone is a door asking whether its own section exists: not one of them.
 */
function nameOnlyReads(source: string): number {
	const program = parseSource(source);
	expect(program).not.toBeNull();
	let found = 0;
	const isCall = (node: AstNode | undefined): boolean => {
		if (node?.type === 'ParenthesizedExpression' || node?.type === 'TSAsExpression') {
			return isCall(node.expression as AstNode);
		}
		if (node?.type === 'LogicalExpression') return isCall(node.left as AstNode);
		if (node?.type !== 'AwaitExpression') return false;
		const call = node.argument as AstNode;
		return (
			call.type === 'CallExpression' && nameOf(call.callee as AstNode) === 'getMatrixTableFromTipo'
		);
	};
	walkAst(program, [], (node: AstNode) => {
		if (node.type === 'BinaryExpression') {
			for (const side of [node.left, node.right]) if (isCall(side as AstNode)) found++;
		}
		if (node.type === 'ObjectProperty' && isCall(node.value as AstNode)) found++;
		if (node.type === 'BlockStatement') found += testedOnlyBindings(node, isCall);
	});
	return found;
}

type AnswerUse = 'tested' | 'null_check' | 'used';

/** What this use does with the answer: tests it, asks whether there is one, or uses it (reads, passes on, returns). */
function answerUse(parent: AstNode | undefined, use: AstNode): AnswerUse {
	if (parent?.type === 'BinaryExpression') {
		const sides = [parent.left, parent.right] as AstNode[];
		return sides.some((side) => side.type === 'NullLiteral') ? 'null_check' : 'tested';
	}
	if (parent?.type !== 'CallExpression') return 'used';
	const callee = parent.callee as AstNode;
	const asked = callee.type === 'MemberExpression' ? nameOf(callee.property) : '';
	return callee !== use && ['has', 'includes'].includes(asked) ? 'tested' : 'used';
}

/** The consts of one block bound to the refusing door's answer and only tested in it. */
function testedOnlyBindings(block: AstNode, isCall: (node: AstNode) => boolean): number {
	const bound = (block.body as AstNode[])
		.filter((statement) => statement.type === 'VariableDeclaration')
		.flatMap((statement) => statement.declarations as AstNode[])
		.filter((declaration) => isCall(declaration.init as AstNode))
		.map((declaration) => declaration.id as AstNode);
	return bound.filter((id) => {
		const uses: AnswerUse[] = [];
		walkAst(block, [], (node: AstNode, ancestors: readonly AstNode[]) => {
			if (node.type !== 'Identifier' || node === id || nameOf(node) !== nameOf(id)) return;
			const parent = ancestors.at(-1);
			if (parent?.type === 'MemberExpression' && parent.property === node) return; // `x.table`
			uses.push(answerUse(parent, node));
		});
		return uses.includes('tested') && !uses.includes('used');
	}).length;
}

describe('#3 the classifying doors never call the refusing record door (P2-11)', () => {
	test('each listed door reaches tables through the classifying read only', () => {
		// floor: the door list is the census (a list emptied by a careless edit checks nothing)
		expect(CLASSIFYING_DOORS.length).toBeGreaterThan(10);
		const offenders = CLASSIFYING_DOORS.flatMap((file) => {
			const calls = resolverCalls(readFileSync(file, 'utf8'));
			if (calls.classifying === 0) return [`${file}: no classifying read (stale entry?)`];
			if (calls.refusing > 0) return [`${file}: ${calls.refusing} getMatrixTableFromTipo call(s)`];
			return [];
		});
		expect(
			offenders,
			'a classifying door that calls getMatrixTableFromTipo aborts its whole walk on one misdeclared section — use findRecordTable',
		).toEqual([]);
	});

	test('census: nothing COMPARES or DESCRIBES a table through the refusing door (RDA-346/359)', () => {
		const files = writePathSourceFiles();
		expect(files.length).toBeGreaterThanOrEqual(WRITE_PATH_CORPUS_FLOOR);
		const sites = Object.fromEntries(
			files.flatMap((file) => {
				const source = readFileSync(join(import.meta.dir, '../..', file), 'utf8');
				if (!source.includes('getMatrixTableFromTipo(')) return [];
				const count = nameOnlyReads(source);
				return count === 0 ? [] : [[file, count]];
			}),
		);
		expect(
			sites,
			'the answer is only compared or stamped, never read from: use findRecordTable, or a misdeclared section breaks a door that is not about it',
		).toEqual({
			// the CALLER's own section: a request naming a misdeclared one is refused
			'src/core/area/read.ts': 1,
			// a write rule: two unrecognised tables must not compare equal as null === null
			'src/core/relations/parent_link_rule.ts': 2,
			// the section being written or restored: its save, delete, restore or child is refused
			'src/core/api/handlers/dd_core_api/save.ts': 1,
			'src/core/relations/children_write.ts': 1,
			'src/core/section/record/delete_door.ts': 1,
			'src/core/section/record/save_component.ts': 1,
			'src/core/tm_record/frame_as_of.ts': 1,
			'tools/tool_time_machine/server/tool_time_machine.ts': 1,
			// the searched section's own ACL rule: the search over it is refused anyway
			'src/core/search/sql_assembler.ts': 1,
		});
		expect(
			nameOnlyReads(`
				const a = (await getMatrixTableFromTipo('a')) === 'x';
				const b = { t: await getMatrixTableFromTipo('b') };
				const c = await getMatrixTableFromTipo('c');
			`),
		).toBe(2);
		// RDA-1535, the shape of the publication walk: held in a const, then only asked of a set
		expect(
			nameOnlyReads(`
				for (const hit of hits) {
					const table = (await getMatrixTableFromTipo(hit.tipo)) ?? 'matrix';
					if (!relationTables.has(table)) continue;
				}
			`),
		).toBe(1);
		// control: an answer that is tested AND read from is a record door
		expect(
			nameOnlyReads(`
				{
					const table = await getMatrixTableFromTipo('d');
					if (table === null) throw new Error('no table');
					await readMatrixRecord(table, 'd', 1);
				}
			`),
		).toBe(0);
	});

	test('planted: a direct call and a namespace-member call are both seen', () => {
		expect(
			resolverCalls(`
				import * as resolver from '../ontology/resolver.ts';
				import { getMatrixTableFromTipo, findRecordTable } from '../ontology/resolver.ts';
				await getMatrixTableFromTipo('a');
				await resolver.getMatrixTableFromTipo('b');
				await findRecordTable('c');
			`),
		).toEqual({ refusing: 2, classifying: 1 });
	});
});
