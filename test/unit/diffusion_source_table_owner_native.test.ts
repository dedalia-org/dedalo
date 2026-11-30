/**
 * RCX-056 / RCX-066 — ONE OWNER SECTION PER SOURCE TABLE.
 *
 * THE FINDING. A published source table is keyed (section_id, lang) with no
 * section_tipo column, and every door addresses its rows by section_id alone
 * (upsert, record delete, public-tier scan, media-index rebuild). Two sections
 * publishing to one (database, table) therefore overwrite and delete each
 * other's records. The compile never refused it (RCD-13 covers GLOBAL rows
 * only), and the runtime target map emitted EVERY section a node relates to
 * while the runner publishes only the first.
 *
 * WHAT IS ASSERTED
 *   C (compile, hermetic synthetic domains — plan/source_table_owners.ts):
 *     R1 two sections, one table name, ONE element: refused, both named.
 *     R2 two sections, one table name, two elements in ONE database: BOTH refused.
 *     A1 the same two elements in different databases: compile.
 *     A2 one section reaching one table through two elements (one owner): compiles.
 *     A3 two sections, two table names, one element: compiles.
 *   M (the runtime rule, pure — core diffusion_graph.ts markSharedSourceTables):
 *     a (db, table) two sections claim is marked on BOTH, naming the other;
 *     file targets and single-owner tables stay unmarked.
 *   NOT GATED here: public_tier_reconcile's skip of a marked table (reported in
 *     `shared_tables`, never judged) — it reads the live target map; the rule it
 *     reads (`shared_with`) is M's.
 *   D (the record-delete door — diffusion_delete.ts sqlTargetTerminalReason): a
 *     marked target is terminal and named; nothing is deleted from it.
 *   B (the media-index rebuild, temp marker store): a dir two sections claim is
 *     neither synced nor swept — the other section's markers survive — and the
 *     rebuild reports it instead of "OK".
 *
 * NOT HERMETIC (B only): a scratch media root (marker store) — no DB, no MariaDB.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { sqlTargetTerminalReason } from '../../src/core/diffusion_bridge/diffusion_delete.ts';
import {
	type DiffusionSqlTarget,
	markSharedSourceTables,
} from '../../src/core/diffusion_bridge/diffusion_graph.ts';
import type { ParserClassifier } from '../../src/diffusion/plan/compile.ts';
import { validateElementPlan } from '../../src/diffusion/plan/compile.ts';
import type {
	OntologyIndex,
	RawOntologyNode,
	VirtualDiffusionTree,
	VirtualPathItem,
	VirtualTreeNode,
} from '../../src/diffusion/plan/virtual_tree.ts';
import {
	overrideMediaIndexBaseForTests,
	rebuildMediaIndexStore,
} from '../../src/diffusion/targets/mediastore/media_index.ts';
import { scratchMediaRoot } from '../helpers/media_scratch_root.ts';

const runtimeClassifier: ParserClassifier = () => 'runtime';

const SECTION_A = 'zzsto10';
const SECTION_B = 'zzsto11';
const E1 = 'zzsto1';
const E2 = 'zzsto2';
const FIELD = 'zzsto9';

interface TableSpec {
	tipo: string;
	label: string;
	section: string;
}

interface ElementSpec {
	tipo: string;
	database: string;
	tables: TableSpec[];
}

function rawNode(tipo: string, model: string, label: string): RawOntologyNode {
	return {
		tipo,
		parent: null,
		model,
		term: { 'lg-eng': label },
		properties: null,
		relations: null,
	};
}

function elementItem(tipo: string): VirtualPathItem {
	return { tipo, model: 'diffusion_element', label: tipo, realTipo: null, type: 'sql' };
}

/** element → database → tables, each table one `title` field, relating one section. */
function makeDomain(elements: ElementSpec[]): VirtualDiffusionTree {
	const raw: Record<string, RawOntologyNode> = {
		[FIELD]: rawNode(FIELD, 'field_varchar', 'title'),
	};
	for (const table of elements.flatMap((element) => element.tables)) {
		raw[table.tipo] = rawNode(table.tipo, 'table', table.label);
	}
	const index: OntologyIndex = {
		nodeOf: async (tipo) => raw[tipo] ?? null,
		childTipos: async () => [],
		relatedByModel: async () => [],
		relationTipos: async () => [],
		resolveAlias: async () => null,
	};
	const nodes: VirtualTreeNode[] = [];
	for (const element of elements) {
		const elementNode: VirtualTreeNode = {
			tipo: element.tipo,
			model: 'diffusion_element',
			label: element.tipo,
			properties: { diffusion: { type: 'sql' } },
			realTipo: null,
			isAlias: false,
			parents: [],
			childrenTipos: [],
			directChildrenTipos: [],
			relatedSections: [],
		};
		const databaseItem: VirtualPathItem = {
			tipo: `${element.tipo}db`,
			model: 'database',
			label: element.database,
			realTipo: null,
		};
		nodes.push(elementNode, {
			...elementNode,
			tipo: databaseItem.tipo,
			model: 'database',
			label: element.database,
			properties: null,
			parents: [elementItem(element.tipo)],
		});
		for (const table of element.tables) {
			nodes.push({
				tipo: table.tipo,
				model: 'table',
				label: table.label,
				properties: null,
				realTipo: null,
				isAlias: false,
				parents: [databaseItem, elementItem(element.tipo)],
				childrenTipos: [FIELD],
				directChildrenTipos: [FIELD],
				relatedSections: [table.section],
			});
		}
	}
	return { domainName: 'sto_domain', domainTipo: 'zzsto0', nodes, index } as VirtualDiffusionTree;
}

