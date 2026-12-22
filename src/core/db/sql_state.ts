/**
 * SQLSTATE extraction — pure leaf module (zero imports, zero side effects).
 *
 * Sibling of `sql_lexer.ts` and `pg_quote.ts` outside `postgres.ts`'s
 * `SUB_MODULES`, so non-matrix Postgres pools (notably `src/ai/rag/vector_store.ts`)
 * can read driver SQLSTATE codes without pulling in `pool.ts` or bypassing the
 * `postgres.ts` facade (postgres_facade_tripwire + test_db_marker rule 9).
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
