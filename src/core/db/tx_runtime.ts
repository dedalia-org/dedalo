/**
 * POSTGRES TRANSACTION RUNTIME — which connection a statement runs on (split
 * out of postgres.ts, plan Q3.8; only its sibling modules import it, every
 * other module the postgres.ts facade): the `sql` proxy, the four
 * AsyncLocalStorage stores
 * (transaction handle, deferred actions, commit-only actions, ceiling lift),
 * withTransaction and its two post-transaction lanes, the maintenance unit,
 * savepoints and statement budgets, runWithoutStatementTimeout and the
 * detached-job escape hatch. The stores hold connection state and
 * transaction-scoped memo only — never request identity (spec §4).
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import type { SQL } from 'bun';
import { runOutsideRequestBudget } from '../api/request_budget.ts';
import { DedaloError } from '../errors/dedalo_error.ts';
import { reportDegraded } from '../errors/swallow.ts';
import { cancelBackendStatement, readCancelTarget } from './backend_cancel.ts';
import {
	getMaintenanceLane,
	getNonTransactionalLane,
	holdPool,
	mainLane,
	type PoolGeneration,
	type PoolLane,
	pool,
	releasePool,
} from './pool.ts';
import { observeStatement } from './query_tap.ts';
import {
	describeTemplate,
	describeText,
	nonTransactionalLockClass,
	noteStaleStatement,
	readStatementTimeoutDirective,
	refuseSessionState,
	retryOnLockNotAvailable,
	runOnPool,
	STRONG_LOCK_RETRY_DELAYS_MS,
	stripLeadingComments,
	templateText,
	typedFailure,
	typedMaintenanceLockWait,
	unstorableTextFailure,
	withoutStatementTerminator,
} from './statement_policy.ts';

/**
 * THE UNBOUNDED SCOPE (PERF-11). Work that is legitimately long — a maintenance
 * action, a data migration, a store rebuild — declares it with
 * `withUnboundedStatements`, and every statement it issues (pooled, in a
 * transaction it opens, on a connection it reserves) runs on the maintenance
 * pool. The store is ALS so the lift follows exactly the awaited work and
 * nothing else.
 *
 * EXPIRY (the S2-14 analogue): the store is flipped `expired` when the scope
 * returns, so a continuation LEAKED from inside it (an unawaited promise, a
 * timer, a scheduler first started there) falls back to the bounded request
 * pool instead of inheriting the lift forever. A detached job exits it
 * (runDetachedFromTransaction) — a job that must be unbounded declares its own
 * scope.
 */
interface CeilingLift {
	expired: boolean;
}

const ceilingLiftStore = new AsyncLocalStorage<CeilingLift>();

/** True inside a live (unexpired) `withUnboundedStatements` scope. */
function isUnbounded(): boolean {
	const lift = ceilingLiftStore.getStore();
	return lift !== undefined && !lift.expired;
}

/** The pool a non-transactional statement / BEGIN / reserve goes to right now. */
function currentPoolLane(): PoolLane {
	return isUnbounded() ? getMaintenanceLane() : mainLane;
}

/**
 * Run `work` with the statement ceiling lifted: its pooled statements,
 * transactions and reservations go to the maintenance pool (startup
 * `statement_timeout` 0). No pooled connection's GUC is touched.
 *
 * - Nested inside a live scope → a no-op (the outer scope owns it).
 * - Inside an ambient transaction that is unbounded BY CONSTRUCTION → a no-op:
 *   it was opened on the maintenance lane (in a scope) and its ceiling is still
 *   0, or a recorded `SET LOCAL statement_timeout = 0` is in force.
 * - Inside any other transaction → refused, WHATEVER `DB_STATEMENT_TIMEOUT_MS`
 *   is: a request-pool transaction carries the configured ceiling, and a scope
 *   cannot move it. Keyed on the transaction's LANE, not its ceiling's current
 *   value — under a configured 0 (the suite, and every install before the C4
 *   default flip, T1-24) a ceiling-keyed check was a silent no-op there, so a caller
 *   entering the scope inside a request transaction passed every test and threw
 *   only in production. Enter the scope BEFORE opening the transaction.
 */
export async function withUnboundedStatements<T>(work: () => Promise<T>): Promise<T> {
	if (isUnbounded()) return work();
	const handle = transactionStore.getStore();
	if (handle !== undefined) {
		if (isUnboundedByConstruction(handle)) return work();
		throw new DedaloError('internal.invariant', {
			message:
				'postgres: withUnboundedStatements was entered inside a transaction that is not unbounded ' +
				'by construction (a request-pool transaction carries the configured statement ceiling) — ' +
				'a scope cannot move its connection. Enter the unbounded scope before opening the ' +
				'transaction.',
			coordinates: { lane: handle.lane, ceiling_ms: handle.ceilingMs ?? 'unknown' },
		});
	}
	const lift: CeilingLift = { expired: false };
	try {
		return await ceilingLiftStore.run(lift, work);
	} finally {
		lift.expired = true;
	}
}

/** A transaction the scope may join: maintenance lane still at 0, or an explicit `SET LOCAL … = 0`. */
function isUnboundedByConstruction(handle: TransactionHandle): boolean {
	if (handle.ceilingMs !== 0) return false;
	return handle.lane === 'maintenance' || handle.liftedLocally;
}

/**
 * A savepoint name: an identifier (case-folded) or a quoted identifier
 * (verbatim). The statements below are matched on a body whose `\s*;?\s*` tail
 * withoutStatementTerminator already cut — the retired in-regex tail was
 * ambiguous (W3 ReDoS lint).
 */
const SAVEPOINT_NAME = '(?:"((?:[^"]|"")+)"|([A-Za-z_][A-Za-z0-9_$]*))';

const SAVEPOINT_STATEMENT = new RegExp(String.raw`^SAVEPOINT\s+${SAVEPOINT_NAME}$`, 'i');

const RELEASE_STATEMENT = new RegExp(
	String.raw`^RELEASE\s+(?:SAVEPOINT\s+)?${SAVEPOINT_NAME}$`,
	'i',
);

const ROLLBACK_TO_STATEMENT = new RegExp(
	String.raw`^ROLLBACK\s+(?:WORK\s+|TRANSACTION\s+)?TO\s+(?:SAVEPOINT\s+)?${SAVEPOINT_NAME}$`,
	'i',
);

/** Any ROLLBACK TO (possibly inside a multi-statement text) — the fallback. */
const ANY_ROLLBACK_TO = /\bROLLBACK\s+(?:WORK\s+|TRANSACTION\s+)?TO\b/i;

/** The canonical name out of a SAVEPOINT_NAME match (groups 1/2). */
function savepointName(match: RegExpExecArray): string {
	const quoted = match[1];
	return quoted !== undefined ? quoted.replaceAll('""', '"') : (match[2] ?? '').toLowerCase();
}

/** The newest savepoint called `name` on the handle's stack, or -1. */
function savepointIndex(handle: TransactionHandle, name: string): number {
	for (let index = handle.savepoints.length - 1; index >= 0; index--) {
		if (handle.savepoints[index]?.name === name) return index;
	}
	return -1;
}

