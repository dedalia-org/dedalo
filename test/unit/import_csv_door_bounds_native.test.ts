/**
 * THE CSV IMPORT DOORS ARE BOUNDED BY WHAT THEY HOLD (RCY-018 follow-up — the
 * adversarial review of the C10 import family).
 *
 *   J. the values INSIDE a json cell are charged to the file's import ceiling
 *      BEFORE anything parses the cell (a 60 MB `[{},{},…]` cell was 1 row / 2
 *      cells to the tally and ~1.6 GB per JSON.parse), and the planner parses a
 *      cell ONCE per pass (it parsed it four times);
 *   V. validate_import holds the 20 rows of its sample, not the file (the worker
 *      still reads and judges the whole file), and a file listed N times in one
 *      request is read once — validate_import and import_files alike, said in
 *      the report;
 *   P. the parser costs a small multiple of the file's bytes (it built every
 *      field a character at a time: ~34×), measured in a child process
 *      (test/helpers/csv_parse_heap_child.ts) at N and 4N rows;
 *   S. a preview sample never passes SAMPLE_MAX_CHARS (one 20 Mi-char row came
 *      back whole): the row that would pass it is CUT and marked;
 *   A. an ANSWER holds a sample of the file, never a copy: validate_import listed one
 *      warning per number or link of a cell (242 MB for an 8 MB file, RDA-578), and
 *      both doors quoted a header, a key or a stray language key whole (RDA-609);
 *   H. a header cell that is not tipo-shaped (or longer than any tipo) is never
 *      looked up in the ontology.
 *
 * Scratch surfaces: a disposable user's import dir under the marked suite media
 * root, and the dd800 run of the one import leg (V3), swept after. Generic
 * `test` TLD.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { config } from '../../src/config/config.ts';
import { isDedaloError } from '../../src/core/errors/dedalo_error.ts';
import { isReportIssue, type ReportIssue } from '../../src/core/errors/report_issue.ts';
import { resolvePrincipal } from '../../src/core/security/permissions.ts';
import { assertTestDatabase } from '../../src/core/test_data/test_database_marker.ts';
import { importCeilingLimits, openImportCeiling } from '../../src/core/tools/import_ceiling.ts';
import {
	analyzeCsv,
	assertCsvStructure,
	type CsvColumn,
	parseCsvDetailed,
	planCsvImport,
	SAMPLE_CUT_MARK,
	SAMPLE_MAX_CHARS,
} from '../../src/core/tools/import_csv.ts';
import type { ImportFileReport } from '../../src/core/tools/import_wire.ts';
import { getLoadedTool } from '../../src/core/tools/loader.ts';
import type { ToolActionContext, ToolResponse } from '../../src/core/tools/module.ts';
import { REPORT_DATA_MAX_CHARS, REPORT_LINES_MAX } from '../../src/core/tools/run_report.ts';
import {
	isMappableHeaderCell,
	MAX_CSV_IMPORT_FILES,
} from '../../tools/tool_import_dedalo_csv/server/index.ts';
import { sweepBulkRuns } from '../helpers/activity_rows.ts';
import { mustGet } from '../helpers/assert.ts';
import type { CsvParseHeapReport } from '../helpers/csv_parse_heap_child.ts';

const SECTION = 'test3';
const TEXT = 'test52';
const SCRATCH_USER = 987714;
const userDir = resolve(config.media.rootPath ?? '', 'import/files', String(SCRATCH_USER));
const LIMITS = importCeilingLimits();
const bulkProcessIds: number[] = [];

beforeAll(async () => {
	await assertTestDatabase('import_csv_door_bounds_native');
	mkdirSync(userDir, { recursive: true });
});

afterAll(async () => {
	rmSync(userDir, { recursive: true, force: true });
	await sweepBulkRuns(bulkProcessIds);
});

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

interface ValidatedFile {
	ok: boolean;
	file: string;
	errors: (string | ReportIssue)[];
	notices: string[];
	rows_total?: number;
	rows_sampled?: number;
	failed: { msg: string; data: unknown }[];
	failed_total: number;
	warnings: { msg: string; data: unknown }[];
	warnings_total: number;
}

/**
 * A file refused whole is ONE report issue (P2-23), named by the file: the
 * parser's refusal keeps its registered code, PUBLIC (`request.invalid`,
 * WC-2026-12-20-import-refusals-public) — its engine-authored repair sentence, naming
 * the file, is the issue's message.
 */
