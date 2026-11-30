/**
 * GATE — A RECORD'S TM HISTORY IS ORDERED BY INSERTION, NEVER BY THE WALL CLOCK
 * (RCX-195; db/time_machine.ts readTimeMachineHistory).
 *
 * The TM `timestamp` is a second-truncated DEDALO_TIMEZONE wall-clock stamp
 * (record_generation.ts): a DST fold or a clock step makes a LATER write carry
 * an EARLIER stamp. Ordered `timestamp DESC, id DESC`, the history put that
 * write behind its predecessor, and wiped_filter_reconcile's preWipeFilter —
 * which walks it newest-first to find the image before the legacy wipe — could
 * restore the wrong pre-wipe project (a record moved into the wrong ACL scope).
 *
 *   A. two visible rows, the LATER insert stamped an hour EARLIER (the fold):
 *      newest first is the later insert.
 *   B. CONTROL: stamps in insertion order read the same way.
 *
 * Situation: a test3 record minted at runtime, raw history rows (a fold no door
 * can produce on demand); record + rows swept after.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { deleteMatrixRecord } from '../../src/core/db/matrix_write.ts';
import { sql } from '../../src/core/db/postgres.ts';
import { readTimeMachineHistory } from '../../src/core/db/time_machine.ts';
import { getMatrixTableFromTipo } from '../../src/core/ontology/resolver.ts';
import { createSectionRecord } from '../../src/core/section/record/create_record.ts';
import { assertTestDatabase } from '../../src/core/test_data/test_database_marker.ts';
import { countRecordActivityRows, sweepRecordActivityRows } from '../helpers/activity_rows.ts';

const SECTION = 'test3';
const TIPO = 'test52';
const minted: number[] = [];

async function historyRow(id: number, stamp: string, value: string): Promise<number> {
	const rows = (await sql.unsafe(
		`INSERT INTO matrix_time_machine (section_id, section_tipo, tipo, lang, timestamp, user_id, data)
		 VALUES ($1, $2, $3, 'lg-eng', $4::timestamp, -1, $5::text::jsonb) RETURNING id`,
		[id, SECTION, TIPO, stamp, JSON.stringify([{ id: 1, lang: 'lg-eng', value }])],
	)) as { id: number }[];
	return Number(rows[0]?.id);
}

beforeAll(async () => {
	await assertTestDatabase('tm_history_insertion_order_native');
});

afterAll(async () => {
	const table = (await getMatrixTableFromTipo(SECTION)) as string;
	for (const id of minted) {
		await deleteMatrixRecord(table, SECTION, id);
		await sql`DELETE FROM matrix_time_machine WHERE section_tipo = ${SECTION} AND section_id = ${id}`;
	}
	// the create logged a NEW activity row per record: none may outlive the gate
	await sweepRecordActivityRows(SECTION, minted);
	expect(await countRecordActivityRows(SECTION, minted)).toBe(0);
});

describe('TM history is insertion-ordered (RCX-195)', () => {
	test('A. a later write stamped earlier (a DST fold) is still the newest', async () => {
		const id = await createSectionRecord(SECTION, -1);
		minted.push(id);
		const first = await historyRow(id, '2026-10-25 02:30:00', 'first');
		const second = await historyRow(id, '2026-10-25 02:10:00', 'second');
		expect(second).toBeGreaterThan(first);
		const history = await readTimeMachineHistory(SECTION, id, TIPO);
		expect(history.map((row) => row.id)).toEqual([second, first]);
	});

	test('B. CONTROL: stamps in insertion order read the same way', async () => {
		const id = await createSectionRecord(SECTION, -1);
		minted.push(id);
		const first = await historyRow(id, '2026-10-25 01:00:00', 'first');
		const second = await historyRow(id, '2026-10-25 01:05:00', 'second');
		const history = await readTimeMachineHistory(SECTION, id, TIPO);
		expect(history.map((row) => row.id)).toEqual([second, first]);
	});
});
