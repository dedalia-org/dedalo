/**
 * THE ORPHAN LAW at the dataframe integrity fix (RC deep audit RCX-276,
 * WC-2026-12-06-dataframe-orphan-fix-law).
 *
 * The dataframe_control scan flagged any frame whose main item was missing and
 * the fix stripped it with a raw per-key write: no Time Machine row, no
 * chokepoint obligations, and no re-check of the MAIN under its lock. So a
 * frame whose item was restored since the scan was removed anyway, and a
 * frame saved BEFORE its item (frame-first — legitimate, the TM restores it)
 * was removed as an orphan.
 *
 * Pinned here, on the seed-shipped portal + dataframe pair (test6813 /
 * test6836 portal / test6896 slot):
 *   - ONE definition (relations/dataframe.ts isOrphanFrame = the TM's
 *     isStaleItemFrame): an orphan's key names an item the main's HISTORY
 *     knew and the live main no longer holds; a never-known key is
 *     frame-first, reported apart and kept;
 *   - the fix RE-JUDGES every scanned orphan under the row lock against the
 *     LIVE main (an item restored since the scan keeps its frame);
 *   - every removal is authored: the main's lg-nolan frame-lane TM row names
 *     the actor, and the record's modified stamp moves (the chokepoint);
 *   - (review fold) the lock is RACED: a writer holding the row restores the
 *     item before COMMIT, and the waiting fix keeps the frame;
 *   - (review fold) run_fix end to end: principal → actor → scan → fix, the
 *     report's counts and message. The scan walks a PRIVATE allowlisted clone
 *     of matrix_test holding a copy of the twin (a fix scan over matrix_test
 *     itself would strip every other gate's fixtures), the history is the
 *     twin's own.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import {
	dataframeControlRunFix,
	dataframeControlScan,
} from '../../src/core/area_maintenance/widgets/dataframe_control.ts';
import { MATRIX_TABLE_ALLOWLIST, readMatrixRecord } from '../../src/core/db/matrix.ts';
import { sql, withTransaction } from '../../src/core/db/postgres.ts';
import { getMatrixTableFromTipo } from '../../src/core/ontology/resolver.ts';
import { fixDataframeOrphanEntries } from '../../src/core/relations/dataframe.ts';
import { createSectionRecord } from '../../src/core/section/record/create_record.ts';
import { assertTestDatabase } from '../../src/core/test_data/test_database_marker.ts';
import { DB_READY } from '../helpers/db_ready.ts';

const SECTION = 'test6813';
const MAIN = 'test6836'; // component_portal 'Informants'
const SLOT = 'test6896'; // its component_dataframe 'Role'
const ACTOR = -1;

const item = (id: number) => ({
	id,
	type: 'dd151',
	section_id: 500 + id,
	section_tipo: 'test3',
	from_component_tipo: MAIN,
});
const frame = (idKey: number) => ({
	id: idKey,
	type: 'dd490',
	id_key: idKey,
	section_id: 70 + idKey,
	section_tipo: 'test2819',
	from_component_tipo: SLOT,
	main_component_tipo: MAIN,
});

/** Item 2 existed (the history knew it) and is gone; item 7 never existed. */
const HISTORY_ITEMS = [item(1), item(2), item(3)];
const LIVE_ITEMS = [item(1), item(3)];
const LIVE_FRAMES = [frame(1), frame(2), frame(3), frame(7)];

let TABLE = '';
const twins: number[] = [];

/** A host twin: the main's history row (items 1-3), then today's main (1, 3) + frames (default 1, 2, 3, 7). */
async function makeTwin(frames: readonly Record<string, unknown>[] = LIVE_FRAMES): Promise<number> {
	await assertTestDatabase('dataframe_orphan_fix_native twin');
	const recordId = await createSectionRecord(SECTION, ACTOR);
	twins.push(recordId);
	await sql.unsafe(
		`INSERT INTO matrix_time_machine (section_id, section_tipo, tipo, lang, timestamp, user_id, data)
		 VALUES ($1, $2, $3, 'lg-nolan', '2026-07-01 10:00:00', $4, $5::text::jsonb)`,
		[recordId, SECTION, MAIN, ACTOR, JSON.stringify(HISTORY_ITEMS)],
	);
	await sql.unsafe(
		`UPDATE "${TABLE}"
		 SET relation = COALESCE(relation, '{}'::jsonb) || $3::text::jsonb
		 WHERE section_tipo = $1 AND section_id = $2`,
		[SECTION, recordId, JSON.stringify({ [MAIN]: LIVE_ITEMS, [SLOT]: frames })],
	);
	return recordId;
}