async function validate(tree: VirtualDiffusionTree, elementTipo: string) {
	return validateElementPlan(elementTipo, { tree, classifyParserFn: runtimeClassifier });
}

function ownerLines(errors: readonly string[]): string[] {
	return errors.filter((line) => line.includes('is claimed by two sections'));
}

/** Two elements, one table each; E2's table is `label` for `section` in `database`. */
function twoElements(database: string, section: string, label = 'sto_objects'): ElementSpec[] {
	return [
		{
			tipo: E1,
			database: 'sto_web',
			tables: [{ tipo: 'zzsto3', label: 'sto_objects', section: SECTION_A }],
		},
		{ tipo: E2, database, tables: [{ tipo: 'zzsto4', label, section }] },
	];
}

describe('RCX-056 — compile: one owner section per source table', () => {
	test('R1 two sections, one table name, ONE element: refused, both named', async () => {
		const tree = makeDomain([
			{
				tipo: E1,
				database: 'sto_web',
				tables: [
					{ tipo: 'zzsto3', label: 'sto_objects', section: SECTION_A },
					{ tipo: 'zzsto4', label: 'sto_objects', section: SECTION_B },
				],
			},
		]);
		const report = await validate(tree, E1);
		expect(report.result).toBeNull();
		const lines = ownerLines(report.errors);
		expect(lines).toHaveLength(1);
		for (const fragment of [
			"table 'sto_objects'",
			"database 'sto_web'",
			`section '${SECTION_A}'`,
			`section '${SECTION_B}'`,
			'zzsto3',
			'zzsto4',
		]) {
			expect(lines[0]).toContain(fragment);
		}
	});

	test('R2 two sections, one table name, two elements in ONE database: BOTH refused', async () => {
		const tree = makeDomain(twoElements('sto_web', SECTION_B));
		for (const [elementTipo, other] of [
			[E1, E2],
			[E2, E1],
		] as const) {
			const report = await validate(tree, elementTipo);
			expect(report.result).toBeNull();
			const lines = ownerLines(report.errors);
			expect(lines).toHaveLength(1);
			expect(lines[0]).toContain(`element '${other}'`);
		}
	});

	const accepted: [string, ElementSpec[]][] = [
		['A1 the same two elements in DIFFERENT databases', twoElements('sto_web_b', SECTION_B)],
		['A2 ONE section reaching one table through two elements', twoElements('sto_web', SECTION_A)],
		[
			'A3 two sections, two table names, one database',
			twoElements('sto_web', SECTION_B, 'sto_objects_b'),
		],
	];
	for (const [name, elements] of accepted) {
		test(name, async () => {
			const tree = makeDomain(elements);
			for (const elementTipo of [E1, E2]) {
				const report = await validate(tree, elementTipo);
				expect(ownerLines(report.errors)).toEqual([]);
				expect(report.result?.sections).toHaveLength(1);
			}
		});
	}
});

