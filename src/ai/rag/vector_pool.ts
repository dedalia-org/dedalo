/**
 * THE BOUNDS OF THE VECTOR POOL (RDA-1427) — what the matrix pools get from
 * src/core/db (the slot gate, the typed statement ceiling, the timing tail),
 * given to the separate pgvector pool that vector_store.ts constructs:
 *
 *  - ACQUIRE: every statement and every transaction takes one slot of the pool's
 *    own capacity; a caller that queues longer than DB_POOL_ACQUIRE_TIMEOUT_MS
 *    gets the typed 503 `db.pool_exhausted` instead of waiting inside Bun forever;
 *  - CEILING: the pool's startup `statement_timeout` is DB_STATEMENT_TIMEOUT_MS
 *    (vector_store.ts builds it), and a statement it stops is the typed
 *    `db.statement_timeout`. Index work that may legitimately run longer (schema
 *    and partition DDL, a record's flush, the reconcile's whole-section reads)
 *    asks for `unbounded`: a transaction with a LOCAL ceiling of 0;
 *  - TIMING: every statement passes observeStatement, so DEDALO_SLOW_QUERY_MS
 *    names a slow vector search like any other (its text is tagged `[vector store]`).
 *
 * A transaction holds ONE slot for its span: work inside it must use the handle
 * it is given, never the pool (that would take a second slot).
 */

import type { SQL } from 'bun';
import { observeStatement, type StatementLane } from '../../core/db/query_tap.ts';
import { sqlStateOf } from '../../core/db/sql_state.ts';
import { DedaloError } from '../../core/errors/index.ts';

/** The one statement method the store uses, on the pool or inside a transaction. */
export interface VectorStatements {
	unsafe(text: string, params?: unknown[]): Promise<unknown>;
}

/** The bounds of one vector pool; 0 switches a timeout off. */
export interface VectorPoolLimits {
	readonly max: number;
	readonly acquireTimeoutMs: number;
	readonly statementTimeoutMs: number;
}

/** The bounded pool: the surface vector_store.ts works on. */
export interface VectorPool extends VectorStatements {
	/** One transaction; `unbounded` lifts the statement ceiling for its span (index work). */
	begin<T>(
		work: (transaction: VectorStatements) => Promise<T>,
		options?: { unbounded?: boolean },
	): Promise<T>;
	/** One index statement that may outlive the request ceiling (its own transaction). */
	unbounded(text: string, params?: unknown[]): Promise<unknown>;
	/** What the Bun client was built with (evidence for the gates; no handle). */
	readonly options: Record<string, unknown>;
	end(): Promise<void>;
}

/** SQLSTATE query_canceled: a statement_timeout, or an operator's cancel. */
const QUERY_CANCELED = '57014';

/** FIFO slots with a bounded wait; the returned function frees the slot. */
function makeSlots({ max, acquireTimeoutMs }: VectorPoolLimits): () => Promise<() => void> {
	let free = max;
	const queue: (() => void)[] = [];
	const release = (): void => {
		const next = queue.shift();
		if (next === undefined) free++;
		else next();
	};
	return () => {
		if (free > 0) {
			free--;
			return Promise.resolve(release);
		}
		return new Promise((resolve, reject) => {
			let timer: ReturnType<typeof setTimeout> | undefined;
			const grant = (): void => {
				clearTimeout(timer);
				resolve(release);
			};
			queue.push(grant);
			if (acquireTimeoutMs <= 0) return;
			timer = setTimeout(() => {
				queue.splice(queue.indexOf(grant), 1);
				reject(poolExhausted(max, acquireTimeoutMs));
			}, acquireTimeoutMs);
			timer.unref?.();
		});
	};
}

function poolExhausted(max: number, acquireTimeoutMs: number): DedaloError {
	return new DedaloError('db.pool_exhausted', {
		message: `vector store: no connection became available within DB_POOL_ACQUIRE_TIMEOUT_MS=${acquireTimeoutMs}ms (pool max ${max} saturated)`,
		coordinates: { pool: 'vector', pool_max: max, acquire_timeout_ms: acquireTimeoutMs },
	});
}

/** A cancel at or past the ceiling is the ceiling's; an earlier one is somebody's own and stays raw. */
function typedCeiling(error: unknown, elapsedMs: number, ceilingMs: number): unknown {
	const stopped = ceilingMs > 0 && elapsedMs >= ceilingMs && sqlStateOf(error) === QUERY_CANCELED;
	if (!stopped) return error;
	return new DedaloError('db.statement_timeout', {
		message: `vector store: a statement ran past DB_STATEMENT_TIMEOUT_MS=${ceilingMs}ms`,
		coordinates: { pool: 'vector', statement_timeout_ms: ceilingMs },
		cause: error,
	});
}

/** `target`'s statements, timed and with the ceiling's cancel typed. */
function observed(
	target: VectorStatements,
	lane: StatementLane,
	ceilingMs: number,
): VectorStatements {
	const unsafe = async (text: string, params?: unknown[]): Promise<unknown> => {
		const startedAt = performance.now();
		try {
			return await observeStatement(
				lane,
				() => `[vector store] ${text}`,
				async () => await target.unsafe(text, params),
			);
		} catch (error) {
			throw typedCeiling(error, performance.now() - startedAt, ceilingMs);
		}
	};
	return { unsafe };
}

/** Put the three bounds in front of a Bun client built with the same limits. */
export function boundVectorPool(client: SQL, limits: VectorPoolLimits): VectorPool {
	const takeSlot = makeSlots(limits);
	const ceiling = limits.statementTimeoutMs;
	const pooled = observed(client, 'pooled', ceiling);
	const withSlot = async <T>(work: () => Promise<T>): Promise<T> => {
		const release = await takeSlot();
		try {
			return await work();
		} finally {
			release();
		}
	};
	const begin: VectorPool['begin'] = (work, { unbounded = false } = {}) =>
		withSlot(
			async () =>
				(await client.begin(async (transaction) => {
					if (unbounded) await transaction.unsafe('SET LOCAL statement_timeout = 0');
					return work(observed(transaction, 'transaction', unbounded ? 0 : ceiling));
				})) as Awaited<ReturnType<typeof work>>,
		);
	return {
		unsafe: (text, params) => withSlot(async () => await pooled.unsafe(text, params)),
		begin,
		unbounded: (text, params) =>
			begin(async (transaction) => await transaction.unsafe(text, params), {
				unbounded: true,
			}),
		options: { ...client.options },
		end: () => client.end(),
	};
}
