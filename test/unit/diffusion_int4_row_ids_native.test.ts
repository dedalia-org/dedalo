/**
 * THE INT4 ROW-ID LAW at diffusion's `= ANY(…::int[])` bind sites (Z6, the sweep after RCZ-076 /
 * RCZ-011 — those closed core's; these three were outside it).
 *
 * A record address past the int4 `section_id` column is a SAFE integer, so the address checks
 * (isSectionId) let it through, and bound raw into `section_id = ANY($n::int[])` it aborted the
 * whole statement (22003 integer out of range): one such id in a publication batch, a DIFF-2
 * revalidation or a bridge verdict read failed every record beside it. Each site now binds
 * concepts/section_id.ts int4RowIds — the id names no row: absent.
 *
 * Legs: readMatrixRecords (the batch read), archivedSectionIds (DIFF-2 revalidation under the
 * fence), recordPublicationVerdicts (the bridge's verdict read: 'absent', it owes its unpublish).
 * Each drives a past-int4 id beside a real record, and alone.
 *
 * Mutants (each red, then reverted): int4RowIds removed at a site → that leg red (22003).
 */

import { beforeAll, expect, test } from 'bun:test';
import { sql } from '../../src/core/db/postgres.ts';
import { recordPublicationVerdicts } from '../../src/core/diffusion_bridge/record_verdict.ts';
import { archivedSectionIds, readMatrixRecords } from '../../src/diffusion/resolve/selection.ts';

const SECTION = 'test3';
const TABLE = 'matrix_test';
const PAST_INT4 = 3_000_000_000;
let realId = 0;

beforeAll(async () => {
	// a record the suite DB holds (read, never written): the lowest test3 row
	const rows = (await sql.unsafe(
		`SELECT section_id FROM "${TABLE}" WHERE section_tipo = $1 ORDER BY section_id LIMIT 1`,
		[SECTION],
	)) as { section_id: number }[];
	realId = Number(rows[0]?.section_id ?? 0);
	expect(realId).toBeGreaterThan(0); // floor: the leg needs a real row beside the past-int4 id
});

test('readMatrixRecords answers for a batch holding a past-int4 id', async () => {
	const records = await readMatrixRecords(TABLE, SECTION, [realId, PAST_INT4]);
	expect(records.map((record) => Number(record.section_id))).toEqual([realId]);
	expect(await readMatrixRecords(TABLE, SECTION, [PAST_INT4])).toHaveLength(0);
	// the address law still holds: a non-address is a caller bug, loud
	await expect(readMatrixRecords(TABLE, SECTION, ['010'])).rejects.toThrow(
		'is not a record address',
	);
});

test('archivedSectionIds: a past-int4 id is never existing, the real one is', async () => {
	expect([...(await archivedSectionIds(SECTION, [realId, PAST_INT4, String(PAST_INT4)]))]).toEqual([
		String(realId),
	]);
	expect((await archivedSectionIds(SECTION, [PAST_INT4])).size).toBe(0);
});

test('SEC7-062: a section that names no table holds no record (never "all present")', async () => {
	expect((await archivedSectionIds('zznotbl1', [realId])).size).toBe(0);
});

test("recordPublicationVerdicts: a past-int4 id is 'absent', the real one is judged", async () => {
	const verdicts = await recordPublicationVerdicts(SECTION, [realId, PAST_INT4], true);
	expect(verdicts.get(PAST_INT4)).toBe('absent');
	expect(verdicts.get(realId)).toBe('publishable'); // override true: an existing record
	const alone = await recordPublicationVerdicts(SECTION, [PAST_INT4]);
	expect([...alone.entries()]).toEqual([[PAST_INT4, 'absent']]);
});
