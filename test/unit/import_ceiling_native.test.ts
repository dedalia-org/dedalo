/**
 * THE IMPORT CEILING gate (import_ceiling.ts; RCY-017 Zotero, RCY-018/055 CSV,
 * RCY-051 MARC21, RCY-053 CSV header width) and the bounded `targets` door
 * (security.ts extractorTargets; RCY-072).
 *
 * The class: every file-import door was bounded in BYTES only, and a byte is not
 * a unit of memory — 64 MB of blank lines is 64 M rows, 64 MB of `[{},{},…]` is
 * 21 M items, 64 MB of `\x1fa` is 32 M subfields, each tens of GB once parsed,
 * planned or mapped. The law: RECORDS and VALUES are charged BEFORE the work they
 * measure, at ONE ceiling per import (per file for CSV, per batch for Zotero /
 * MARC21), and the first charge past a bound refuses the import whole.
 *
 * Every leg is an OUTCOME at the real door with the CONFIGURED bounds (a file one
 * record over DEDALO_IMPORT_MAX_RECORDS is cheap to build: blank lines, `{}`
 * items, 25-byte records), plus a bounded-heap / linear-time leg that a mutant
 * which charges AFTER the work (or not at all) cannot pass.
 *
 * Scratch surfaces only: a disposable user's import dir and a scratch dir under
 * the suite media root, removed in afterAll. No record is written (every import
 * here is refused before its dd800 run exists — asserted by the report's null).
 */

import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { config } from '../../src/config/config.ts';
import {
	RequestBudget,
	requestStructureLimits,
	requestWorkUnits,
	runWithRequestBudget,
} from '../../src/core/api/request_budget.ts';
import { isDedaloError } from '../../src/core/errors/dedalo_error.ts';
import { resolvePrincipal } from '../../src/core/security/permissions.ts';
import * as ceilingModule from '../../src/core/tools/import_ceiling.ts';
import {
	countSeparators,
	type ImportCeiling,
	importCeilingLimits,
	openImportCeiling,
	splitImportList,
	weighJsonArray,
} from '../../src/core/tools/import_ceiling.ts';
import { IMPORT_CONFORM } from '../../src/core/tools/import_conform.ts';
import {
	type CsvColumn,
	parseCsvDetailed,
	planCsvImport,
} from '../../src/core/tools/import_csv.ts';
import { conformImportData } from '../../src/core/tools/import_data.ts';
import type { ImportFileReport } from '../../src/core/tools/import_wire.ts';
import { getLoadedTool, loadToolModules } from '../../src/core/tools/loader.ts';
import { MARC_RECORD_MAX_BYTES } from '../../src/core/tools/marc21.ts';
import type {
	ToolActionContext,
	ToolActionSpec,
	ToolResponse,
} from '../../src/core/tools/module.ts';
import { assertActionPermission, DistinctTargets } from '../../src/core/tools/security.ts';
import { readZoteroConfig } from '../../src/core/tools/zotero_map.ts';
import { readMarcBatch } from '../../tools/tool_import_marc21/server/index.ts';
import { readStagedExports } from '../../tools/tool_import_zotero/server/index.ts';
import { distinctSelection } from '../../tools/tool_update_cache/server/index.ts';
import { mustGet } from '../helpers/assert.ts';
import { assertLinear } from '../helpers/linear_timing.ts';
import { refusalOf } from '../helpers/refusal.ts';

const SCRATCH_USER = 987711;
const root = config.media.rootPath ?? '';
const userDir = resolve(root, 'import/files', String(SCRATCH_USER));
const scratchDir = resolve(root, 'import/import_ceiling_scratch');
const LIMITS = importCeilingLimits();
/** A component_portal of test3 (→ test3); a component_date; a component_iri. */
const PORTAL = 'test80';
const DATE = 'test145';
const IRI = 'test140';
const OVER_RECORDS = LIMITS.maxRecords + 1;

