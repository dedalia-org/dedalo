/**
 * PUBLICATION SCHEMA — an sql element's run writes the `publication_schema` row the
 * publication APIs read for `resolve_inverse_relations=true` / `resolve_portal`
 * (v6 wrote it on ontology save; v7 wrote none, so `true` answered 400 on every
 * v7-published database — pubapi_v2 lab finding F2, 2026-11-24).
 *
 *   PURE — compile: `dd_relations` is the element's own section → table map; the
 *          ontology's `properties.diffusion.publication_schema` is kept verbatim and
 *          its `dd_relations` entries win; `dd_relations` names the table the plan writes
 *          (a real table, not an in-element alias); the v6 top-level spelling is read
 *          as a fallback with a warning; a
 *          malformed map or a table named `publication_schema` is a compile error.
 *   PURE — merge: the run's map is laid over the stored row (elements sharing a
 *          database, v6 field maps no v7 property declares), dd_relations key by key.
 *   PURE — `column_formats` (RDA-439): every published column's DECLARED format, global tables
 *          by what their maps write; merged column by column.
 *   LIVE — RDA-439 round trip: the engine publishes, the Publication API v2 (its own tree, a
 *          subprocess) reads: a declared JSON column's `[12]` is a list, a text column's `[12]`
 *          is text; a table nobody declared follows the value-shape rule.
 *   LIVE — the writer stores row 1 at ensureSchema; a pre-existing v6 row keeps its
 *          field maps and the run's entries win.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { join } from 'node:path';
import { readEnv } from '../../src/config/env.ts';
import type { MetaValueIR } from '../../src/diffusion/parsers/types.ts';
import { columnFormatsOf } from '../../src/diffusion/plan/column_formats.ts';
import type { ParserClassifier } from '../../src/diffusion/plan/compile.ts';
import { compileElementPlan, PlanCompileError } from '../../src/diffusion/plan/compile.ts';
import type { FieldPlan, PublicationPlan, SectionPlan } from '../../src/diffusion/plan/types.ts';
import type {
	OntologyIndex,
	VirtualDiffusionTree,
	VirtualTreeNode,
} from '../../src/diffusion/plan/virtual_tree.ts';
import type { FieldTransformSpec } from '../../src/diffusion/resolve/transform.ts';
import { fieldValuesToColumn } from '../../src/diffusion/resolve/transform.ts';
import { closeAllTargetPools, getTargetPool } from '../../src/diffusion/targets/mariadb/db.ts';
import {
	mergePublicationSchema,
	PUBLICATION_SCHEMA_TABLE,
} from '../../src/diffusion/targets/mariadb/sql_generator.ts';
import { applyTableState } from '../../src/diffusion/targets/mediastore/media_index.ts';
import { mariadbSqlWriter } from '../../src/diffusion/writers/mariadb_sql.ts';
import { dropSuiteScratchTables, requireSuiteMariadb } from '../helpers/suite_mariadb.ts';
import { zzdTargetDatabases } from '../helpers/zzd_diffusion_fixture.ts';

const testClassifier: ParserClassifier = () => 'runtime';

/** `column_formats` of the synthetic tree's two undeclared varchar fields: the default, text. */
const PLAIN_FORMATS = { objects: { title: 'text' }, images: { caption: 'text' } };

/** el → db → two tables (sec1 → 'objects', sec2 → 'images'), one varchar field each. */
function syntheticTree(
	elementProperties: Record<string, unknown>,
	firstTableName = 'objects',
	withAlias = false,
): VirtualDiffusionTree {
	const models: Record<string, string> = {
		dom: 'diffusion_domain',
		el: 'diffusion_element',
		db: 'database',
		tbl1: 'table',
		tbl2: 'table',
		tbl3: 'table_alias',
		f1: 'field_varchar',
		f2: 'field_varchar',
		f3: 'field_varchar',
	};
	const labels: Record<string, string> = {
		db: 'web_synthetic',
		tbl1: firstTableName,
		tbl2: 'images',
		f1: 'title',
		f2: 'caption',
		tbl3: 'objects_alias',
		f3: 'title',
	};
	const children: Record<string, string[]> = { tbl1: ['f1'], tbl2: ['f2'], tbl3: ['f3'] };
	const index = {
		nodeOf: async (tipo: string) =>
			models[tipo] === undefined
				? null
				: {
						tipo,
						parent: null,
						model: models[tipo],
						term: labels[tipo] === undefined ? null : { 'lg-eng': labels[tipo] },
						properties: null,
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
			properties: tipo === 'el' ? elementProperties : null,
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
			nodeOf('tbl1', ['db', 'el', 'dom'], { relatedSections: ['sec1'] }),
			nodeOf('tbl2', ['db', 'el', 'dom'], { relatedSections: ['sec2'] }),
			...(withAlias ? [nodeOf('tbl3', ['db', 'el', 'dom'], { relatedSections: ['sec1'] })] : []),
		],
	} as unknown as VirtualDiffusionTree;
}

