/**
 * SQLSTATE extraction, and whether a 57014 is the statement ceiling's — pure leaf
 * module (zero imports, zero side effects).
 *
 * Sibling of `sql_lexer.ts` and `pg_quote.ts` outside `postgres.ts`'s
 * `SUB_MODULES`, so non-matrix Postgres pools (notably `src/ai/rag/vector_store.ts`)
 * can read driver SQLSTATE codes, and type a fired ceiling by the same rule, without
 * pulling in `pool.ts` or bypassing the `postgres.ts` facade
 * (postgres_facade_tripwire + test_db_marker rule 9).
 */

/**
 * The SQLSTATE of a driver error, or undefined. Bun's PostgresError carries it
 * in `errno` (`code` is Bun's own ERR_POSTGRES_*); a wrapping error (a typed
 * DedaloError) keeps the original as `cause`, so the chain is walked.
 */
export function sqlStateOf(error: unknown): string | undefined {
	let current: unknown = error;
	for (let depth = 0; depth < 5; depth++) {
		const state = ownSqlState(current);
		if (state !== undefined) return state;
		current = (current as { cause?: unknown } | null | undefined)?.cause;
	}
	return undefined;
}

/** The SQLSTATE on this error object itself (not its cause). */
function ownSqlState(value: unknown): string | undefined {
	if (value === null || typeof value !== 'object') return undefined;
	const { errno, code } = value as { errno?: unknown; code?: unknown };
	return [errno, code].find(
		(candidate): candidate is string =>
			typeof candidate === 'string' && /^[0-9A-Z]{5}$/.test(candidate),
	);
}

/** SQLSTATE query_canceled — a statement_timeout, a pg_cancel_backend, … */
const QUERY_CANCELED = '57014';

/** How early the server's wall-clock deadline may fire by our monotonic clock. */
const CLOCK_DRIFT_MS = 5;

/**
 * Did the server's `statement_timeout` of `ceilingMs` (0 = none) stop this
 * statement? The server says so in the message, and that is the answer: its
 * deadline runs on the WALL clock and `elapsedMs` on a monotonic one, so a nudged
 * wall clock fires the ceiling early by ours. No field but the message tells a
 * timeout from a cancel on request (same SQLSTATE, same routine), and
 * `lc_messages` translates it: any other text is judged by the time it ran, less
 * a small clock drift.
 */
export function statementCeilingFired(
	error: unknown,
	ceilingMs: number,
	elapsedMs: number,
): boolean {
	if (ceilingMs <= 0 || sqlStateOf(error) !== QUERY_CANCELED) return false;
	const message = error instanceof Error ? error.message : '';
	if (message === 'canceling statement due to statement timeout') return true;
	if (message === 'canceling statement due to user request') return false;
	return elapsedMs >= ceilingMs - CLOCK_DRIFT_MS;
}
