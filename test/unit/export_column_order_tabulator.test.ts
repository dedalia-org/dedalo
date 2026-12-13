/**
 * RCD-51 wiring gate — the column-registration cost measured THROUGH the
 * tabulator (grid.ts createTabulator → registerColumn), not through
 * column_order.ts alone. export_column_order.test.ts bounds the list in
 * isolation and export_column_order_grid_native pins a 5-column order the old
 * linear scan also produced: a registerColumn that went back to the scan +
 * splice kept both green. Here one record mints COLUMNS columns in ascending
 * display order — the old scan's worst case (every new column walks the whole
 * order: COLUMNS²/2 ≈ 3.2e9 comparator calls; 50k measured 6.3 s) — and the
 * whole record must tabulate inside BUDGET_MS, with the protocol unchanged:
 * every `after` is the previous ordinal and 'end' lists them in order.
 *
 * Pure: dedalo_raw labels are raw tipos (no ontology read), no DB, no ALS.
 */

import { describe, expect, test } from 'bun:test';
import { createTabulator, type RecordEntry } from '../../src/diffusion/export/grid.ts';

const COLUMNS = 80_000;
/** New path: well under 1 s; the linear scan: ~16 s (50k measured 6.3 s). */
const BUDGET_MS = 3_000;

function rawEntries(count: number): RecordEntry[] {
	const entries: RecordEntry[] = [];
	for (let index = 0; index < count; index++) {
		entries.push({
			kind: 'raw',
			ddoIndex: index,
			topKey: `zzcolord1_${index}`,
			ownSegment: {
				section_tipo: 'zzcolord1',
				component_tipo: `zzcolord1${index}`,
				model: 'component_input_text',
				item_index: null,
				section_id: null,
			},
			raw: index,
			cellType: 'number',
			topModel: 'component_input_text',
		});
	}
	return entries;
}

describe('RCD-51: createTabulator registers columns in O(n log n)', () => {
	test(`${COLUMNS} ascending columns in one record < ${BUDGET_MS}ms; after + end unchanged`, async () => {
		const tabulator = createTabulator({
			dataFormat: 'dedalo_raw',
			breakdown: 'default',
			fillTheGaps: false,
			lang: 'lg-eng',
			// this gate measures the ORDERING algorithm at a size far past any real
			// export; the run's column ceiling (RCY-048, its own gate) is lifted here
			maxColumns: COLUMNS,
		});
		const entries = rawEntries(COLUMNS);
		const started = performance.now();
		const lines = await tabulator.recordLines(entries, '1');
		const elapsed = performance.now() - started;

		const colLines = lines.filter((line) => line.t === 'col');
		expect(colLines.length).toBe(COLUMNS);
		let afterMismatch = 0;
		for (let index = 0; index < COLUMNS; index++) {
			const line = colLines[index] as Record<string, unknown>;
			if (line.i !== index || line.after !== (index === 0 ? null : index - 1)) afterMismatch++;
		}
		expect(afterMismatch).toBe(0);
		const end = tabulator.endLine();
		expect((end.columns as number[]).length).toBe(COLUMNS);
		expect((end.columns as number[]).every((ordinal, index) => ordinal === index)).toBe(true);
		// anti-vacuity: the record's one row carries every column's raw cell
		const row = lines.find((line) => line.t === 'row') as Record<string, unknown>;
		expect(Object.keys(row.c as object).length).toBe(COLUMNS);
		expect(elapsed).toBeLessThan(BUDGET_MS);
	}, 120_000);
});