function expectFileRefusal(file: ValidatedFile | undefined): void {
	expect(file?.errors).toHaveLength(1);
	const [issue] = file?.errors ?? [];
	expect(isReportIssue(issue)).toBe(true);
	expect(issue).toMatchObject({ code: 'request.invalid', subject: file?.file });
	expect((issue as { message: string }).message).toContain(String(file?.file));
}

async function validate(files: Record<string, unknown>[]): Promise<ValidatedFile[]> {
	return ((await runCsv('validate_import', { files })).data as { files: ValidatedFile[] }).files;
}

const KEY_COLUMN = { tipo: 'section_id', model: 'section_id' };
const TEXT_COLUMN = { tipo: TEXT, model: 'component_input_text', checked: true, map_to: TEXT };

describe('J — the values inside a json cell', () => {
	test('J1 are charged as units, exactly, and a cell over the room refuses the file', () => {
		// cells: 2 header + 2 data = 4; the json cell's values: [ { "a" } { "b" } = 5
		const counted = openImportCeiling({ maxRecords: 1e9, maxUnits: 1e9 });
		parseCsvDetailed(
			`section_id;${TEXT}\n1;[{"value":"a"},{"value":"b"}]\n`,
			';',
			counted,
			'x.csv',
		);
		expect(counted.units).toBe(4 + 5);
		expect(counted.records).toBe(2); // a json cell's items are NOT records

		const tight = openImportCeiling({ maxRecords: 1e9, maxUnits: 1000 });
		let caught: unknown = null;
		try {
			parseCsvDetailed(`section_id;${TEXT}\n1;[${'0,'.repeat(5000)}0]\n`, ';', tight, 'x.csv');
		} catch (error) {
			caught = error;
		}
		expect(isDedaloError(caught) && caught.code).toBe('request.invalid');
		expect((caught as { publicMessage?: string }).publicMessage).toContain('more than 1000 values');
	});

	test('J2 the real door refuses a ONE-cell file whose json holds more values than DEDALO_IMPORT_MAX_UNITS', async () => {
		writeFileSync(
			resolve(userDir, 'json_cell.csv'),
			`section_id;${TEXT}\n1;"[${'0,'.repeat(LIMITS.maxUnits)}0]"\n`,
		);
		const [file] = await validate([
			{ file: 'json_cell.csv', section_tipo: SECTION, ar_columns_map: [KEY_COLUMN, TEXT_COLUMN] },
		]);
		expect(file?.ok).toBe(false);
		expectFileRefusal(file);
	});

	test('J3 the planner parses each json cell ONCE (wrapped or not)', async () => {
		const items = Array.from({ length: 2000 }, (_, id) => ({ id: id + 1, value: `v${id}` }));
		const wrapped = JSON.stringify({ dedalo_data: items });
		const bare = JSON.stringify(items);
		const columns: CsvColumn[] = [
			{
				tipo: 'section_id',
				model: 'component_section_id',
				columnName: 'section_id',
				lang: 'lg-nolan',
			},
			{ tipo: TEXT, model: 'component_input_text', columnName: TEXT, lang: 'lg-nolan' },
			{ tipo: TEXT, model: 'component_input_text', columnName: TEXT, lang: 'lg-nolan' },
		];
		const realParse = JSON.parse;
		let bigParses = 0;
		JSON.parse = ((text: string, reviver?: (key: string, value: unknown) => unknown) => {
			if (typeof text === 'string' && text.length > 10_000) bigParses++;
			return realParse(text, reviver);
		}) as typeof JSON.parse;
		let plan: Awaited<ReturnType<typeof planCsvImport>>;
		try {
			plan = await planCsvImport([['1', wrapped, bare]], columns, SECTION);
		} finally {
			JSON.parse = realParse;
		}
		expect(bigParses).toBe(2); // one per cell — it was 4 per cell
		// and the plan is what it was: both cells conformed to the 2000 items
		expect(plan[0]?.columns.map((column) => (column.conform.result as unknown[]).length)).toEqual([
			2000, 2000,
		]);
	});
});

