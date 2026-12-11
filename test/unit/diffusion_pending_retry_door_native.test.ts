/**
 * THE EXPLICIT PENDING-UNPUBLISH DRAIN DOORS (RCX-204) — the `retry_pending_deletions`
 * action and the diffusion_server_control widget's retry run inside the SAME
 * single-flight as the automatic drains (jobs/pending_retry.ts), and the
 * caller's `limit` is clamped at the door to an integer in [1, 1000].
 *
 *   L  the limit reaching the drain is always an integer in [1, 1000] — 1e6 and
 *      1e21 (which rendered as `LIMIT 1e+21`) are 1000, 0 / negatives are 1, a
 *      non-number is the default 100;
 *   S  with the drain lock held by ANOTHER session, the door retries nothing and
 *      says so (`busy`) — through the REAL advisory lock, the real facade and the
 *      real widget handler: a pending row's retry stamp is left exactly as it was;
 *   C  control: the lock free, the same door drains (the row is attempted).
 *
 * Situation: a private dd1758 seam table on the SUITE database (swept), one
 * pending row for a record created and deleted here on the generic `test` TLD.
 */

import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { insertMatrixRecordWithCounter } from '../../src/core/db/matrix_write.ts';
import { sql } from '../../src/core/db/postgres.ts';
import { DB_READY } from '../helpers/db_ready.ts';

const SCRATCH_ACTIVITY_TABLE = 'dedalo_ts_test_c6j_drain_door';
const PRELOAD_ACTIVITY_TABLE = process.env.DIFFUSION_ACTIVITY_TABLE;
process.env.DIFFUSION_ACTIVITY_TABLE = SCRATCH_ACTIVITY_TABLE;

import {
	DIFFUSION_ACTION,
	ensureDiffusionActivityTable,
	logDiffusionActivity,
} from '../../src/core/diffusion_bridge/diffusion_delete.ts';
import { retryPendingDeletionsAction } from '../../src/diffusion/api/actions.ts';
import {
	clampExplicitRetryLimit,
	DEFAULT_EXPLICIT_RETRY_LIMIT,
	MAX_EXPLICIT_RETRY_LIMIT,
	PENDING_RETRY_LOCK_KEY,
	type PendingRetrySingleFlight,
	retryPendingDeletionsExplicitly,
} from '../../src/diffusion/jobs/pending_retry.ts';

const TABLE = 'matrix_test';
const SECTION = 'test3';
/** Any element tipo: the drain's own verdict decides what happens to the row. */
const ELEMENT = 'test1';

describe('L: the explicit drain limit is clamped at the door (pure)', () => {
	const cases: [unknown, number][] = [
		[1e6, MAX_EXPLICIT_RETRY_LIMIT],
		[1e21, MAX_EXPLICIT_RETRY_LIMIT],
		[Number.POSITIVE_INFINITY, DEFAULT_EXPLICIT_RETRY_LIMIT],
		[Number.NaN, DEFAULT_EXPLICIT_RETRY_LIMIT],
		[0, 1],
		[-5, 1],
		[2.7, 2],
		[250, 250],
		['500', DEFAULT_EXPLICIT_RETRY_LIMIT],
		[undefined, DEFAULT_EXPLICIT_RETRY_LIMIT],
		[null, DEFAULT_EXPLICIT_RETRY_LIMIT],
	];
	for (const [given, expected] of cases) {
		test(`${String(given)} → ${expected}`, () => {
			expect(clampExplicitRetryLimit(given)).toBe(expected);
		});
	}

	test('the door hands the drain the CLAMPED limit, never the caller value', async () => {
		const seen: number[] = [];
		const uncontended: PendingRetrySingleFlight = (work) => work();
		for (const limit of [1e6, 1e21, 0, 'x']) {
			await retryPendingDeletionsExplicitly(
				limit,
				async (bounded) => {
					seen.push(bounded);
					return { total: 0, retried: 0, remaining: 0 };
				},
				uncontended,
			);
		}
		expect(seen).toEqual([1000, 1000, 1, 100]);
		expect(seen.every((value) => Number.isInteger(value))).toBe(true);
	});
});