async function storedFrameKeys(recordId: number): Promise<number[]> {
	const record = await readMatrixRecord(TABLE, SECTION, recordId);
	const relation = (record?.columns.relation ?? {}) as Record<string, { id_key: number }[]>;
	return (relation[SLOT] ?? []).map((entry) => entry.id_key).sort((a, b) => a - b);
}

/** The frames as the scan hands them over: read back (jsonb-canonical key order). */
async function scannedFrames(recordId: number, keys: number[]): Promise<Record<string, unknown>[]> {
	const record = await readMatrixRecord(TABLE, SECTION, recordId);
	const relation = (record?.columns.relation ?? {}) as Record<string, Record<string, unknown>[]>;
	return (relation[SLOT] ?? []).filter((entry) => keys.includes(Number(entry.id_key)));
}

async function mainTmRows(recordId: number) {
	return (await sql.unsafe(
		`SELECT lang, user_id, data FROM matrix_time_machine
		 WHERE section_tipo = $1 AND section_id = $2 AND tipo = $3 ORDER BY id`,
		[SECTION, recordId, MAIN],
	)) as { lang: string; user_id: number; data: unknown }[];
}

const CLONE = 'matrix_ts_test_dforph';

/**
 * Run `body` against a PRIVATE allowlisted clone of matrix_test holding copies
 * of `recordIds` (a fix scan over matrix_test itself would strip every other
 * gate's fixtures). Dropped and de-allowlisted whatever happens.
 */
async function withClone(recordIds: number[], body: () => Promise<void>): Promise<void> {
	await assertTestDatabase('dataframe_orphan_fix_native clone');
	await sql.unsafe(`DROP TABLE IF EXISTS "${CLONE}"`, []);
	await sql.unsafe(`CREATE TABLE "${CLONE}" (LIKE matrix_test INCLUDING ALL)`, []);
	await sql.unsafe(
		`INSERT INTO "${CLONE}" SELECT * FROM "${TABLE}" WHERE section_tipo = $1 AND section_id = ANY($2::int[])`,
		[SECTION, recordIds],
	);
	const allowlist = MATRIX_TABLE_ALLOWLIST as string[];
	allowlist.push(CLONE);
	try {
		await body();
	} finally {
		allowlist.splice(allowlist.indexOf(CLONE), 1);
		await sql.unsafe(`DROP TABLE IF EXISTS "${CLONE}"`, []);
	}
}

/** The clone's frame keys of one record. */
async function cloneFrameKeys(recordId: number): Promise<number[]> {
	const rows = (await sql.unsafe(
		`SELECT relation FROM "${CLONE}" WHERE section_tipo = $1 AND section_id = $2`,
		[SECTION, recordId],
	)) as { relation: Record<string, { id_key: number }[]> }[];
	return (rows[0]?.relation[SLOT] ?? []).map((entry) => entry.id_key).sort((x, y) => x - y);
}