describe('V — validate_import holds its sample, and a file is read once per request', () => {
	test('V1 the parser keeps the first rows, still counts and width-checks every row', () => {
		const body = Array.from({ length: 1000 }, (_, r) => (r === 898 ? 'x;y;z' : `${r + 1};v`));
		const parsed = parseCsvDetailed(
			`section_id;${TEXT}\n${body.join('\n')}\n`,
			';',
			openImportCeiling({ maxRecords: 1e9, maxUnits: 1e9 }),
			'x.csv',
			{ keepRows: 21 },
		);
		expect(parsed.rows).toHaveLength(21);
		expect(parsed.rowCount).toBe(1001);
		expect(parsed.droppedWidthMismatch).toEqual({ row: 900, width: 3 });
		expect(() => assertCsvStructure(parsed, 'x.csv')).toThrow('row 900 has 3 columns');
	});

	/**
	 * What crosses the worker boundary for the CSV parses `run` makes: the rows
	 * each reply carries (the reply is structured-cloned onto this thread — the
	 * whole file's rows, before the fix, for a 20-row sample).
	 */
	async function rowsCrossing(run: () => Promise<unknown>): Promise<number[]> {
		const crossed: number[] = [];
		const onmessage = mustGet(
			Object.getOwnPropertyDescriptor(Worker.prototype, 'onmessage'),
			'onmessage',
		);
		Object.defineProperty(Worker.prototype, 'onmessage', {
			configurable: true,
			set(handler: (event: MessageEvent) => void) {
				onmessage.set?.call(this, (event: MessageEvent) => {
					const rows = (event.data as { result?: { rows?: unknown[] } }).result?.rows;
					if (rows !== undefined) crossed.push(rows.length);
					handler(event);
				});
			},
			get() {
				return onmessage.get?.call(this);
			},
		});
		try {
			await run();
		} finally {
			Object.defineProperty(Worker.prototype, 'onmessage', onmessage);
		}
		return crossed;
	}

	test('V2 validate_import of a long file: the whole file judged, only the sample crosses the worker', async () => {
		const rows = 5000;
		const header = `section_id;${TEXT}`;
		const body = `${Array.from({ length: rows }, (_, r) => `${r + 1};v`).join('\n')}\n`;
		writeFileSync(resolve(userDir, 'long.csv'), `${header}\n${body}`);
		writeFileSync(resolve(userDir, 'long_ragged.csv'), `${header}\n${body}1;v;extra\n`);
		const columnsMap = [KEY_COLUMN, TEXT_COLUMN];

		let file: ValidatedFile | undefined;
		const crossed = await rowsCrossing(async () => {
			[file] = await validate([
				{ file: 'long.csv', section_tipo: SECTION, ar_columns_map: columnsMap },
			]);
		});
		expect(crossed).toEqual([21]); // the header + the 20-row sample — it was 5001
		expect(file?.rows_total).toBe(rows);
		expect(file?.rows_sampled).toBe(20);

		// the LAST row's width is still judged (the worker read the whole file)
		const [ragged] = await validate([
			{ file: 'long_ragged.csv', section_tipo: SECTION, ar_columns_map: columnsMap },
		]);
		expect(ragged?.ok).toBe(false);
		expectFileRefusal(ragged);
	}, 60_000);

	test('V3 a file listed three times is validated once, and imported once — the report says so', async () => {
		writeFileSync(resolve(userDir, 'twice.csv'), `section_id;${TEXT}\n;keyless\n`);
		const entry = {
			file: 'twice.csv',
			section_tipo: SECTION,
			ar_columns_map: [KEY_COLUMN, TEXT_COLUMN],
		};
		const validated = await validate([entry, entry, entry]);
		expect(validated).toHaveLength(1);
		expect(validated[0]?.notices).toContain(
			"twice.csv: listed 3 times in this request — validated once, with its first entry's section and column map",
		);

		const imported = (await runCsv('import_files', { files: [entry, entry] })).data as {
			files: ImportFileReport[];
		};
		for (const report of imported.files) {
			if (report.bulk_process_id !== null) bulkProcessIds.push(report.bulk_process_id);
		}
		expect(imported.files).toHaveLength(1);
		expect(imported.files[0]?.notices).toContain(
			"twice.csv: listed 2 times in this request — imported once, with its first entry's section and column map",
		);
	}, 60_000);
});