/** RSS growth while `work` runs, in MB (after a forced GC on both sides). */
async function heapGrowthMb(work: () => Promise<unknown>): Promise<number> {
	Bun.gc(true);
	const before = process.memoryUsage().rss;
	let peak = before;
	const sampler = setInterval(() => {
		peak = Math.max(peak, process.memoryUsage().rss);
	}, 5);
	try {
		await work().catch(() => undefined);
	} finally {
		clearInterval(sampler);
	}
	peak = Math.max(peak, process.memoryUsage().rss);
	return (peak - before) / 1024 / 1024;
}

/** The refusal sentence names the file and the bound that broke. */
/**
 * A report entry's text: a sentence as written; a REPORT ISSUE (P2-23) by the sentence it
 * speaks — the refusal is PUBLIC (`request.invalid`, WC-2026-12-20-import-refusals-public),
 * so its engine-authored repair sentence is the issue's message, beside the request id.
 */
function entryText(entry: unknown): string | undefined {
	if (typeof entry === 'string' || entry === undefined) return entry;
	const issue = entry as { code?: unknown; message?: unknown; request_id?: unknown };
	expect(issue.code).toBe('request.invalid');
	expect(issue.request_id).toBeString();
	return typeof issue.message === 'string' ? issue.message : undefined;
}

function expectCeilingSentence(entry: unknown, file: string, what: string): void {
	const sentence = entryText(entry);
	expect(sentence).toBeString();
	expect(sentence).toContain(file);
	expect(sentence).toContain(
		`more than ${what === 'records' ? LIMITS.maxRecords : LIMITS.maxUnits} ${what}`,
	);
	expect(sentence).toContain('Nothing was imported');
}

async function runCsv(action: string, options: Record<string, unknown>): Promise<ToolResponse> {
	const loaded = await getLoadedTool('tool_import_dedalo_csv');
	const spec = mustGet(loaded?.module.apiActions[action], action);
	return spec.handler({
		principal: await resolvePrincipal(-1),
		userId: SCRATCH_USER,
		background: false,
		options,
	} as ToolActionContext);
}

beforeAll(() => {
	mkdirSync(userDir, { recursive: true });
	mkdirSync(scratchDir, { recursive: true });
	// One mapped column, then one blank line more than the records bound.
	writeFileSync(
		resolve(userDir, 'blank_lines.csv'),
		`section_id;test52\n${'\n'.repeat(OVER_RECORDS)}`,
	);
	// A header one column wider than the table width law.
	const wide = Array.from({ length: config.ops.tableMaxColumns + 1 }, (_, i) => `x${i}`);
	writeFileSync(resolve(userDir, 'wide_header.csv'), `${wide.join(';')}\n`);
	// ONE relation list cell one id over DEDALO_IMPORT_MAX_UNITS (2 rows × 2 cells).
	writeFileSync(
		resolve(userDir, 'list_cell.csv'),
		`section_id;${PORTAL}_test3\n1;${'1,'.repeat(LIMITS.maxUnits)}1\n`,
	);
});
afterAll(() => {
	rmSync(userDir, { recursive: true, force: true });
	rmSync(scratchDir, { recursive: true, force: true });
});

describe('the JSON weigher counts what JSON.parse would build, linearly, without parsing', () => {
	test('A exact item and value counts', () => {
		const cases: [string, number, number][] = [
			['[]', 0, 1],
			['[{}]', 1, 2],
			['[{},{},{}]', 3, 4],
			['[{"a":1,"b":"x\\"y","c":[1,2,{"d":null}]}, {"e":true}]', 2, 11],
			[' [ 1 , -2.5e3 , "s:" ] ', 3, 4],
			['[{"k:":"v,]"}]', 1, 3],
		];
		for (const [text, items, values] of cases) {
			const ceiling = openImportCeiling({ maxRecords: 1e9, maxUnits: 1e9 });
			weighJsonArray(text, ceiling, 'f.json');
			expect([text, ceiling.records, ceiling.units]).toEqual([text, items, values]);
			// the oracle: what JSON.parse builds
			expect(Array.isArray(JSON.parse(text)) ? JSON.parse(text).length : -1).toBe(items);
		}
	});

	test('B linear in the document size', () => {
		const make = (n: number): string => `[${'{"a":[1,"x"]},'.repeat(n)}{}]`;
		assertLinear(
			'weighJsonArray',
			make,
			(text) => weighJsonArray(text, openImportCeiling({ maxRecords: 1e12, maxUnits: 1e12 }), 'f'),
			1 << 14,
		);
	});
});