const compile = (properties: Record<string, unknown>, firstTableName?: string, withAlias = false) =>
	compileElementPlan('el', {
		tree: syntheticTree(properties, firstTableName, withAlias),
		classifyParserFn: testClassifier,
	});

async function compileErrors(properties: Record<string, unknown>, firstTableName?: string) {
	try {
		await compile(properties, firstTableName);
	} catch (error) {
		expect(error).toBeInstanceOf(PlanCompileError);
		return (error as PlanCompileError).compileErrors;
	}
	throw new Error('expected a PlanCompileError');
}

describe('publication_schema — compile', () => {
	test('no ontology map: dd_relations is the element’s own section → table map', async () => {
		const plan = await compile({ diffusion: { type: 'sql' } });
		expect(plan.publicationSchema).toEqual({
			dd_relations: { sec1: 'objects', sec2: 'images' },
			column_formats: PLAIN_FORMATS,
		});
	});

	test('the ontology map is kept verbatim and its dd_relations entries win', async () => {
		const plan = await compile({
			diffusion: {
				type: 'sql',
				publication_schema: {
					image: 'images',
					dd_relations: { sec2: 'pictures', test1: 'interview' },
				},
			},
		});
		expect(plan.publicationSchema).toEqual({
			image: 'images',
			dd_relations: { sec1: 'objects', sec2: 'pictures', test1: 'interview' },
			column_formats: PLAIN_FORMATS,
		});
	});

	test('dd_relations names the table the plan writes, not an in-element alias of it', async () => {
		const plan = await compile({ diffusion: { type: 'sql' } }, undefined, true);
		expect(plan.sections.find((s) => s.sectionTipo === 'sec1')?.tableName).toBe('objects');
		expect(plan.publicationSchema?.dd_relations).toEqual({ sec1: 'objects', sec2: 'images' });
	});

	test('the v6 top-level spelling is read when the nested one is absent, with a warning', async () => {
		const plan = await compile({
			diffusion: { type: 'sql' },
			publication_schema: { image: 'images' },
		});
		expect(plan.publicationSchema).toEqual({
			image: 'images',
			dd_relations: { sec1: 'objects', sec2: 'images' },
			column_formats: PLAIN_FORMATS,
		});
		expect(
			plan.warnings.some((w) => w.includes("top-level 'publication_schema' is the v6 spelling")),
		).toBe(true);
	});

	test('both spellings: the nested one wins and the top-level one is named as ignored', async () => {
		const plan = await compile({
			diffusion: { type: 'sql', publication_schema: { photo: 'images' } },
			publication_schema: { image: 'images' },
		});
		expect(plan.publicationSchema).toEqual({
			photo: 'images',
			dd_relations: { sec1: 'objects', sec2: 'images' },
			column_formats: PLAIN_FORMATS,
		});
		expect(plan.warnings.some((w) => w.includes('is ignored'))).toBe(true);
	});
});