/** SAVEPOINT: push the ceiling in force now. */
function pushSavepoint(handle: TransactionHandle, name: string): void {
	handle.savepoints.push({
		name,
		ceilingMs: handle.ceilingMs,
		liftedLocally: handle.liftedLocally,
		commitActions: handle.commitQueue.actions.length,
		preDrainActions: handle.commitQueue.preDrain.length,
	});
}

/** RELEASE: pop the savepoint and every newer one (a `SET LOCAL` survives it). */
function releaseSavepoint(handle: TransactionHandle, name: string): void {
	const index = savepointIndex(handle, name);
	if (index !== -1) handle.savepoints.length = index;
}

/**
 * ROLLBACK TO: restore the savepoint's ceiling, and DROP every commit-only
 * action queued after it (W12: a commit action must never fire for state the
 * rollback undid); newer savepoints go, it stays. Unseen → unpairedRollbackTo.
 */
function rollbackToSavepoint(handle: TransactionHandle, name: string): void {
	const index = savepointIndex(handle, name);
	const savepoint = handle.savepoints[index];
	if (savepoint === undefined) {
		unpairedRollbackTo(handle);
		return;
	}
	handle.ceilingMs = savepoint.ceilingMs;
	handle.liftedLocally = savepoint.liftedLocally;
	handle.commitQueue.actions.length = Math.min(
		handle.commitQueue.actions.length,
		savepoint.commitActions,
	);
	handle.commitQueue.preDrain.length = Math.min(
		handle.commitQueue.preDrain.length,
		savepoint.preDrainActions,
	);
	handle.savepoints.length = index + 1;
}

/**
 * A ROLLBACK TO the recorder cannot pair with a savepoint it saw: the ceiling is
 * UNKNOWN (null — never mapped), and which commit-only actions the rollback
 * undid is unknown too — the transaction is marked, and withTransaction refuses
 * to COMMIT it while any commit action is queued (rather than fire one for state
 * that may not exist).
 */
function unpairedRollbackTo(handle: TransactionHandle): void {
	handle.ceilingMs = null;
	handle.liftedLocally = false;
	handle.commitQueueUncertain = true;
}

const SAVEPOINT_HANDLERS: readonly [RegExp, (handle: TransactionHandle, name: string) => void][] = [
	[SAVEPOINT_STATEMENT, pushSavepoint],
	[RELEASE_STATEMENT, releaseSavepoint],
	[ROLLBACK_TO_STATEMENT, rollbackToSavepoint],
];

/**
 * SAVEPOINT bookkeeping for the recorder. `ROLLBACK TO SAVEPOINT` reverts every
 * `SET LOCAL` issued after the savepoint (Postgres semantics), so the recorded
 * ceiling must revert with it: SAVEPOINT pushes the current ceiling, RELEASE
 * pops (a `SET LOCAL` survives a RELEASE), ROLLBACK TO restores the snapshot
 * (the savepoint itself survives). The COMMIT-ONLY queue follows the same
 * stack: a ROLLBACK TO drops the actions queued after its savepoint, a RELEASE
 * keeps them. A ROLLBACK TO the recorder cannot pair with a savepoint it saw
 * makes the ceiling UNKNOWN (null — never mapped) and the queue uncertain
 * (unpairedRollbackTo). The deferred (cache-clear) queue is NOT truncated: it
 * replays on rollback by design, and over-invalidation is harmless.
 */
function recordSavepointStatement(handle: TransactionHandle, text: string): void {
	if (!/\b(SAVEPOINT|RELEASE|ROLLBACK)\b/i.test(text)) return;
	const statement = savepointStatementOf(text);
	if (statement !== null) {
		SAVEPOINT_HANDLERS[statement.handler]?.[1](handle, statement.name);
		return;
	}
	if (ANY_ROLLBACK_TO.test(text)) unpairedRollbackTo(handle);
}

/**
 * Which SAVEPOINT_HANDLERS entry `text` is (SAVEPOINT / RELEASE / ROLLBACK TO)
 * and the savepoint's canonical name, or null. Exported for its differential
 * against the retired `\s*;?\s*$`-suffixed regexes (redos_timing_proofs_ops_native).
 */
export function savepointStatementOf(text: string): { handler: number; name: string } | null {
	const body = withoutStatementTerminator(stripLeadingComments(text).trim());
	for (const [handler, [pattern]] of SAVEPOINT_HANDLERS.entries()) {
		const match = pattern.exec(body);
		if (match !== null) return { handler, name: savepointName(match) };
	}
	return null;
}

/**
 * The transaction lane's wrapper around one already-tapped statement: time it,
 * type a fired ceiling (against the handle's CURRENT ceiling), and feed the
 * recorder (savepoints, then `statement_timeout` directives) once the statement
 * has succeeded. `run` carries the observeStatement call, so the tap is visible
 * at the trap's call site (query_tap_tripwire).
 */
async function onTransactionLane<T>(
	handle: TransactionHandle,
	text: string,
	run: () => Promise<T>,
): Promise<T> {
	// STICKY ABORT: the unit's one-shot cancel reaches only the statement running
	// when it fires; this door keeps any LATER statement from being sent at all.
	handle.signal?.throwIfAborted();
	const startedAt = performance.now();
	try {
		const result = await run();
		recordSavepointStatement(handle, text);
		recordTimeoutDirective(handle, text);
		return result;
	} catch (error) {
		noteStaleStatement(error, handle.pool);
		throw typedFailure(error, 'transaction', handle.ceilingMs, performance.now() - startedAt);
	}
}

/** Feed a statement's `statement_timeout` directive (if any) into the handle. */
function recordTimeoutDirective(handle: TransactionHandle, text: string): void {
	const directive = readStatementTimeoutDirective(text);
	if (directive === undefined) return;
	handle.ceilingMs = directive === 'default' ? handle.laneCeilingMs : directive;
	// Only an EXPLICIT 0 lifts a request-lane transaction for the scope: DEFAULT
	// restores the configured ceiling, whatever it reads today.
	handle.liftedLocally = directive === 0;
}

/**
 * Run ONE deliberately long, NON-TRANSACTIONAL maintenance statement with no
 * statement ceiling — REINDEX / VACUUM / DROP INDEX CONCURRENTLY on a
 * production-scale table (WC-055). Routed by its lock class
 * (nonTransactionalLockClass):
 *  - WEAK (CONCURRENTLY, plain VACUUM / ANALYZE): the non-transactional lane
 *    (getNonTransactionalLane: startup `statement_timeout` 0, NO lock bound, the
 *    maintenance gate, and an identity the shutdown cancel spares — a cancelled
 *    CONCURRENTLY build is not rolled back, it leaves an invalid index behind);
 *  - STRONG (`REINDEX TABLE`, `VACUUM FULL`, …): the maintenance pool as an
 *    autocommit statement — startup `statement_timeout` 0 AND its startup
 *    `lock_timeout` MAINTENANCE_LOCK_TIMEOUT. A lock wait past the bound gives
 *    up (nothing applied: these statements are atomic), is retried after each
 *    of `options.lockRetryDelaysMs` (default 1s/2s/4s/8s — no lock is queued
 *    during a delay, so the readers behind it run), and escapes as the typed
 *    503 `db.lock_timeout`. Shutdown cancels it like any maintenance statement;
 *    it rolls back cleanly.
 *  Gate: test/unit/maintenance_nontx_lock_bound_native.test.ts.
 *
 * Before PERF-11 this cleared the GUC with a session `SET` on a reserved
 * connection and `RESET` it before release — correct only as long as every
 * path remembered the RESET. Now no GUC is ever mutated: the statement simply
 * runs on a connection that was born unbounded.
 *
 * Refused inside a transaction: its statements (VACUUM, CONCURRENTLY) cannot
 * run in one. NOT for anything request-driven: a statement that can run
 * unbounded on demand is exactly what the ceiling exists to prevent.
 */