describe.if(DB_READY)(
	'dataframe orphan fix — one orphan law, authored, judged under the lock (RCX-276)',
	() => {
		beforeAll(async () => {
			const resolved = await getMatrixTableFromTipo(SECTION);
			expect(resolved).toBe('matrix_test');
			TABLE = resolved as string;
		});

		afterAll(async () => {
			await assertTestDatabase('dataframe_orphan_fix_native sweep');
			for (const recordId of twins) {
				await sql.unsafe(`DELETE FROM "${TABLE}" WHERE section_tipo = $1 AND section_id = $2`, [
					SECTION,
					recordId,
				]);
				await sql`DELETE FROM matrix_time_machine WHERE section_tipo = ${SECTION} AND section_id = ${recordId}`;
				await sql.unsafe(
					`DELETE FROM matrix_activity WHERE data->>'section_tipo' = $1 AND data->>'section_id' = $2`,
					[SECTION, String(recordId)],
				);
			}
		});

		test('the scan: a deleted item’s frame is an orphan, a never-known key is frame-first', async () => {
			const recordId = await makeTwin();
			const report = (await dataframeControlScan(false, [TABLE])).data as {
				orphan_items: string[];
				frame_first: number;
			};
			const ours = report.orphan_items.filter((line) => line.includes(`${SECTION}_${recordId} `));
			expect(ours).toHaveLength(1);
			expect(ours[0]).toContain('has no item id 2 ');
			expect(report.frame_first).toBeGreaterThanOrEqual(1);
			expect(await storedFrameKeys(recordId)).toEqual([1, 2, 3, 7]); // a check writes nothing
		});

		test('the fix re-judges under the lock: a restored item and a frame-first frame are kept', async () => {
			const recordId = await makeTwin();
			// The scan snapshot named 2, 3 and 7; since then item 3 is (still/again)
			// live and 7 was never an item — only 2 is an orphan under the lock.
			const removed = await fixDataframeOrphanEntries(
				TABLE,
				SECTION,
				recordId,
				await scannedFrames(recordId, [2, 3, 7]),
				ACTOR,
			);
			expect(removed).toBe(1);
			expect(await storedFrameKeys(recordId)).toEqual([1, 3, 7]);
		});

		test('every removal is authored: the main’s lg-nolan frame-lane row, the modified stamp', async () => {
			const recordId = await makeTwin();
			const modifiedBy = async () =>
				(
					(await readMatrixRecord(TABLE, SECTION, recordId))?.columns.relation as Record<
						string,
						unknown
					> | null
				)?.dd197;
			expect(await modifiedBy()).toBeUndefined(); // a raw-born twin: nobody modified it yet
			const before = await mainTmRows(recordId);
			await fixDataframeOrphanEntries(
				TABLE,
				SECTION,
				recordId,
				await scannedFrames(recordId, [2]),
				ACTOR,
			);
			const after = await mainTmRows(recordId);
			const added = after.slice(before.length);
			expect(added.some((row) => row.lang === 'lg-nolan' && Number(row.user_id) === ACTOR)).toBe(
				true,
			);
			const latest = JSON.stringify(added.at(-1)?.data);
			expect(latest).toContain(`"id_key":1`);
			expect(latest).not.toContain(`"id_key":2,`);
			// The chokepoint's modified stamp names the author (dd197 → dd128/<actor>).
			expect(JSON.stringify(await modifiedBy())).toContain(`"section_id":${ACTOR}`);
		});

		test('a slot the fix empties is REMOVED (never left as []); a second pass finds nothing', async () => {
			const recordId = await makeTwin([frame(2)]);
			const removed = await fixDataframeOrphanEntries(
				TABLE,
				SECTION,
				recordId,
				await scannedFrames(recordId, [2]),
				ACTOR,
			);
			expect(removed).toBe(1);
			const record = await readMatrixRecord(TABLE, SECTION, recordId);
			const relation = (record?.columns.relation ?? {}) as Record<string, unknown>;
			expect(SLOT in relation).toBe(false);
			expect(relation[MAIN]).toEqual(LIVE_ITEMS); // the main is never touched
			expect(await fixDataframeOrphanEntries(TABLE, SECTION, recordId, [frame(2)], ACTOR)).toBe(0);
		});

		test('RACED under the lock: a writer restoring the item before COMMIT keeps the frame', async () => {
			const recordId = await makeTwin();
			let release: () => void = () => undefined;
			const held = new Promise<void>((resolve) => {
				release = resolve;
			});
			let locked: () => void = () => undefined;
			const lockTaken = new Promise<void>((resolve) => {
				locked = resolve;
			});
			// the writer holds the row and restores item 2 into the main before COMMIT
			const writer = withTransaction(async () => {
				await sql.unsafe(
					`SELECT 1 FROM "${TABLE}" WHERE section_tipo = $1 AND section_id = $2 FOR NO KEY UPDATE`,
					[SECTION, recordId],
				);
				locked();
				await held;
				await sql.unsafe(
					`UPDATE "${TABLE}" SET relation = relation || $3::text::jsonb
					 WHERE section_tipo = $1 AND section_id = $2`,
					[SECTION, recordId, JSON.stringify({ [MAIN]: HISTORY_ITEMS })],
				);
			});
			await lockTaken;
			const scanned = await scannedFrames(recordId, [2]); // the scan's snapshot: 2 is an orphan
			let settled = false;
			const fix = fixDataframeOrphanEntries(TABLE, SECTION, recordId, scanned, ACTOR).then((n) => {
				settled = true;
				return n;
			});
			let settledWhileHeld = true;
			try {
				await Bun.sleep(300);
				settledWhileHeld = settled;
			} finally {
				release();
				await writer;
			}
			expect(settledWhileHeld).toBe(false); // the fix waited on the writer's row lock
			expect(await fix).toBe(0); // re-judged on the row it locked: item 2 is live again
			expect(await storedFrameKeys(recordId)).toEqual([1, 2, 3, 7]);
		});

		test('run_fix end to end: the principal authors, the report counts, a second scan finds nothing', async () => {
			const recordId = await makeTwin();
			const OPERATOR = 1; // not root: a constant actor would be caught
			await withClone([recordId], async () => {
				const narrowed = (
					fix: boolean,
					_tables: string[] | null,
					budgets?: Parameters<typeof dataframeControlScan>[2],
					actor?: number | null,
				) => dataframeControlScan(fix, [CLONE], budgets, actor);
				const response = await dataframeControlRunFix(
					undefined,
					{ userId: OPERATOR, isGlobalAdmin: true, isDeveloper: false },
					narrowed,
				);
				const report = response.data as { orphans_fixed: number; frame_first: number };
				expect({ fixed: report.orphans_fixed, frameFirst: report.frame_first }).toEqual({
					fixed: 1,
					frameFirst: 1,
				});
				expect(String(response.msg)).toContain('Orphans removed: 1');
				expect(await cloneFrameKeys(recordId)).toEqual([1, 3, 7]);
				const latest = (await mainTmRows(recordId)).at(-1);
				expect(Number(latest?.user_id)).toBe(OPERATOR);
				const second = (await dataframeControlScan(false, [CLONE])).data as { orphans: number };
				expect(second.orphans).toBe(0);
			});
		});

		test('the budget bounds a batch ROW BY ROW: a fix outlasting it stops the walk before the next row', async () => {
			const ids = [await makeTwin(), await makeTwin(), await makeTwin()];
			await withClone(ids, async () => {
				let release: () => void = () => undefined;
				const held = new Promise<void>((resolve) => {
					release = resolve;
				});
				let locked: () => void = () => undefined;
				const lockTaken = new Promise<void>((resolve) => {
					locked = resolve;
				});
				// a writer holds the FIRST row for longer than the whole table budget
				const writer = withTransaction(async () => {
					await sql.unsafe(
						`SELECT 1 FROM "${CLONE}" WHERE section_tipo = $1 AND section_id = $2 FOR NO KEY UPDATE`,
						[SECTION, ids[0]],
					);
					locked();
					await held;
				});
				await lockTaken;
				const scan = dataframeControlScan(true, [CLONE], { tableMs: 400, totalMs: 60_000 }, ACTOR);
				try {
					await Bun.sleep(900);
				} finally {
					release();
					await writer;
				}
				const response = await scan;
				const report = response.data as {
					coverage: { status: string; rows_scanned: number; last_id: number }[];
					orphans_fixed: number;
				};
				const firstRowId = (
					(await sql.unsafe(
						`SELECT id FROM "${CLONE}" WHERE section_tipo = $1 AND section_id = $2`,
						[SECTION, ids[0]],
					)) as { id: number }[]
				)[0]?.id;
				expect(report.coverage[0]?.status).toBe('budget_exhausted');
				expect(report.coverage[0]?.rows_scanned).toBe(1); // cut INSIDE the batch
				expect(Number(report.coverage[0]?.last_id)).toBe(Number(firstRowId));
				expect(report.orphans_fixed).toBe(1);
				expect(await cloneFrameKeys(ids[1] as number)).toEqual([1, 2, 3, 7]); // never reached
				expect(await cloneFrameKeys(ids[2] as number)).toEqual([1, 2, 3, 7]);
			});
		}, 30_000);

		test('a FIX scan needs its author: no actor → refused before any table is read', async () => {
			const refused = await dataframeControlScan(true, ['matrix_ts_no_such_table']).catch(
				(error: { code?: string }) => error.code,
			);
			expect(refused).toBe('internal.invariant');
		});

		test('run_fix needs its author: no principal → refused, nothing scanned', async () => {
			let scanned = false;
			const refused = await dataframeControlRunFix(undefined, undefined, async () => {
				scanned = true;
				return { data: null, msg: '' } as never;
			}).catch((error: { code?: string }) => error.code);
			expect(refused).toBe('internal.invariant');
			expect(scanned).toBe(false);
		});
	},
);