describe('publication_schema — merge over the stored row', () => {
	const ours = { image: 'images', dd_relations: { sec1: 'objects' } };

	test('no stored row, or an unreadable one: the run’s map as is', () => {
		expect(mergePublicationSchema(undefined, ours)).toEqual(ours);
		expect(mergePublicationSchema('not json', ours)).toEqual(ours);
		expect(mergePublicationSchema('[1]', ours)).toEqual(ours);
	});

	test('another element’s entries and v6 field maps survive; the run’s entries win', () => {
		const stored = JSON.stringify({
			image: 'old_images',
			informant: 'informant',
			dd_relations: { sec1: 'old_objects', test1: 'interview' },
		});
		expect(mergePublicationSchema(stored, ours)).toEqual({
			image: 'images',
			informant: 'informant',
			dd_relations: { sec1: 'objects', test1: 'interview' },
		});
	});

	test('column_formats merge per table and column: the run wins, other columns and tables stay', () => {
		const stored = {
			dd_relations: {},
			column_formats: { objects: { ids: 'text', retired: 'json' }, other: { a: 'json' } },
		};
		const run = { dd_relations: {}, column_formats: { objects: { ids: 'json', note: 'text' } } };
		expect(mergePublicationSchema(stored, run).column_formats).toEqual({
			objects: { ids: 'json', retired: 'json', note: 'text' },
			other: { a: 'json' },
		});
		expect(mergePublicationSchema({ column_formats: 'broken' }, run).column_formats).toEqual(
			run.column_formats,
		);
	});

	test('a column whose declaration was withdrawn loses the stored one', () => {
		const stored = { column_formats: { objects: { ids: 'json', note: 'text' } } };
		const run = { dd_relations: {}, column_formats: { objects: { ids: null } } };
		expect(mergePublicationSchema(stored, run).column_formats).toEqual({
			objects: { ids: null, note: 'text' },
		});
	});

	test('a malformed map is a compile error, never dropped silently', async () => {
		expect(
			await compileErrors({ diffusion: { type: 'sql', publication_schema: ['images'] } }),
		).toEqual([
			expect.stringContaining('properties.diffusion.publication_schema must be an object'),
		]);
		expect(
			await compileErrors({ diffusion: { type: 'sql', publication_schema: { image: 7 } } }),
		).toEqual([
			expect.stringContaining('properties.diffusion.publication_schema must be an object'),
		]);
		expect(
			await compileErrors({
				diffusion: { type: 'sql', publication_schema: { dd_relations: { sec1: ['x'] } } },
			}),
		).toEqual([expect.stringContaining('publication_schema.dd_relations must be an object')]);
	});

	test('a table named publication_schema is a compile error', async () => {
		expect(await compileErrors({ diffusion: { type: 'sql' } }, PUBLICATION_SCHEMA_TABLE)).toEqual([
			expect.stringContaining(`a table named '${PUBLICATION_SCHEMA_TABLE}' collides`),
		]);
	});
});

// ---------------------------------------------------------------------------
// LIVE: the writer lands the row the APIs read.
// ---------------------------------------------------------------------------

const TARGET_DATABASE = zzdTargetDatabases()[0] as string;
const TABLE = 'dedalo_ts_test_pubschema';

function planWith(schema: Record<string, unknown>): PublicationPlan {
	const section: SectionPlan = {
		sectionTipo: 'test3',
		tableName: TABLE,
		tableTipo: 'testdd0',
		fields: [],
	};
	return {
		planId: 'suite-pubschema',
		elementTipo: 'testdd_element',
		format: 'sql',
		serviceName: null,
		target: { kind: 'table', database: TARGET_DATABASE },
		sections: [section],
		recursion: { maxLevels: 1 },
		langPolicy: { langs: ['lg-eng'], mainLang: 'lg-eng' },
		warnings: [],
		publicationSchema: schema,
	};
}

async function readSchemaRows(): Promise<{ id: number; data: string }[]> {
	return (await getTargetPool(TARGET_DATABASE).unsafe(
		`SELECT id, data FROM ${PUBLICATION_SCHEMA_TABLE}`,
		[],
	)) as { id: number; data: string }[];
}