export async function runWithoutStatementTimeout(
	statement: string,
	params: (string | number | null)[] = [],
	options: { lockRetryDelaysMs?: readonly number[] } = {},
): Promise<unknown[]> {
	if (transactionStore.getStore() !== undefined) {
		throw new DedaloError('internal.invariant', {
			message:
				'postgres: runWithoutStatementTimeout was called inside a transaction — its statements ' +
				'(VACUUM, CONCURRENTLY) cannot run in one. Call it outside the transaction.',
		});
	}
	refuseSessionState(statement);
	const run = (lane: PoolLane) =>
		runOnPool(
			lane,
			async (target) => (await target.unsafe(statement, params)) as unknown[],
			describeText(statement),
		);
	if (nonTransactionalLockClass(statement) === 'weak') return run(getNonTransactionalLane());
	return retryOnLockNotAvailable(
		() => run(getMaintenanceLane()),
		options.lockRetryDelaysMs ?? STRONG_LOCK_RETRY_DELAYS_MS,
		(attempt, delayMs) => {
			console.warn(
				`[maintenance] strong-lock statement waited past its lock bound (attempt ${attempt}); retrying in ${delayMs}ms`,
			);
		},
	).catch((error: unknown) => {
		throw typedMaintenanceLockWait(error);
	});
}

/**
 * The ambient transaction connection for the current async context, if any.
 *
 * PHP runs each request on ONE pinned connection, so a value written earlier in
 * a request is visible to a read later in the SAME request. Bun's pool hands a
 * possibly-different connection to every query, so an in-flight transaction's
 * uncommitted writes would be invisible to a subsequent pooled read (they live
 * on the reserved tx connection). We reproduce PHP's one-connection semantics
 * with AsyncLocalStorage: `withTransaction` stashes the reserved tx handle here,
 * and the exported `sql` proxy (below) transparently routes every query to it.
 * Nothing outside this module reads the store — request identity never leaks
 * into it (spec §4); it holds a connection handle for the current tx plus the
 * tx-scoped memo (getTransactionMemo), never identity.
 */
interface TransactionHandle {
	executor: SQL;
	/** The pool generation the transaction BEGAN on (POOL GENERATIONS). */
	readonly pool: PoolGeneration;
	/**
	 * S2-14 fail-loud expiry: flipped in withTransaction's finally, AFTER the
	 * transaction settles. A continuation leaked from inside the callback (an
	 * unawaited promise, a setTimeout — the ALS store propagates to all of
	 * them) that issues a query later would otherwise run on the RELEASED tx
	 * connection with timing-dependent results (reproduced: a thrown statement
	 * that still auto-committed). With the flag set, activeTransaction() throws
	 * deterministically and the query is never sent.
	 */
	expired: boolean;
	/**
	 * The statement ceiling this transaction's statements run under (ms): the
	 * pool's at BEGIN (0 on the maintenance pool), then whatever a recorded
	 * `SET LOCAL statement_timeout` made it. `null` = changed in a way the
	 * recorder could not parse — unknown, so a 57014 is never mapped.
	 */
	ceilingMs: number | null;
	/** The pool lane's own ceiling — what `SET LOCAL statement_timeout = DEFAULT` restores. */
	readonly laneCeilingMs: number;
	/** The lane the transaction BEGAN on (withUnboundedStatements keys its refusal on it). */
	readonly lane: PoolLane['name'];
	/** A recorded `SET LOCAL statement_timeout = 0` (explicit — never DEFAULT) is in force. */
	liftedLocally: boolean;
	/**
	 * Savepoints the recorder saw, oldest first, each with the ceiling in force
	 * when it was taken and the commit-only queue's length then — `ROLLBACK TO`
	 * restores the first and truncates the queue to the second (see
	 * recordSavepointStatement).
	 */
	savepoints: {
		name: string;
		ceilingMs: number | null;
		liftedLocally: boolean;
		commitActions: number;
		preDrainActions: number;
	}[];
	/** This transaction's commit-only queue (see commitActionStore). */
	readonly commitQueue: CommitActionQueue;
	/** An unpaired ROLLBACK TO ran: which commit actions it undid is unknown. */
	commitQueueUncertain: boolean;
	/**
	 * The caller's abort signal (the maintenance unit's): once it fires, NO new
	 * statement is sent on this transaction — a script that never polls it is
	 * stopped at its next statement, not after it.
	 */
	readonly signal: AbortSignal | undefined;
	/**
	 * Transaction-scoped memo (see getTransactionMemo): derived-data snapshots
	 * whose lifetime is exactly this transaction's span. Lazily created; dies
	 * with the handle. Keyed by module-owned symbols so entries can never
	 * collide across subsystems.
	 */
	memo?: Map<symbol, unknown>;
}

const transactionStore = new AsyncLocalStorage<TransactionHandle>();

/**
 * Deferred post-transaction actions for the current async context (S1-14
 * hardening). Shared-cache clears fired INSIDE a transaction are unsafe on
 * both edges: a concurrent request could repopulate the cleared entry from
 * committed-but-about-to-be-stale state before COMMIT, and any future in-tx
 * cached read of tx-written rows would leak uncommitted data process-wide.
 * Cache owners therefore queue their clears here (via `deferPostTransaction`)
 * and `withTransaction` replays the queue in its finally — after COMMIT and
 * after ROLLBACK alike (over-invalidation is harmless; a skipped replay is
 * not).
 */
interface DeferredActionQueue {
	actions: Array<() => void>;
	/** True after the queue has been replayed — late pushes must run inline. */
	closed: boolean;
}

const deferredActionStore = new AsyncLocalStorage<DeferredActionQueue>();

/**
 * COMMIT-ONLY actions for the current async context (W12, 2026-08-02 — the
 * observer-cascade prerequisite). The deferred queue above is the WRONG lane
 * for side effects that must track the transaction's OUTCOME: it replays on
 * ROLLBACK too (correct for cache clears, catastrophic for mirror writes),
 * its actions are `() => void` (an async action's rejection would be an
 * unhandled promise), and callers cannot tell the two intents apart. This
 * SEPARATE lane runs its actions ONLY after a successful COMMIT, awaits each
 * one (async supported; a rejection is logged and the remainder still
 * drains), and drains in withTransaction's finally OUTSIDE the
 * transactionStore context — so the actions run with NO ambient transaction
 * (they may open their own via withTransaction) and after the pool slot is
 * released. On ROLLBACK the queue is discarded wholesale.
 */
