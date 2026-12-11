/**
 * get_activity_metric — the dashboard timeline's on-demand range switch
 * (client dashboard.js fetch_range → 3m/6m/1y). The dashboard READ serves only
 * activity_30d inline; wider windows are fetched through this action. Before it
 * existed the client's auto-advance (empty 1m → next range) hit an unregistered
 * action and got HTTP 400 on load (dd323).
 *
 * White-box against the DB (admin principal): the helper must produce the SAME
 * ActivityPayload shape as the inline activity_30d, over a wider window, and the
 * allowed-range set must bound the scan.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import {
	ACTIVITY_RANGE_DAYS,
	getAreaActivityMetric,
	getDashboardChildSections,
	metricActivity,
	readActivityAggregate,
} from '../../src/core/area/dashboard.ts';
import { sql } from '../../src/core/db/postgres.ts';
import { runWithQueryTap } from '../../src/core/db/query_tap.ts';
import type { Principal } from '../../src/core/security/permissions.ts';
import { assertTestDatabase } from '../../src/core/test_data/test_database_marker.ts';

const AREA_TIPO = 'dd242'; // area_root — the standing dashboard fixture
// The admin reader sees every child section and the per-user split; the
// non-admin slice is gated in scope_records_native (RCX-108).
const ROOT: Principal = { userId: -1, isGlobalAdmin: true, isDeveloper: true };

test('allowed ranges match the UI available_ranges', () => {
	expect([...ACTIVITY_RANGE_DAYS].sort((a, b) => a - b)).toEqual([30, 90, 180, 365]);
});

test('getAreaActivityMetric(90) yields the wider-window activity payload', async () => {
	const payload = await getAreaActivityMetric(ROOT, AREA_TIPO, 90);
	expect(payload).not.toBe(null);
	if (payload === null) return;
	// 90-day window ⇒ 90 filled days (metricActivity fills every calendar day).
	expect(payload.days.length).toBe(90);
	expect(Array.isArray(payload.users)).toBe(true);
	expect(payload.available_ranges.map((r) => r.days)).toEqual([30, 90, 180, 365]);
}, 30000);

test('getAreaActivityMetric == metricActivity over the same child sections', async () => {
	const children = await getDashboardChildSections(AREA_TIPO);
	const direct = await metricActivity(children, 30);
	const viaHelper = await getAreaActivityMetric(ROOT, AREA_TIPO, 30);
	expect(viaHelper).toEqual(direct);
}, 30000);

// --- RC delta re-audit RCY-220: the activity metric aggregates IN SQL --------
//
// The old read pulled every matrix_activity row of the window into JS and only
// then kept the reader's sections. The statement now answers one row per (day,
// WHERE section, user): what reaches the process is bounded by the buckets,
// never by the audit rows — N rows of OTHER sections, or N rows of one bucket,
// add nothing. Scratch rows are tagged by an IP marker (dd544) and swept.

const MARK = 'zzact-rcy220';
const IN = 'zzact1';
const OUT = 'zzact9';

async function seedActivity(whereValue: string, whoId: number, count: number): Promise<void> {
	await assertTestDatabase('area_activity_metric seed');
	await sql.unsafe(
		// Two days back: the window is [today - N, today), today excluded.
		`INSERT INTO matrix_activity (section_tipo, timestamp, relation, string)
		 SELECT 'dd542', (CURRENT_DATE - 2) + TIME '12:00', $1::text::jsonb, $2::text::jsonb
		 FROM generate_series(1, $3::int)`,
		[
			JSON.stringify({
				dd543: [
					{ type: 'dd151', section_tipo: 'dd128', section_id: whoId, from_component_tipo: 'dd543' },
				],
			}),
			JSON.stringify({
				dd546: [{ lang: 'lg-nolan', value: whereValue }],
				dd544: [{ lang: 'lg-nolan', value: MARK }],
			}),
			count,
		],
	);
}

async function sweepActivity(): Promise<void> {
	await assertTestDatabase('area_activity_metric sweep');
	await sql.unsafe("DELETE FROM matrix_activity WHERE string->'dd544'->0->>'value' = $1", [MARK]);
}

describe('the activity metric aggregates in SQL (RCY-220)', () => {
	beforeAll(sweepActivity);
	afterAll(sweepActivity);

	test('rows returned are buckets: they do not grow with out-of-scope or same-bucket rows', async () => {
		const window = { from: '2000-01-01', to: '2999-01-01' };
		await seedActivity(IN, 958001, 3);
		await seedActivity(JSON.stringify([IN]), 958002, 2); // legacy array-encoded WHERE
		await seedActivity(OUT, 958001, 40);
		const before = await readActivityAggregate([IN], window.from, window.to, true);
		await seedActivity(OUT, 958003, 400); // N more rows of a section the reader cannot read
		await seedActivity(IN, 958001, 50); // N more rows of an existing bucket
		const after = await readActivityAggregate([IN], window.from, window.to, true);
		expect(before.length).toBe(2);
		expect(after.length).toBe(before.length);
		expect(after.map((row) => [row.where_tipo, row.user_id, row.n])).toEqual([
			[IN, '958001', 53],
			[IN, '958002', 2],
		]);
		// section volume only: the user never leaves the statement, one bucket
		const volume = await readActivityAggregate([IN], window.from, window.to, false);
		expect(volume.map((row) => [row.where_tipo, row.user_id, row.n])).toEqual([[IN, null, 55]]);
	}, 30000);

	// THE PRODUCTION PATH, measured at the sql layer (review DE2): every row
	// any statement of metricActivity carries into the process, counted by the
	// query tap. Neither 400 rows of a section the reader cannot read nor 50
	// more rows of an existing bucket may add one — a per-row read (the old
	// body, or any reader that is not the aggregate) carries all of them.
	test('metricActivity carries the same number of rows after N out-of-scope and same-bucket rows', async () => {
		const carried = async (): Promise<{ rows: number; payload: unknown }> => {
			const { result, report } = await runWithQueryTap('rcy220 activity rows', () =>
				metricActivity([IN], 30),
			);
			const rows = report.callers.reduce((sum, caller) => sum + caller.sumRows, 0);
			return { rows, payload: result };
		};
		const before = await carried();
		try {
			await seedActivity(OUT, 958004, 400);
			await seedActivity(IN, 958001, 50);
			const after = await carried();
			expect(after.rows).toBe(before.rows);
			// anti-vacuity: the seeded rows ARE in the window and counted
			const total = (payload: unknown) =>
				((payload as { days: { by_section: Record<string, number> }[] }).days ?? []).reduce(
					(sum, day) => sum + (day.by_section[IN] ?? 0),
					0,
				);
			expect(total(after.payload)).toBe(total(before.payload) + 50);
		} finally {
			// restore the counts the next leg pins (even when this leg is red)
			await sql.unsafe(
				`DELETE FROM matrix_activity WHERE string->'dd544'->0->>'value' = $1
				   AND relation->'dd543'->0->>'section_id' IN ('958004')`,
				[MARK],
			);
			await sql.unsafe(
				`DELETE FROM matrix_activity WHERE id IN (
				   SELECT id FROM matrix_activity
				   WHERE string->'dd544'->0->>'value' = $1 AND string->'dd546'->0->>'value' = $2
				     AND relation->'dd543'->0->>'section_id' = '958001'
				   ORDER BY id DESC LIMIT 50)`,
				[MARK, IN],
			);
		}
	}, 60000);

	test('metricActivity serves the same counts (legacy WHERE included), nothing of other sections', async () => {
		const payload = await metricActivity([IN], 30);
		expect(payload).not.toBe(null);
		const bySection = (payload?.days ?? []).map((day) => day.by_section[IN] ?? 0);
		expect(bySection.reduce((sum, n) => sum + n, 0)).toBe(55);
		expect(JSON.stringify(payload)).not.toContain(OUT);
		expect((payload?.users ?? []).map((user) => user.id).sort()).toEqual([958001, 958002]);
		const sectionOnly = await metricActivity([IN], 30, { perUser: false });
		expect(sectionOnly?.users).toEqual([]);
	}, 30000);
});
