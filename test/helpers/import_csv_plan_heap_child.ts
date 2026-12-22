/**
 * THE MEASURED PROCESS of import_csv_chunked_plan_native leg A (RCY-018: the CSV
 * import door holds O(chunk) of plan, not O(file)).
 *
 * A live-heap peak can only be read honestly in a process that does ONE thing
 * (the export_writer_heap_child precedent): the gate spawns this file once per
 * row count and reads the JSON it prints as the last stdout line.
 *
 * WHAT IS MEASURED: the door's two plan walks over a parsed CSV — the
 * VALIDATION pass (csvPlanFrameTipos) and the WRITE pass (executeCsvImport) —
 * exactly as tool_import_dedalo_csv importFiles runs them after its read. The
 * parsed rows are built BEFORE the baseline (the parse is the import ceiling's
 * business, import_ceiling.ts, not the plan's), so the growth is the plan's
 * and the report's alone.
 *
 * WHAT IS SAMPLED. The rows are read through a Proxy: every `sampleEvery` row
 * reads, a full GC runs and the LIVE heap (`heapUsed`) above the post-GC
 * baseline is sampled. The probe sits on the INPUT side, so it sees whatever the
 * planner and the executor retain while they walk the file — a whole-file plan,
 * an unbounded report — whether or not the code under test ever yields.
 *
 * The rows carry a value but NO section_id: every row is planned and conformed,
 * then SKIPPED by the executor — the plan's full cost with NO WRITE (the dd800 id
 * is a placeholder no row reaches). Reads only: the ontology and the principal.
 *
 *   bun run import_csv_plan_heap_child.ts <rows> <sampleEvery>
 */

import { type Principal, resolvePrincipal } from '../../src/core/security/permissions.ts';
import { assertTestDatabase } from '../../src/core/test_data/test_database_marker.ts';
import {
	type CsvColumn,
	type CsvPlanSource,
	csvPlanSource,
} from '../../src/core/tools/import_csv.ts';
import { csvPlanFrameTipos, executeCsvImport } from '../../src/core/tools/import_csv_execute.ts';

/** What the parent parses (the last stdout line). */
export interface CsvPlanHeapReport {
	rows: number;
	samples: number;
	/** Largest live-heap growth (bytes) over the post-GC baseline at any sample. */
	peakGrowth: number;
	/** The report's `errors` lines (the SKIPPED lines + their overflow line). */
	errorLines: number;
	rowsTotal: number;
}

const [rowsArg = '', sampleArg = ''] = process.argv.slice(2);
const rowCount = Number(rowsArg);
const sampleEvery = Number(sampleArg);
if (!(rowCount > 0) || !(sampleEvery > 0)) {
	console.error(
		`import_csv_plan_heap_child: bad arguments ${JSON.stringify(process.argv.slice(2))}`,
	);
	process.exit(2);
}

const SECTION = 'test3';
const columns: CsvColumn[] = [
	{ tipo: 'section_id', model: 'component_section_id', columnName: 'section_id', lang: 'lg-nolan' },
	{ tipo: 'test52', model: 'component_input_text', columnName: 'test52', lang: 'lg-nolan' },
];

// The parse, built before the baseline: the header, then keyless rows with a value.
const parsed: string[][] = [['section_id', 'test52']];
for (let index = 0; index < rowCount; index++) parsed.push(['', 'a value']);

let baseline = 0;
let peakGrowth = 0;
let samples = 0;
function sample(): void {
	Bun.gc(true);
	peakGrowth = Math.max(peakGrowth, process.memoryUsage().heapUsed - baseline);
	samples++;
}

let reads = 0;
const probed = new Proxy(parsed, {
	get(target, key, receiver) {
		if (typeof key === 'string' && /^[0-9]+$/.test(key) && ++reads % sampleEvery === 0) sample();
		return Reflect.get(target, key, receiver);
	},
});

/** One walk of the door: the validation pass, then the write pass (every row skipped). */
async function walkDoor(
	plan: CsvPlanSource,
	principal: Principal,
): Promise<{ errors: unknown[]; rows_total: number }> {
	await csvPlanFrameTipos(plan);
	return executeCsvImport({
		plan,
		sectionTipo: SECTION,
		principal,
		bulkProcessId: 0, // a placeholder no row reaches: every row is keyless
		errors: [],
		notices: [],
		progress: {
			file: 'heap.csv',
			fileIndex: 1,
			filesTotal: 1,
			labels: new Map(),
			publish: () => {},
		},
	});
}

/**
 * The measurement. It asks the suite marker first: executeCsvImport is a write
 * door, and although no row of this file reaches a write, a child aimed at an
 * unmarked database must refuse before it starts.
 */
async function measureCsvPlanHeap(): Promise<CsvPlanHeapReport> {
	await assertTestDatabase('import_csv_plan_heap_child');
	const principal = await resolvePrincipal(-1);
	// Warm the module graph and the ontology caches on a tiny file first, so the
	// baseline holds them and the measured walk grows only by what it retains.
	await walkDoor(csvPlanSource(parsed.slice(0, 3), columns, SECTION), principal);
	Bun.gc(true);
	baseline = process.memoryUsage().heapUsed;
	const report = await walkDoor(csvPlanSource(probed, columns, SECTION), principal);
	sample();
	return {
		rows: rowCount,
		samples,
		peakGrowth,
		errorLines: report.errors.length,
		rowsTotal: report.rows_total,
	};
}

console.log(JSON.stringify(await measureCsvPlanHeap()));
process.exit(0);