interface CommitActionQueue {
	preDrain: Array<() => void>;
	actions: Array<() => void | Promise<void>>;
	/**
	 * Run ONCE after every action, whatever the savepoints undid (registerCommitTail):
	 * each closes over what the actions left, and finds nothing to do when they left nothing.
	 */
	tail: Map<symbol, () => void | Promise<void>>;
	/** True once the queue's fate is decided — late registrations must be run
	 * by the caller itself (registerCommitAction returns false). */
	closed: boolean;
}

const commitActionStore = new AsyncLocalStorage<CommitActionQueue>();

/**
 * Queue `action` to run ONLY IF the ambient transaction COMMITS. Returns
 * false when no transaction is active (or the ambient queue already drained —
 * a leaked continuation): the caller then owns the action and must run it
 * itself. Contrast deferPostTransaction, which replays on rollback too and is
 * for idempotent cache invalidation only — never for writes.
 */
/**
 * Queue a synchronous pre-drain mark (SEC7-109) to run ONLY IF the ambient
 * transaction COMMITS, truncated on savepoint rollback, and ALWAYS drained
 * before any commit action in `queue.actions` runs.
 */
export function registerCommitMark(action: () => void): boolean {
	const queue = commitActionStore.getStore();
	if (queue === undefined || queue.closed) return false;
	queue.preDrain.push(action);
	return true;
}

export function registerCommitAction(action: () => void | Promise<void>): boolean {
	const queue = commitActionStore.getStore();
	if (queue === undefined || queue.closed) return false;
	queue.actions.push(action);
	return true;
}

/**
 * {@link registerCommitAction}, at most ONCE per transaction for `key` — while
 * that registration is still QUEUED: a savepoint rollback that truncated it
 * (rollbackToSavepoint) lets the next call register again, so a group action
 * never outlives, nor is lost with, the writes that asked for it. O(1): the
 * transaction memo keeps the action and its queue position (RCY-236 — the
 * obligation ledger's per-transaction group actions). Returns
 * registerCommitAction's answer (false: no transaction, or a closed lane).
 */
export function registerCommitActionOnce(key: symbol, action: () => void | Promise<void>): boolean {
	const queue = commitActionStore.getStore();
	if (queue === undefined || queue.closed) return false;
	const memo = getTransactionMemo();
	const held = memo?.get(key) as QueuedOnce | undefined;
	if (held !== undefined && queue.actions[held.index] === held.action) return true;
	queue.actions.push(action);
	memo?.set(key, { action, index: queue.actions.length - 1 } satisfies QueuedOnce);
	return true;
}

/**
 * Queue `action` to run once, after EVERY commit action of the transaction has
 * run (one per `key`; the first registration stands). It carries no state of its
 * own: a savepoint rollback does not withdraw it, so it must be a no-op when the
 * actions before it left nothing — the obligation ledger hands the operation's
 * deferred recomputes to ONE background job here. False: no transaction, or a
 * closed lane.
 */
export function registerCommitTail(key: symbol, action: () => void | Promise<void>): boolean {
	const queue = commitActionStore.getStore();
	if (queue === undefined || queue.closed) return false;
	if (!queue.tail.has(key)) queue.tail.set(key, action);
	return true;
}

/**
 * How many actions the ambient transaction holds queued on each post-transaction
 * lane — undefined outside one. A read for the gates that bound what a bulk
 * transaction keeps in memory (RCY-236: obligation_ledger_bounded_native).
 */
export function pendingTransactionActions(): { commit: number; deferred: number } | undefined {
	const commit = commitActionStore.getStore();
	const deferred = deferredActionStore.getStore();
	if (commit === undefined || deferred === undefined) return undefined;
	return { commit: commit.actions.length, deferred: deferred.actions.length };
}

/** A once-registration's queued action and where it sits (registerCommitActionOnce). */
interface QueuedOnce {
	action: () => void | Promise<void>;
	index: number;
}

/** The ambient tx handle, undefined when none; THROWS when it has expired (S2-14). */
function activeTransaction(): TransactionHandle | undefined {
	const handle = transactionStore.getStore();
	if (handle === undefined) return undefined;
	if (handle.expired) {
		throw new DedaloError('internal.invariant', {
			message:
				'postgres: ambient transaction handle has EXPIRED — a continuation leaked past ' +
				'withTransaction (unawaited promise/timer started inside the callback) tried to ' +
				'query after COMMIT/ROLLBACK. The query was NOT sent. Await every async operation ' +
				'inside the transaction callback (S2-14).',
		});
	}
	return handle;
}

/**
 * Queue `action` to run after the ambient transaction settles (COMMIT or
 * ROLLBACK). Returns false when no transaction is active OR the ambient
 * queue has already been replayed (a leaked continuation) — the caller must
 * then run the action itself. Actions must be synchronous and must not throw
 * for correctness (a throw is logged and swallowed so the remaining queue
 * still drains).
 */
export function deferPostTransaction(action: () => void): boolean {
	const queue = deferredActionStore.getStore();
	if (queue === undefined || queue.closed) return false;
	queue.actions.push(action);
	return true;
}

/**
 * The database handle used everywhere in the codebase.
 *
 * It is a Proxy over the pool that, on EVERY use, resolves to the ambient
 * transaction connection when one is active (see transactionStore), else to
 * the current POOL LANE — the request pool, or the maintenance pool inside
 * `withUnboundedStatements`. This makes every existing call site — the
 * tagged-template form `sql`...`` and the `sql.unsafe(...)` form —
 * transparently transactional inside `withTransaction` and transparently
 * unbounded inside the scope, with zero signature changes. The `apply` trap
 * handles the tagged-template call; the `get` trap forwards `.unsafe`,
 * `.begin`, etc. (bound to the live executor so `this` is correct).
 */
export const sql: SQL = new Proxy(pool, {
	apply(_target, _thisArg, argumentsList) {
		// Tagged-template call: sql`SELECT ... ${value}`.
		const handle = activeTransaction();
		const text = templateText(argumentsList);
		const describe = describeTemplate(argumentsList);
		refuseSessionState(text);
		if (handle !== undefined) {
			// Ambient tx connection: already holds its pool slot — no gate. It IS
			// measured though (OPS-13): before the tap this branch returned the
			// executor's lazy query object raw and untimed, which is why the whole
			// write path was invisible to DEDALO_SLOW_QUERY_MS. Awaiting the query
			// here changes nothing for callers — every call site awaits the result
			// and none chains a lazy-query method (.simple()/.values()/.execute()/
			// .raw()) on it, pinned by query_tap_tripwire.
			const executor = handle.executor;
			return onTransactionLane(handle, text, () =>
				observeStatement('transaction', describe, async () =>
					(executor as unknown as (...args: unknown[]) => Promise<unknown>)(...argumentsList),
				),
			);
		}
		return runOnPool(
			currentPoolLane(),
			async (target) =>
				(target as unknown as (...args: unknown[]) => Promise<unknown>)(...argumentsList),
			describe,
		);
	},
	get(_target, property, _receiver) {
		const handle = activeTransaction();
		if (property === 'unsafe') {
			if (handle === undefined) {
				const lane = currentPoolLane();
				return (query: string, params?: unknown[]) => {
					refuseSessionState(query);
					return runOnPool(
						lane,
						async (target) => target.unsafe(query, params as never),
						describeText(query),
					);
				};
			}
			const executor = handle.executor;
			return (query: string, params?: unknown[]) => {
				refuseSessionState(query);
				return onTransactionLane(handle, query, () =>
					observeStatement('transaction', describeText(query), async () =>
						executor.unsafe(query, params as never),
					),
				);
			};
		}
		return forwardProperty(handle, property);
	},
}) as unknown as SQL;

