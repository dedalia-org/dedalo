/**
 * RCD-13 — one global row, ONE writer per MariaDB database.
 *
 * THE FINDING. A global table row is keyed `<section_tipo>_<section_id>`
 * (core/diffusion_bridge/global_tables.ts globalRowKey) — no carrier, no
 * element in the key. The sql writer refreshes it delete-then-insert per
 * record (writers/mariadb_sql.ts writeRows). Two elements whose databases
 * resolve to ONE MariaDB database, each publishing the SAME section through a
 * DIFFERENT table that maps into the same global table (the audit's shape:
 * element 1 the real table, element 2 its alias carrying an alias-only
 * source), therefore write ONE physical row twice: the last publish wins, and
 * a carrier lacking an alias-only source writes NULL over the column the alias
 * filled (project/global_table.ts deriveGlobalRows). public_tier sees the row
 * present, so no drift is ever reported; a withdraw through one element also
 * deletes the row the other still publishes.
 *
 * THE LAW (compile, plan/global_row_writers.ts): such an element is REFUSED,
 * naming the global table, the database, the section and both writers — an
 * ontology defect is fixed, never published as a last-writer-wins race (the
 * C11 failure policy of plan/global_tables.ts).
 *
 * WHAT IS ASSERTED (hermetic synthetic two-element domain, no DB):
 *   R1. the audit shape (real table in E1, its alias with the alias-only
 *       source in E2, one database name): BOTH elements are refused, each line
 *       naming the other writer.
 *   R2. two unrelated REAL tables of one section, each with its own map to
 *       the same global node, one database: refused.
 *   R3. two DIFFERENT global nodes sharing one global table NAME in one
 *       database (one physical table): refused.
 *   A1. the same shape in two databases (the existing gate's G layout):
 *       compiles — each database holds its own global row.
 *   A2. one database, DIFFERENT sections (numisdata701/845 real-world shape:
 *       the alias publishes another section): compiles — distinct keys.
 *   A3. one database, same section, different global table names: compiles.
 *   R4. two REAL tables sharing one NAME, identical maps (two nodes = two
 *       writers: identity is the carrier tipo, never the label): refused.
 *   R5. the audit shape with the alias RELABELLED to its real table's name
 *       (the clobber survives the label; review of RCD-13): BOTH refused.
 *   R6. two REAL tables sharing one NAME, only one mapping the coins column
 *       (one writes NULL where the other writes the value): refused.
 *   A4. one database, the SAME table node reached by two elements (a
 *       diffusion_element_alias resolving to its real element's table — one
 *       carrier, one writer identity): compiles.
 *   P.  the premise, pure: both elements' global rows of one record share the
 *       key, and the real table's row carries NULL where the alias's carries
 *       the value (what the refusal prevents from reaching one row).
 */

import { describe, expect, test } from 'bun:test';
import type { ParserClassifier } from '../../src/diffusion/plan/compile.ts';
import { compileElementPlan, validateElementPlan } from '../../src/diffusion/plan/compile.ts';
import type { SectionPlan } from '../../src/diffusion/plan/types.ts';
import type {
	OntologyIndex,
	RawOntologyNode,
	VirtualDiffusionTree,
	VirtualPathItem,
	VirtualTreeNode,
} from '../../src/diffusion/plan/virtual_tree.ts';
import { deriveGlobalRows } from '../../src/diffusion/project/global_table.ts';

const runtimeClassifier: ParserClassifier = () => 'runtime';

const SECTION_A = 'zzgow10';
const SECTION_B = 'zzgow11';
const E1 = 'zzgow1';
const E2 = 'zzgow4';

interface RawSpec {
	model: string;
	label: string;
	properties?: Record<string, unknown> | null;
	children?: string[];
}

/** The global nodes (two of them share the name `gow_global`) + the source field nodes. */
const RAW: Record<string, RawSpec> = {
	zzgow20: { model: 'table', label: 'gow_global', children: ['zzgow21', 'zzgow22', 'zzgow23'] },
	zzgow21: { model: 'field_varchar', label: 'section_id', properties: { varchar: 64 } },
	zzgow22: { model: 'field_text', label: 'title' },
	zzgow23: { model: 'field_text', label: 'coins_list' },
	zzgow30: { model: 'table', label: 'gow_global', children: ['zzgow21', 'zzgow22'] },
	zzgow40: { model: 'table', label: 'gow_other_global', children: ['zzgow21', 'zzgow22'] },
	zzgow9: { model: 'field_varchar', label: 'title' },
	zzgow8: { model: 'field_varchar', label: 'coins' },
};