describe('P — the parser costs a small multiple of the bytes', () => {
	async function parseChild(rows: number, shape: string): Promise<CsvParseHeapReport> {
		const child = Bun.spawn(
			[
				process.execPath,
				'run',
				join(import.meta.dir, '..', 'helpers', 'csv_parse_heap_child.ts'),
				String(rows),
				shape,
			],
			{ env: { ...process.env }, stdout: 'pipe', stderr: 'pipe' },
		);
		const [stdout, stderr, exitCode] = await Promise.all([
			new Response(child.stdout).text(),
			new Response(child.stderr).text(),
			child.exited,
		]);
		if (exitCode !== 0) throw new Error(`parse child exited ${exitCode}: ${stderr.slice(-2000)}`);
		return JSON.parse(stdout.trim().split('\n').at(-1) ?? '') as CsvParseHeapReport;
	}

	// Measured (40 000 rows, 12 MB): plain 1.3×, quoted 3.0× (a quoted cell is a
	// copy, ≈1× by itself). The per-character builder: 4.3× / 4.3× with the json
	// sniff flattening each field, ~34× without (the reviewed build, 31-char cells).
	const BOUND: Record<string, number> = { plain: 2, quoted: 4 };
	for (const shape of ['plain', 'quoted']) {
		test(`P ${shape} cells: peak growth at N and 4N rows stays under ${BOUND[shape]}× the file's bytes`, async () => {
			const small = await parseChild(10_000, shape);
			const large = await parseChild(40_000, shape);
			expect([small.parsedRows, large.parsedRows]).toEqual([10_001, 40_001]);
			const bound = mustGet(BOUND[shape], shape);
			// + 8 MB: the process's fixed cost of parsing at all (it dominates a small file)
			const SLACK = 8 * 1024 * 1024;
			expect(large.growth).toBeLessThan(bound * large.bytes + SLACK);
			expect(small.growth).toBeLessThan(bound * small.bytes + SLACK);
		}, 60_000);
	}
});

describe('S — a preview never passes SAMPLE_MAX_CHARS', () => {
	const charsOf = (rows: string[][]): number =>
		rows.reduce((sum, row) => sum + row.reduce((cells, cell) => cells + cell.length, 0), 0);

	test('S1 a first data row larger than the cap is cut, marked, its width kept', () => {
		const huge = 'x'.repeat(SAMPLE_MAX_CHARS * 2);
		const analysis = analyzeCsv(`section_id;${TEXT};other\n1;${huge};tail\n2;b;c\n`, ';');
		const sample = analysis?.sample_data ?? [];
		expect(sample).toHaveLength(1); // the cut row ends the sample
		expect(charsOf(sample)).toBeLessThanOrEqual(SAMPLE_MAX_CHARS);
		expect(sample[0]).toHaveLength(3);
		expect(sample[0]?.[1]?.endsWith(SAMPLE_CUT_MARK)).toBe(true);
		expect(sample[0]?.[2]).toBe('');
	});

	test('S2 the malformed-json rows obey the same cap', () => {
		const bad = `[${'x'.repeat(SAMPLE_MAX_CHARS * 2)}`;
		const analysis = analyzeCsv(`section_id;${TEXT}\n1;${bad}\n2;[nope\n`, ';');
		const errors = analysis?.sample_data_errors ?? [];
		expect(errors.length).toBeGreaterThan(0);
		expect(charsOf(errors)).toBeLessThanOrEqual(SAMPLE_MAX_CHARS);
		expect(errors[0]?.[1]?.endsWith(SAMPLE_CUT_MARK)).toBe(true);
	});
});