describe('CSV: rows and cells are charged AS the parser builds them', () => {
	test('C a blank-line file over the bound is refused having built at most the bound', async () => {
		// 8 M blank lines; a ceiling of 1000 rows. A parser that charged after the
		// parse (or never) would build 8 M rows (~640 MB) first.
		const text = `section_id;a\n${'\n'.repeat(8_000_000)}`;
		const ceiling: ImportCeiling = openImportCeiling({ maxRecords: 1000, maxUnits: 1e9 });
		let refused = false;
		const growth = await heapGrowthMb(async () => {
			try {
				parseCsvDetailed(text, ';', ceiling, 'x.csv');
			} catch (error) {
				refused = isDedaloError(error) && error.code === 'request.invalid';
			}
		});
		expect(refused).toBe(true);
		expect(ceiling.records).toBe(1001);
		expect(growth).toBeLessThan(64);
	});

	test('D every CSV door refuses a file one row over DEDALO_IMPORT_MAX_RECORDS, before a write', async () => {
		const preview = (await runCsv('get_csv_files', {})).data as {
			files: { name: string; read_error?: string }[];
			errors: string[];
		};
		const listed = preview.files.find((file) => file.name === 'blank_lines.csv');
		expectCeilingSentence(listed?.read_error, 'blank_lines.csv', 'records');

		// validate_import reports per file: the file's own line carries the sentence, ok:false.
		const validate = (
			(
				await runCsv('validate_import', {
					files: [{ file: 'blank_lines.csv', section_tipo: 'test3' }],
				})
			).data as { files: { ok: boolean; errors: string[] }[] }
		).files;
		expect(validate[0]?.ok).toBe(false);
		expectCeilingSentence(validate[0]?.errors[0], 'blank_lines.csv', 'records');

		const imported = (
			await runCsv('import_files', {
				files: [
					{
						file: 'blank_lines.csv',
						section_tipo: 'test3',
						ar_columns_map: [{ checked: true, tipo: 'section_id', map_to: 'section_id' }, null],
					},
				],
			})
		).data as { files: ImportFileReport[] };
		const report = imported.files[0] as ImportFileReport;
		expect(report.ok).toBe(false);
		expect(report.bulk_process_id).toBeNull();
		expectCeilingSentence(report.errors[0], 'blank_lines.csv', 'records');
	});

	test('E a header wider than DEDALO_TABLE_MAX_COLUMNS is refused before any column lookup', async () => {
		const preview = (await runCsv('get_csv_files', {})).data as {
			files: { name: string; read_error?: string; ar_columns_map?: unknown }[];
		};
		const listed = preview.files.find((file) => file.name === 'wide_header.csv');
		expect(listed?.ar_columns_map).toBeUndefined();
		expect(listed?.read_error).toContain(`more than the ${config.ops.tableMaxColumns}`);
		expect(listed?.read_error).toContain('DEDALO_TABLE_MAX_COLUMNS');
	});
});

describe('Zotero: items and values are charged on the TEXT, before JSON.parse and the map', () => {
	test('F an export of empty items one over the bound is refused whole, with a bounded heap', async () => {
		const path = resolve(scratchDir, 'empty_items.json');
		writeFileSync(path, `[${'{},'.repeat(OVER_RECORDS - 1)}{}]`);
		const cfg = readZoteroConfig({
			map: [
				{ name: 'id', ddo_map: [{ tipo: 'test162', section_tipo: 'test3' }] },
				{ name: 'title', ddo_map: [{ tipo: 'test52', section_tipo: 'test3' }] },
			],
			main: [{ name: 'section', tipo: 'test3' }],
		});
		let caught: unknown = null;
		const growth = await heapGrowthMb(async () => {
			caught = await refusalOf(
				readStagedExports([{ name: 'empty_items.json', path, size: 1 }], cfg, new Map()),
			);
		});
		expect(isDedaloError(caught)).toBe(true);
		expectCeilingSentence(
			(caught as { publicMessage?: string }).publicMessage,
			'empty_items.json',
			'records',
		);
		// mapCslItem builds ~800 B per item: mapping these 200 001 items is ~160 MB
		expect(growth).toBeLessThan(64);
	});
});

