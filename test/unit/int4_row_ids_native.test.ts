/**
 * THE INT4 ROW-ID LAW at its remaining `= ANY(…::int[])` bind sites (RC deep
 * audit, Z1 sweep after RCZ-076).
 *
 * A section id outside the int4 `section_id` column (or not an integer) names
 * no row. Bound raw into `section_id = ANY($n::int[])` it aborted the whole
 * statement (22003 out of range / 22P02 invalid text) as an untyped 500. The
 * law is ONE function, concepts/section_id.ts int4RowIds (db/matrix.ts's row
 * readers, closed in RCZ-076, now call it too); this gate drives the three
 * sites the sweep closed with a past-int4 id beside a real one.
 *
 * Legs:
 *  0. the law: integers in int4, de-duplicated, first-seen order; everything
 *     else (past int4, fractional, text, NaN) dropped.
 *  1. relations/children.ts readOrderRowsChunked — the sibling order read.
 *  2. get_coins_by_period loadCoinRows — the widget's portal coin read.
 *  3. dataframe_control's scan narrowed (test scope) to a past-int4 id —
 *     reports, never a failed batch.
 *  4. ts_object node_repository fetchNodeInfo + batchDescriptorFlags — a tree
 *     level whose children hold a past-int4 locator (Z8 sweep).
 *  5. pending_task_store loadPendingTasks — a replay page naming a past-int4 id.
 *  6. time_machine firstAddressWithTimeMachineHistory — a link list naming a past-int4 id.
 *
 * Mutants (each red, then reverted): int4RowIds removed at the site → 1 / 2 /
 * 3 red (22003); the law keeping past-int4 ids → 0 red.
 */

import { expect, test } from 'bun:test';
import { dataframeControlScan } from '../../src/core/area_maintenance/widgets/dataframe_control.ts';
import { runDataframeScanUnderTestScope } from '../../src/core/area_maintenance/widgets/dataframe_scan_test_scope.ts';
import { loadCoinRows } from '../../src/core/components/component_info/widgets/numisdata/get_coins_by_period.ts';
import { INT4_MAX, INT4_MIN, int4RowIds } from '../../src/core/concepts/section_id.ts';
import { sql } from '../../src/core/db/postgres.ts';
import { firstAddressWithTimeMachineHistory } from '../../src/core/db/time_machine.ts';
import { readOrderRowsChunked } from '../../src/core/relations/children.ts';
import { loadPendingTasks } from '../../src/core/section_record/pending_task_store.ts';
import { batchDescriptorFlags, fetchNodeInfo } from '../../src/core/ts_object/node_repository.ts';

const SECTION = 'test3';
const PAST_INT4 = 3_000_000_000;

test('0. the law: int4 integers, de-duplicated, in first-seen order', () => {
	expect(
		int4RowIds([
			7,
			1,
			7,
			PAST_INT4,
			-PAST_INT4,
			1.5,
			'3',
			Number.NaN,
			INT4_MAX,
			INT4_MIN,
			INT4_MAX + 1,
		]),
	).toEqual([7, 1, INT4_MAX, INT4_MIN]);
});

test('1. the sibling order read answers for a set holding a past-int4 id', async () => {
	const rows = await readOrderRowsChunked(SECTION, [1, PAST_INT4], 'test201');
	expect(rows.map((row) => Number(row.section_id))).toEqual([1]);
	// a set of ONLY unaddressable ids reads nothing
	expect(await readOrderRowsChunked(SECTION, [PAST_INT4], 'test201')).toHaveLength(0);
});

test('2. the coin read answers for a portal holding a past-int4 id', async () => {
	const rows = await loadCoinRows(SECTION, [{ section_id: 1 }, { section_id: PAST_INT4 }]);
	expect(rows.map((row) => Number(row.section_id))).toEqual([1]);
	expect(await loadCoinRows(SECTION, [{ section_id: PAST_INT4 }])).toHaveLength(0);
});

test('3. the dataframe scan narrowed to a past-int4 id reports, never a failed batch', async () => {
	const response = (await runDataframeScanUnderTestScope(
		{ rows: { sectionTipo: SECTION, sectionIds: [PAST_INT4] } },
		() => dataframeControlScan(false, ['matrix_test']),
	)) as { data: { coverage: { table: string; status: string; reason?: string }[] } };
	expect(response.data.coverage.map((table) => [table.table, table.status, table.reason])).toEqual([
		['matrix_test', 'complete', undefined],
	]);
});

test('4. the tree node reads answer for a level holding a past-int4 child locator', async () => {
	const locators = [
		{ section_tipo: SECTION, section_id: 1 },
		{ section_tipo: SECTION, section_id: PAST_INT4 },
	];
	// the batch answers (before the law: 22003 aborted the whole level's read)
	const info = await fetchNodeInfo(locators);
	expect(info.has(`${SECTION}_1`)).toBe(true);
	const flags = await batchDescriptorFlags(locators);
	// every asked locator is answered; the unaddressable one as "no flag"
	expect(flags.has(`${SECTION}_1`)).toBe(true);
	expect(flags.get(`${SECTION}_${PAST_INT4}`)).toBeNull();
});

test('5. a pending-task replay page naming a past-int4 id reads, never aborts', async () => {
	expect(await loadPendingTasks([PAST_INT4])).toHaveLength(0);
});

test('6. the history read answers for a list holding a past-int4 id, and names the right address', async () => {
	const at = (sectionId: number) => ({ sectionTipo: SECTION, sectionId });
	expect(await firstAddressWithTimeMachineHistory([at(PAST_INT4)])).toBeNull();
	const [row] = (await sql.unsafe(
		'SELECT section_tipo, section_id FROM matrix_time_machine WHERE section_id > 0 LIMIT 1',
	)) as { section_tipo: string; section_id: number }[];
	if (row === undefined) throw new Error('the suite database holds no Time Machine row');
	const lived = { sectionTipo: row.section_tipo, sectionId: Number(row.section_id) };
	// the unaddressable one ahead of it does not shift the answer
	expect(await firstAddressWithTimeMachineHistory([at(PAST_INT4), lived])).toEqual(lived);
});