describe('H — only a tipo-shaped header cell is looked up', () => {
	test('H1 the shape: a tipo, its documented suffixes, nothing longer than any tipo', () => {
		for (const cell of [TEXT, 'test145_dmy', 'test145_DMY', 'test80_test3', 'testzz1027']) {
			expect([cell, isMappableHeaderCell(cell)]).toEqual([cell, true]);
		}
		for (const cell of [
			'Column A',
			'id',
			'',
			'TEST52',
			'test52 ',
			'test52_my notes',
			`${'a'.repeat(80)}1`,
			'x'.repeat(1000),
		]) {
			expect([cell.slice(0, 20), isMappableHeaderCell(cell)]).toEqual([cell.slice(0, 20), false]);
		}
	});

	test('H2 get_csv_files maps the tipo columns, never a cell by its tipo-shaped prefix', async () => {
		// `test52_my notes` was looked up, and mapped to test52 by its text before `_`
		writeFileSync(
			resolve(userDir, 'headers.csv'),
			`section_id;${TEXT};Column A;${'z'.repeat(5000)}1;${TEXT}_my notes\n1;a;b;c;d\n`,
		);
		const listed = (
			(await runCsv('get_csv_files', {})).data as {
				files: { name: string; ar_columns_map?: ({ tipo: string } | null)[] }[];
			}
		).files.find((file) => file.name === 'headers.csv');
		expect(listed?.ar_columns_map?.map((entry) => entry?.tipo ?? null)).toEqual([
			'section_id',
			TEXT,
			null,
			null,
			null,
		]);
	});
});