function sqlTarget(element: string, database: string, table: string): DiffusionSqlTarget {
	return { element_tipo: element, type: 'sql', database_name: database, table_name: table };
}

describe('RCX-056/066 — the runtime rule: shared source tables are marked', () => {
	test('a (db, table) two sections claim is marked on BOTH; others stay unmarked', () => {
		const map = new Map<string, DiffusionSqlTarget[]>([
			[SECTION_A, [sqlTarget(E1, 'sto_web', 'sto_objects'), sqlTarget(E1, 'sto_web', 'sto_a')]],
			[
				SECTION_B,
				[
					sqlTarget(E2, 'sto_web', 'sto_objects'),
					{ element_tipo: E2, type: 'rdf', database_name: '', table_name: '' },
				],
			],
			['zzsto12', [{ element_tipo: E2, type: 'rdf', database_name: '', table_name: '' }]],
		]);
		markSharedSourceTables(map);
		const [aShared, aOwn] = map.get(SECTION_A) ?? [];
		const [bShared, bFile] = map.get(SECTION_B) ?? [];
		expect(aShared?.shared_with).toEqual([SECTION_B]);
		expect(bShared?.shared_with).toEqual([SECTION_A]);
		expect(aOwn?.shared_with).toBeUndefined();
		expect(bFile?.shared_with).toBeUndefined();
		expect(map.get('zzsto12')?.[0]?.shared_with).toBeUndefined();
	});
});

describe('RCX-056 — the record-delete door never deletes from a shared table', () => {
	test('a marked target is TERMINAL (named), an own table is deletable', () => {
		const shared = { ...sqlTarget(E2, 'sto_web', 'sto_objects'), shared_with: [SECTION_A] };
		const reason = sqlTargetTerminalReason(shared);
		expect(reason).toContain('sto_web.sto_objects');
		expect(reason).toContain(SECTION_A);
		expect(sqlTargetTerminalReason(sqlTarget(E1, 'sto_web', 'sto_a'))).toBeNull();
	});
});

describe('RCX-066 — the media-index rebuild never diff-syncs a shared table dir', () => {
	let root = '';
	beforeAll(() => {
		root = scratchMediaRoot('rcx066_shared_dir');
		overrideMediaIndexBaseForTests(root);
	});
	afterAll(() => {
		overrideMediaIndexBaseForTests(null);
		rmSync(root, { recursive: true, force: true });
	});

	test("both sections' markers survive, nothing is read, and the rebuild reports the table", async () => {
		const dir = join(root, 'dbs', 'sto_web', 'sto_objects');
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, `${SECTION_A}_5`), '');
		writeFileSync(join(dir, `${SECTION_B}_7`), '');
		const reads: string[] = [];
		const report = await rebuildMediaIndexStore(
			[
				{ database_name: 'sto_web', table_name: 'sto_objects', section_tipo: SECTION_A },
				{ database_name: 'sto_web', table_name: 'sto_objects', section_tipo: SECTION_B },
			],
			async (database, table) => {
				reads.push(`${database}.${table}`);
				return [5, 7];
			},
		);
		expect(reads).toEqual([]);
		expect(existsSync(dir)).toBe(true);
		expect(readdirSync(dir).sort()).toEqual([`${SECTION_A}_5`, `${SECTION_B}_7`]);
		expect(report.ok).toBe(false);
		expect(report.errors?.some((line) => line.includes('sto_web/sto_objects'))).toBe(true);
	});
});