/** Map title←title (+ coins_list←coins when `withCoins`) into `globalTipo`. */
function mapsInto(globalTipo: string, withCoins = false): Record<string, unknown> {
	const columns = [{ target_column: 'title', source_columns: ['title'] }];
	if (withCoins) columns.push({ target_column: 'coins_list', source_columns: ['coins'] });
	return { global_table_maps: [{ table_tipo: globalTipo, columns_map: columns }] };
}

interface TableSpec {
	tipo: string;
	label: string;
	section: string;
	/** OWN raw properties. */
	own: Record<string, unknown> | null;
	/** Alias: the real table it points at (must be another TableSpec). */
	realTipo?: string;
	children: string[];
}

interface ElementSpec {
	tipo: string;
	database: string;
	/** A diffusion_element_alias of this element tipo (its nodes also belong to it). */
	aliasOf?: string;
	tables: TableSpec[];
}

function rawNode(tipo: string, spec: RawSpec): RawOntologyNode {
	return {
		tipo,
		parent: null,
		model: spec.model,
		term: { 'lg-eng': spec.label },
		properties: spec.properties ?? null,
		relations: null,
	};
}

function elementItem(tipo: string, aliasOf?: string): VirtualPathItem {
	return {
		tipo,
		model: aliasOf !== undefined ? 'diffusion_element_alias' : 'diffusion_element',
		label: tipo,
		realTipo: aliasOf ?? null,
		type: 'sql',
	};
}

/** A two-element (or more) synthetic domain: element → database → tables. */
function makeDomain(elements: ElementSpec[]): VirtualDiffusionTree {
	const raw: Record<string, RawOntologyNode> = {};
	const children: Record<string, string[]> = {};
	for (const [tipo, spec] of Object.entries(RAW)) {
		raw[tipo] = rawNode(tipo, spec);
		children[tipo] = spec.children ?? [];
	}
	const allTables = elements.flatMap((element) => element.tables);
	for (const table of allTables) {
		raw[table.tipo] = rawNode(table.tipo, {
			model: table.realTipo !== undefined ? 'table_alias' : 'table',
			label: table.label,
			properties: table.own,
		});
	}
	const index: OntologyIndex = {
		nodeOf: async (tipo) => raw[tipo] ?? null,
		childTipos: async (tipo) => children[tipo] ?? [],
		relatedByModel: async () => [],
		relationTipos: async () => [],
		resolveAlias: async () => null,
	};
	const nodes: VirtualTreeNode[] = [];
	for (const element of elements) {
		const elementNode: VirtualTreeNode = {
			tipo: element.tipo,
			model: element.aliasOf !== undefined ? 'diffusion_element_alias' : 'diffusion_element',
			label: element.tipo,
			properties: { diffusion: { type: 'sql' } },
			realTipo: element.aliasOf ?? null,
			isAlias: element.aliasOf !== undefined,
			parents: [],
			childrenTipos: [],
			directChildrenTipos: [],
			relatedSections: [],
		};
		const databaseTipo = `${element.tipo}db`;
		const databaseItem: VirtualPathItem = {
			tipo: databaseTipo,
			model: 'database',
			label: element.database,
			realTipo: null,
		};
		nodes.push(elementNode, {
			...elementNode,
			tipo: databaseTipo,
			model: 'database',
			label: element.database,
			properties: null,
			parents: [elementItem(element.tipo, element.aliasOf)],
		});
		for (const table of element.tables) {
			const real = allTables.find((candidate) => candidate.tipo === table.realTipo);
			const ownBag = table.own !== null && Object.keys(table.own).length > 0 ? table.own : null;
			nodes.push({
				tipo: table.tipo,
				model: table.realTipo !== undefined ? 'table_alias' : 'table',
				label: table.label,
				properties: ownBag ?? real?.own ?? null,
				realTipo: table.realTipo ?? null,
				isAlias: table.realTipo !== undefined,
				parents: [databaseItem, elementItem(element.tipo, element.aliasOf)],
				childrenTipos: table.children,
				directChildrenTipos: table.children,
				relatedSections: [table.section],
			});
		}
	}
	return { domainName: 'gow_domain', domainTipo: 'zzgow0', nodes, index } as VirtualDiffusionTree;
}