describe('A — an answer holds a sample of the file, never a copy of it', () => {
	const IRI = 'test140';
	const IRI_COLUMN = { tipo: IRI, model: 'component_iri', checked: true, map_to: IRI };
	/** Far under one file's text, far over any honest report of these small files. */
	const ANSWER_MAX_CHARS = 512 * 1024;
	const charsOfAnswer = (data: unknown): number => JSON.stringify(data).length;

	/** The scratch user's folder, holding only `files`. */
	function stage(files: Record<string, string>): void {
		rmSync(userDir, { recursive: true, force: true });
		mkdirSync(userDir, { recursive: true });
		for (const [name, text] of Object.entries(files)) writeFileSync(resolve(userDir, name), text);
	}

	test('A1 a cell with 100 000 warnings lists a sample and counts them all, file after file', async () => {
		const cell = Array.from({ length: 100_000 }, () => 'http://a.org, http://b.org').join(' | ');
		const names = ['links_1.csv', 'links_2.csv', 'links_3.csv'];
		stage(Object.fromEntries(names.map((name) => [name, `section_id;${IRI}\n1;${cell}\n`])));
		const files = await validate(
			names.map((file) => ({
				file,
				section_tipo: SECTION,
				ar_columns_map: [KEY_COLUMN, IRI_COLUMN],
			})),
		);
		expect(files.map((file) => [file.ok, file.warnings.length, file.warnings_total])).toEqual(
			names.map(() => [true, REPORT_LINES_MAX, 100_000]),
		);
		expect(files[0]?.warnings[0]?.msg).toContain('only http://b.org was stored');
		expect(charsOfAnswer(files)).toBeLessThan(ANSWER_MAX_CHARS);
	}, 60_000);

	test('A2 a key, a header and a refused cell are quoted, never repeated whole', async () => {
		const huge = 'x'.repeat(4 * 1024 * 1024);
		stage({
			'key.csv': `section_id;${TEXT}\n${huge};a\n`,
			'header.csv': `section_id;${huge}\n1;a\n`,
			'stray.csv': `section_id;${TEXT}\n1;{"lg-eng":["a"],"${huge}":["b"]}\n`,
		});
		const [key, header, stray] = await validate([
			{ file: 'key.csv', section_tipo: SECTION, ar_columns_map: [KEY_COLUMN, TEXT_COLUMN] },
			{ file: 'header.csv', section_tipo: SECTION, ar_columns_map: [KEY_COLUMN, TEXT_COLUMN] },
			{ file: 'stray.csv', section_tipo: SECTION, ar_columns_map: [KEY_COLUMN, TEXT_COLUMN] },
		]);
		expect(key?.failed_total).toBe(1);
		expect(key?.failed[0]?.msg).toContain('is not a record id');
		expect(JSON.stringify(header?.errors)).toContain('Ignored column 1');
		expect(stray?.failed_total).toBe(1);
		expect(charsOfAnswer([key, header, stray])).toBeLessThan(ANSWER_MAX_CHARS);
	}, 60_000);

	test('A3 a listing shows the header cut and shares ONE sample room among its files', async () => {
		const huge = 'y'.repeat(4 * 1024 * 1024);
		stage({
			'a.csv': `section_id;${huge}\n1;${huge}\n`,
			'b.csv': `section_id;${TEXT}\n1;[${huge}\n`,
			'c.csv': `section_id;${TEXT}\n1;short\n`,
		});
		const { files } = (await runCsv('get_csv_files', {})).data as {
			files: { name: string; file_info: string[]; sample_data: string[][] }[];
		};
		const named = new Map(files.map((file) => [file.name, file]));
		expect(named.get('a.csv')?.file_info[0]).toBe('section_id');
		expect(named.get('a.csv')?.file_info[1]?.length).toBeLessThanOrEqual(REPORT_DATA_MAX_CHARS);
		expect(named.get('c.csv')?.sample_data).toEqual([['1', 'short']]);
		// both samples of every file, over the whole listing
		expect(charsOfAnswer(files)).toBeLessThan(2 * SAMPLE_MAX_CHARS + ANSWER_MAX_CHARS);
	}, 60_000);

	test('A4 a column whose long name was shown cut is still the column its map names', async () => {
		const name = `Remarks ${'of the cataloguer '.repeat(40)}`.trim();
		stage({ 'long_name.csv': `section_id;${name}\n1;a\n` });
		const { files } = (await runCsv('get_csv_files', {})).data as {
			files: { file_info: string[] }[];
		};
		const shown = mustGet(files[0]?.file_info[1], 'the shown header');
		expect(shown).not.toBe(name);
		for (const tipo of [shown, name]) {
			const [file] = await validate([
				{
					file: 'long_name.csv',
					section_tipo: SECTION,
					ar_columns_map: [KEY_COLUMN, { ...TEXT_COLUMN, tipo }],
				},
			]);
			expect([file?.ok, file?.errors]).toEqual([true, []]);
		}
	});

	test('A5 a check or an import naming more files than a folder may hold is refused before any is read', async () => {
		const files = Array.from({ length: MAX_CSV_IMPORT_FILES + 1 }, (_, n) => ({
			file: `none_${n}.csv`,
			section_tipo: SECTION,
			ar_columns_map: [],
		}));
		await expect(validate(files)).rejects.toMatchObject({ code: 'request.invalid_options' });
		// the run has the same limit: without it each file answers its own 'not found'
		await expect(runCsv('import_files', { files })).rejects.toMatchObject({
			code: 'request.invalid_options',
		});
	});
});