/**
 * The Bun SQL METHODS the shared handle forwards as they are: value builders that
 * take no connection. Every other method — `begin`/`transaction`/`savepoint`,
 * the distributed-transaction family, `file`, `listen`/`notify`, `connect`,
 * `close`/`end`, the dispose symbols, and whatever a future Bun adds — takes a
 * connection (or closes the process pool) OUTSIDE the doors above: no acquire
 * slot, no session-SET refusal, no recorder, no 57014 typing, and inside the
 * unbounded scope a silent move to the maintenance pool. So they are REFUSED
 * (an allowlist, not a denylist: a new Bun member is refused until someone
 * decides it is connection-free). The doors: `sql`…``/`sql.unsafe` for a
 * statement, `withTransaction` for a transaction, `sql.reserve()` for a
 * caller-owned connection, `closeDatabasePool` to close.
 */
const CONNECTION_FREE_METHODS: ReadonlySet<PropertyKey> = new Set<PropertyKey>(['array']);

/** Every `sql.<property>` but `unsafe`: the reserve door, a connection-free member, else refused. */
function forwardProperty(handle: TransactionHandle | undefined, property: PropertyKey): unknown {
	if (property === 'reserve') return reserveObserved;
	const executor = handle?.executor ?? currentPoolLane().generation.pool;
	const value = (executor as unknown as Record<PropertyKey, unknown>)[property];
	if (typeof value !== 'function') return value;
	if (CONNECTION_FREE_METHODS.has(property)) return value.bind(executor);
	return refusedMember(property);
}

/** A stand-in for a connection-taking `sql` member: calling it throws, loudly. */
function refusedMember(property: PropertyKey): () => never {
	return () => {
		throw new DedaloError('internal.invariant', {
			message:
				`postgres: sql.${String(property)}() takes a database connection outside the pool's ` +
				'doors (acquire gate, session-SET refusal, ceiling typing). Use withTransaction for a ' +
				'transaction, sql.reserve() for a caller-owned connection, sql`…`/sql.unsafe for a ' +
				'statement, closeDatabasePool to close.',
			coordinates: { member: String(property) },
		});
	};
}

/**
 * `sql.reserve()` — a connection held for a caller-owned span (a session-level
 * advisory lock, a GUC that must not ride the pool, a lock holder). It TAKES A
 * GATE SLOT from its pool (see the POOL ACQUIRE GATE rule) until `release()` —
 * which is wrapped to free the slot exactly once — and its statements go
 * through the query tap. Inside `withUnboundedStatements` it reserves from the
 * maintenance pool. The reserved lane is caller-owned: session SET is allowed
 * there, and a 57014 on it is never typed (install/db/migrate.ts reads the raw
 * errno to tell a stopped online run); text the database cannot store is the
 * typed 400 of every lane (RDA-628: an export's selection runs here).
 *
 * Reserving INSIDE an ambient transaction is refused: a second connection sees
 * none of the transaction's uncommitted writes, so the caller would silently
 * read a pre-transaction world (and could deadlock against its own row locks).
 * No caller does it today; this makes sure none starts by accident.
 */
async function reserveObserved(): Promise<SQL> {
	if (transactionStore.getStore() !== undefined) {
		throw new DedaloError('internal.invariant', {
			message:
				'postgres: sql.reserve() was called inside an ambient transaction. A reserved ' +
				"connection is a SECOND connection: it sees none of the transaction's uncommitted " +
				'writes and can block on its row locks. Issue the statement through `sql` (it is ' +
				'already pinned to the transaction), or move the reserved work outside the ' +
				'transaction with runDetachedFromTransaction.',
		});
	}
	const lane = currentPoolLane();
	await lane.gate.acquire();
	const target = holdPool(lane);
	let reserved: SQL;
	try {
		reserved = (await target.pool.reserve()) as unknown as SQL;
	} catch (error) {
		releasePool(lane, target);
		lane.gate.release();
		throw error;
	}
	let released = false;
	const releaseSlotOnce = () => {
		if (released) return;
		released = true;
		releasePool(lane, target);
		lane.gate.release();
	};
	return wrapReservedForTap(reserved, releaseSlotOnce, target);
}

/**
 * The reserved handle, wrapped so its statements are timed and tapped, and its
 * release frees the gate slot (once). Timing ONLY: the slot is held for the
 * reservation's span, so this must never route through runOnPool.
 */
function wrapReservedForTap(
	reserved: SQL,
	releaseSlotOnce: () => void,
	owner: PoolGeneration,
): SQL {
	const stale = (error: unknown): never => {
		noteStaleStatement(error, owner);
		throw unstorableTextFailure(error, 'reserved') ?? error;
	};
	return new Proxy(reserved, {
		apply(_target, _thisArg, argumentsList) {
			return observeStatement('reserved', describeTemplate(argumentsList), async () =>
				(reserved as unknown as (...args: unknown[]) => Promise<unknown>)(...argumentsList),
			).catch(stale);
		},
		get(_target, property, _receiver) {
			if (property === 'unsafe') {
				return (query: string, params?: unknown[]) =>
					observeStatement('reserved', describeText(query), async () =>
						reserved.unsafe(query, params as never),
					).catch(stale);
			}
			const value = (reserved as unknown as Record<PropertyKey, unknown>)[property];
			if (typeof value !== 'function') return value;
			return RELEASING_MEMBERS.has(property)
				? releasingMember(value as (...args: unknown[]) => unknown, reserved, releaseSlotOnce)
				: value.bind(reserved);
		},
	}) as unknown as SQL;
}

/** The members that hand a reserved connection back (each frees the gate slot, once). */
const RELEASING_MEMBERS: ReadonlySet<PropertyKey> = new Set<PropertyKey>([
	'release',
	Symbol.dispose,
	Symbol.asyncDispose,
]);

/** `member` bound to `reserved`, freeing the gate slot after it runs (even when it throws). */
function releasingMember(
	member: (...args: unknown[]) => unknown,
	reserved: SQL,
	releaseSlotOnce: () => void,
): (...args: unknown[]) => unknown {
	return (...args: unknown[]) => {
		try {
			return member.apply(reserved, args);
		} finally {
			releaseSlotOnce();
		}
	};
}

