/**
 * THE PRELOADS' DATABASE VERDICT — may a `bun test` preload WRITE to the
 * database this process is aimed at?
 *
 * Two preloads write before any test runs: the canonical test3 reseed
 * (test/preload/canonical_test3.ts → seed.ts restoreCanonicalTest3, a DELETE of
 * every test3 row) and the engine-state sweep (test/preload/engine_state.ts). Both
 * must survive the DB-LESS hermetic tier (no Postgres at all — a throw there takes
 * down ~2000 pure tests), so both used to WARN on any failure — including the
 * marker's refusal. A run aimed at a reachable database that is NOT the suite's
 * therefore went on with a warning (RCY-390), and the marker law's exemption for
 * seed.ts rested on the false premise that the preload asked the marker first.
 *
 * THE VERDICT separates the two cases a warning conflated:
 *  - `unreachable` — no connection (no Postgres, or the suite database does not
 *    exist yet): WARN and go on; the DB gates then fail on their own terms;
 *  - `disabled` — `DEDALO_TEST_DB_DISABLE=true`, the deliberate run against the
 *    developer's own database: the preload writes NOTHING (that database is not
 *    the suite's) and says so;
 *  - `marked` — the database carries the `dedalo_test_marker` row: write;
 *  - anything else — reachable but UNMARKED: THROWS (assertTestDatabase's
 *    refusal, naming the preload). The run stops before a single test.
 *
 * Gate: test/unit/test_db_marker_tripwire.test.ts rule 2b (a real child `bun test`
 * whose preloads are aimed at an unmarked scratch database).
 */

export type PreloadDatabaseVerdict =
	| { readonly verdict: 'marked' }
	| { readonly verdict: 'disabled' }
	| { readonly verdict: 'unreachable'; readonly cause: string };

/**
 * The verdict for `door` (the preload's name, printed by a refusal). THROWS when
 * the database answers and carries no marker. Imports DYNAMICALLY: a static import
 * would pull the DB layer into every test process at parse time.
 */
export async function preloadDatabaseVerdict(door: string): Promise<PreloadDatabaseVerdict> {
	if (process.env.DEDALO_TEST_DB_DISABLE === 'true') return { verdict: 'disabled' };
	const marker = await import('../../src/core/test_data/test_database_marker.ts');
	try {
		await marker.currentDatabaseName();
	} catch (error) {
		return { verdict: 'unreachable', cause: (error as Error).message };
	}
	await marker.assertTestDatabase(door);
	return { verdict: 'marked' };
}
