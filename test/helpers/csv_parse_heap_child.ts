/**
 * THE MEASURED PROCESS of import_csv_door_bounds_native leg P (RCY-018 follow-up:
 * the CSV parser costs a small multiple of the file's bytes, not ~34×).
 *
 * A peak can only be read honestly in a process that does ONE thing (the
 * diffusion_rss_child precedent): the RSS high-water mark is the whole
 * process's, so the gate spawns this file once per measurement and reads the
 * JSON it prints as the last stdout line. The BASELINE is the resident size
 * after the CSV text is built and flattened and a full GC ran; the growth is the
 * high-water mark above it — the parse's peak, whatever it frees afterwards.
 *
 * The file: a header, then `rows` rows of 10 cells of 120 characters — bare
 * (`plain`, each cell can be a slice of the text) or enclosed, ending in a doubled
 * quote (`quoted`, each cell is necessarily a copy). Long cells, so the cost per
 * BYTE shows, not the fixed cost of a string per cell. Pure: no database, no
 * file, nothing written.
 *
 *   bun run csv_parse_heap_child.ts <rows> <plain|quoted>
 */

import { openImportCeiling } from '../../src/core/tools/import_ceiling.ts';
import { parseCsvDetailed } from '../../src/core/tools/import_csv.ts';
import { baselineRssKiB, peakRssKiB } from './process_peak_rss.ts';

/** What the parent parses (the last stdout line). */
export interface CsvParseHeapReport {
	rows: number;
	/** Characters of the CSV text (ASCII: its bytes). */
	bytes: number;
	/** Peak resident growth during the parse, in bytes. */
	growth: number;
	parsedRows: number;
}

const [rowsArg = '', shape = ''] = process.argv.slice(2);
const rowCount = Number(rowsArg);
if (!(rowCount > 0) || (shape !== 'plain' && shape !== 'quoted')) {
	console.error(`csv_parse_heap_child: bad arguments ${JSON.stringify(process.argv.slice(2))}`);
	process.exit(2);
}

const CELL_CHARS = 120;
const cell = shape === 'quoted' ? `"${'a'.repeat(CELL_CHARS - 4)}"""` : 'b'.repeat(CELL_CHARS);
const line = `${Array(10).fill(cell).join(';')}\n`;
const text = `h0;h1;h2;h3;h4;h5;h6;h7;h8;h9\n${line.repeat(rowCount)}`;
text.charCodeAt(text.length - 1); // flatten the repeat before the baseline
// the PEAK is this process's own (Linux: VmHWM reset here — ru_maxrss would carry the
// spawning `bun test` parent's high-water mark through execve; process_peak_rss.ts)
const baselineKiB = baselineRssKiB();
// bounds far above the file: the parse's memory is measured, not the ceiling's refusal
const result = parseCsvDetailed(
	text,
	';',
	openImportCeiling({ maxRecords: 1e9, maxUnits: 1e12 }),
	'heap.csv',
);
const peakKiB = peakRssKiB();
const report: CsvParseHeapReport = {
	rows: rowCount,
	bytes: text.length,
	growth: (peakKiB - baselineKiB) * 1024,
	parsedRows: result.rows.length,
};
console.log(JSON.stringify(report));
process.exit(0);