/** The audit shape: E1 real table (title), E2 its alias (title + the alias-only `coins`). */
function auditShape(
	databaseOfE2: string,
	aliasSection = SECTION_A,
	aliasLabel = 'gow_coins_alias',
): ElementSpec[] {
	return [
		{
			tipo: E1,
			database: 'gow_web',
			tables: [
				{
					tipo: 'zzgow3',
					label: 'gow_coins',
					section: SECTION_A,
					own: mapsInto('zzgow20', true),
					children: ['zzgow9'],
				},
			],
		},
		{
			tipo: E2,
			database: databaseOfE2,
			tables: [
				{
					tipo: 'zzgow6',
					label: aliasLabel,
					section: aliasSection,
					own: null,
					realTipo: 'zzgow3',
					children: ['zzgow9', 'zzgow8'],
				},
			],
		},
	];
}

/** Two elements, one table each, both REAL with their own maps. */
function twoReals(
	databaseOfE2: string,
	second: Partial<Pick<TableSpec, 'label' | 'section' | 'own' | 'children'>>,
): ElementSpec[] {
	return [
		{
			tipo: E1,
			database: 'gow_web',
			tables: [
				{
					tipo: 'zzgow3',
					label: 'gow_coins',
					section: SECTION_A,
					own: mapsInto('zzgow20'),
					children: ['zzgow9'],
				},
			],
		},
		{
			tipo: E2,
			database: databaseOfE2,
			tables: [
				{
					tipo: 'zzgow7',
					label: second.label ?? 'gow_coins_bis',
					section: second.section ?? SECTION_A,
					own: second.own ?? mapsInto('zzgow20'),
					children: second.children ?? ['zzgow9'],
				},
			],
		},
	];
}

async function validate(tree: VirtualDiffusionTree, elementTipo: string) {
	return validateElementPlan(elementTipo, { tree, classifyParserFn: runtimeClassifier });
}

function writerLines(errors: readonly string[]): string[] {
	return errors.filter((line) => line.includes('has two writers'));
}

