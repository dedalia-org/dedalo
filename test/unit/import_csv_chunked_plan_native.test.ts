/**
 * THE CSV IMPORT PLAN IS HELD ONE CHUNK AT A TIME (RCY-018, RC deep delta re-audit).
 *
 * The class: tool_import_dedalo_csv import_files planned EVERY row × mapped
 * column (~450 B per cell: a PlannedColumn + its conform result) before its
 * first write — ~900 MB for a file at the import ceiling, blank lines included —
 * in one microtask chain that never let the event loop turn (the input_text
 * conform does no I/O), and reported every keyless row as its own `errors` line.
 * The law now (src/core/tools/import_csv.ts csvPlanSource, import_csv_execute.ts):
 * the plan is produced on demand, CSV_PLAN_CHUNK_CELLS planned cells at a time,
 * walked twice (a VALIDATION pass that keeps only verdicts, then the WRITE pass),
 * yielding the event loop between chunks; blank rows are never planned; the
 * SKIPPED lines are capped at CSV_REPORT_ROW_LINES_MAX plus one count line.
 *
 *   A. bounded heap — the two walks over N and 4N keyless rows, measured in a
 *      child process (test/helpers/import_csv_plan_heap_child.ts — a live-heap
 *      peak is honest only in a process that does one thing): 4× the rows may
 *      add almost nothing to the sampled peak (a whole-file plan adds ~34 MB);
 *   B. the event loop turns DURING the plan — a self-rearming setImmediate
 *      ticker counts turns while each walk runs: at least one per chunk boundary
 *      (a plan built in one microtask chain lets none run);
 *   C. a file-WHOLE refusal still writes nothing — a foreign dataframe frame in
 *      a row of the SECOND chunk refuses the file before the dd800 record exists,
 *      and the first chunk's row (a real change of a real record) is not written;
 *   D. the report is bounded — CSV_REPORT_ROW_LINES_MAX SKIPPED lines, then ONE
 *      count line; blank rows are not SKIPPED lines but one notice.
 *   E. a stop (tray Cancel, lane deadline) ends the import at the row being written:
 *      later rows and files are not written, and the report says so (RDA-293).
 *
 * Generic `test` TLD; the record of C is minted here and swept after, with the
 * dd800 run D mints. No row of A/B is written (every row is keyless → skipped).
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { config } from '../../src/config/config.ts';
import { insertMatrixRecordWithCounter } from '../../src/core/db/matrix_write.ts';
import { sql } from '../../src/core/db/postgres.ts';
import { saveComponentData } from '../../src/core/section/record/save_component.ts';
import { type Principal, resolvePrincipal } from '../../src/core/security/permissions.ts';
import { assertTestDatabase } from '../../src/core/test_data/test_database_marker.ts';
import {
	type CsvColumn,
	csvPlanChunkRows,
	csvPlanSource,
} from '../../src/core/tools/import_csv.ts';
import {
	CSV_REPORT_ROW_LINES_MAX,
	csvPlanFrameTipos,
	executeCsvImport,
} from '../../src/core/tools/import_csv_execute.ts';
import type { ImportFileReport } from '../../src/core/tools/import_wire.ts';
import { getLoadedTool } from '../../src/core/tools/loader.ts';
import { sweepBulkRuns } from '../helpers/activity_rows.ts';
import { mustGet } from '../helpers/assert.ts';
import type { CsvPlanHeapReport } from '../helpers/import_csv_plan_heap_child.ts';
import { cleanScratchRecord } from '../helpers/test_data.ts';

const SECTION = 'test3';
const TABLE = 'matrix_test';
const TEXT = 'test52';
/** A component_dataframe of ANOTHER test section (foreign to test3 — import_csv_row_verdict_native). */
const FOREIGN_SLOT = 'test1219';
const SCRATCH_USER = 987713;
const FILE = 'chunked_plan_gate_rcy018.csv';
const SLOW = 180_000;

const userDir = resolve(config.media.rootPath ?? '', 'import/files', String(SCRATCH_USER));
const minted: number[] = [];
const bulkProcessIds: number[] = [];
let root: Principal;

const KEY_COLUMN = { tipo: 'section_id', model: 'section_id' };
const TEXT_COLUMN = { tipo: TEXT, model: 'component_input_text', checked: true, map_to: TEXT };

/** The plan's columns for a `section_id;test52` file (what resolveMappedColumns builds). */
const PLAN_COLUMNS: CsvColumn[] = [
	{ tipo: 'section_id', model: 'component_section_id', columnName: 'section_id', lang: 'lg-nolan' },
	{ tipo: TEXT, model: 'component_input_text', columnName: TEXT, lang: 'lg-nolan' },
];

