/**
 * RCZ-079 (RCY-136) — THE PER-TABLE SEARCH-STORE REFILL vs A CONCURRENT WRITER.
 *
 * backfillSearchStoreTables refills one (store, table) pair as DELETE + INSERT…
 * SELECT in one READ COMMITTED transaction. A writer of the source table whose
 * trigger already re-derived record R (uncommitted) makes the refill's DELETE
 * wait on R's rows; once the writer commits, the DELETE skips them (gone) and
 * cannot see the writer's NEW derivation (its snapshot predates it), and the
 * INSERT…SELECT (a later statement — it sees the committed row) derives R again:
 * TWO copies of R's derivation, until R's next write. With the refill holding
 * the source table IN SHARE MODE first, it waits for the writer, then sees and
 * replaces everything: one copy.
 *
 * Built: a scratch test2 record in matrix_test (the suite DB's own table), its
 * string column rewritten by an open transaction on a reserved connection while
 * the refill runs; the refill is awaited after the writer commits; R's
 * matrix_string_search rows are counted. Mutant (the LOCK removed) red: 2.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { backfillSearchStoreTables } from '../../src/core/db/db_assets.ts';
import { sql } from '../../src/core/db/postgres.ts';
import { assertTestDatabase } from '../../src/core/test_data/test_database_marker.ts';
import { cleanScratchRecord, createScratchRecord } from '../helpers/test_data.ts';

const SECTION = 'test2';
const RECORD = 917079;
const TIPO = 'test52';

async function storeRows(): Promise<number> {
	const [row] = (await sql.unsafe(
		`SELECT count(*)::int AS n FROM matrix_string_search
		  WHERE section_tipo = $1 AND section_id = $2 AND component_tipo = $3`,
		[SECTION, RECORD, TIPO],
	)) as { n: number }[];
	return row?.n ?? -1;
}

beforeAll(async () => {
	await assertTestDatabase('search_store_refill_writer_race_native');
	await cleanScratchRecord(SECTION, RECORD);
	await createScratchRecord(SECTION, RECORD, {
		string: { [TIPO]: [{ id: 1, lang: 'lg-spa', value: 'before' }] },
	});
});

afterAll(async () => {
	await cleanScratchRecord(SECTION, RECORD);
});

describe('RCZ-079: a writer committing during the per-table refill', () => {
	test('leaves exactly one derivation of its record', async () => {
		expect(await storeRows()).toBe(1);
		const writer = (await sql.reserve()) as unknown as typeof sql & { release(): void };
		try {
			await writer.unsafe('BEGIN', []);
			await writer.unsafe(
				`UPDATE matrix_test SET string = $1::text::jsonb WHERE section_tipo = $2 AND section_id = $3`,
				[JSON.stringify({ [TIPO]: [{ id: 1, lang: 'lg-spa', value: 'after' }] }), SECTION, RECORD],
			);
			const refill = backfillSearchStoreTables([
				{ store: 'matrix_string_search', table: 'matrix_test' },
			]);
			// THE RACE IS STAGED, not timed: wait until a backend is BLOCKED BY the
			// writer (pg_blocking_pids — never any lock waiter of the database: a
			// parallel lane's wait proves nothing here) (the refill — behind the writer's
			// uncommitted row in the mutant, behind its SHARE lock request here),
			// and fail loudly if it never is: a run where the refill started after
			// the COMMIT proves nothing.
			const [writerPid] = (await writer.unsafe('SELECT pg_backend_pid() AS pid', [])) as {
				pid: number;
			}[];
			let blocked = false;
			for (let i = 0; i < 100 && !blocked; i++) {
				const waiting = (await sql.unsafe(
					`SELECT count(*)::int AS n FROM pg_stat_activity
					  WHERE datname = current_database() AND wait_event_type = 'Lock'
					    AND $1 = ANY(pg_blocking_pids(pid))`,
					[writerPid?.pid ?? 0],
				)) as { n: number }[];
				blocked = (waiting[0]?.n ?? 0) > 0;
				if (!blocked) await Bun.sleep(50);
			}
			expect(blocked, 'the refill never blocked behind the writer: the race was not staged').toBe(
				true,
			);
			await writer.unsafe('COMMIT', []);
			const response = await refill;
			// FLOOR: the refill really ran over its one table and refilled a store that holds rows
			expect(response.success, 'the refill skipped its table').toBe(1);
			expect(Number(response.matrix_string_search_rows)).toBeGreaterThan(0);
			expect(response.errors).toEqual([]);
		} finally {
			await writer.unsafe('ROLLBACK', []).catch(() => undefined);
			writer.release();
		}
		expect(await storeRows()).toBe(1);
		const [value] = (await sql.unsafe(
			`SELECT string FROM matrix_string_search
			  WHERE section_tipo = $1 AND section_id = $2 AND component_tipo = $3`,
			[SECTION, RECORD, TIPO],
		)) as { string: string }[];
		expect(value?.string).toBe('after');
	}, 30_000);
});