describe('MARC21: records and subfields are charged on the bytes, before the parse', () => {
	const RT = '\x1d';
	/** A minimal 25-byte-plus record (leader only, no directory). */
	const tiny = `${'00025nam a2200025   4500'}${RT}`;

	test('G a file one record over the bound is refused whole', async () => {
		const path = resolve(scratchDir, 'many.mrc');
		writeFileSync(path, tiny.repeat(OVER_RECORDS));
		const caught = await refusalOf(
			readMarcBatch([{ name: 'many.mrc', path, size: 1 }], [], undefined, []),
		);
		expectCeilingSentence(caught.publicMessage, 'many.mrc', 'records');
	});

	test('H subfields count as values: a file over DEDALO_IMPORT_MAX_UNITS is refused', async () => {
		// records of ~99 KB of `\x1fa` (~33 000 subfields each), enough of them to pass the units bound
		const body = '\x1fa'.repeat(33_000);
		const record = `${'00000nam a2200025   4500'}${body}${RT}`;
		const count = Math.ceil(LIMITS.maxUnits / 33_000) + 1;
		const path = resolve(scratchDir, 'subfields.mrc');
		writeFileSync(path, record.repeat(count));
		const ceiling = openImportCeiling({ maxRecords: 1e9, maxUnits: LIMITS.maxUnits });
		const caught = await refusalOf(
			readMarcBatch([{ name: 'subfields.mrc', path, size: 1 }], [], undefined, [], ceiling),
		);
		expectCeilingSentence(caught.publicMessage, 'subfields.mrc', 'values');
	});

	test('I a "record" longer than ISO 2709 allows is refused as malformed, the rest read', async () => {
		const path = resolve(scratchDir, 'long.mrc');
		const long = `${'00000nam a2200025   4500'}${'a'.repeat(MARC_RECORD_MAX_BYTES)}${RT}`;
		writeFileSync(path, long + tiny);
		const errors: Parameters<typeof readMarcBatch>[3] = [];
		const mapped = await readMarcBatch(
			[{ name: 'long.mrc', path, size: 1 }],
			[],
			undefined,
			errors,
		);
		expect(errors).toHaveLength(1);
		expect(entryText(errors[0])).toContain(
			`longer than the ${MARC_RECORD_MAX_BYTES} bytes ISO 2709 allows`,
		);
		expect(mapped).toHaveLength(1);
	});
});