/**
 * Run `work` inside a single database transaction (BEGIN … COMMIT/ROLLBACK on
 * ONE reserved connection). Every query issued through the exported `sql` while
 * `work` runs — directly or in any awaited helper — is pinned to that
 * connection, so in-transaction reads see in-transaction writes, exactly like
 * PHP's per-request connection. A throw rolls the whole transaction back.
 *
 * The connection comes from the current pool lane: inside
 * `withUnboundedStatements` the transaction BEGINs on the maintenance pool and
 * its ceiling is 0.
 *
 * Nesting: an inner `withTransaction` reuses the ambient transaction (no nested
 * BEGIN, no savepoint) — the outer commit/rollback is authoritative. This keeps
 * composed mutation helpers (each defensively wrapping their own writes) from
 * fragmenting one logical operation into independent transactions.
 */
function drainDeferredActions(queue: DeferredActionQueue): void {
	queue.closed = true;
	// Replay the deferred cache clears AFTER the transaction has settled
	// (see deferredActionStore) — on rollback too, harmless by design.
	for (const action of queue.actions) {
		try {
			action();
		} catch (error) {
			reportDegraded('db', 'deferred_action_failed', error);
		}
	}
}

async function drainCommitActions(commitQueue: CommitActionQueue): Promise<void> {
	for (const mark of commitQueue.preDrain) {
		try {
			mark();
		} catch (error) {
			reportDegraded('tx_runtime', 'commit_predrain_mark_failed', error);
		}
	}
	for (const action of [...commitQueue.actions, ...commitQueue.tail.values()]) {
		try {
			await runOutsideRequestBudget(action);
		} catch (error) {
			reportDegraded('db', 'commit_action_failed', error);
		}
	}
}

export async function withTransaction<T>(
	work: () => Promise<T>,
	options: { signal?: AbortSignal } = {},
): Promise<T> {
	const ambient = transactionStore.getStore();
	if (ambient !== undefined) {
		// Already inside a transaction — join it (single-connection guarantee
		// holds; the OUTER withTransaction owns the deferred-action replay).
		return work();
	}
	const lane = currentPoolLane();
	const queue: DeferredActionQueue = { actions: [], closed: false };
	const commitQueue: CommitActionQueue = {
		preDrain: [],
		actions: [],
		tail: new Map(),
		closed: false,
	};
	let handle: TransactionHandle | null = null;
	// COMMIT means pool.begin RESOLVED (Bun issues the COMMIT before resolving;
	// a thrown work callback or a failed COMMIT both reject) — the flag decides
	// whether the commit-only lane drains or is discarded.
	let committed = false;
	// The transaction owns ONE pool slot for its whole span (see the acquire
	// gate above); its inner queries route onto the reserved connection and
	// bypass the gate. A caller's `signal` (the maintenance unit's abort) ends
	// the wait for that slot too — a stopped run never sits in the queue.
	await lane.gate.acquire(options.signal);
	const target = holdPool(lane);
	try {
		const result = (await target.pool.begin(async (transaction: SQL) => {
			const opened: TransactionHandle = {
				executor: transaction,
				pool: target,
				expired: false,
				ceilingMs: lane.ceilingMs,
				laneCeilingMs: lane.ceilingMs,
				lane: lane.name,
				liftedLocally: false,
				savepoints: [],
				commitQueue,
				commitQueueUncertain: false,
				signal: options.signal,
			};
			handle = opened;
			return transactionStore.run(opened, () =>
				deferredActionStore.run(queue, async () => {
					const result = await commitActionStore.run(commitQueue, work);
					refuseUncertainCommitQueue(opened);
					return result;
				}),
			);
		})) as T;
		committed = true;
		return result;
	} finally {
		releasePool(lane, target);
		lane.gate.release();
		// S2-14: expire the ambient handle FIRST — from here on, any leaked
		// continuation that tries to query throws instead of running on the
		// released connection.
		if (handle !== null) {
			(handle as TransactionHandle).expired = true;
		}
		drainDeferredActions(queue);
		// COMMIT-ONLY lane (W12): drains here — outside transactionStore.run,
		// so actions see NO ambient transaction and their queries hit the pool
		// (or their own withTransaction) — and ONLY when the COMMIT succeeded.
		// On rollback the queue is discarded: a commit action is by contract a
		// side effect OF the committed state (observer cascade hops, mirror
		// writes) and must never fire for state that does not exist.
		// Each action is awaited: async actions are first-class, a rejection is
		// logged and the remainder still drains (never an unhandled rejection).
		// OUTSIDE the request's work budget (request_budget.ts): the write it
		// follows has COMMITTED, so a budget refusal here could only leave the
		// committed state's mirrors stale — never undo the write.
		commitQueue.closed = true;
		if (committed) await drainCommitActions(commitQueue);
	}
}

/**
 * Before COMMIT: a transaction whose savepoint history the recorder could not
 * pair (unpairedRollbackTo) and that still queues commit-only actions is rolled
 * back loudly — some of those actions may belong to undone state.
 */
function refuseUncertainCommitQueue(handle: TransactionHandle): void {
	if (
		!handle.commitQueueUncertain ||
		(handle.commitQueue.actions.length === 0 && handle.commitQueue.preDrain.length === 0)
	) {
		return;
	}
	throw new DedaloError('internal.invariant', {
		message:
			'postgres: a ROLLBACK TO the recorder could not pair with a SAVEPOINT ran in a ' +
			'transaction that queues commit-only actions — which of them the rollback undid is ' +
			'unknown, so the transaction is rolled back. Issue SAVEPOINT / ROLLBACK TO SAVEPOINT ' +
			'as single statements.',
		coordinates: { commit_actions: handle.commitQueue.actions.length },
	});
}

/** What a maintenance transaction's work is handed. */
export interface MaintenanceTransactionContext {
	/** The caller's abort signal (undefined when none was given). */
	signal: AbortSignal | undefined;
	/**
	 * This attempt's transaction id (`pg_current_xact_id()`, xid8 text) — what
	 * `pg_xact_status` answers for after a failure whose outcome the caller did
	 * not decide itself (a connection lost during COMMIT).
	 */
	xid: string | undefined;
	/**
	 * Call between steps: throws when the run was aborted, and when the
	 * transaction id changed — a COMMIT slipped through a step (the atomic unit
	 * would silently have become two).
	 */
	checkpoint: () => Promise<void>;
}