describe('publication_schema — writer', () => {
	beforeAll(async () => {
		await requireSuiteMariadb('test/unit/diffusion_publication_schema_native.test.ts', [
			TARGET_DATABASE,
		]);
		await dropSuiteScratchTables(TARGET_DATABASE, [TABLE, PUBLICATION_SCHEMA_TABLE]);
	}, 120_000); // a cold suite MariaDB lane installs and starts a server
	afterAll(async () => {
		await dropSuiteScratchTables(TARGET_DATABASE, [TABLE, PUBLICATION_SCHEMA_TABLE]);
		await closeAllTargetPools();
	});

	test('ensureSchema stores the map as row 1, then merges the next run over it', async () => {
		const first = { image: 'images', dd_relations: { test3: TABLE } };
		await (await mariadbSqlWriter.open(planWith(first))).ensureSchema();
		const rowsAfterFirst = await readSchemaRows();
		expect(rowsAfterFirst.map((row) => [Number(row.id), JSON.parse(row.data)])).toEqual([
			[1, first],
		]);

		const second = { dd_relations: { test3: 'other_table', test1: 'interview' } };
		await (await mariadbSqlWriter.open(planWith(second))).ensureSchema();
		const rowsAfterSecond = await readSchemaRows();
		expect(rowsAfterSecond.map((row) => [Number(row.id), JSON.parse(row.data)])).toEqual([
			[1, { image: 'images', dd_relations: { test3: 'other_table', test1: 'interview' } }],
		]);
	});

	test('a v6-shaped row (MyISAM, utf8mb3) keeps its field maps', async () => {
		const pool = getTargetPool(TARGET_DATABASE);
		await dropSuiteScratchTables(TARGET_DATABASE, [PUBLICATION_SCHEMA_TABLE]);
		await pool.unsafe(
			`CREATE TABLE ${PUBLICATION_SCHEMA_TABLE} (id int(11) NOT NULL, data mediumtext NOT NULL, PRIMARY KEY (id)) ENGINE=MyISAM DEFAULT CHARSET=utf8mb3 COLLATE=utf8mb3_unicode_ci`,
			[],
		);
		await pool.unsafe(`INSERT INTO ${PUBLICATION_SCHEMA_TABLE} (id, data) VALUES (1, ?)`, [
			JSON.stringify({ image: 'image', informant: 'informant' }),
		]);
		await (
			await mariadbSqlWriter.open(planWith({ dd_relations: { test3: TABLE } }))
		).ensureSchema();
		const rows = await readSchemaRows();
		expect(rows.map((row) => [Number(row.id), JSON.parse(row.data)])).toEqual([
			[1, { image: 'image', informant: 'informant', dd_relations: { test3: TABLE } }],
		]);
	});
});

// ---------------------------------------------------------------------------
// RDA-439: the declared column formats, engine → MariaDB → Publication API v2.
// ---------------------------------------------------------------------------

const OBJECTS = 'pubfmt_objects';
const IMAGES = 'pubfmt_images';
const GLOBAL = 'pubfmt_global';
const LEGACY = 'pubfmt_legacy';
const API_DIR = join(import.meta.dir, '..', '..', 'publication', 'server_api', 'v2');

const format = (output_format: string) => ({ process: { output_format } });
const mapTo = (target_column: string, source_columns: string[], extra = {}) => ({
	target_column,
	source_columns,
	...extra,
});

/** field tipo → [column, properties, model] of the three tables. */
const FIELDS: Record<string, [string, Record<string, unknown> | null, string?]> = {
	o1: ['pipe', format('json')],
	o2: ['ids', format('json')],
	o3: ['dating', format('string')],
	o4: ['note', null],
	o5: ['number', format('int'), 'field_int'],
	o6: ['price', format('string')],
	o7: ['raw', { process: { parser: [{ fn: 'parser_text::v5_html' }] } }], // no output_format
	i1: ['ref', format('json')],
	g1: ['ref_table', null],
	g2: ['link', null],
	g3: ['pair', null],
	g4: ['joined', null],
	g5: ['ids_copy', null],
	g6: ['dating_copy', null],
	g7: ['mixed', null],
	g8: ['price_copy', null],
	g9: ['raw_copy', null],
	g10: ['raw_list', null],
	g11: ['texts', null],
	g12: ['raw_joined', null],
};
const TABLE_FIELDS: Record<string, string[]> = {
	tbl1: ['o1', 'o2', 'o3', 'o4', 'o5', 'o6', 'o7'],
	tbl2: ['i1'],
	glb: ['g1', 'g2', 'g3', 'g4', 'g5', 'g6', 'g7', 'g8', 'g9', 'g10', 'g11', 'g12'],
};
const GLOBAL_MAPS: Record<string, unknown> = {
	tbl1: {
		global_table_maps: [
			{
				table_tipo: 'glb',
				columns_map: [
					mapTo('pair', ['section_id', 'number']),
					mapTo('joined', ['dating', 'note'], { format: 'string', separator: '' }),
					mapTo('ids_copy', ['ids']),
					mapTo('dating_copy', ['dating']),
					mapTo('mixed', ['dating']),
					mapTo('price_copy', ['price']),
					mapTo('raw_copy', ['raw']),
					mapTo('raw_list', ['raw', 'ids']),
					mapTo('texts', ['dating', 'price']),
					mapTo('raw_joined', ['raw', 'ids', 'price'], { format: 'string' }),
				],
			},
		],
	},
	tbl2: {
		global_table_maps: [{ table_tipo: 'glb', columns_map: [mapTo('mixed', ['ref'])] }],
	},
};