describe.if(DB_READY)('S/C: the explicit doors share the drain single-flight (real lock)', () => {
	let rowId = 0;

	/** The pending row's whole retry state, as stored. */
	async function rowState(): Promise<string> {
		const rows = (await sql.unsafe(
			`SELECT misc::text AS misc, relation::text AS relation FROM "${SCRATCH_ACTIVITY_TABLE}"
			 WHERE section_tipo = 'dd1758' AND section_id = $1`,
			[rowId],
		)) as { misc: string | null; relation: string | null }[];
		const row = rows[0];
		if (row === undefined) throw new Error(`pending row ${rowId} vanished`);
		return `${row.misc}|${row.relation}`;
	}

	/** Run `work` while ANOTHER session holds the drain lock. */
	async function withDrainLockHeld<T>(work: () => Promise<T>): Promise<T> {
		const holder = await sql.reserve();
		try {
			const [got] = (await holder.unsafe('SELECT pg_try_advisory_lock($1) AS got', [
				PENDING_RETRY_LOCK_KEY,
			])) as { got: boolean }[];
			expect(got?.got, 'the test could not take the drain lock (a drain is running)').toBe(true);
			try {
				return await work();
			} finally {
				await holder.unsafe('SELECT pg_advisory_unlock($1)', [PENDING_RETRY_LOCK_KEY]);
			}
		} finally {
			holder.release();
		}
	}

	beforeAll(async () => {
		await ensureDiffusionActivityTable();
		await sql.unsafe(`DELETE FROM "${SCRATCH_ACTIVITY_TABLE}" WHERE section_tipo = 'dd1758'`);
		const sectionId = await insertMatrixRecordWithCounter(TABLE, SECTION, {
			data: { label: 'rcx204: a deleted record whose unpublish is owed' },
		});
		await sql.unsafe(`DELETE FROM "${TABLE}" WHERE section_tipo = $1 AND section_id = $2`, [
			SECTION,
			sectionId,
		]);
		rowId = await logDiffusionActivity({
			sectionTipo: SECTION,
			sectionId,
			elementTipo: ELEMENT,
			action: DIFFUSION_ACTION.unpublishPending,
		});
	}, 60_000);

	afterAll(async () => {
		await sql.unsafe(`DROP TABLE IF EXISTS "${SCRATCH_ACTIVITY_TABLE}"`);
		if (PRELOAD_ACTIVITY_TABLE === undefined) delete process.env.DIFFUSION_ACTIVITY_TABLE;
		else process.env.DIFFUSION_ACTIVITY_TABLE = PRELOAD_ACTIVITY_TABLE;
	});

	test('S ACTION: another drain holds the lock → nothing retried, the summary says a drain is running', async () => {
		const before = await rowState();
		const response = await withDrainLockHeld(() =>
			retryPendingDeletionsAction({} as never, {} as never),
		);
		const data = (response.body as { data: Record<string, unknown> }).data;
		expect(data.busy).toBe(true);
		expect(data.retried).toBe(0);
		expect(data.remaining).toBeGreaterThanOrEqual(1);
		expect(String(data.summary)).toContain('already running');
		expect(await rowState(), 'the explicit door retried a row another drain owns').toBe(before);
	}, 60_000);

	test('S WIDGET: the maintenance retry with a huge limit, lock held → busy, nothing retried', async () => {
		const { widget } = await import(
			'../../src/core/area_maintenance/widgets/diffusion_server_control.ts'
		);
		const retry = widget.apiActions?.retry_pending_deletions;
		if (retry === undefined) throw new Error('diffusion_server_control has no retry action');
		const before = await rowState();
		const answer = await withDrainLockHeld(() => retry({ limit: 1e21 }, {} as never));
		expect((answer.data as { busy?: boolean }).busy).toBe(true);
		expect(answer.msg).toContain('already running');
		expect(await rowState()).toBe(before);
	}, 60_000);

	test('C control: the lock free, the same door drains — the row is attempted', async () => {
		const quiet = [
			spyOn(console, 'error').mockImplementation(() => {}),
			spyOn(console, 'warn').mockImplementation(() => {}),
		];
		try {
			const before = await rowState();
			const outcome = await retryPendingDeletionsExplicitly(10);
			expect(outcome.busy).toBe(false);
			expect(await rowState(), 'the free drain did not attempt the pending row').not.toBe(before);
		} finally {
			for (const spy of quiet) spy.mockRestore();
		}
	}, 60_000);
});
