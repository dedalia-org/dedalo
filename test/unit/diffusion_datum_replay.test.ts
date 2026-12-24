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
import type { FieldTransformSpec } from '../../src/diffusion/resolve/transform.ts';
import { fieldValuesToColumn } from '../../src/diffusion/resolve/transform.ts';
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
		expect(
			cell([...scalars(['<p>A</p>', '<p>B</p>'], 'lg-eng'), ...scalars(['C'], 'lg-spa')], html),
		).toEqual({ 'lg-spa': 'C', 'lg-eng': 'A | B' });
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
});