beforeAll(async () => {
	await assertTestDatabase('import_csv_chunked_plan_native');
	mkdirSync(userDir, { recursive: true });
	root = await resolvePrincipal(-1);
});

afterAll(async () => {
	rmSync(userDir, { recursive: true, force: true });
	for (const id of minted) await cleanScratchRecord(SECTION, id, TABLE);
	await sweepBulkRuns(bulkProcessIds);
});

/** Run the tool's real import_files over `csv` (one file, test3, the given map). */
async function importCsv(csv: string, columnsMap: unknown[]): Promise<ImportFileReport> {
	return (await importCsvFiles(csv, columnsMap)).files[0] as ImportFileReport;
}

/** The whole answer of import_files over `csv`, staged once per name, as the job runs it. */
async function importCsvFiles(
	csv: string,
	columnsMap: unknown[],
	names: readonly string[] = [FILE],
	job: { signal?: AbortSignal; publishProgress?: (frame: object) => void } = {},
): Promise<{ files: ImportFileReport[]; stopped: boolean; summary: string }> {
	for (const name of names) writeFileSync(resolve(userDir, name), csv);
	const loaded = await getLoadedTool('tool_import_dedalo_csv');
	const res = await mustGet(loaded?.module.apiActions.import_files, 'import_files').handler({
		principal: root,
		userId: SCRATCH_USER,
		background: false,
		options: {
			files: names.map((file) => ({
				file,
				section_tipo: SECTION,
				bulk_process_label: FILE,
				ar_columns_map: columnsMap,
			})),
		},
		...job,
	});
	const batch = res.data as { files: ImportFileReport[]; stopped: boolean; summary: string };
	for (const { bulk_process_id } of batch.files) {
		if (bulk_process_id !== null) bulkProcessIds.push(bulk_process_id);
	}
	return batch;
}

/** A new test3 record whose text is 'seeded'. */
async function seededRecord(): Promise<number> {
	const record = await insertMatrixRecordWithCounter(TABLE, SECTION, {});
	minted.push(record);
	const seeded = await saveComponentData({
		componentTipo: TEXT,
		sectionTipo: SECTION,
		sectionId: record,
		lang: 'lg-nolan',
		changedData: [{ action: 'set_data', id: null, value: [{ value: 'seeded' }] }],
		userId: -1,
	});
	expect(seeded.ok).toBe(true);
	return record;
}

/** Whether each record holds the file's text, in the order given. */
async function changedOf(records: readonly number[]): Promise<unknown[]> {
	const rows = (await sql.unsafe(
		`SELECT section_id, string -> $2 @> '[{"value":"changed"}]' AS changed FROM ${TABLE}
		  WHERE section_tipo = $1 AND section_id = ANY($3::int[])`,
		[SECTION, TEXT, `{${records.join(',')}}`],
	)) as { section_id: number; changed: boolean }[];
	return records.map((id) => rows.find((row) => Number(row.section_id) === id)?.changed);
}

/** The parsed shape of a header + `count` keyless rows that carry a value. */
function keylessRows(count: number): string[][] {
	const rows: string[][] = [['section_id', TEXT]];
	for (let index = 0; index < count; index++) rows.push(['', 'a value']);
	return rows;
}

/** Event-loop turns observed while `work` runs (a self-rearming setImmediate ticker). */
async function turnsDuring(work: () => Promise<unknown>): Promise<number> {
	let turns = 0;
	let running = true;
	const tick = (): void => {
		if (!running) return;
		turns++;
		setImmediate(tick);
	};
	setImmediate(tick);
	try {
		await work();
	} finally {
		running = false;
	}
	return turns;
}

/** The heap child's report for `rows` keyless rows (leg A). */
async function heapChild(rows: number): Promise<CsvPlanHeapReport> {
	const child = Bun.spawn(
		[
			process.execPath,
			'run',
			join(import.meta.dir, '..', 'helpers', 'import_csv_plan_heap_child.ts'),
			String(rows),
			'2000',
		],
		// the preload-repointed env: the child's module graph opens the SUITE pool, never the app DB
		{ env: { ...process.env }, stdout: 'pipe', stderr: 'pipe' },
	);
	const [stdout, stderr, exitCode] = await Promise.all([
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
		child.exited,
	]);
	if (exitCode !== 0) throw new Error(`heap child exited ${exitCode}: ${stderr.slice(-2000)}`);
	return JSON.parse(stdout.trim().split('\n').at(-1) ?? '') as CsvPlanHeapReport;
}

/**
 * Four runs, lowest peak first. A peak lands on a STEP, not on a line: one ~4.5 MB chunk more or
 * less is live when a collection scans the stack conservatively (test/helpers/live_heap.ts).
 * Measured 2026-12-23 in the CI image, 32 runs of 200k rows: 9.6 MB in 4, 14.1 in 23, 20.5 in 5;
 * the same steps at 50k and 400k. So the LOWEST large run is held to the HIGHEST small one:
 * what grows with the rows is in every large run, and no step can stand for it.
 */
