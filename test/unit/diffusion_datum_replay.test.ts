/**
 * Legacy datum replay — the stage E-F parity keystone (DIFFUSION_PLAN D3-P1).
 *
 * The old engine's frozen PHP wire fixtures (copied verbatim into
 * test/parity/fixtures/diffusion/legacy_datum/) are mapped through a
 * TEST-ONLY `legacyDatumToIR` adapter at the TRANSFORM+PROJECTION seam:
 * datum field groups → MetaValueIR atoms + FieldTransformSpec, then the NEW
 * engine's transform (resolve/transform.ts) and lang ladder
 * (project/lang_ladder.ts) produce the rows, diffed EXACTLY against the old
 * engine's outputs:
 *
 * - contract/php_response.golden.json → contract/processed_tables.golden.json
 *   (whole database/table/records/deletions, incl. the 'delete' sentinel →
 *   deletions mapping — oracle contract.test.ts:55-72);
 * - php_response_multilang.json → the 5-level ladder expectations the oracle
 *   pinned in processor_fixtures.test.ts:43-82 (exact / nolan / main_lang /
 *   any-available / missing→null, one row per configured lang);
 * - php_response_column_order.json → the no-parser column-aware auto-merge
 *   (processor_fixtures.test.ts:84-92 — 'Madrid, Spain | Paris, France');
 * - php_response_minimal.json → nolan value landing in the single configured
 *   lang (processor_fixtures.test.ts:18-41).
 *
 * The adapter deliberately mirrors ONLY the wire-shape mapping (flatten_fields
 * :290-327, sanitize_column_name :818-824, database/table resolution
 * :185-213); every semantic step runs through the production modules.
 */

import { describe, expect, test } from 'bun:test';
import type { MetaValueIR, ParserContext } from '../../src/diffusion/parsers/types.ts';
import type { ParserStepConfig } from '../../src/diffusion/plan/types.ts';
import type {
	ColumnLangValues,
	FieldProjectionPolicy,
} from '../../src/diffusion/project/lang_ladder.ts';
import {
	NOLAN_KEY,
	projectRecordRows,
	resolveColumnForLang,
} from '../../src/diffusion/project/lang_ladder.ts';
import { defaultPublicationValue } from '../../src/diffusion/resolve/default_value.ts';
import { buildRewriterFns } from '../../src/diffusion/resolve/rewriters.ts';
import type { FieldTransformSpec } from '../../src/diffusion/resolve/transform.ts';
import { fieldValuesToColumn, runFieldTransform } from '../../src/diffusion/resolve/transform.ts';
import legacyGolden from '../parity/fixtures/diffusion/legacy_datum/php_response.golden.json';
import legacyColumnOrder from '../parity/fixtures/diffusion/legacy_datum/php_response_column_order.json';
import legacyMinimal from '../parity/fixtures/diffusion/legacy_datum/php_response_minimal.json';
import legacyMultilang from '../parity/fixtures/diffusion/legacy_datum/php_response_multilang.json';
import processedGolden from '../parity/fixtures/diffusion/legacy_datum/processed_tables.golden.json';

// ---------------------------------------------------------------------------
// Legacy wire shapes (oracle lib/types.ts:48-135) — test-only.
// ---------------------------------------------------------------------------

interface LegacyEntry {
	value: unknown;
	[extra: string]: unknown;
}
interface LegacyFieldGroup {
	tipo: string;
	lang: string | null;
	entries: LegacyEntry[];
	id: string | null;
	section_id?: number | string;
	section_tipo?: string;
}
interface LegacyContextField {
	term: string;
	tipo: string;
	model: string;
	parent: string;
	parser: Record<string, unknown> | Record<string, unknown>[];
	columns?: { tipo: string; model: string }[];
	output_format?: string;
	empty_to_string?: unknown;
	default_value?: unknown;
}
interface LegacyDatumRecord {
	section_id: number | string;
	fields: Record<string, LegacyFieldGroup[]> | 'delete';
}
interface LegacyDatumGroup {
	diffusion_tipo: string;
	section_tipo: string;
	term: string;
	model: string;
	context: LegacyContextField[];
	data: LegacyDatumRecord[];
}
interface LegacyResponse {
	result: boolean;
	langs?: Record<string, string>;
	main_lang?: string;
	main?: { diffusion_tipo: string; term?: string; model: string }[];
	datum?: LegacyDatumGroup[];
}

/** The old engine's processed table shape (oracle types.ts:153-166). */
interface ReplayedTable {
	database_name: string;
	table_name: string;
	section_tipo: string;
	records: {
		section_id: number | string;
		lang: string | null;
		columns: Record<string, string | null>;
	}[];
	deletions: (number | string)[];
}

// ---------------------------------------------------------------------------
// legacyDatumToIR — the wire-shape adapter.
// ---------------------------------------------------------------------------

/** Oracle sanitize_column_name (diffusion_processor.ts:818-824). */
function sanitizeColumnName(term: string): string {
	return term
		.toLowerCase()
		.replace(/[^a-z0-9_]/g, '_')
		.replace(/_+/g, '_')
		.replace(/^_+|_+$/g, '');
}

/** Oracle resolve_database_name (:185-198), env fallback dropped to a constant. */
function resolveDatabaseName(response: LegacyResponse): string {
	const node = (response.main ?? []).find(
		(main) => (main.model === 'database' || main.model === 'database_alias') && main.term,
	);
	return node?.term ?? 'web_dedalo';
}

/** flatten_fields (:290-327): one group's entries → MetaValueIR atoms. */
function groupsToAtoms(groups: LegacyFieldGroup[]): MetaValueIR[] {
	const atoms: MetaValueIR[] = [];
	for (const group of groups) {
		for (const entry of group.entries) {
			const lang = !group.lang || group.lang === 'lg-nolan' ? null : group.lang;
			const raw = entry.value;
			const atom: MetaValueIR =
				raw === null ||
				raw === undefined ||
				typeof raw === 'string' ||
				typeof raw === 'number' ||
				typeof raw === 'boolean'
					? { kind: 'scalar', value: raw ?? null, lang }
					: { kind: 'json', value: raw, lang };
			atom.meta = {
				sourceId: group.id,
				tipo: group.tipo,
				sectionId: group.section_id ?? null,
				sectionTipo: group.section_tipo ?? null,
			};
			atoms.push(atom);
		}
	}
	return atoms;
}

/** Oracle parser normalization: {} → none, object → one step, array → chain. */
function normalizeParser(raw: LegacyContextField['parser']): ParserStepConfig[] {
	const list = Array.isArray(raw) ? raw : [raw];
	const steps: ParserStepConfig[] = [];
	for (const entry of list) {
		if (entry === null || typeof entry !== 'object') continue;
		const fn = (entry as { fn?: unknown }).fn;
		if (typeof fn !== 'string' || fn === '') continue;
		steps.push({
			fn,
			id: typeof (entry as { id?: unknown }).id === 'string' ? String(entry.id) : undefined,
			options: ((entry as { options?: unknown }).options as Record<string, unknown>) ?? {},
		});
	}
	return steps;
}

/**
 * Replay one legacy PHP response through the NEW transform + projection
 * modules — the whole point of the gate: only the adapter above is bespoke.
 */