/** The synthetic element with two source tables and the global table both write. */
function formatsTree(): VirtualDiffusionTree {
	const tree = syntheticTree({ diffusion: { type: 'sql' } });
	const labels: Record<string, string> = { tbl1: OBJECTS, tbl2: IMAGES, glb: GLOBAL };
	const index: OntologyIndex = {
		...tree.index,
		nodeOf: async (tipo) => {
			const [label, properties, model] = FIELDS[tipo] ?? [labels[tipo], GLOBAL_MAPS[tipo] ?? null];
			if (label === undefined) return tree.index.nodeOf(tipo);
			return {
				tipo,
				parent: null,
				model: labels[tipo] !== undefined ? 'table' : (model ?? 'field_text'),
				term: { 'lg-eng': label },
				properties: properties as Record<string, unknown> | null,
				relations: null,
			};
		},
		childTipos: async (tipo) => TABLE_FIELDS[tipo] ?? [],
	};
	const nodes = tree.nodes.map((node) =>
		labels[node.tipo] === undefined
			? node
			: {
					...node,
					label: labels[node.tipo] as string,
					properties: GLOBAL_MAPS[node.tipo] as Record<string, unknown>,
					childrenTipos: TABLE_FIELDS[node.tipo] as string[],
					directChildrenTipos: TABLE_FIELDS[node.tipo] as string[],
				},
	);
	return { ...tree, nodes, index };
}

const compileFormats = () =>
	compileElementPlan('el', { tree: formatsTree(), classifyParserFn: testClassifier });

/** What the engine's own transform publishes for one lang-neutral cell. */
function publishedCell(atoms: MetaValueIR[], spec: FieldTransformSpec): string | null {
	const column = fieldValuesToColumn(atoms, spec, { langs: ['lg-eng'], mainLang: 'lg-eng' });
	return [...column.values()][0] ?? null;
}

interface ApiAnswers {
	objects: Record<string, unknown>[];
	images: { ref: Record<string, unknown>[] }[];
	search: Record<string, unknown>[];
	global: Record<string, unknown>[];
	legacy: Record<string, unknown>[];
}

const DRIVER = `
import { dispatch } from './src/router';
import { closePools } from './src/db/pool';
const get = async path => {
  const res = await dispatch('GET', '/' + process.env.DB_NAMES + '/tables/' + path);
  const body = await res.json();
  if (res.status !== 200) throw new Error(path + ' ' + res.status + ' ' + JSON.stringify(body));
  return body.data;
};
console.log(JSON.stringify({
  objects: await get('${OBJECTS}/records'),
  images: await get('${IMAGES}/records?resolve_relations=' + encodeURIComponent(JSON.stringify({ ref: '${OBJECTS}' }))),
  search: await get('${OBJECTS}/search?column=note&q=amphora'),
  global: await get('${GLOBAL}/records?sort=section_id'),
  legacy: await get('${LEGACY}/records'),
}));
await closePools();
`;

async function readThroughApi(): Promise<ApiAnswers> {
	const child = Bun.spawn([process.execPath, '-e', DRIVER], {
		cwd: API_DIR,
		env: {
			...process.env,
			DB_SOCKET: readEnv('DEDALO_DIFFUSION_DB_SOCKET') ?? '',
			DB_HOST: '',
			DB_USER: readEnv('DEDALO_DIFFUSION_DB_USER') ?? '',
			DB_PASSWORD: readEnv('DEDALO_DIFFUSION_DB_PASSWORD') ?? '',
			DB_NAMES: TARGET_DATABASE,
			DB_STATEMENT_TIMEOUT_MS: '0',
			MCP_ENABLED: 'false',
		},
		stdout: 'pipe',
		stderr: 'pipe',
	});
	const [stdout, stderr, code] = await Promise.all([
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
		child.exited,
	]);
	const line = stdout.trim().split('\n').pop() ?? '';
	if (code !== 0 || !line.startsWith('{'))
		throw new Error(`driver exited ${code}: ${stderr.slice(-2000)} ${stdout.slice(-500)}`);
	return JSON.parse(line) as ApiAnswers;
}