describe('the targets door consumes an extractor bounded (RCY-072)', () => {
	async function updateCacheSpec(): Promise<ToolActionSpec> {
		const loaded = await getLoadedTool('tool_update_cache');
		return mustGet(loaded?.module.apiActions.update_cache, 'update_cache');
	}

	test('J a product of two client arrays is refused at SERVER_REQUEST_MAX_ARRAY distinct pairs, never built', async () => {
		const spec = await updateCacheSpec();
		const n = 3000; // 9 M pairs
		const options = {
			sqo: { section_tipo: Array.from({ length: n }, (_, i) => `test${i + 1}`) },
			components_selection: Array.from({ length: n }, (_, i) => ({ tipo: `test${i + 1}` })),
		};
		const principal = await resolvePrincipal(-1);
		let caught: unknown = null;
		const started = performance.now();
		const growth = await heapGrowthMb(async () => {
			caught = await refusalOf(assertActionPermission(spec, options, principal));
		});
		expect(performance.now() - started).toBeLessThan(2000);
		expect(isDedaloError(caught) && caught.code).toBe('request.budget_exceeded');
		expect((caught as { details?: Record<string, unknown> }).details).toEqual({
			bound: 'array',
			limit: requestStructureLimits().maxArray,
		});
		expect(growth).toBeLessThan(64);
	});

	test('K every pulled entry is charged to the request budget: duplicates past it are refused', async () => {
		const spec = await updateCacheSpec();
		// ONE distinct pair, repeated 2 000 × 2 000 = 4 M times: dedupe keeps the
		// distinct count at 1, so only the work budget can stop the pull.
		const options = {
			sqo: { section_tipo: Array(2000).fill('test3') },
			components_selection: Array(2000).fill({ tipo: 'test52' }),
		};
		const principal = await resolvePrincipal(-1);
		const caught = await refusalOf(
			runWithRequestBudget(new RequestBudget(100_000), () =>
				assertActionPermission(spec, options, principal),
			),
		);
		expect(caught.code).toBe('request.budget_exceeded');
		// the REQUEST's budget answered (its limit), not the door's own ceiling
		expect((caught as { details?: Record<string, unknown> }).details).toEqual({
			bound: 'work',
			limit: 100_000,
		});
	});

	test("K2 outside a request the door holds its own pull ceiling (one request's work budget)", async () => {
		const spec = await updateCacheSpec();
		const options = {
			sqo: { section_tipo: Array(2000).fill('test3') },
			components_selection: Array(2000).fill({ tipo: 'test52' }),
		};
		const caught = await refusalOf(
			assertActionPermission(spec, options, await resolvePrincipal(-1)),
		);
		expect(caught.code).toBe('request.budget_exceeded');
		expect((caught as { details?: Record<string, unknown> }).details).toEqual({
			bound: 'work',
			limit: requestWorkUnits(),
		});
	});

	test('L dedupe: a repeated pair is judged once (served for root)', async () => {
		const spec = await updateCacheSpec();
		const options = {
			sqo: { section_tipo: Array(50).fill('test3') },
			components_selection: Array(50).fill({ tipo: 'test52' }),
		};
		const check = await assertActionPermission(spec, options, await resolvePrincipal(-1));
		expect(check).toEqual({ ok: true });
	});

	test('M every loaded targets / section_list extractor, fed hostile arrays, answers in bounded time', async () => {
		const tools = await loadToolModules();
		const principal = await resolvePrincipal(-1);
		const big = 50_000;
		const element = { tipo: 'test52', section_tipo: 'test3', section_id: 1 };
		// every key a hostile client could send as an array, nested in the shapes extractors read
		const hostile: Record<string, unknown> = new Proxy(
			{},
			{
				get: (_target, key) =>
					key === 'sqo' ? { section_tipo: Array(big).fill('test3') } : Array(big).fill(element),
				has: () => true,
			},
		);
		let probed = 0;
		for (const [name, tool] of tools) {
			for (const [action, spec] of Object.entries(tool.module.apiActions)) {
				if (spec.permission !== 'targets' && spec.permission !== 'section_list') continue;
				probed += 1;
				const started = performance.now();
				const outcome = await assertActionPermission(spec, hostile, principal).catch(
					(error: unknown) => error,
				);
				const ms = performance.now() - started;
				expect([`${name}.${action}`, ms < 3000]).toEqual([`${name}.${action}`, true]);
				if (!(outcome as { ok?: boolean }).ok && isDedaloError(outcome)) {
					expect(outcome.code).toBe('request.budget_exceeded');
				}
			}
		}
		expect(probed).toBeGreaterThanOrEqual(8);
	}, 120_000);

	test('N dedupe keeps every distinct target — a PREFIX of one already seen is new', () => {
		const distinct = new DistinctTargets<unknown>();
		const entries: unknown[] = [
			{ section_tipo: 'test3', tipo: 'test52', section_id: 1 },
			{ section_tipo: 'test3', tipo: 'test52' },
			{ section_tipo: 'test3' },
			{ section_tipo: 'test3', tipo: 'test52', section_id: 1 },
			{},
			'test3',
			{ section_tipo: 'test3', tipo: 'test52' },
		];
		for (const entry of entries) expect(distinct.add(entry)).toBe(true);
		expect(distinct.values).toEqual([entries[0], entries[1], entries[2], entries[4], entries[5]]);
		// a nested value is malformed: a denial, never a key
		expect(distinct.add({ section_tipo: ['test3'] })).toBe(false);
	});

	test('P update_cache acts on one entry per tipo (the gate judged the distinct ones), linearly', () => {
		const selection = [
			{ tipo: 'test52', regenerate_options: 1 },
			{ tipo: 'test52' },
			{ tipo: 'test99' },
		];
		expect(distinctSelection(selection)).toEqual([
			{ tipo: 'test52', regenerate_options: 1 },
			{ tipo: 'test99' },
		]);
		assertLinear(
			'update_cache distinct selection',
			(n) => Array.from({ length: n }, (_, i) => ({ tipo: `test${i % 7}` })),
			(entries) => distinctSelection(entries),
			20_000,
			80_000,
		);
	});

	test('O the dedupe key costs the fields, not a large value repeated in every target', () => {
		assertLinear(
			'DistinctTargets.add',
			(n) => {
				const shared = 'x'.repeat(n);
				return Array.from({ length: n }, (_, id) => ({ section_tipo: shared, section_id: id }));
			},
			(entries) => {
				const distinct = new DistinctTargets<unknown>();
				for (const entry of entries) distinct.add(entry);
			},
			1 << 12,
		);
	});
});