function replayLegacyResponse(response: LegacyResponse): ReplayedTable[] {
	if (response.result !== true || !response.datum || !response.main) return [];
	const langs = Object.keys(response.langs ?? {});
	const mainLang = response.main_lang ?? null;
	const parserCtx: ParserContext = { langs, mainLang };
	const databaseName = resolveDatabaseName(response);

	const tables: ReplayedTable[] = [];
	for (const datum of response.datum) {
		const records: ReplayedTable['records'] = [];
		const deletions: (number | string)[] = [];

		for (const record of datum.data) {
			// The 'delete' sentinel → the unpublish path (deletions list).
			if (record.fields === 'delete') {
				deletions.push(record.section_id);
				continue;
			}

			const columnValues = new Map<string, ColumnLangValues>();
			const fieldPolicies = new Map<string, FieldProjectionPolicy>();
			for (const context of datum.context) {
				const columnName = sanitizeColumnName(context.term);

				const policy: FieldProjectionPolicy = {};
				if (context.empty_to_string) policy.emptyToString = true;
				if (context.default_value !== undefined && context.default_value !== null) {
					policy.defaultValue = String(context.default_value);
				}
				if (Object.keys(policy).length > 0) fieldPolicies.set(columnName, policy);

				const groups = record.fields[context.tipo] ?? [];
				const atoms = groupsToAtoms(groups);
				const spec: FieldTransformSpec = {
					transform: normalizeParser(context.parser),
					outputFormat: context.output_format,
				};
				if (context.columns !== undefined && context.columns.length > 0) {
					spec.mergeColumns = context.columns;
				}
				columnValues.set(columnName, fieldValuesToColumn(atoms, spec, parserCtx));
			}

			const rows = projectRecordRows(
				record.section_id,
				columnValues,
				{ langs, mainLang },
				fieldPolicies,
			);
			for (const row of rows) {
				records.push({ section_id: row.sectionId, lang: row.lang, columns: row.columns });
			}
		}

		tables.push({
			database_name: databaseName,
			table_name: datum.term || datum.diffusion_tipo,
			section_tipo: datum.section_tipo,
			records,
			deletions,
		});
	}
	return tables;
}

// ---------------------------------------------------------------------------
// Contract golden: whole input/output pair, deep-equal.
// ---------------------------------------------------------------------------

describe('contract golden (php_response.golden → processed_tables.golden)', () => {
	const tables = replayLegacyResponse(legacyGolden as unknown as LegacyResponse);

	test('one table with the exact database/table/section identity', () => {
		expect(tables).toHaveLength(1);
		const [table] = tables;
		const [golden] = processedGolden as unknown as ReplayedTable[];
		expect(table?.database_name).toBe(golden?.database_name as string);
		expect(table?.table_name).toBe(golden?.table_name as string);
		expect(table?.section_tipo).toBe(golden?.section_tipo as string);
	});

	test('records replay EXACTLY (deep-equal, lang expansion included)', () => {
		const [golden] = processedGolden as unknown as ReplayedTable[];
		expect(JSON.parse(JSON.stringify(tables[0]?.records))).toEqual(golden?.records);
	});

	test("the 'delete' sentinel maps to deletions [2]", () => {
		const [golden] = processedGolden as unknown as ReplayedTable[];
		expect(tables[0]?.deletions).toEqual(golden?.deletions as (number | string)[]);
	});
});

// ---------------------------------------------------------------------------
// Multilang ladder (oracle processor_fixtures.test.ts:43-82).
// ---------------------------------------------------------------------------

describe('multilang fixture — the 5-level ladder', () => {
	const tables = replayLegacyResponse(legacyMultilang as unknown as LegacyResponse);
	const records = tables[0]?.records ?? [];
	const byLang = Object.fromEntries(records.map((row) => [row.lang, row.columns])) as Record<
		string,
		Record<string, string | null>
	>;

	test('one record per configured language', () => {
		expect(records.map((row) => row.lang).sort()).toEqual(['lg-cat', 'lg-eng', 'lg-spa']);
	});

	test('level 1 — exact lang match', () => {
		expect(byLang['lg-eng']?.exact).toBe('exact-eng');
		expect(byLang['lg-spa']?.exact).toBe('exact-spa');
		expect(byLang['lg-cat']?.exact).toBe('exact-cat');
	});

	test('level 2 — nolan duplicated to every lang', () => {
		for (const lang of ['lg-eng', 'lg-spa', 'lg-cat']) {
			expect(byLang[lang]?.nolan_only).toBe('nolan-value');
		}
	});

	test('level 3 — main_lang fallback', () => {
		expect(byLang['lg-spa']?.main_only).toBe('main-value');
		expect(byLang['lg-cat']?.main_only).toBe('main-value');
	});

	test('level 4 — any available lang', () => {
		for (const lang of ['lg-eng', 'lg-spa', 'lg-cat']) {
			expect(byLang[lang]?.any_only).toBe('any-value');
		}
	});

	test('level 5 — no data at all → null', () => {
		for (const lang of ['lg-eng', 'lg-spa', 'lg-cat']) {
			expect(byLang[lang]?.missing).toBeNull();
		}
	});
});

// ---------------------------------------------------------------------------
// Column-order fixture — no-parser column-aware auto-merge (oracle :84-92).
// ---------------------------------------------------------------------------

describe('column_order fixture — auto column merge', () => {
	test('columns without a parser collapse via merge(columns, string)', () => {
		const tables = replayLegacyResponse(legacyColumnOrder as unknown as LegacyResponse);
		expect(tables[0]?.records).toHaveLength(1);
		expect(tables[0]?.records[0]?.columns.place).toBe('Madrid, Spain | Paris, France');
	});
});

// ---------------------------------------------------------------------------
// Minimal fixture (oracle :18-41) + guard branches.
// ---------------------------------------------------------------------------

describe('minimal fixture', () => {
	test('nolan value lands in the single configured lang', () => {
		const tables = replayLegacyResponse(legacyMinimal as unknown as LegacyResponse);
		expect(tables[0]?.database_name).toBe('web_test_diffusion');
		expect(tables[0]?.table_name).toBe('minimal');
		expect(tables[0]?.records).toEqual([
			{ section_id: 7, lang: 'lg-eng', columns: { code: 'only-value' } },
		]);
	});

	test('failed / empty responses replay to no tables (oracle guard)', () => {
		expect(replayLegacyResponse({ result: false } as LegacyResponse)).toEqual([]);
		expect(replayLegacyResponse({ result: true } as LegacyResponse)).toEqual([]);
	});

	test('NOLAN_KEY is the ladder sentinel the adapter relies on', () => {
		expect(NOLAN_KEY).toBe('nolan');
	});
});

// ---------------------------------------------------------------------------
// RDA-621 — several linked records, one cell: none is lost in the fan-out
// ---------------------------------------------------------------------------

describe('several values of one language in one cell (RDA-621)', () => {
	const meta = (sectionId: number) => ({ tipo: 'test80', sectionId, sectionTipo: 'test3' });
	/** What a relation hop produces: ONE atom per stored locator, its id an INT. */
	const linked = (ids: number[]): MetaValueIR[] =>
		ids.map((id) => ({
			kind: 'chain',
			links: [{ sectionTipo: 'test3', sectionId: id }],
			lang: null,
			meta: meta(id),
		}));
	const scalars = (values: unknown[], lang: string | null = null): MetaValueIR[] =>
		values.map((value, i) => ({ kind: 'scalar', value, lang, meta: meta(i + 1) }) as MetaValueIR);
	const cell = (
		atoms: MetaValueIR[],
		fn: string,
		over: Partial<FieldTransformSpec> = {},
		options: Record<string, unknown> = {},
	) =>
		Object.fromEntries(
			fieldValuesToColumn(
				atoms,
				{ transform: [{ fn, options }], ...over },
				{ langs: ['lg-eng'], mainLang: 'lg-eng' },
			),
		);

	test('every locator projection publishes every linked record, as a list or joined', () => {
		const expected: Record<string, [string, string]> = {
			'parser_locator::get_section_id': ['[1,2]', '1 | 2'],
			'parser_locator::get_v6_section_id': ['["1","2"]', '1 | 2'],
			'parser_locator::get_section_tipo': ['["test3","test3"]', 'test3 | test3'],
			'parser_locator::get_term_id': ['["test3_1","test3_2"]', 'test3_1 | test3_2'],
		};
		for (const [fn, [json, text]] of Object.entries(expected)) {
			expect(cell(linked([1, 2]), fn, { outputFormat: 'json' })).toEqual({ [NOLAN_KEY]: json });
			expect(cell(linked([1, 2]), fn)).toEqual({ [NOLAN_KEY]: text });
			expect(cell(linked([1, 2]), fn, { outputFormat: 'json' }, { split: true })).toEqual({
				[NOLAN_KEY]: json,
			});
		}
		// one linked record keeps its list
		expect(cell(linked([7]), 'parser_locator::get_section_id', { outputFormat: 'json' })).toEqual({
			[NOLAN_KEY]: '[7]',
		});
	});

	test('a chain that ends in one text per record joins them, per language', () => {
		const html = 'parser_text::v5_html';
		// the second record has no Spanish: its fallback stands in the Spanish list
		const [first, second] = scalars(['<p>A</p>', '<p>B</p>'], 'lg-eng') as [
			MetaValueIR,
			MetaValueIR,
		];
		expect(cell([first, ...scalars(['C'], 'lg-spa'), second], html)).toEqual({
			'lg-eng': 'A | B',
			'lg-spa': 'C | B',
		});
		expect(cell(scalars(['A', 'B']), html, {}, { records_separator: ' - ' })).toEqual({
			[NOLAN_KEY]: 'A - B',
		});
		const map = { map: [{ a: { '1': 'yes', '2': 'no' } }] };
		expect(cell(scalars(['1', '2']), 'parser_text::map_value', {}, map)).toEqual({
			[NOLAN_KEY]: 'yes | no',
		});
		// a chain that ends in a step with an id leaves by another door
		const withId = { transform: [{ fn: html, id: 'a', options: {} }] };
		const handled = scalars(['A', 'B']).map((atom) => ({
			...atom,
			meta: { ...atom.meta, sourceId: 'a' },
		})) as MetaValueIR[];
		expect(cell(handled, html, withId)).toEqual({ [NOLAN_KEY]: 'A | B' });
	});

	test('CONTROL: one value stays as it is, an empty one beside it is no value, a one-value column takes no list', () => {
		const map = { map: [{ a: { '2': '' } }] };
		expect(cell(scalars(['A']), 'parser_text::map_value', { outputFormat: 'json' }, map)).toEqual({
			[NOLAN_KEY]: 'A',
		});
		expect(cell(scalars(['A', '2']), 'parser_text::map_value', {}, map)).toEqual({
			[NOLAN_KEY]: 'A',
		});
		for (const over of [{ singleValued: true }, { outputFormat: 'int' }]) {
			expect(cell(scalars(['5', '6']), 'parser_text::map_value', over, map)).toEqual({
				[NOLAN_KEY]: '6',
			});
		}
	});
});