test('column_formats: a field with no output_format is declared only when it publishes text as it is', () => {
	const field = (columnName: string, model: string, extra: Partial<FieldPlan> = {}): FieldPlan => ({
		id: columnName,
		columnName,
		sourceChain: [{ kind: 'component', tipo: 'test1', model, sectionTipo: 'test3' }],
		transform: [],
		column: { fieldModel: 'field_text' },
		policy: {},
		...extra,
	});
	const section: SectionPlan = {
		sectionTipo: 'test3',
		tableName: 'Undeclared', // stored in lower case, as the API looks names up
		tableTipo: 'x1',
		fields: [
			field('Title', 'component_input_text'),
			field('code', 'component_section_id'),
			// stored objects, written as JSON text: the ontology declares nothing for them
			field('link', 'component_iri'),
			field('date', 'component_date'),
			field('place', 'component_geolocation'),
			field('piped', 'component_input_text', {
				transform: [{ fn: 'parser_helper::merge', options: { merge: 'pipe' } }],
			}),
			field('typed', 'component_iri', { outputFormat: 'string' }),
		],
	};
	expect(columnFormatsOf([section])).toEqual({
		undeclared: {
			title: 'text',
			code: 'text',
			link: null,
			date: null,
			place: null,
			piped: null,
			typed: 'text',
		},
	});
});

test('column_formats: a global column states what stays written — the last map, the last item, a map over provenance', async () => {
	const plan = await compileFormats();
	const [objects] = plan.sections as [SectionPlan];
	const [global] = objects.globalTables as [NonNullable<SectionPlan['globalTables']>[number]];
	const items = (...pairs: [string, 'json' | 'text'][]) => ({
		...global,
		columnsMap: pairs.map(([targetColumn, format]) => ({
			targetColumn,
			sourceColumns: [format === 'json' ? 'ids' : 'dating'],
			sourceFormats: [format],
		})),
	});
	const formats = columnFormatsOf([
		{
			...objects,
			globalTables: [
				items(['mixed', 'text'], ['pair', 'json']),
				items(['mixed', 'text'], ['mixed', 'json'], ['link', 'text']),
			],
		},
	])[GLOBAL];
	// `pair` is only in the first map: the second one's DELETE + INSERT leaves it NULL
	expect(formats).toMatchObject({ mixed: 'json', link: 'text', ref_table: 'text', pair: 'text' });
});

test('column_formats: the declared output format; a global column by what its maps write', async () => {
	const plan = await compileFormats();
	expect(plan.publicationSchema?.column_formats).toEqual({
		[OBJECTS]: {
			pipe: 'json',
			ids: 'json',
			dating: 'text',
			note: 'text',
			number: 'text',
			price: 'text',
			raw: null,
		},
		[IMAGES]: { ref: 'json' },
		// `mixed`: text from one section, JSON from the other — declared by neither
		[GLOBAL]: {
			ref_table: 'text',
			link: 'json',
			pair: 'json',
			joined: 'text',
			mixed: null,
			ids_copy: 'json',
			dating_copy: 'text',
			price_copy: 'text',
			raw_copy: null,
			raw_list: 'json',
			texts: 'json',
			raw_joined: 'text',
		},
	});
});

/** formatsTree with the second table under an element of its own, in the SAME database. */
function twoElementTree(maps?: unknown[]): VirtualDiffusionTree {
	const tree = formatsTree();
	const step = (tipo: string, model: string, label: string) => ({
		tipo,
		model,
		label,
		realTipo: null,
	});
	const dom = step('dom', 'diffusion_domain', 'dom');
	const el2 = step('el2', 'diffusion_element', 'el2');
	const db2 = step('db2', 'database', 'web_synthetic');
	const nodeOf = (tipo: string) => tree.nodes.find((node) => node.tipo === tipo) as VirtualTreeNode;
	const own = maps === undefined ? {} : { properties: { global_table_maps: maps } };
	return {
		...tree,
		nodes: [
			...tree.nodes.filter((node) => node.tipo !== 'tbl2'),
			{ ...nodeOf('el'), ...el2, parents: [dom] },
			{ ...nodeOf('db'), ...db2, parents: [el2, dom] },
			{ ...nodeOf('tbl2'), ...own, parents: [db2, el2, dom] },
		] as VirtualTreeNode[],
	};
}

