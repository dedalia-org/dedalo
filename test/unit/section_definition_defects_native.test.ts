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
import { buildSearchSql } from '../../src/core/search/sql_assembler.ts';
import { prefetchGridRecords } from '../../src/core/section/indexation_grid.ts';
import { readSection } from '../../src/core/section/read.ts';
import { scanMissingDefaults } from '../../src/core/section/record/missing_default_check.ts';
import { defaultReconcileIO } from '../../src/core/section/record/observer_reconcile.ts';
import { getPermissions, type Principal } from '../../src/core/security/permissions.ts';
import {
	dropSituation,
	ensureSituation,
	situation,
} from '../../src/core/test_data/situations/situation.ts';
import { assertTestDatabase } from '../../src/core/test_data/test_database_marker.ts';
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
	});
	let reader: Principal;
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
		reader = (await identities.install()).reader;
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
		await assertTestDatabase('section_definition_defects_native RDA-648');
		const pointer = {
			id: 1,
			type: 'dd151',
			section_tipo: 'zzbth1',
			section_id: 1,
			from_component_tipo: 'zzbti2',
		};
		// what the misdeclared section wrote before its table was retired
		await sql.unsafe(
			`INSERT INTO matrix_test (section_tipo, section_id, relation) VALUES ('zzbti1', 1, $1::text::jsonb)`,
			[encodeForJsonb({ zzbti2: [pointer] })],
		);
		try {
			const list = await buildRelationList('zzbth1', 1, { limit: 10, lang: 'lg-nolan' });
			expect(JSON.stringify(list.data)).toContain('zzbti1');
		} finally {
			await sql.unsafe(`DELETE FROM matrix_test WHERE section_tipo = 'zzbti1'`);
		}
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

/** Calls of the refusing door whose answer is only compared, or put in an object literal. */
function nameOnlyReads(source: string): number {
	const program = parseSource(source);
	expect(program).not.toBeNull();
	let found = 0;
	const isCall = (node: AstNode | undefined): boolean => {
		if (node?.type === 'ParenthesizedExpression' || node?.type === 'TSAsExpression') {
			return isCall(node.expression as AstNode);
		}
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
	});
	return found;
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
		});
		expect(
			nameOnlyReads(`
				const a = (await getMatrixTableFromTipo('a')) === 'x';
				const b = { t: await getMatrixTableFromTipo('b') };
				const c = await getMatrixTableFromTipo('c');
			`),
		).toBe(2);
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