// ---------------------------------------------------------------------------
// Several handles in one cell: each language sees every source, a composed row
// is a finished one, a handle parsed to nothing is empty
// ---------------------------------------------------------------------------

describe('composing several handles into one cell', () => {
	const CTX = { langs: ['lg-spa', 'lg-eng', 'lg-fra'], mainLang: 'lg-spa' };
	const of = (sourceId: string, sectionId: number, value: unknown, lang: string | null = null) =>
		({
			kind: 'scalar',
			value,
			lang,
			meta: { sourceId, tipo: `test_${sourceId}`, sectionId, sectionTipo: 'test3' },
		}) as MetaValueIR;
	const COLUMNS = [
		{ tipo: 'test_a', model: 'component_input_text' },
		{ tipo: 'test_b', model: 'component_input_text' },
	];
	/** The cell each publication language ends with, through the projection's own ladder. */
	const cells = (atoms: MetaValueIR[], spec: FieldTransformSpec) => {
		const column = fieldValuesToColumn(atoms, spec, CTX);
		return CTX.langs.map((lang) => resolveColumnForLang(column, lang, CTX.mainLang));
	};
	const textFormat = (pattern: string, options: Record<string, unknown> = {}) => ({
		fn: 'parser_text::text_format',
		options: { pattern, ...options },
	});

	test('RDA-889: a neutral handle stands in every translated row, and a missing translation falls back', () => {
		const atoms = [
			of('a', 1, 'MNAC'),
			of('b', 1, 'Museo', 'lg-spa'),
			of('b', 1, 'Museum', 'lg-eng'),
			of('a', 2, 'BM'),
			of('b', 2, 'Británico', 'lg-spa'),
		];
		for (const group_by_section_id of [false, true]) {
			const transform = [textFormat('${a} ${b}', { group_by_section_id })];
			expect(cells(atoms, { transform, mergeColumns: COLUMNS })).toEqual([
				'MNAC Museo | BM Británico',
				'MNAC Museum | BM Británico',
				'MNAC Museo | BM Británico',
			]);
		}
		// three leaf columns, one translated (the shipped bibliography shape)
		const three = [of('a', 1, 'T', 'lg-eng'), of('b', 1, 'Pub'), of('c', 1, 'p.3')];
		expect(
			cells(three, {
				transform: [textFormat('${a}, ${b}, ${c}')],
				mergeColumns: [...COLUMNS, { tipo: 'test_c', model: 'component_input_text' }],
			}),
		).toEqual(Array(3).fill('T, Pub, p.3'));
		// no parser, a json list: the same two sources
		expect(cells(three, { transform: [], outputFormat: 'json', mergeColumns: COLUMNS })).toEqual(
			Array(3).fill('["T","Pub","p.3"]'),
		);
	});

	test('RDA-888: parser_map::custom writes one object list per language', () => {
		const atoms = [
			of('a', 1, '/img.jpg'),
			of('b', 1, 'Ánfora', 'lg-spa'),
			of('b', 1, 'Amphora', 'lg-eng'),
			of('b', 2, 'Moneda', 'lg-spa'),
		];
		const map = [{ title: '${b}', image: '${a}' }];
		const transform = [{ fn: 'parser_map::custom', options: { map } }];
		const rows = cells(atoms, { transform, outputFormat: 'json', mergeColumns: COLUMNS }).map(
			(cell) =>
				(JSON.parse(cell as string) as { title: string; image: string | null }[]).map((row) => [
					row.title,
					row.image,
				]),
		);
		expect(rows).toEqual([
			[
				['Ánfora', '/img.jpg'],
				['Moneda', null],
			],
			[
				['Amphora', '/img.jpg'],
				['Moneda', null],
			],
			[
				['Ánfora', '/img.jpg'],
				['Moneda', null],
			],
		]);
	});

	test('a merged handle is ONE source: its languages do not fill one another', () => {
		const atoms = [
			of('a', 1, 'uno', 'lg-spa'),
			of('a', 2, 'dos', 'lg-spa'),
			of('a', 2, 'two', 'lg-eng'),
			of('b', 3, 'X'),
		];
		const merged = {
			fn: 'parser_helper::merge',
			id: 'a',
			options: { merge: 'unique', implode: true },
		};
		const transform = [merged, textFormat('${a} ${b}')];
		expect(cells(atoms, { transform, mergeColumns: COLUMNS })).toEqual([
			'uno | dos X',
			'uno | two X',
			'uno | dos X',
		]);

		// another record opens each language: the results still are one source (RDF-28)
		const [uno, dos, two, x] = atoms as [MetaValueIR, MetaValueIR, MetaValueIR, MetaValueIR];
		const reordered = [two, uno, dos, x];
		const thenFormat = (
			first: { fn: string; id?: string; options: Record<string, unknown> },
			input = reordered,
		) => cells(input, { transform: [first, textFormat('${a} ${b}')], mergeColumns: COLUMNS });
		expect(thenFormat(merged)).toEqual(['uno | dos X', 'two | uno X', 'uno | dos X']);
		// the column path: a merge without a style over the leaf columns
		const plain = { fn: 'parser_helper::merge', id: 'a', options: {} };
		expect(thenFormat(plain, atoms)).toEqual(['uno X | dos X', 'uno X | two X', 'uno X | dos X']);
		expect(thenFormat(plain)).toEqual(['dos X | uno X', 'two X | uno X', 'dos X | uno X']);
		const first = { fn: 'parser_helper::get_first', id: 'a', options: {} };
		expect(thenFormat(first, atoms)).toEqual(['uno X', 'two X', 'uno X']);
	});

	test('a composed result is ONE source too: two text_format results do not fill one another', () => {
		// each language's rows open with another record's value
		const atoms = [
			of('a', 2, 'two', 'lg-eng'),
			of('a', 1, 'uno', 'lg-spa'),
			of('a', 2, 'dos', 'lg-spa'),
			of('b', 3, 'X'),
		];
		const transform = [{ ...textFormat('<${a}>'), id: 'a' }, textFormat('${a} ${b}')];
		expect(cells(atoms, { transform, mergeColumns: COLUMNS })).toEqual([
			'<uno> X | <dos> X',
			'<two> X | <uno> X',
			'<uno> X | <dos> X',
		]);
		// the default completion of lists is a composed result as well
		const listed = atoms
			.slice(0, 3)
			.map((atom) => ({ ...atom, kind: 'json', value: [(atom as { value: unknown }).value] }));
		const extraFns = new Map([['test::lists', () => listed as MetaValueIR[]]]);
		const lists = { fn: 'test::lists', options: {} };
		expect(cells(atoms, { transform: [lists], extraFns, outputFormat: 'json' })).toEqual([
			'["uno","dos"]',
			'["two","uno"]',
			'["uno","dos"]',
		]);
	});

	describe('a language nobody wrote shows the neutral value, not another language’s (RDF-18)', () => {
		const GREEK = { langs: ['lg-spa', 'lg-eng', 'lg-ell'], mainLang: 'lg-spa' };
		const inGreek = (atoms: MetaValueIR[], spec: FieldTransformSpec) => {
			const column = fieldValuesToColumn(atoms, spec, GREEK);
			return GREEK.langs.map((lang) => resolveColumnForLang(column, lang, GREEK.mainLang));
		};
		/** A name and a surname, each a neutral base with one Greek version. */
		const person = [
			of('a', 1, 'Giorgos'),
			of('a', 1, 'Γιώργος', 'lg-ell'),
			of('b', 1, 'Papadopoulos'),
			of('b', 1, 'Παπαδόπουλος', 'lg-ell'),
		];
		const LATIN = 'Papadopoulos Giorgos';
		const GREEK_NAME = 'Παπαδόπουλος Γιώργος';

		test('text_format, map::custom, every merge, a json list', () => {
			for (const group_by_section_id of [false, true]) {
				const transform = [textFormat('${b} ${a}', { group_by_section_id })];
				expect(inGreek(person, { transform, mergeColumns: COLUMNS })).toEqual([
					LATIN,
					LATIN,
					GREEK_NAME,
				]);
			}
			const map = [{ author: '${b} ${a}' }];
			const custom = { fn: 'parser_map::custom', options: { map } };
			const authors = inGreek(person, {
				transform: [custom],
				outputFormat: 'json',
				mergeColumns: COLUMNS,
			}).map((cell) => (JSON.parse(cell as string) as { author: string }[]).map((r) => r.author));
			expect(authors).toEqual([[LATIN], [LATIN], [GREEK_NAME]]);

			const NEUTRAL_LIST = '["Giorgos","Papadopoulos"]';
			const GREEK_LIST = '["Γιώργος","Παπαδόπουλος"]';
			const json = { outputFormat: 'json', mergeColumns: COLUMNS };
			const merge = (options: Record<string, unknown>) => ({
				fn: 'parser_helper::merge',
				options,
			});
			// standalone, over the leaf columns, and no parser at all
			for (const transform of [[merge({ merge: 'unique' })], [merge({})], []]) {
				expect(inGreek(person, { transform, ...json })).toEqual([
					NEUTRAL_LIST,
					NEUTRAL_LIST,
					GREEK_LIST,
				]);
			}
			// the automatic merge of a text column
			expect(inGreek(person, { transform: [], mergeColumns: COLUMNS })).toEqual([
				'Giorgos, Papadopoulos',
				'Giorgos, Papadopoulos',
				'Γιώργος, Παπαδόπουλος',
			]);
		});

		test('component_iri: the base link stands, and a link without a version keeps its place', () => {
			const link = (title: string) => [{ iri: 'https://dedalo.dev', title }];
			const links = [
				of('a', 1, link('base')),
				of('a', 1, link('ελληνικά'), 'lg-ell'),
				of('a', 2, link('other')),
			];
			const columns = [{ tipo: 'test_a', model: 'component_iri' }];
			const titles = inGreek(links, {
				transform: [],
				outputFormat: 'json',
				mergeColumns: columns,
			}).map((cell) => [...(cell as string).matchAll(/"title":"([^"]+)"/g)].map((m) => m[1]));
			expect(titles).toEqual([
				['base', 'other'],
				['base', 'other'],
				['ελληνικά', 'other'],
			]);
			const flat = { fn: 'parser_iri::flat', options: { fields_separator: '=' } };
			expect(inGreek(links, { transform: [flat], mergeColumns: columns })).toEqual([
				'base=https://dedalo.dev | other=https://dedalo.dev',
				'base=https://dedalo.dev | other=https://dedalo.dev',
				'ελληνικά=https://dedalo.dev | other=https://dedalo.dev',
			]);
		});

		test('a parser on each value of a json list: the neutral ones stand in every row', () => {
			const map = { fn: 'parser_text::map_value', options: { map: [{ a: { x: 'y' } }] } };
			const atoms = [of('a', 1, 'uno', 'lg-spa'), of('a', 1, 'one', 'lg-eng'), of('a', 2, 'dos')];
			const spec = { transform: [map], outputFormat: 'json', mergeColumns: COLUMNS.slice(0, 1) };
			expect(inGreek(atoms, spec)).toEqual(['["uno","dos"]', '["one","dos"]', '["uno","dos"]']);
		});
	});

	test('RDF-19: two records below one first hop fall back alone, and stay paired', () => {
		/** Two authors of ONE linked publication: the leaf record tells them apart. */
		const author = (leaf: number, sourceId: string, value: string, lang: string | null = null) => {
			const atom = of(sourceId, 1, value, lang);
			return { ...atom, meta: { ...atom.meta, leafRecord: `test65_${leaf}` } } as MetaValueIR;
		};
		const atoms = [
			author(1, 'a', 'Giorgos'),
			author(1, 'a', 'Yorgos', 'lg-eng'),
			author(1, 'b', 'Papadopoulos'),
			author(2, 'a', 'Ana'),
			author(2, 'b', 'Ruiz'),
		];
		const BASE = 'Papadopoulos, Giorgos | Ruiz, Ana';
		const ENGLISH = 'Papadopoulos, Yorgos | Ruiz, Ana';
		expect(cells(atoms, { transform: [textFormat('${b}, ${a}')], mergeColumns: COLUMNS })).toEqual([
			BASE,
			ENGLISH,
			BASE,
		]);
		const grouped = textFormat('${b}, ${a}', {
			group_by_section_id: true,
			fields_separator: ' | ',
		});
		// a step on one handle keeps the record each value was read from
		const html = { fn: 'parser_text::v5_html', id: 'a', options: {} };
		for (const transform of [[grouped], [html, grouped]]) {
			expect(cells(atoms, { transform, mergeColumns: COLUMNS })).toEqual([BASE, ENGLISH, BASE]);
		}
		const custom = { fn: 'parser_map::custom', options: { map: [{ author: '${b}, ${a}' }] } };
		const authors = cells(atoms, {
			transform: [custom],
			outputFormat: 'json',
			mergeColumns: COLUMNS,
		}).map((cell) => (JSON.parse(cell as string) as { author: string }[])[0]?.author ?? null);
		expect(authors).toEqual([BASE, ENGLISH, BASE].map((text) => text.replace(' | ', ', ')));
		expect(cells(atoms, { transform: [], mergeColumns: COLUMNS })[1]).toBe(
			'Yorgos | Ana, Papadopoulos | Ruiz',
		);
	});

	describe('D-w8-1: values are paired by the record each was read from', () => {
		/** A value read through links: [relation, position, record] from the field's record down. */
		type Link = [relation: string, position: number, record: string];
		const read = (sourceId: string, value: unknown, links: Link[], lang: string | null = null) => {
			const atom = of(sourceId, 1, value, lang);
			const readPath = links.map(([relation, position, record]) => ({
				relation,
				position,
				record,
			}));
			const leaf = links.length > 1 ? { leafRecord: links.at(-1)?.[2] } : {};
			return { ...atom, meta: { ...atom.meta, readPath, ...leaf } } as MetaValueIR;
		};
		const BOOK: Link = ['books', 0, 'test3_1'];
		const MAPS: Link = ['books', 1, 'test3_2'];
		const author = (position: number, id = position): Link[] => [
			BOOK,
			['authors', position, `test65_${id}`],
		];
		const names = (position: number, surname: string, name: string | null, id = position) => [
			read('a', surname, author(position, id)),
			...(name === null ? [] : [read('b', name, author(position, id))]),
		];
		const shown = (
			atoms: MetaValueIR[],
			pattern = '${a}, ${b}',
			options: Record<string, unknown> = {},
			before: FieldTransformSpec['transform'] = [],
		) => cells(atoms, { transform: [...before, textFormat(pattern, options)] })[0];
		/** The same field through parser_map::custom. */
		const mapped = (atoms: MetaValueIR[], template = '${a}, ${b}') => {
			const transform = [{ fn: 'parser_map::custom', options: { map: [{ text: template }] } }];
			const [cell] = cells(atoms, { transform, outputFormat: 'json' });
			return (JSON.parse(cell as string) as { text: string | null }[]).map(({ text }) => text);
		};
		const THREE = [
			...names(0, 'Ruiz', 'Ana'),
			...names(1, 'Gomez', null),
			...names(2, 'Gil', 'Luis'),
		];

		test('one missing name shifts no other, and one name left is not repeated', () => {
			const grouped = { group_by_section_id: true, fields_separator: ' | ' };
			for (const options of [{}, grouped]) {
				expect(shown(THREE, undefined, options)).toBe('Ruiz, Ana | Gomez | Gil, Luis');
				expect(shown(THREE.slice(0, 3), undefined, options)).toBe('Ruiz, Ana | Gomez');
			}
			expect(mapped(THREE)).toEqual(['Ruiz, Ana, Gomez, , Gil, Luis']);
			expect(mapped(THREE.slice(0, 3))).toEqual(['Ruiz, Ana, Gomez, ']);
			// an atom that names its record without the links is paired the same way
			const unstamped = THREE.map((atom) => {
				const { readPath: _links, ...meta } = atom.meta ?? {};
				return { ...atom, meta } as MetaValueIR;
			});
			expect(shown(unstamped)).toBe('Ruiz, Ana | Gomez | Gil, Luis');
			expect(mapped(unstamped)).toEqual(['Ruiz, Ana, Gomez, , Gil, Luis']);
		});

		test('each language shows the missing name as missing', () => {
			const atoms = [...THREE, read('b', 'Anne', author(0), 'lg-eng')];
			expect(cells(atoms, { transform: [textFormat('${a}, ${b}')] })).toEqual([
				'Ruiz, Ana | Gomez | Gil, Luis',
				'Ruiz, Anne | Gomez | Gil, Luis',
				'Ruiz, Ana | Gomez | Gil, Luis',
			]);
		});

		test('a value of the record they hang from is repeated, beside its own records only', () => {
			const title = read('t', 'Monedas', [BOOK]);
			const atoms = [
				title,
				...THREE,
				read('t', 'Mapas', [MAPS]),
				read('a', 'Sanz', [MAPS, ['authors', 0, 'test65_9']]),
			];
			expect(shown([title, ...THREE], '${t}: ${a}, ${b}')).toBe(
				'Monedas: Ruiz, Ana | Monedas: Gomez | Monedas: Gil, Luis',
			);
			expect(shown(atoms, '${t}: ${a}, ${b}')).toBe(
				'Monedas: Ruiz, Ana | Monedas: Gomez | Monedas: Gil, Luis | Mapas: Sanz',
			);
			expect(mapped([title, ...THREE], '${t}: ${b}')).toEqual(['Monedas: Ana, Monedas: Luis']);
		});

		test('the same record linked twice is two rows in stored order, also when one handle has its own step', () => {
			const atoms = [
				...names(0, 'Ruiz', null, 7),
				...names(1, 'Gil', 'Luis', 8),
				...names(2, 'Ruiz', null, 7),
				...names(3, 'Sanz', 'Eva', 9),
			];
			const html = { fn: 'parser_text::v5_html', id: 'b', options: {} };
			for (const before of [[], [html]]) {
				expect(shown(atoms, undefined, {}, before)).toBe('Ruiz | Gil, Luis | Ruiz | Sanz, Eva');
			}
		});

		test('several values of one component in one record stay in that record’s rows', () => {
			const atoms = [
				...names(0, 'Ruiz', 'Ana'),
				read('b', 'Anita', author(0)),
				...names(1, 'Gil', null),
			];
			expect(shown(atoms)).toBe('Ruiz, Ana | Ruiz, Anita | Gil');
		});

		test('a record reached THROUGH an author is beside that author', () => {
			const role = (position: number, value: string) =>
				read('r', value, [...author(position), ['roles', 0, `test66_${position}`]]);
			expect(shown([...THREE, role(1, 'editor')], '${a}, ${b}, ${r}')).toBe(
				'Ruiz, Ana | Gomez, editor | Gil, Luis',
			);
		});

		test('two relations of one record are paired by position, a single one repeated', () => {
			const place = (position: number, value: string) =>
				read('r', value, [BOOK, ['places', position, `test66_${position}`]]);
			const pattern = '${a}, ${b}, ${r}';
			expect(shown([...THREE, place(0, 'Roma')], pattern)).toBe(
				'Ruiz, Ana, Roma | Gomez, Roma | Gil, Luis, Roma',
			);
			expect(shown([...THREE, place(0, 'Roma'), place(1, 'Olbia')], pattern)).toBe(
				'Ruiz, Ana, Roma | Gomez, Olbia | Gil, Luis',
			);
		});

		test('the links of one relation are one set, whatever section each points to', () => {
			const entity = read('c', 'Museo', [BOOK, ['authors', 1, 'test66_1']]);
			const atoms = [...names(0, 'Ruiz', 'Ana'), entity, ...names(2, 'Gil', null)];
			expect(shown(atoms, '${a}, ${b}, ${c}')).toBe('Ruiz, Ana | Museo | Gil');
		});

		test('one handle on two relations keeps both lists', () => {
			const editor = read('a', 'Mora', [BOOK, ['editors', 0, 'test65_20']]);
			expect(shown([...THREE, editor])).toBe('Ruiz, Ana | Gomez | Gil, Luis | Mora');
			// read on the book itself AND on its authors: the book's own pair stays one row
			const own = [read('a', 'Taller', [BOOK]), read('b', 'Norte', [BOOK])];
			expect(shown([...own, ...THREE])).toBe('Taller, Norte | Ruiz, Ana | Gomez | Gil, Luis');
			// and so do two relations of one handle each beside a third that gives both
			const apart = [
				read('a', 'Mora', [BOOK, ['editors', 0, 'test65_20']]),
				read('b', 'Eva', [BOOK, ['helpers', 0, 'test65_21']]),
			];
			expect(shown([...apart, ...THREE])).toBe('Mora, Eva | Ruiz, Ana | Gomez | Gil, Luis');
		});

		test('a handle composed from several records is repeated; one picked value stays with its own', () => {
			const joined = {
				fn: 'parser_helper::merge',
				id: 'b',
				options: { merge: 'unique', implode: true, records_separator: '+' },
			};
			expect(shown(THREE, undefined, {}, [joined])).toBe(
				'Ruiz, Ana+Luis | Gomez, Ana+Luis | Gil, Ana+Luis',
			);
			const day = (year: number) => ({ year, month: 1, day: 1 });
			const parents = (values: MetaValueIR[]) =>
				buildRewriterFns({ planTables: new Map(), runStartedAt: 0 }).get(
					'parser_locator::parents',
				)?.(values, { value: 'term_id', records_separator: '+' }, CTX) ?? [];
			const place = (sectionId: number) => [{ sectionTipo: 'test66', sectionId }];
			/** Every step that makes ONE value of the handle's several: fn, options, its inputs, its value. */
			const composing: [string, Record<string, unknown>, unknown[], string][] = [
				['parser_helper::count', {}, ['Ana', 'Luis'], '2'],
				['parser_date::format_string_date', { pattern: 'Y' }, [day(1), day(2)], '0001 | 0002'],
				['parser_iri::flat', {}, [{ iri: 'x' }, { iri: 'y' }], 'x | y'],
				[
					'parser_text::text_format',
					{ pattern: '${b}', group_by_section_id: true },
					['x', 'y'],
					'x, y',
				],
				['test::parents', {}, [place(1), place(2)], 'test66_1+test66_2'],
				[
					'parser_locator::get_section_id_grouped',
					{},
					[1, 2].map((section_id) => ({ section_tipo: 'test66', section_id })),
					'["1","2"]',
				],
				[
					'parser_map::custom',
					{ map: [{ v: '${b}' }] },
					['x', 'y'],
					'{"section_tipo":"test3","section_id":"1","v":"x, y"}',
				],
			];
			for (const [fn, options, [one, other], value] of composing) {
				const input = (raw: unknown, position: number) => {
					const atom = read('b', raw, author(position));
					return fn === 'test::parents'
						? ({ kind: 'chain', links: raw, lang: null, meta: atom.meta } as MetaValueIR)
						: atom;
				};
				const surnames = THREE.filter(({ meta }) => meta?.sourceId === 'a');
				const [cell] = cells([...surnames, input(one, 0), input(other, 2)], {
					transform: [{ fn, id: 'b', options }, textFormat('${a}: ${b}')],
					extraFns: new Map([['test::parents', parents]]),
				});
				expect(cell, fn).toBe(['Ruiz', 'Gomez', 'Gil'].map((a) => `${a}: ${value}`).join(' | '));
				// beside the title of its own book only, though no other value lies below the first hop
				const titles = [read('t', 'Monedas', [BOOK]), read('t', 'Mapas', [MAPS])];
				const [titled] = cells([...titles, input(one, 0), input(other, 2)], {
					transform: [{ fn, id: 'b', options }, textFormat('${t}: ${b}')],
					extraFns: new Map([['test::parents', parents]]),
				});
				expect(titled, fn).toBe(`Monedas: ${value} | Mapas: `);
			}
			// one row per record keeps each row's own
			const each = { ...textFormat('[${b}]'), id: 'b' };
			expect(shown(THREE, undefined, {}, [each])).toBe('Ruiz, [Ana] | Gomez | Gil, [Luis]');
			// also when every handle went through its own pattern
			const eachToo = { ...textFormat('(${a})'), id: 'a' };
			expect(shown(THREE, undefined, {}, [eachToo, each])).toBe(
				'(Ruiz), [Ana] | (Gomez) | (Gil), [Luis]',
			);
			const titled = [
				read('t', 'Monedas', [BOOK]),
				...THREE.filter(({ meta }) => meta?.sourceId === 'a'),
				read('t', 'Mapas', [MAPS]),
				read('a', 'Sanz', [MAPS, ['authors', 0, 'test65_9']]),
			];
			expect(shown(titled, '${t}: ${a}', {}, [eachToo])).toBe(
				'Monedas: (Ruiz) | Monedas: (Gomez) | Monedas: (Gil) | Mapas: (Sanz)',
			);
			// a widget's value is one value per record too
			const options = { widget_name: ['w'], select: ['x'] };
			const weights = ['12', '7'].map((value, index) =>
				read('w', [{ widget: 'w', id: 'x', value }], author(index * 2)),
			);
			const widget = { fn: 'parser_info::widget', id: 'w', options };
			expect(shown([...THREE, ...weights], '${a}, ${b}, ${w}', {}, [widget])).toBe(
				'Ruiz, Ana, 12 | Gomez | Gil, Luis, 7',
			);
			const first = { fn: 'parser_helper::get_first', id: 'b', options: {} };
			expect(shown(THREE, undefined, {}, [first])).toBe('Ruiz, Ana | Gomez | Gil');
		});

		test('CONTROL: values of the first hop alone are paired by position, as before', () => {
			const near = [of('a', 1, 'Ruiz'), of('a', 2, 'Gomez'), of('b', 2, 'Eva'), of('a', 3, 'Gil')];
			expect(shown([...near, of('b', 3, 'Luis')])).toBe('Ruiz, Eva | Gomez, Luis | Gil');
			expect(shown(near)).toBe('Ruiz, Eva | Gomez, Eva | Gil, Eva');
			expect(shown(near, undefined, { group_by_section_id: true })).toBe('Ruiz | Gomez, Eva | Gil');
		});
	});

	describe('RDF-51: what get_first picks from several sources stays several', () => {
		const FIRST = { fn: 'parser_helper::get_first', options: {} };
		/** A neutral code beside a translated name; the second record is the one get_first drops. */
		const coded = [
			of('a', 1, 'MNAC'),
			of('b', 1, 'Museo', 'lg-spa'),
			of('b', 1, 'Museum', 'lg-eng'),
			of('a', 2, 'BM'),
			of('b', 2, 'Británico', 'lg-spa'),
		];
		const shownAfter = (step: { fn: string; options: Record<string, unknown> }, atoms = coded) =>
			cells(atoms, { transform: [FIRST, step], mergeColumns: COLUMNS });
		const inEachRow = (text: (name: string) => string) =>
			['Museo', 'Museum', 'Museo'].map((name) => text(name));
		const merge = (options: Record<string, unknown>) => ({ fn: 'parser_helper::merge', options });

		test('a later text_format, merge or map finds each value under its own handle', () => {
			for (const group_by_section_id of [false, true]) {
				expect(shownAfter(textFormat('${a}: ${b}', { group_by_section_id }))).toEqual(
					inEachRow((name) => `MNAC: ${name}`),
				);
			}
			expect(shownAfter(merge({ merge: 'string' }))).toEqual(inEachRow((name) => `MNAC, ${name}`));
			expect(shownAfter(merge({ merge: 'unique', implode: true }))).toEqual(
				inEachRow((name) => `MNAC | ${name}`),
			);
			const custom = { fn: 'parser_map::custom', options: { map: [{ c: '${a}', n: '${b}' }] } };
			const mapped = cells(coded, {
				transform: [FIRST, custom],
				outputFormat: 'json',
				mergeColumns: COLUMNS,
			}).map((cell) => JSON.parse(cell as string));
			expect(mapped).toEqual(
				['Museo', 'Museum', 'Museo'].map((n) => [
					{ section_tipo: 'test3', section_id: '1', c: 'MNAC', n },
				]),
			);
			// one component read under two handles is two sources
			const twice = coded.map(
				(atom) => ({ ...atom, meta: { ...atom.meta, tipo: 'test_a' } }) as MetaValueIR,
			);
			expect(shownAfter(textFormat('${a}: ${b}'), twice)).toEqual(
				inEachRow((name) => `MNAC: ${name}`),
			);
			// a source without a handle is told apart by its component
			const unnamed = coded.map((atom) => {
				const { sourceId: _handle, ...meta } = atom.meta ?? {};
				return { ...atom, meta } as MetaValueIR;
			});
			expect(shownAfter(merge({ merge: 'string' }), unnamed)).toEqual(
				inEachRow((name) => `MNAC, ${name}`),
			);
		});

		test('each source has ONE record, also when its languages open with different ones', () => {
			const atoms = [
				of('a', 1, 'MNAC'),
				of('b', 1, 'Museum', 'lg-eng'),
				of('b', 2, 'Británico', 'lg-spa'),
			];
			const shown = ['Británico', 'Museum', 'Británico'];
			expect(shownAfter(textFormat('${a}: ${b}', { group_by_section_id: true }), atoms)).toEqual(
				shown.map((name) => `MNAC: ${name}`),
			);
			expect(shownAfter(merge({ merge: 'string' }), atoms)).toEqual(
				shown.map((name) => `MNAC, ${name}`),
			);
		});

		test('one handle over two components is one source: a row shows its first value only', () => {
			const entity = of('a', 2, 'British Museum', 'lg-eng');
			const atoms = [
				of('a', 1, 'Pérez', 'lg-spa'),
				{ ...entity, meta: { ...entity.meta, tipo: 'test_c' } } as MetaValueIR,
				of('b', 1, 'X'),
			];
			const transform = [{ ...FIRST, id: 'a' }, textFormat('${a} ${b}')];
			expect(cells(atoms, { transform })).toEqual(['Pérez X', 'British Museum X', 'Pérez X']);
		});

		test('a cell that ends with get_first holds one value, not a list', () => {
			const map = { fn: 'parser_text::map_value', options: { map: [{ a: { x: 'y' } }] } };
			const html = { fn: 'parser_text::v5_html', options: {} };
			for (const transform of [[FIRST], [FIRST, map], [FIRST, html]]) {
				for (const outputFormat of [undefined, 'json']) {
					const column = fieldValuesToColumn(
						coded,
						{ transform, outputFormat, mergeColumns: COLUMNS },
						CTX,
					);
					expect(Object.fromEntries(column)).toEqual({
						[NOLAN_KEY]: 'MNAC',
						'lg-spa': 'Museo',
						'lg-eng': 'Museum',
					});
				}
			}
			// a step that turns each picked value into a list completes the same way
			const listed = (atoms: MetaValueIR[]) =>
				atoms.map((atom) =>
					atom.kind === 'chain'
						? atom
						: ({ ...atom, kind: 'json', value: [atom.value] } as MetaValueIR),
				);
			const extraFns = new Map([['test::listed', listed]]);
			const transform = [FIRST, { fn: 'test::listed', options: {} }];
			expect(cells(coded, { transform, extraFns })).toEqual(['Museo', 'Museum', 'MNAC']);
		});
	});

	test('merge: an empty neutral value does not stand in the place of the main language’s', () => {
		const atoms = [of('a', 1, ''), of('a', 1, 'Museo', 'lg-spa'), of('a', 1, 'Museum', 'lg-eng')];
		const columns = COLUMNS.slice(0, 1);
		// a stored value of tags only is empty too, once its column strips it
		const tagsOnly = [of('a', 1, '<b></b>'), ...atoms.slice(1)];
		for (const input of [atoms, tagsOnly]) {
			for (const transform of [
				[],
				[{ fn: 'parser_helper::merge', options: { merge: 'string' } }],
			]) {
				expect(cells(input, { transform, mergeColumns: columns })).toEqual([
					'Museo',
					'Museum',
					'Museo',
				]);
			}
		}
	});

	test('an empty neutral value of ONE source hides nothing beside another source', () => {
		const atoms = [of('a', 1, ''), of('a', 1, 'Museo', 'lg-spa'), of('b', 1, 'MNAC')];
		const shown = (over: Partial<FieldTransformSpec>) =>
			cells(atoms, { transform: [], mergeColumns: COLUMNS, ...over });
		const merge = (options: Record<string, unknown>) => ({ fn: 'parser_helper::merge', options });
		const custom = { fn: 'parser_map::custom', options: { map: [{ c: '${a}', n: '${b}' }] } };
		expect(shown({})).toEqual(Array(3).fill('Museo, MNAC'));
		expect(shown({ transform: [merge({ merge: 'string' })] })).toEqual(
			Array(3).fill('Museo, MNAC'),
		);
		expect(shown({ transform: [merge({ merge: 'unique', implode: true })] })).toEqual(
			Array(3).fill('Museo | MNAC'),
		);
		expect(shown({ transform: [textFormat('${a}: ${b}')] })).toEqual(Array(3).fill('Museo: MNAC'));
		expect(shown({ transform: [custom], outputFormat: 'json' })).toEqual(
			Array(3).fill('[{"section_tipo":"test3","section_id":"1","c":"Museo","n":"MNAC"}]'),
		);
		expect(shown({ outputFormat: 'json' })).toEqual(Array(3).fill('["Museo","MNAC"]'));
		// CONTROL: a source that holds nothing else keeps its empty place
		const alone = [of('a', 1, ''), of('b', 1, 'MNAC')];
		expect(cells(alone, { transform: [], mergeColumns: COLUMNS })).toEqual(Array(3).fill(', MNAC'));
		const transform = [merge({ merge: 'unique', implode: true })];
		expect(cells([of('a', 1, '')], { transform })).toEqual(Array(3).fill(''));
	});

	test('RDF-29: a source with no text in a language shows the MAIN one, not the first stored', () => {
		const atoms = [
			of('a', 1, 'Museum', 'lg-eng'),
			of('a', 1, 'Museo', 'lg-spa'),
			of('b', 1, 'Musée', 'lg-fra'),
		];
		expect(cells(atoms, { transform: [textFormat('${a} ${b}')], mergeColumns: COLUMNS })).toEqual([
			'Museo Musée',
			'Museum Musée',
			'Museo Musée',
		]);
	});

	test('RDF-29: a merge after parser_map::custom lists its objects', () => {
		const custom = { fn: 'parser_map::custom', options: { map: [{ title: '${a}' }] } };
		const merge = { fn: 'parser_helper::merge', options: {} };
		const spec = { transform: [custom, merge], outputFormat: 'json', mergeColumns: COLUMNS };
		const [cell] = cells([of('a', 1, 'Ana'), of('a', 2, 'Luis')], spec);
		expect(JSON.parse(cell as string)).toEqual([
			{ section_tipo: 'test3', section_id: '1', title: 'Ana' },
			{ section_tipo: 'test3', section_id: '2', title: 'Luis' },
		]);
	});

	test('a language with one filled value does not come before the others: nobody’s language keeps the list', () => {
		const atoms = [of('a', 1, 'one', 'lg-eng'), of('a', 2, '', 'lg-fra'), of('a', 2, 'dos')];
		const LIST = '["one","dos"]';
		const map = { fn: 'parser_text::map_value', options: { map: [{ a: { x: 'y' } }] } };
		for (const transform of [[], [map]]) {
			const spec = { transform, outputFormat: 'json', mergeColumns: COLUMNS.slice(0, 1) };
			const column = fieldValuesToColumn(atoms, spec, { langs: [], mainLang: 'lg-spa' });
			const shown = ['lg-spa', 'lg-eng', 'lg-fra'].map((lang) =>
				resolveColumnForLang(column, lang, 'lg-spa'),
			);
			expect(shown).toEqual([LIST, LIST, 'one']);
		}
	});

	test('RDA-893: a merge after a composing step takes each row as one entry, in every style', () => {
		const people = [of('a', 1, 'Ana'), of('b', 1, 'Ruiz'), of('a', 2, 'Luis'), of('b', 2, 'Gil')];
		const chain = (options: Record<string, unknown>, atoms = people, columns = COLUMNS) => {
			const pattern = columns.length === 1 ? '${a}' : '${a} ${b}';
			const transform = [textFormat(pattern), { fn: 'parser_helper::merge', options }];
			return cells(atoms, { transform, outputFormat: 'json', mergeColumns: columns })[0];
		};
		expect(chain({ merge: 'flat' })).toBe('["Ana Ruiz","Luis Gil"]');
		expect(chain({ merge: 'flat' }, people.slice(0, 2))).toBe('["Ana Ruiz"]');
		expect(chain({})).toBe('["Ana Ruiz","Luis Gil"]');
		expect(chain({ merge: 'unique' })).toBe('["Ana Ruiz","Luis Gil"]');
		expect(chain({ merge: 'nested' })).toBe('[["Ana Ruiz"],["Luis Gil"]]');
		expect(chain({ merge: 'string' })).toBe('Ana Ruiz | Luis Gil');
		// one source column: actv0/105 (flat) and numisdata0/1069 (no style)
		const names = people.filter((atom) => atom.meta?.sourceId === 'a');
		for (const options of [{ merge: 'flat' }, {}]) {
			expect(chain(options, names, COLUMNS.slice(0, 1))).toBe('["Ana","Luis"]');
		}
		// a text column joins the same list
		const transform = [textFormat('${a} ${b}'), { fn: 'parser_helper::merge', options: {} }];
		expect(cells(people, { transform, mergeColumns: COLUMNS })[0]).toBe('Ana Ruiz | Luis Gil');
	});

	test('RDA-1242: a handle its parser leaves empty is empty — the raw value never comes back', () => {
		const html = { fn: 'parser_text::v5_html', id: 'a', options: {} };
		const atoms = [of('a', 1, '<p></p>'), of('b', 1, 'Name')];
		expect(
			cells(atoms, { transform: [html, textFormat('${b}, ${a}')], mergeColumns: COLUMNS }),
		).toEqual(Array(3).fill('Name'));
		// the only step, and every handle emptied: no value at all
		expect(cells(atoms.slice(0, 1), { transform: [html] })).toEqual([null, null, null]);
		// a reference whose ancestor filter keeps nothing: never its address
		const root = {
			kind: 'chain',
			links: [{ sectionTipo: 'test3', sectionId: 1 }],
			lang: null,
			meta: { sourceId: 'a', tipo: 'test_a', sectionId: 1, sectionTipo: 'test3' },
		} as MetaValueIR;
		const nothing = { fn: 'test::nothing', id: 'a', options: {} };
		const extraFns = new Map([['test::nothing', () => []]]);
		expect(
			cells([root, of('b', 1, 'Name')], {
				transform: [nothing, textFormat('${b} (${a})')],
				mergeColumns: COLUMNS,
				extraFns,
			}),
		).toEqual(Array(3).fill('Name ()'));
	});
});

describe('RDA-880: parser_date `keys` picks stored dates by position', () => {
	const DATE_TIPO = 'test145';
	const day = (year: number) => ({ year, month: 1, day: 2 });
	/** The stored component through the publication default and the parser chain. */
	const published = (years: number[][], fn: string, options: Record<string, unknown>) => {
		const atoms = years.flatMap((stored, index) =>
			defaultPublicationValue(
				{
					section_id: index + 1,
					section_tipo: 'test3',
					columns: {
						date: {
							[DATE_TIPO]: stored.map((year, i) => ({
								id: i + 1,
								start: day(year),
								end: day(year + 1),
							})),
						},
					},
				} as never,
				DATE_TIPO,
				'component_date',
				{ tipo: DATE_TIPO, sectionId: index + 1, sectionTipo: 'test3' },
			),
		);
		const spec = { transform: [{ fn, options }] };
		return fieldValuesToColumn(atoms, spec, { langs: [], mainLang: null }).get(NOLAN_KEY);
	};
	const text = 'parser_date::string_date';

	test('string_date: the first by default, the named ones otherwise', () => {
		const two = [[2020, 2021]];
		expect(published(two, text, {})).toBe('2020-01-02');
		expect(published(two, text, { keys: [0] })).toBe('2020-01-02');
		expect(published(two, text, { keys: [1], select: ['end'] })).toBe('2022-01-02');
		expect(published(two, text, { keys: [0, 1] })).toBe('2020-01-02, 2021-01-02');
		expect(published([[2020]], text, { keys: [1] })).toBeUndefined();
	});

	test('each linked record has its own positions', () => {
		const linked = [[2020, 2021], [2030]];
		expect(published(linked, text, {})).toBe('2020-01-02 | 2030-01-02');
		expect(published(linked, text, { keys: [1] })).toBe('2021-01-02');
		expect(published(linked, text, { keys: [0, 1] })).toBe('2020-01-02, 2021-01-02 | 2030-01-02');
	});

	test('unix_timestamp and the step-by-step chain read the same position', () => {
		expect(published([[1970, 1980]], 'parser_date::unix_timestamp', {})).toBe('86400');
		const atoms = [2020, 2021].map(
			(year, entryIndex) =>
				({
					kind: 'date',
					value: { start: day(year) },
					lang: null,
					meta: { tipo: DATE_TIPO, sectionId: 1, sectionTipo: 'test3', entryIndex },
				}) as unknown as MetaValueIR,
		);
		const transform = [
			{ fn: 'parser_date::select_properties', options: {} },
			{ fn: 'parser_date::select_keys', options: { keys: [1] } },
			{ fn: 'parser_date::format_string_date', options: {} },
		];
		const cell = fieldValuesToColumn(atoms, { transform }, { langs: [], mainLang: null });
		expect(cell.get(NOLAN_KEY)).toBe('2021-01-02');

		// after a step that changed the list, `keys` counts the dates that step left
		const datesAfter = (step: { fn: string; options: Record<string, unknown> }, keys: number[]) =>
			fieldValuesToColumn(
				atoms,
				{ transform: [step, { fn: text, options: { keys } }] },
				{ langs: [], mainLang: null },
			).get(NOLAN_KEY);
		const unique = { fn: 'parser_helper::merge', options: { merge: 'unique' } };
		expect(datesAfter(unique, [0])).toBe('2020-01-02');
		expect(datesAfter(unique, [1])).toBe('2021-01-02');
		const tail = { fn: 'parser_helper::get_tail', options: {} };
		expect(datesAfter(tail, [0])).toBe('2021-01-02');
		expect(datesAfter(tail, [1])).toBeUndefined();
	});

	describe('RDF-36: `keys` counts the dates the steps before left', () => {
		type Stored = Record<string, unknown>;
		const endOnly = { end: day(1990) };
		const from = (year: number) => ({ start: day(year) });
		const datesOf = (stored: Stored[], meta: Partial<MetaValueIR['meta']> = {}): MetaValueIR[] =>
			stored.map((value, entryIndex) => ({
				kind: 'date',
				value,
				lang: null,
				meta: { tipo: DATE_TIPO, sectionId: 1, sectionTipo: 'test3', ...meta, entryIndex },
			}));
		const step = (fn: string, options: Record<string, unknown> = {}) => ({ fn, options });
		const START = step('parser_date::select_properties', { select: ['start'] });
		const FIRST = step('parser_helper::get_first');
		const TAIL = step('parser_helper::get_tail');
		const cellOf = (atoms: MetaValueIR[], steps: ReturnType<typeof step>[], keys: number[]) =>
			fieldValuesToColumn(
				atoms,
				{
					transform: [
						...steps,
						step('parser_date::select_keys', { keys }),
						step('parser_date::format_string_date'),
					],
				},
				{ langs: ['lg-eng', 'lg-spa'], mainLang: null },
			).get(NOLAN_KEY);
		const three = datesOf([endOnly, from(2001), from(2010)]);

		test('a first date without the selected part leaves no hole', () => {
			expect(cellOf(three, [START], [0])).toBe('2001-01-02');
			expect(cellOf(three, [START], [1])).toBe('2010-01-02');
			expect(cellOf(three, [START], [2])).toBeUndefined();
			expect(cellOf(three, [START, FIRST], [0])).toBe('2001-01-02');
			expect(cellOf(three, [START, TAIL], [0])).toBe('2010-01-02');
			expect(cellOf(three, [START, TAIL], [1])).toBeUndefined();
		});

		test('nor does a date dropped in the middle', () => {
			const hole = datesOf([from(2001), endOnly, from(2010), from(2020)]);
			expect(cellOf(hole, [START], [1])).toBe('2010-01-02');
			expect(cellOf(hole, [START, TAIL], [0, 1])).toBe('2010-01-02, 2020-01-02');
		});

		test('each source keeps its own positions when its first date is dropped', () => {
			const second = datesOf([endOnly, from(2030)], { sectionId: 2 });
			expect(cellOf([...datesOf([from(2001)]), ...second], [START], [0])).toBe(
				'2001-01-02 | 2030-01-02',
			);
			// two people of ONE linked record: only the record each date was read from tells them apart
			const people = [
				...datesOf([from(2001)], { leafRecord: 'test3_7' }),
				...datesOf([endOnly, from(2030)], { leafRecord: 'test3_8' }),
			];
			expect(cellOf(people, [START], [0])).toBe('2001-01-02 | 2030-01-02');
			// one record cited twice is two lists
			expect(cellOf([...three, ...three], [START], [0])).toBe('2001-01-02 | 2001-01-02');
		});

		test('string_date still picks by the STORED position, whatever `select` names', () => {
			const read = (keys: number[]) =>
				fieldValuesToColumn(
					three,
					{ transform: [step(text, { keys })] },
					{ langs: [], mainLang: null },
				).get(NOLAN_KEY);
			expect(read([0])).toBeUndefined();
			expect(read([1])).toBe('2001-01-02');
		});

		test('the languages of a period are separate lists', () => {
			const periods = datesOf([{ period: { year: 1 } }, { period: { year: 2 } }]);
			const atoms = runFieldTransform(
				periods,
				{
					transform: [
						step('parser_date::default', { date_mode: 'period' }),
						step('parser_date::select_keys', { keys: [1] }),
					],
				},
				{ langs: ['lg-eng', 'lg-spa'], mainLang: null },
			);
			const words = { value: '2 years' };
			expect(atoms).toMatchObject([
				{ lang: 'lg-eng', ...words },
				{ lang: 'lg-spa', ...words },
			]);
		});
	});
});