test('RDA-1771: elements that share a global table declare ONE format per column, whichever runs last', async () => {
	const declaredBy = async (element: string, tree: VirtualDiffusionTree) => {
		const plan = await compileElementPlan(element, { tree, classifyParserFn: testClassifier });
		return plan.publicationSchema ?? {};
	};
	const globalOf = (row: Record<string, unknown>) =>
		(row.column_formats as Record<string, Record<string, unknown>>)[GLOBAL];
	// el maps ids_copy (JSON) and mixed (text); el2 has no map for ids_copy and maps mixed as JSON
	const tree = twoElementTree();
	const [first, second] = [await declaredBy('el', tree), await declaredBy('el2', tree)];
	expect(globalOf(second)).toEqual(globalOf(first));
	expect(globalOf(first)).toMatchObject({ ids_copy: 'json', dating_copy: 'text', mixed: null });
	const afterFirst = mergePublicationSchema(undefined, first);
	const afterSecond = mergePublicationSchema(afterFirst, second);
	expect(globalOf(afterSecond)).toEqual(globalOf(afterFirst));
	// each element still declares only its own source table
	expect(Object.keys(second.column_formats as object).sort()).toEqual([GLOBAL, IMAGES].sort());

	// control: an element that maps nothing into the table is no writer of it
	const alone = globalOf(await declaredBy('el', twoElementTree([])));
	expect(alone).toMatchObject({ ids_copy: 'json', mixed: 'text' });

	// el, which alone fills ids_copy, stops compiling: its rows still stand in the shared table,
	// so el2's run declares nothing for the column — 'text' would serve them as strings
	const broken = twoElementTree();
	const table = broken.nodes.find((node) => node.tipo === 'tbl1') as VirtualTreeNode;
	table.properties = { ...table.properties, is_publishable: 'yes' };
	expect(globalOf(await declaredBy('el2', broken))).toMatchObject({ ids_copy: null });
});