/**
 * ONE atomic maintenance unit (OPS-6) — the shape install/db/migrate.ts's
 * applyMigration + applyWithLockRetry proved: a transaction on the maintenance
 * pool (unbounded), with
 *  1. `SET LOCAL lock_timeout = <opts.lockTimeout>` then
 *     `SET LOCAL statement_timeout = 0` (deliberately redundant with the pool's
 *     startup 0 — it mirrors migrate.ts and survives a routing regression);
 *  2. the backend pid + `xact_start` (the cancel target) and the xid (the
 *     checkpoint's COMMIT detector, and `context.xid` — what a caller asks
 *     `pg_xact_status` about after a failure it did not decide);
 *  3. an ABORT LISTENER: `opts.signal` firing cancels the running statement
 *     with `pg_cancel_backend`, guarded by `xact_start` so it can never hit a
 *     later transaction on that backend; the cancel is sent on a short-lived
 *     DEDICATED connection (sendCancel), so it can starve behind neither pool —
 *     and a run still WAITING for its maintenance slot leaves the queue at once
 *     (the signal reaches the acquire gate). The cancel is one-shot (it reaches
 *     only the statement running when it lands); the abort is STICKY at the
 *     statement door — the transaction carries the signal, and no statement is
 *     sent on it after the abort (onTransactionLane);
 *  4. the whole unit retried on a lock timeout (55P03) after each of
 *     `opts.lockRetryDelaysMs` (default 1s/2s/4s/8s); `opts.onLockRetry` is told
 *     of each discarded attempt (the update engine writes it to update.log, so
 *     a log never shows a rolled-back attempt's steps as if they had landed).
 * Refused inside an ambient transaction (the unit must own its COMMIT).
 */
export async function withMaintenanceTransaction<T>(
	work: (context: MaintenanceTransactionContext) => Promise<T>,
	options: {
		lockTimeout: string;
		signal?: AbortSignal;
		lockRetryDelaysMs?: readonly number[];
		onLockRetry?: (attempt: number, delayMs: number) => void;
	},
): Promise<T> {
	if (transactionStore.getStore() !== undefined) {
		throw new DedaloError('internal.invariant', {
			message:
				'postgres: withMaintenanceTransaction was called inside an ambient transaction — the ' +
				'maintenance unit must own its own BEGIN/COMMIT.',
		});
	}
	if (!/^\d+(\.\d+)?\s*(us|ms|s|min|h|d)?$/.test(options.lockTimeout)) {
		throw new DedaloError('internal.invariant', {
			message: 'postgres: withMaintenanceTransaction lockTimeout must be a Postgres duration',
			coordinates: { lock_timeout: options.lockTimeout },
		});
	}
	const signal = options.signal;
	return retryOnLockNotAvailable(
		() =>
			withUnboundedStatements(() =>
				withTransaction(() => runMaintenanceUnit(work, options.lockTimeout, signal), { signal }),
			),
		options.lockRetryDelaysMs ?? [1000, 2000, 4000, 8000],
		(attempt, delayMs) => {
			console.warn(
				`[maintenance] lock wait timed out (attempt ${attempt}); retrying the whole unit in ${delayMs}ms`,
			);
			options.onLockRetry?.(attempt, delayMs);
		},
		signal,
	);
}

/** The body of one maintenance transaction attempt (see withMaintenanceTransaction). */
async function runMaintenanceUnit<T>(
	work: (context: MaintenanceTransactionContext) => Promise<T>,
	lockTimeout: string,
	signal: AbortSignal | undefined,
): Promise<T> {
	await sql.unsafe(`SET LOCAL lock_timeout = '${lockTimeout}'`, []);
	await sql.unsafe('SET LOCAL statement_timeout = 0', []);
	const backend = await readCancelTarget(sql);
	const readXid = async () =>
		((await sql.unsafe('SELECT pg_current_xact_id()::text AS xid', [])) as { xid: string }[])[0]
			?.xid;
	const xid = await readXid();
	signal?.throwIfAborted();
	const cancelRunningStatement = () => {
		if (backend === undefined) return;
		void cancelBackendStatement(backend, 'maintenance abort');
	};
	signal?.addEventListener('abort', cancelRunningStatement, { once: true });
	try {
		return await work({
			signal,
			xid,
			checkpoint: async () => {
				signal?.throwIfAborted();
				const now = await readXid();
				if (now !== xid) throw transactionEndedMidUnit(String(xid), String(now));
			},
		});
	} finally {
		// Before COMMIT: a late abort must never cancel the COMMIT itself.
		signal?.removeEventListener('abort', cancelRunningStatement);
	}
}

/** The checkpoint's marker for a transaction that ended mid-unit (isTransactionEndedMidUnit). */
const XACT_CHANGED_RULE = 'xact_changed';

/**
 * The checkpoint's verdict when the transaction id changed mid-unit: a
 * statement ENDED the unit's transaction, so what ran before it is COMMITTED
 * (or rolled back — a ROLLBACK) and what ran after it autocommitted. The pool
 * refuses transaction control before it is sent (refuseSessionState), so this
 * is defense in depth; its caller must NEVER report it as a rollback
 * (isTransactionEndedMidUnit).
 */
export function transactionEndedMidUnit(xidBefore: string, xidNow: string): DedaloError {
	return new DedaloError('internal.invariant', {
		message:
			'postgres: the maintenance transaction id changed mid-unit — a statement ended the ' +
			'transaction (COMMIT/ROLLBACK slipped through a step); what ran before it is not undone.',
		coordinates: { rule: XACT_CHANGED_RULE, xid_before: xidBefore, xid_now: xidNow },
	});
}

/** Whether `error` is the checkpoint's transactionEndedMidUnit verdict. */
export function isTransactionEndedMidUnit(error: unknown): error is DedaloError {
	return error instanceof DedaloError && error.coordinates?.rule === XACT_CHANGED_RULE;
}

/**
 * Run `work` OUTSIDE any ambient transaction context — the inverse of the
 * S2-14 expiry guard, for the one case where a leaked continuation is not a bug
 * but the design: a DETACHED BACKGROUND JOB.
 *
 * `mediaJobs.submit` is called synchronously from a request handler, so the
 * worker it schedules inherits that request's AsyncLocalStorage stores. If the
 * handler ran inside `withTransaction`, the job would still hold the tx handle
 * minutes later, when the request has long since committed and the handle is
 * `expired` — its first query would then throw the S2-14 error instead of
 * running on the pool. A job outlives its submitter by construction; it must
 * therefore own no part of the submitter's connection state.
 *
 * Exits ALL FIVE stores: the tx handle (queries route to the pool), the
 * deferred queue (a job's cache clears must fire on their own, not be appended
 * to a queue that has already been replayed), the commit-only lane (a
 * detached job's registerCommitAction must return false — run inline — never
 * append to a queue whose fate was decided long ago) and the unbounded scope
 * (a job never inherits a lift; one that must be unbounded declares its own
 * withUnboundedStatements). And it leaves the submitting REQUEST's work budget
 * (api/request_budget.ts): a job must not charge, nor read the memo of, a
 * request that has already answered.
 */
export function runDetachedFromTransaction<T>(work: () => T): T {
	return runOutsideRequestBudget(() =>
		transactionStore.exit(() =>
			deferredActionStore.exit(() => commitActionStore.exit(() => ceilingLiftStore.exit(work))),
		),
	);
}

