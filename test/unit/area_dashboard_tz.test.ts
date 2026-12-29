/**
 * Host-timezone gate for the dashboard date window (WS-F item 5).
 *
 * The window must not follow the timezone of the process that computes it: two
 * subprocesses pinned to OPPOSITE-extreme host timezones (UTC+14 / UTC-11 — always
 * different host calendar dates) must produce the IDENTICAL window.
 *
 * The day it ends on is the DATABASE session's, because that clock stamps
 * matrix_activity (RDA-1789, core/area_maintenance/activity_clock.ts) — not
 * DEDALO_TIMEZONE's. The two differ where Postgres runs on UTC, as in CI: a gate that
 * expected DEDALO_TIMEZONE's date was red there from 00:00 to 01:00 in Madrid (02:00 in
 * summer) and green at every other hour.
 */
// Migrated to the generic `test` TLD 2026-08-20 (AGENTS.md hard rules): the probed section list is irrelevant to the date window (the metric is a time query); it is now the generic playground section test3.

import { describe, expect, test } from 'bun:test';
import { sql } from '../../src/core/db/postgres.ts';

const PROBE = `
const { metricActivity } = await import('${import.meta.dir}/../../src/core/area/dashboard.ts');
const payload = await metricActivity(['test3'], 30);
console.log(JSON.stringify({ date_from: payload?.date_from, date_to: payload?.date_to }));
process.exit(0);
`;

async function windowUnderTz(tz: string): Promise<{ date_from: string; date_to: string }> {
	const probe = Bun.spawn([process.execPath, '-e', PROBE], {
		env: { ...process.env, TZ: tz },
		stdout: 'pipe',
		stderr: 'pipe',
	});
	const exitCode = await probe.exited;
	const out = await new Response(probe.stdout).text();
	if (exitCode !== 0) {
		throw new Error(`probe under TZ=${tz} failed: ${await new Response(probe.stderr).text()}`);
	}
	const lastLine = out.trim().split('\n').at(-1) ?? '';
	return JSON.parse(lastLine) as { date_from: string; date_to: string };
}

/** The database session's calendar day, asked here without the engine's own reader. */
async function databaseToday(): Promise<string> {
	const rows = (await sql.unsafe(`SELECT to_char(now(), 'YYYY-MM-DD') AS day`)) as [
		{ day: string },
	];
	return rows[0].day;
}

/** Both windows and the day they were taken on; taken again if midnight passed meanwhile. */
async function windowsWithinOneDay() {
	for (;;) {
		const today = await databaseToday();
		const [east, west] = await Promise.all([
			windowUnderTz('Pacific/Kiritimati'), // UTC+14
			windowUnderTz('Pacific/Midway'), // UTC-11
		]);
		if ((await databaseToday()) === today) return { today, east, west };
	}
}

describe('dashboard date window ends on the database day (runner-TZ immune)', () => {
	test('UTC+14 and UTC-11 runners produce the identical window, ending on the database day', async () => {
		const { today, east, west } = await windowsWithinOneDay();
		expect(east).toEqual(west);
		// The activity log's calendar date, not any host date nor DEDALO_TIMEZONE's.
		expect(east.date_to).toBe(today);
		expect(east.date_from < east.date_to).toBe(true);
	}, 60000);
});