describe('RDA-439 — the engine publishes, the Publication API v2 reads', () => {
	const tables = [OBJECTS, IMAGES, GLOBAL, LEGACY, PUBLICATION_SCHEMA_TABLE];
	const row = (columns: Record<string, string | null>) => ({
		sectionId: 1,
		lang: 'lg-eng',
		columns,
	});
	let declared: ApiAnswers;
	let undeclared: ApiAnswers;

	beforeAll(async () => {
		await requireSuiteMariadb('test/unit/diffusion_publication_schema_native.test.ts', [
			TARGET_DATABASE,
		]);
		await dropSuiteScratchTables(TARGET_DATABASE, tables);

		const compiled = await compileFormats();
		const plan: PublicationPlan = {
			...compiled,
			target: { kind: 'table', database: TARGET_DATABASE },
		};
		const meta = { tipo: 'c1', sectionId: 1, sectionTipo: 'test3' };
		const pipe = publishedCell([{ kind: 'scalar', value: '12', lang: null, meta }], {
			transform: [{ fn: 'parser_helper::merge', options: { merge: 'pipe' } }],
			mergeColumns: [{ tipo: 'c1', model: 'component_number' }],
			outputFormat: 'json',
		});
		const locators = [
			{ section_tipo: 'test3', section_id: 7 },
			{ section_tipo: 'test3', section_id: 8 },
		];
		const ids = publishedCell([{ kind: 'json', value: locators, lang: null, meta }], {
			transform: [{ fn: 'parser_locator::get_section_id', options: {} }],
			outputFormat: 'json',
		});
		expect([pipe, ids]).toEqual(['[12]', '[7,8]']); // the bytes the ruling is about

		const writer = await mariadbSqlWriter.open(plan);
		await writer.ensureSchema();
		const [objects, images] = plan.sections as [SectionPlan, SectionPlan];
		await writer.writeRows(objects, [
			row({
				pipe,
				ids,
				dating: '[12]',
				note: '["amphora"]',
				number: '5',
				price: '[1936.50]',
				raw: '[1936.50]',
			}),
			{
				...row({ pipe, ids, dating: '[]', note: 'n', number: '5', price: 'true', raw: '["a"]' }),
				sectionId: 2,
			},
		]);
		await writer.writeRows(images, [row({ ref: '[1]' })]);
		const pool = getTargetPool(TARGET_DATABASE);
		await pool.unsafe(
			`CREATE TABLE \`${LEGACY}\` (section_id INT NOT NULL PRIMARY KEY, ids TEXT, dating TEXT, rel TEXT)`,
			[],
		);
		await pool.unsafe(`INSERT INTO \`${LEGACY}\` VALUES (1, '[7,8]', '[12]', '["7","8"]')`, []);

		declared = await readThroughApi();
		// The same tables as an engine older than the declarations left them.
		await pool.unsafe(
			`UPDATE ${PUBLICATION_SCHEMA_TABLE} SET data = JSON_REMOVE(data, '$.column_formats')`,
			[],
		);
		undeclared = await readThroughApi();
	}, 120_000);

	afterAll(async () => {
		await applyTableState(TARGET_DATABASE, OBJECTS, 'sec1', [], [1, 2]);
		await applyTableState(TARGET_DATABASE, IMAGES, 'sec2', [], [1]);
		await dropSuiteScratchTables(TARGET_DATABASE, tables);
		await closeAllTargetPools();
	});

	const OBJECT = {
		pipe: [12],
		ids: [7, 8],
		dating: '[12]',
		note: '["amphora"]',
		number: 5,
		price: '[1936.50]',
		raw: '[1936.50]',
	};

	test('a JSON column of bare numbers is a list; a text column is its text, whatever it looks like', () => {
		expect(declared.objects[0]).toEqual({ section_id: 1, lang: 'lg-eng', ...OBJECT });
	});

	test('the resolved relation and the search answer decode by the same declarations', () => {
		expect(declared.images[0]?.ref).toEqual([{ section_id: 1, lang: 'lg-eng', ...OBJECT }]);
		expect(declared.search).toEqual([expect.objectContaining(OBJECT)]);
	});

	test('a global table decodes a source by its declared format: text is copied, listed and joined byte for byte', () => {
		const [first, second] = declared.global.filter((entry) => entry.ref_table === OBJECTS);
		expect(first).toMatchObject({
			link: { table: OBJECTS, section_id: 1 },
			pair: [1, 5],
			joined: '[12]["amphora"]',
			ids_copy: [7, 8],
			dating_copy: '[12]',
			mixed: '[12]',
			price_copy: '[1936.50]',
			texts: ['[12]', '[1936.50]'],
			// undeclared: the rule the API reads it by — bare numbers in brackets are text
			raw_copy: '[1936.50]',
			raw_list: ['[1936.50]', [7, 8]],
			raw_joined: '[1936.50] | 7|8 | [1936.50]',
		});
		expect(second).toMatchObject({
			dating_copy: '[]', // text that looks like an empty list or a boolean is still text
			price_copy: 'true',
			texts: ['[]', 'true'],
			raw_copy: ['a'], // undeclared JSON is decoded, here as in the source table
			raw_list: [['a'], [7, 8]],
			raw_joined: 'a | 7|8 | true',
		});
		for (const [global, source] of [
			[first, declared.objects[0]],
			[second, declared.objects[1]],
		])
			expect([global?.raw_copy, global?.price_copy, global?.dating_copy, global?.ids_copy]).toEqual(
				[source?.raw, source?.price, source?.dating, source?.ids],
			);
	});

	test('a table published before the declarations: numbers in brackets are text, other JSON is decoded', () => {
		const legacy = [{ section_id: 1, ids: '[7,8]', dating: '[12]', rel: ['7', '8'] }];
		expect(declared.legacy).toEqual(legacy);
		expect(undeclared.legacy).toEqual(legacy);
		expect(undeclared.objects[0]).toMatchObject({
			pipe: '[12]',
			ids: '[7,8]',
			dating: '[12]',
			note: ['amphora'],
		});
		expect(undeclared.images[0]?.ref).toHaveLength(1); // relations resolve either way
	});
});
