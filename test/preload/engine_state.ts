/**
 * bun test preload — the ENGINE-OWNED state a booted server has, for a `bun test`
 * process that never boots one.
 *
 * THE AI SPEND LEDGER IS SWEPT (test/helpers/ai_spend_ledger.ts): every run starts
 * with nothing spent, so no number of runs on one UTC day walks a fixture user
 * into its budget. (Until 2026-10-12 this preload also materialized the
 * engine-owned ontology; that TLD is gone — the ledger is master-defined.)
 *
 * MUST NOT BREAK A DB-LESS RUN (the canonical_test3 posture): an UNREACHABLE database
 * WARNS and continues — the hermetic tier has no Postgres, and the gates that need
 * this state then fail on their own terms. A reachable database WITHOUT the test
 * marker THROWS (test/helpers/preload_database_gate.ts, RCY-390), and under
 * DEDALO_TEST_DB_DISABLE=true nothing is swept.
 *
 * Escape hatch: DEDALO_TEST_SKIP_CANONICAL_RESTORE=true skips this too (a run that
 * deliberately inspects the database as it is).
 */

// Marks this file an ES module (top-level await). The imports are DYNAMIC on
// purpose: a static one would pull the DB layer into every test process at
// parse time, including the DB-less hermetic tier.
export {};

const { preloadDatabaseVerdict } = await import('../helpers/preload_database_gate.ts');
// THROWS on a reachable database without the marker (see the header) — outside the try.
const database =
	process.env.DEDALO_TEST_SKIP_CANONICAL_RESTORE === 'true'
		? null
		: await preloadDatabaseVerdict('test/preload/engine_state.ts');
if (database?.verdict === 'unreachable') {
	console.warn(
		`[test-preload] could NOT prepare the engine state (AI spend ledger): the database is unreachable — metered AI doors will refuse ai.budget_unavailable. Harmless on the hermetic (DB-less) tier. Cause: ${database.cause}`,
	);
} else if (database?.verdict === 'marked') {
	try {
		const { sweepAiSpendLedger } = await import('../helpers/ai_spend_ledger.ts');
		const swept = await sweepAiSpendLedger();
		console.log(`[test-preload] AI spend ledger swept (${swept} records)`);
	} catch (error) {
		console.warn(
			`[test-preload] could NOT prepare the engine state (AI spend ledger) — metered AI doors will refuse ai.budget_unavailable. Harmless on the hermetic (DB-less) tier. Cause: ${(error as Error).message}`,
		);
	}
}
