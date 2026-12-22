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
import { listSections } from '../../src/ai/mcp/tools/discovery.ts';
import { sanitizeClientSqo } from '../../src/core/concepts/sqo.ts';
import { deleteTldNodes, upsertDdOntologyNode } from '../../src/core/db/dd_ontology.ts';
import {
	findRecordTable,
	getMatrixTableFromTipo,
	getModelByTipo,
	getSectionTableVerdict,
} from '../../src/core/ontology/resolver.ts';
import { sweepRelationChildrenOrphans } from '../../src/core/relations/children_orphan_sweep.ts';
import { buildImplicitComponentListConfig } from '../../src/core/relations/request_config/implicit.ts';
import { countSectionRecords } from '../../src/core/search/count.ts';
import { buildSearchSql } from '../../src/core/search/sql_assembler.ts';
import { scanMissingDefaults } from '../../src/core/section/record/missing_default_check.ts';
import { defaultReconcileIO } from '../../src/core/section/record/observer_reconcile.ts';
import type { Principal } from '../../src/core/security/permissions.ts';
import {
	dropSituation,
	ensureSituation,
	situation,
} from '../../src/core/test_data/situations/situation.ts';
import { assertTestDatabase } from '../../src/core/test_data/test_database_marker.ts';
import { type AstNode, nameOf, walkAst } from '../helpers/ast_walk.ts';
import { DB_READY } from '../helpers/db_ready.ts';
import { parseSource } from '../helpers/matrix_table_brand_census.ts';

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
		// the observer reconcile's host-table IO: an unprovisioned-style SKIP, not a throw
		expect(await defaultReconcileIO.matrixTableFor('zzbt1')).toBeNull();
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
	'src/core/search/count.ts',
	'src/core/search/relation_targets.ts',
	'src/core/section/record/missing_default_check.ts',
	'src/core/section/record/observer_reconcile.ts',
	'src/core/section/record/wiped_filter_reconcile.ts',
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