async function peaksOf(rows: number): Promise<CsvPlanHeapReport[]> {
	const runs = await Promise.all(Array.from({ length: 4 }, () => heapChild(rows)));
	return runs.sort((a, b) => a.peakGrowth - b.peakGrowth);
}

describe('RCY-018: the CSV import plan is held one chunk at a time', () => {
	test(
		'A the plan walks hold a bounded heap: 4× the rows add (almost) nothing to the peak',
		async () => {
			// BOTH points past the warm-up: in the CI image (Linux) the walk keeps a window
			// of ~4 chunks live before the peak flattens — measured 2026-12-14: 25k rows
			// 11.8 MB, 50k 14.08, 100k 14.09, 200k 14.10 (macOS flat from 25k). A pair
			// starting at 25k measured the warm-up (2.2 MB), not growth with the rows.
			const small = (await peaksOf(50_000)).at(-1) as CsvPlanHeapReport;
			const large = (await peaksOf(200_000))[0] as CsvPlanHeapReport;
			// the probe really sampled the walks (two passes, a sample every 2 000 row reads)
			expect(small.samples).toBeGreaterThanOrEqual(50);
			expect(large.samples).toBeGreaterThanOrEqual(200);
			expect([small.rowsTotal, large.rowsTotal]).toEqual([50_000, 200_000]);
			// A whole-file plan grows by ~450 B × 150 000 more cells (~34 MB per 75 000);
			// an uncapped report by ~150 000 more lines (~6 MB per 75 000). Chunked: noise.
			const extraMb = (large.peakGrowth - small.peakGrowth) / 1024 / 1024;
			expect(extraMb).toBeLessThan(2);
			// the chunk itself is bounded too (CSV_PLAN_CHUNK_CELLS × ~450 B + the warm graph)
			expect(large.peakGrowth / 1024 / 1024).toBeLessThan(24);
		},
		SLOW,
	);

	test('B the event loop turns between plan chunks, in both walks', async () => {
		const chunks = 5;
		const rows = keylessRows(csvPlanChunkRows(1) * chunks);
		const plan = csvPlanSource(rows, PLAN_COLUMNS, SECTION);

		// the VALIDATION walk is pure CPU over input_text cells: every turn is the planner's
		const validationTurns = await turnsDuring(() => csvPlanFrameTipos(plan));
		expect(validationTurns).toBeGreaterThanOrEqual(chunks - 1);

		// the WRITE walk: every row keyless → skipped, no I/O per row
		let report: ImportFileReport | null = null;
		const writeTurns = await turnsDuring(async () => {
			report = await executeCsvImport({
				plan,
				sectionTipo: SECTION,
				principal: root,
				bulkProcessId: 0, // no row reaches a write
				errors: [],
				notices: [],
				progress: {
					file: 'b.csv',
					fileIndex: 1,
					filesTotal: 1,
					labels: new Map(),
					publish: () => {},
				},
			});
		});
		expect(writeTurns).toBeGreaterThanOrEqual(chunks - 1);
		expect((report as ImportFileReport | null)?.created).toEqual([]);
	});

	test(
		'C a foreign frame in the SECOND chunk refuses the file whole: no dd800, the first chunk unwritten',
		async () => {
			const record = await seededRecord();

			const envelope = JSON.stringify({
				dedalo_data: {
					data: [{ id: 1, value: 'framed' }],
					dataframe: [
						{
							section_tipo: SECTION,
							section_id: 1,
							id_key: 1,
							type: 'dd490',
							from_component_tipo: FOREIGN_SLOT,
							main_component_tipo: TEXT,
						},
					],
				},
			});
			// data row 1 changes the record; blank lines fill the first chunk; the
			// foreign frame is the first row of the second chunk.
			const firstChunk = csvPlanChunkRows(1);
			const csv =
				`section_id;${TEXT}\n${record};changed\n${'\n'.repeat(firstChunk - 1)}` +
				`${record};"${envelope.replace(/"/g, '""')}"\n`;
			const report = await importCsv(csv, [KEY_COLUMN, TEXT_COLUMN]);

			expect(report.ok).toBe(false);
			expect(report.bulk_process_id).toBeNull(); // refused BEFORE the dd800 mint
			expect(JSON.stringify(report.errors)).toContain(`A dataframe frame names '${FOREIGN_SLOT}'`);
			const stored = (await sql.unsafe(
				`SELECT string -> $3 AS text, relation ? $4 AS has_slot FROM ${TABLE}
				  WHERE section_tipo = $1 AND section_id = $2`,
				[SECTION, record, TEXT, FOREIGN_SLOT],
			)) as { text: { value: string }[]; has_slot: boolean }[];
			expect(stored[0]?.text?.[0]?.value).toBe('seeded');
			expect(stored[0]?.has_slot).toBe(false);

			// CONTROL: the same file with a plain value where the frame was imports —
			// the refusal is the frame's, not the file's length or its blank lines
			const control = await importCsv(
				`section_id;${TEXT}\n${record};changed\n${'\n'.repeat(firstChunk - 1)}${record};again\n`,
				[KEY_COLUMN, TEXT_COLUMN],
			);
			expect(control.ok).toBe(true);
			expect(control.bulk_process_id).not.toBeNull();
			expect(control.updated).toEqual([record, record]);
			expect(control.notices).toEqual([
				`${firstChunk - 1} blank rows (no cell holds a value) were skipped`,
			]);
		},
		SLOW,
	);

	test(
		'D the report is bounded: the first SKIPPED lines, one count line, blank rows as one notice',
		async () => {
			const keyless = CSV_REPORT_ROW_LINES_MAX + 51;
			const blanks = 7;
			// keyless rows, then blank lines (a blank line and a row of bare delimiters)
			const csv =
				`section_id;${TEXT}\n${';a value\n'.repeat(keyless)}` + `${'\n'.repeat(blanks - 1)};\n`;
			const report = await importCsv(csv, [KEY_COLUMN, TEXT_COLUMN]);

			expect(report.ok).toBe(true);
			expect(report.created).toEqual([]);
			expect(report.updated).toEqual([]);
			expect(report.rows_total).toBe(keyless + blanks);
			const skippedLines = report.errors.filter(
				(line) => typeof line === 'string' && /^Row \d+: SKIPPED/.test(line),
			);
			expect(skippedLines).toHaveLength(CSV_REPORT_ROW_LINES_MAX);
			// the FIRST rows are listed, in file order (row 2 is the first data row)
			expect(skippedLines[0]).toStartWith('Row 2: SKIPPED');
			expect(skippedLines.at(-1)).toStartWith(`Row ${CSV_REPORT_ROW_LINES_MAX + 1}: SKIPPED`);
			expect(report.errors).toHaveLength(CSV_REPORT_ROW_LINES_MAX + 1);
			expect(report.errors.at(-1)).toContain(`${keyless - CSV_REPORT_ROW_LINES_MAX} more rows`);
			// blank rows: never planned, never a SKIPPED line — one notice with the count
			expect(report.notices).toEqual([`${blanks} blank rows (no cell holds a value) were skipped`]);
		},
		SLOW,
	);

	test(
		'E a stop ends the import at the row being written; the rest is said, never written',
		async () => {
			const rows = [await seededRecord(), await seededRecord(), await seededRecord()];
			const job = new AbortController();
			const batch = await importCsvFiles(
				`section_id;${TEXT}\n${rows.map((id) => `${id};changed\n`).join('')}`,
				[KEY_COLUMN, TEXT_COLUMN],
				[FILE, `second_${FILE}`],
				{
					signal: job.signal,
					// the first `importing` frame is published while row 1 is being written
					publishProgress: (frame) => {
						if ((frame as { phase?: string }).phase === 'importing') job.abort();
					},
				},
			);
			const [first, second] = batch.files as [ImportFileReport, ImportFileReport];
			expect(first.updated).toEqual([rows[0] as number]);
			expect(first.rows_not_reached).toBe(2);
			expect(String(first.errors[0])).toContain('2 rows were not imported');
			expect(await changedOf(rows)).toEqual([true, false, false]);
			expect(second.ok).toBe(false);
			expect(second.bulk_process_id).toBeNull();
			expect(batch.stopped).toBe(true);
			expect(batch.summary).toStartWith('Import stopped');
		},
		SLOW,
	);

	test(
		'F a stop during the checking pass ends it: nothing written, no run record filed (RDA-760)',
		async () => {
			const record = await seededRecord();
			const job = new AbortController();
			let asked = 0;
			// The parse asks a few times; a 400-row walk asks once per row.
			Object.defineProperty(job.signal, 'aborted', { get: () => asked++ > 50 });
			const batch = await importCsvFiles(
				`section_id;${TEXT}\n${`${record};changed\n`.repeat(400)}`,
				[KEY_COLUMN, TEXT_COLUMN],
				[FILE],
				{ signal: job.signal },
			);
			expect(asked).toBeLessThan(100);
			expect(batch.files[0]).toMatchObject({ ok: false, bulk_process_id: null, updated: [] });
			expect(batch.stopped).toBe(true);
			expect(await changedOf([record])).toEqual([false]);
		},
		SLOW,
	);
});