/**
 * RCZ-008 — the values INSIDE a flat list value. The parser charges a cell as ONE
 * unit (it cannot know the column's model); a facet splits a list cell ('1,2,3',
 * 'a|b', ' | ') into one object per piece. Every split goes through
 * splitImportList, which counts and charges the pieces to the file's ceiling
 * BEFORE the split: a 64 MB '1,1,…' cell was 32 M locators (~4.8 GB) from one
 * READ-level validate_import.
 */
describe('list values inside a flat cell are charged before the split (RCZ-008)', () => {
	test('Q the split door charges exactly the pieces split() ADDS, before the split', () => {
		const cases: [string, string][] = [
			['', ','],
			['1', ','],
			['1,2,,3', ','],
			['a | b | c', ' | '],
			['a<>b<><>', '<>'],
			['aaaa', 'aa'],
		];
		for (const [text, separator] of cases) {
			const ceiling = openImportCeiling({ maxRecords: 1e9, maxUnits: 1e9 });
			const pieces = splitImportList(text, separator, ceiling, 'f.csv');
			// the value itself was counted where it entered: a split adds pieces - 1
			expect([text, ceiling.units]).toEqual([text, pieces.length - 1]);
			expect(countSeparators(text, separator)).toBe(text.split(separator).length - 1);
		}
		// past the room: the file's refusal, and no piece built
		const tight = openImportCeiling({ maxRecords: 1e9, maxUnits: 3 });
		expect(() => splitImportList('1,2,3,4,5', ',', tight, 'f.csv')).toThrow(/more than 3 values/);
	});

	test('R the planner refuses a 4 M-piece list cell of every splitting model with a bounded heap', async () => {
		const key: CsvColumn = {
			tipo: 'section_id',
			model: 'component_section_id',
			columnName: 'section_id',
			lang: 'lg-nolan',
		};
		const lists: [CsvColumn, string][] = [
			[
				{
					tipo: PORTAL,
					model: 'component_portal',
					columnName: `${PORTAL}_test3`,
					lang: 'lg-nolan',
				},
				'1,'.repeat(4_000_000),
			],
			[
				{ tipo: DATE, model: 'component_date', columnName: `${DATE}_ymd`, lang: 'lg-nolan' },
				'1|'.repeat(4_000_000),
			],
			[
				{ tipo: IRI, model: 'component_iri', columnName: IRI, lang: 'lg-nolan' },
				'http://a.test | '.repeat(1_000_000),
			],
		];
		const ceiling = {
			label: 'x.csv',
			parsedUnits: 4,
			limits: { maxRecords: 1e9, maxUnits: 10_000 },
		};
		for (const [column, cell] of lists) {
			let refusal: string | undefined;
			const growth = await heapGrowthMb(async () => {
				try {
					await planCsvImport([['1', cell]], [key, column], 'test3', 2, ceiling);
				} catch (error) {
					refusal = isDedaloError(error) ? error.publicMessage : String(error);
				}
			});
			expect([column.model, refusal]).toEqual([
				column.model,
				expect.stringContaining('more than 10000 values'),
			]);
			expect([column.model, growth < 64]).toEqual([column.model, true]);
		}
		// within the room the same columns plan, every piece charged on top of the parse's units
		const planned = await planCsvImport(
			[['1', '2,3']],
			[key, mustGet(lists[0], 'portal')[0]],
			'test3',
			2,
			ceiling,
		);
		expect(planned[0]?.columns[0]?.conform.errors).toEqual([]);
		expect((planned[0]?.columns[0]?.conform.result as unknown[]).length).toBe(2);
	});

	/** One value conformed against `ceiling` (the CSV planner's door, without the file). */
	const conformWith = (model: string, tipo: string, value: string, ceiling: ImportCeiling) =>
		conformImportData({
			importValue: value,
			model,
			columnName: tipo,
			sectionTipo: 'test3',
			sectionId: 1,
			componentTipo: tipo,
			ceiling,
			ceilingLabel: 'u.csv',
		});

	test('U every splitting facet charges a value exactly its LEAVES — nested pieces never twice (review fold)', async () => {
		// [model, tipo, cell, leaves]: the parser counts the cell once; the facets add leaves - 1.
		const cases: [string, string, string, number][] = [
			['component_portal', PORTAL, '1,2,3', 3],
			['component_date', DATE, '2020<>2021|2022', 3],
			['component_iri', IRI, 'a, http://a.test | b, http://b.test', 4],
			['component_email', 'test52', 'a@x.test | b@x.test', 2],
			['component_geolocation', 'test52', '41.1, 2.2', 2],
			['component_select_lang', 'test89', 'lg-eng,lg-spa', 2],
		];
		for (const [model, tipo, cell, leaves] of cases) {
			const ceiling = openImportCeiling({ maxRecords: 1e9, maxUnits: 1e9 });
			await conformWith(model, tipo, cell, ceiling);
			expect([model, ceiling.units]).toEqual([model, leaves - 1]);
		}
	});

	/**
	 * EVERY conform facet, DERIVED from IMPORT_CONFORM (review fold): a splitting
	 * facet names a model + a 10-piece list cell per separator it splits on; a
	 * facet that splits nothing says why. A new facet with neither is red here.
	 */
	const many = (piece: string, separator: string) => `${`${piece}${separator}`.repeat(9)}${piece}`;
	const SPLITTING: Record<string, { model: string; tipo: string; cells: string[] }> = {
		relation: { model: 'component_portal', tipo: PORTAL, cells: [many('1', ',')] },
		date: { model: 'component_date', tipo: DATE, cells: [many('2020', '|'), many('2020', '<>')] },
		iri: {
			model: 'component_iri',
			tipo: IRI,
			cells: [many('http://a.test', ' | '), `${'a, '.repeat(9)}http://a.test`],
		},
		email: { model: 'component_email', tipo: 'test52', cells: [many('a@x.test', ' | ')] },
		geolocation: { model: 'component_geolocation', tipo: 'test52', cells: [many('1', ',')] },
		select_lang: { model: 'component_select_lang', tipo: 'test89', cells: [many('lg-eng', ',')] },
	};
	const NOT_SPLITTING: Record<string, string> = {
		input_text: 'one text value per cell (a JSON cell is weighed by the parser)',
		text_area: 'one text value per cell',
		number: 'one number per cell',
		json: 'the value IS the JSON document, weighed by the parser',
	};

	test('U every facet of IMPORT_CONFORM is classified: splitting (with its cells) or not, with a reason', () => {
		const facets = Object.keys(IMPORT_CONFORM).sort();
		expect(facets.length).toBeGreaterThanOrEqual(10);
		expect(facets).toEqual([...Object.keys(SPLITTING), ...Object.keys(NOT_SPLITTING)].sort());
	});

	test('U every splitting facet refuses a list past the ceiling BEFORE it splits (review fold)', async () => {
		for (const [facet, { model, tipo, cells }] of Object.entries(SPLITTING)) {
			for (const cell of cells) {
				const ceiling = openImportCeiling({ maxRecords: 1e9, maxUnits: 5 });
				const refusal = await conformWith(model, tipo, cell, ceiling).then(
					() => 'conformed',
					(error: unknown) => (isDedaloError(error) ? error.publicMessage : String(error)),
				);
				expect([facet, cell.slice(0, 16), refusal]).toEqual([
					facet,
					cell.slice(0, 16),
					expect.stringContaining('more than 5 values'),
				]);
			}
		}
	});

	test('U a value conformed WITHOUT a file ceiling (Zotero, MARC21) is bounded at exactly maxUnits leaves', async () => {
		// conformImportData opens the value's own ceiling (import_data.ts valueCeiling):
		// the value is its first unit, each split adds its extra pieces.
		// the configured bound pinned to 5 (config is frozen: the opener is spied)
		const opener = spyOn(ceilingModule, 'openImportCeiling').mockImplementation(() => ({
			records: 0,
			units: 0,
			limits: { maxRecords: 1e9, maxUnits: 5 },
		}));
		try {
			const conformAlone = (model: string, tipo: string, value: string) =>
				conformImportData({
					importValue: value,
					model,
					columnName: tipo,
					sectionTipo: 'test3',
					sectionId: 1,
					componentTipo: tipo,
				}).then(
					() => 'conformed',
					(error: unknown) => (isDedaloError(error) ? error.publicMessage : String(error)),
				);
			expect(await conformAlone('component_portal', PORTAL, '1,2,3,4,5')).toBe('conformed');
			expect(await conformAlone('component_portal', PORTAL, '1,2,3,4,5,6')).toContain(
				'more than 5 values',
			);
			// nested: 2020<>2021|2022<>2023|2024 = 5 leaves; one more leaf is refused
			expect(await conformAlone('component_date', DATE, '2020<>2021|2022<>2023|2024')).toBe(
				'conformed',
			);
			expect(
				await conformAlone('component_date', DATE, '2020<>2021|2022<>2023|2024<>2025'),
			).toContain('more than 5 values');
		} finally {
			opener.mockRestore();
		}
	});

	test('T tripwire (backstop to the derived U legs): a conform facet never splits a value but through splitImportList', () => {
		// The facets live in import_conform.ts (descriptors name them, importConform)
		// and are driven by import_data.ts. A bare `.split(` there builds a piece per
		// separator uncharged — the RCZ-008 DoS. The one allowed site splits a date
		// token AFTER countSeparators bounded it to three parts.
		const code = (path: string) =>
			readFileSync(path, 'utf8')
				.replace(/\/\*[\s\S]*?\*\//g, '')
				.replace(/^\s*\/\/.*$/gm, '');
		const sites: string[] = [];
		for (const path of ['src/core/tools/import_conform.ts', 'src/core/tools/import_data.ts']) {
			for (const line of code(path).split('\n')) {
				if (/\.split\s*\(/.test(line)) sites.push(`${path}: ${line.trim()}`);
			}
		}
		expect(sites).toEqual(["src/core/tools/import_conform.ts: const parts = text.split('/');"]);
		expect(code('src/core/tools/import_conform.ts')).toMatch(
			/countSeparators\(text, '\/'\) > 2\)[\s\S]{0,200}const parts = text\.split\('\/'\);/,
		);
	});

	test('S validate_import refuses a list cell one id over DEDALO_IMPORT_MAX_UNITS, heap bounded', async () => {
		let report: { ok: boolean; errors: string[] } | undefined;
		const growth = await heapGrowthMb(async () => {
			const data = (
				await runCsv('validate_import', {
					files: [
						{
							file: 'list_cell.csv',
							section_tipo: 'test3',
							ar_columns_map: [
								{ model: 'section_id', checked: true, map_to: 'section_id' },
								{ tipo: `${PORTAL}_test3`, checked: true, map_to: PORTAL },
							],
						},
					],
				})
			).data as { files: { ok: boolean; errors: string[] }[] };
			report = data.files[0];
		});
		expect(report?.ok).toBe(false);
		expectCeilingSentence(report?.errors[0], 'list_cell.csv', 'values');
		// 2 M locators were ~300 MB before the charge; the split never happens now
		expect(growth).toBeLessThan(96);
	});
});