/**
 * The TRANSACTION-SCOPED memo for the current async context, or undefined when
 * no transaction is ambient. For caches that must NOT seed a process-wide
 * store from inside a transaction (S1-14: an in-tx build may observe
 * uncommitted rows) but should not rebuild on every in-tx call either: the
 * memo lives exactly as long as the transaction, so nothing uncommitted ever
 * crosses the tx boundary. Introduced 2026-08-02 for the observer subscription
 * registry (a cold-cache import ran one full registry build per component save
 * inside the per-row import transaction). Keys are module-owned symbols.
 * Nested withTransaction joins the ambient handle, so inner scopes share the
 * outer memo — correct, since they share the same uncommitted read view.
 */
export function getTransactionMemo(): Map<symbol, unknown> | undefined {
	const handle = transactionStore.getStore();
	if (handle === undefined) return undefined;
	handle.memo ??= new Map();
	return handle.memo;
}

/**
 * True when the current async context is inside a `withTransaction` block.
 * NOTE an EXPIRED handle (a leaked continuation, S2-14) still reports true:
 * guards keyed on this stay on the transactional path and the next query
 * fails loud in activeTransaction() — returning false would silently reroute the
 * leaked writes onto the pool, outside any transaction.
 */
export function isInTransaction(): boolean {
	return transactionStore.getStore() !== undefined;
}

/**
 * Run `work` under a SAVEPOINT of the ambient transaction: on success the
 * savepoint is RELEASED (the work stays part of the transaction, its fate the
 * outer COMMIT/ROLLBACK's); on a throw everything `work` wrote is undone with
 * `ROLLBACK TO SAVEPOINT` — the rows, the `SET LOCAL` ceiling and the
 * commit-only actions it queued (the recorder pairs the statements, see
 * recordSavepointStatement) — and the error is RETHROWN: the caller decides
 * whether the transaction goes on. When the rollback itself fails (the
 * connection is gone) the ORIGINAL error is rethrown; the transaction is then
 * beyond repair and its owner's rollback is authoritative.
 *
 * The name is the handle's savepoint depth, so a nested call never shadows its
 * parent and sibling calls reuse one name (each released before the next).
 *
 * REFUSED outside a transaction (there is nothing to roll back to). STATED
 * LIMIT: a row INSERTED under a savepoint carries the SUBtransaction's xid as
 * xmin, so an xmin birth test (`bornInCurrentTransaction`, create_record.ts)
 * answers "not mine" for it — never decide a birth by xmin under this. The
 * create door does not: `createSectionRecord` (and so a save's
 * create-on-first-save) takes its birth from the insert statement itself, exact
 * under a savepoint (gate: rdf_import_execute_native, the MISSING caller).
 */
export async function withSavepoint<T>(work: () => Promise<T>): Promise<T> {
	const handle = activeTransaction();
	if (handle === undefined) {
		throw new DedaloError('internal.invariant', {
			message: 'withSavepoint: called outside a transaction (no savepoint to roll back to)',
		});
	}
	const name = `dedalo_savepoint_${handle.savepoints.length}`;
	await sql.unsafe(`SAVEPOINT ${name}`, []);
	try {
		const result = await work();
		await sql.unsafe(`RELEASE SAVEPOINT ${name}`, []);
		return result;
	} catch (error) {
		await undoToSavepoint(name).catch(() => {
			// swallow:cleanup original error is rethrown immediately below
		});
		throw error;
	}
}

/**
 * Run a BEST-EFFORT side job (a hook whose failure must never fail the write
 * that fired it) so a failed statement inside it cannot ABORT the ambient
 * transaction (RCX-310): under a transaction it runs in {@link withSavepoint}
 * (a failure rolls back only its own work; the transaction goes on), outside
 * one it runs bare. The error is still rethrown — the caller swallows/logs it.
 */
export async function withSavepointIfInTransaction<T>(work: () => Promise<T>): Promise<T> {
	return activeTransaction() === undefined ? work() : withSavepoint(work);
}

/**
 * The `SET LOCAL statement_timeout` value that puts `handle`'s recorded ceiling
 * (`previousMs`) back. DEFAULT restores the lane's own ceiling without
 * recording an explicit lift.
 */
function statementCeilingRestore(handle: TransactionHandle, previousMs: number): string {
	return previousMs === handle.laneCeilingMs && !handle.liftedLocally
		? 'DEFAULT'
		: String(previousMs);
}

/**
 * Run `work` under a STATEMENT BUDGET of `budgetMs` (a whole number of ms ≥ 1),
 * never above the ceiling already in force (0 = unbounded, so the budget
 * applies). `work` receives the ceiling actually applied.
 *
 *  - Outside a transaction: its own transaction, `SET LOCAL statement_timeout`.
 *  - Inside a caller's transaction (any lane — a maintenance transaction's 0 is
 *    tightened too): under a SAVEPOINT, `SET LOCAL` to the tighter value, then
 *    back to the recorded ceiling before the savepoint is released (a `SET
 *    LOCAL` survives RELEASE). On a throw the savepoint rollback restores the
 *    GUC and the recorder's ceiling, and the caller's transaction goes on.
 *    An UNKNOWN recorded ceiling (null) is refused — there is nothing exact to
 *    restore.
 *
 * Every SET LOCAL goes through the recorder, so a 57014 at the budget is typed
 * `db.statement_timeout` like any other ceiling. Gates:
 * statement_ceiling_scope_native (no ambient transaction: the request lane, an
 * unbounded scope's maintenance lane, the non-transactional lane refused under
 * it) and referenced_by_filter_native (inside a caller's transaction, via the
 * search executor).
 */
export async function withStatementBudget<T>(
	budgetMs: number,
	work: (appliedMs: number) => Promise<T>,
): Promise<T> {
	if (!Number.isInteger(budgetMs) || budgetMs < 1) {
		throw new DedaloError('internal.invariant', {
			message: `withStatementBudget: budgetMs must be a whole number of ms >= 1 (got ${budgetMs})`,
		});
	}
	const tighter = (ceilingMs: number) => (ceilingMs > 0 ? Math.min(ceilingMs, budgetMs) : budgetMs);
	const ambient = activeTransaction();
	if (ambient === undefined) {
		return withTransaction(async () => {
			const own = activeTransaction();
			const appliedMs = tighter(own?.ceilingMs ?? 0);
			await sql.unsafe(`SET LOCAL statement_timeout = ${appliedMs}`, []);
			return work(appliedMs);
		});
	}
	const previousMs = ambient.ceilingMs;
	if (previousMs === null) {
		throw new DedaloError('internal.invariant', {
			message:
				'withStatementBudget: the transaction’s statement ceiling is unknown (an unparsed change) — nothing exact to restore',
		});
	}
	const appliedMs = tighter(previousMs);
	const restore = statementCeilingRestore(ambient, previousMs);
	return withSavepoint(async () => {
		await sql.unsafe(`SET LOCAL statement_timeout = ${appliedMs}`, []);
		const result = await work(appliedMs);
		await sql.unsafe(`SET LOCAL statement_timeout = ${restore}`, []);
		return result;
	});
}

/** Undo to `name` and drop it (the work's own error is the one the caller sees). */
async function undoToSavepoint(name: string): Promise<void> {
	await sql.unsafe(`ROLLBACK TO SAVEPOINT ${name}`, []);
	await sql.unsafe(`RELEASE SAVEPOINT ${name}`, []);
}