describe('RCD-13 — refused: one global row with two writers in one database', () => {
	test('R1 the audit shape (real in E1, its alias with the alias-only source in E2): BOTH refused', async () => {
		const tree = makeDomain(auditShape('gow_web'));
		const first = await validate(tree, E1);
		const second = await validate(tree, E2);
		expect(first.result).toBeNull();
		expect(second.result).toBeNull();
		const firstLine = writerLines(first.errors);
		const secondLine = writerLines(second.errors);
		expect(firstLine).toHaveLength(1);
		expect(secondLine).toHaveLength(1);
		for (const fragment of [
			"global table 'gow_global'",
			"database 'gow_web'",
			`section '${SECTION_A}'`,
			"'gow_coins' (zzgow3)",
			"'gow_coins_alias' (zzgow6)",
		]) {
			expect(firstLine[0]).toContain(fragment);
			expect(secondLine[0]).toContain(fragment);
		}
		expect(firstLine[0]).toContain(`element '${E2}'`);
		expect(secondLine[0]).toContain(`element '${E1}'`);
	});

	test('R2 two unrelated REAL tables of one section, each mapping to the same global node: refused', async () => {
		const report = await validate(makeDomain(twoReals('gow_web', {})), E1);
		expect(report.result).toBeNull();
		expect(writerLines(report.errors)).toHaveLength(1);
		expect(writerLines(report.errors)[0]).toContain("'gow_coins_bis' (zzgow7)");
	});

	test('R3 two DIFFERENT global nodes under one global table NAME (one physical table): refused', async () => {
		const tree = makeDomain(twoReals('gow_web', { own: mapsInto('zzgow30') }));
		const report = await validate(tree, E2);
		expect(report.result).toBeNull();
		expect(writerLines(report.errors)).toHaveLength(1);
		expect(writerLines(report.errors)[0]).toContain("global table 'gow_global'");
	});

	test('R4 two REAL tables sharing one NAME, identical maps (two nodes = two writers): refused', async () => {
		const tree = makeDomain(twoReals('gow_web', { label: 'gow_coins' }));
		for (const elementTipo of [E1, E2]) {
			const report = await validate(tree, elementTipo);
			expect(report.result).toBeNull();
			expect(writerLines(report.errors)).toHaveLength(1);
		}
	});

	test('R5 the audit shape, alias RELABELLED to the real table name: BOTH refused', async () => {
		const tree = makeDomain(auditShape('gow_web', SECTION_A, 'gow_coins'));
		for (const [elementTipo, other] of [
			[E1, E2],
			[E2, E1],
		] as const) {
			const report = await validate(tree, elementTipo);
			expect(report.result).toBeNull();
			const lines = writerLines(report.errors);
			expect(lines).toHaveLength(1);
			expect(lines[0]).toContain('(zzgow3)');
			expect(lines[0]).toContain('(zzgow6)');
			expect(lines[0]).toContain(`element '${other}'`);
		}
	});

	test('R6 two REAL tables sharing one NAME, only one maps coins: refused', async () => {
		const tree = makeDomain(
			twoReals('gow_web', {
				label: 'gow_coins',
				own: mapsInto('zzgow20', true),
				children: ['zzgow9', 'zzgow8'],
			}),
		);
		for (const elementTipo of [E1, E2]) {
			const report = await validate(tree, elementTipo);
			expect(report.result).toBeNull();
			expect(writerLines(report.errors)).toHaveLength(1);
		}
	});
});

describe('RCD-13 — compiles: the global rows cannot meet', () => {
	const accepted: [string, ElementSpec[]][] = [
		['A1 the audit shape in TWO databases', auditShape('gow_web_alias')],
		['A2 one database, the alias publishes ANOTHER section', auditShape('gow_web', SECTION_B)],
		[
			'A3 one database, same section, different global table names',
			twoReals('gow_web', { own: mapsInto('zzgow40') }),
		],
		[
			'A4 one database, the SAME table node reached by an element and its alias element',
			[
				{ tipo: E1, database: 'gow_web', tables: [] },
				{
					tipo: E2,
					database: 'gow_web',
					aliasOf: E1,
					tables: [
						{
							tipo: 'zzgow3',
							label: 'gow_coins',
							section: SECTION_A,
							own: mapsInto('zzgow20'),
							children: ['zzgow9'],
						},
					],
				},
			],
		],
	];
	for (const [name, elements] of accepted) {
		test(name, async () => {
			const tree = makeDomain(elements);
			for (const elementTipo of [E1, E2]) {
				const report = await validate(tree, elementTipo);
				expect(report.errors).toEqual([]);
				expect(report.result?.sections[0]?.globalTables?.length).toBe(1);
			}
		});
	}
});

describe('RCD-13 — the premise (pure)', () => {
	test('P both elements write ONE key; the real table writes NULL where the alias writes the value', async () => {
		// Two databases so both compile; the rows are what one database would hold twice.
		const tree = makeDomain(auditShape('gow_web_alias'));
		const planOf = async (elementTipo: string): Promise<SectionPlan> => {
			const plan = await compileElementPlan(elementTipo, {
				tree,
				classifyParserFn: runtimeClassifier,
			});
			return plan.sections[0] as SectionPlan;
		};
		const realSection = await planOf(E1);
		const aliasSection = await planOf(E2);
		const row = { sectionId: '7', lang: 'lg-eng', columns: { title: 'T', coins: '["c1"]' } };
		const [realRow] = deriveGlobalRows(realSection, realSection.globalTables?.[0] as never, [row]);
		const [aliasRow] = deriveGlobalRows(aliasSection, aliasSection.globalTables?.[0] as never, [
			row,
		]);
		expect(realRow?.sectionId).toBe(aliasRow?.sectionId as string);
		expect(realRow?.columns.coins_list).toBeNull();
		expect(aliasRow?.columns.coins_list).not.toBeNull();
	});
});
