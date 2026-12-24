/**
 * THE CLOCK OF THE ACTIVITY LOG (RDA-1789): which calendar day a matrix_activity row
 * belongs to, and which day is "today" there.
 *
 * `matrix_activity."timestamp"` is never sent by the engine: the column fills itself
 * (`timestamp without time zone DEFAULT now()`), so it holds the wall clock of the
 * Postgres SESSION zone (db/db_timestamp.ts sessionWallClockCutoff). That zone is the
 * database server's; DEDALO_TIMEZONE is the application's and may differ (a stock
 * Postgres container runs on UTC). A reader that compares those rows with a day of any
 * other clock closes a day while its rows are still being written.
 *
 * So "today" is asked of the database, on the session that reads the rows. Every reader
 * that cuts matrix_activity by day takes it from here.
 */

import { sql } from '../db/postgres.ts';

/** `now`'s calendar day, `YYYY-MM-DD`, on the clock that stamps matrix_activity. */
export async function activityToday(
	now: Date = new Date(),
	/** A gate's seam: production takes the session's own zone. */
	timeZone: string | null = null,
): Promise<string> {
	const rows = (await sql.unsafe(
		`SELECT to_char($1::timestamptz AT TIME ZONE coalesce($2, current_setting('TimeZone')),
		                'YYYY-MM-DD') AS day`,
		[now.toISOString(), timeZone],
	)) as [{ day: string }];
	return rows[0].day;
}
