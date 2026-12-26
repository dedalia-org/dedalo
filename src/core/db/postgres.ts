/**
 * PostgreSQL access for the Dédalo TS server.
 *
 * SQL CONFINEMENT — the TIERED rule (DEC-09; replaces the dead "SQL only in
 * core/db" absolute):
 *   T1 — CONNECTIONS: Bun SQL client construction (pool creation) is confined
 *        to core/db/pool.ts,
 *        ai/rag/vector_store.ts (the separate RAG DB) and
 *        diffusion/targets/mariadb/ (the MariaDB publication target).
 *        Everything else uses the `sql` handle exported here.
 *   T2 — MATRIX DML: writes to matrix jsonb columns go through
 *        db/matrix_write.ts + db/json_codec.ts (the byte-compat chokepoint);
 *        raw `sql.unsafe` matrix writes are the audited exception list, and
 *        every `$n::jsonb` bind must be `$n::text::jsonb` (the Bun
 *        double-encode trap — found on 1.3.9, RE-VERIFIED STILL PRESENT on
 *        1.4.0, 2026-08-25) unless the file is on the object-binding
 *        allowlist — grep-gated by test/unit/ws_a_tripwires.test.ts.
 *   T3 — dd_ontology READS: converge on ontology/resolver.ts accessors
 *        (ratcheted; see WS-D).
 * Prepared-statement discipline (spec §7.7) is unchanged: values are ALWAYS
 * bound parameters; identifiers come from fixed allowlists (§7.6).
 *
 * Client: Bun's built-in SQL (Postgres). Queries use the tagged-template form
 * (sql`... ${value} ...`), which ALWAYS sends values as bound parameters —
 * string concatenation of user values is structurally impossible through this
 * API. Identifiers (table/column names) cannot be parameterized; they must
 * come from fixed allowlists validated at the §7.6 chokepoint BEFORE reaching
 * this layer.
 *
 * Connection: DB_SOCKET (a unix-socket DIRECTORY) wins; else a DB_HOST starting
 * with '/' is one too (Postgres convention, e.g. '/tmp'); otherwise DB_HOST is a
 * TCP hostname. Decided by src/config/pg_transport.ts, shared with the install
 * probe and every spawned libpq client. Verified against Bun 1.4.2 (2026-10-09).
 *
 * THIS FILE IS THE FACADE (plan Q3.8, 2026-12-20): it re-exports, and holds no
 * code. Every other module, the db peers included, imports from here, never
 * from the modules below (gate: test/unit/postgres_facade_tripwire.test.ts).
 * The modules, each importing only those above it (same gate):
 *   pool.ts             — connections: the request pool, the maintenance and
 *                         non-transactional lanes, the slot gate, pool
 *                         generations + recycle, the dedicated-connection
 *                         counters, and the one dedicated-connection constructor.
 *   statement_policy.ts — what a statement may be and how a failure is typed:
 *                         the session-state / transaction-control refusal, the
 *                         statement_timeout directive grammar, the lock-class
 *                         rule, SQLSTATE typing, the lock-wait retry, runOnPool.
 *   backend_cancel.ts   — a cancel / xact-status read on a dedicated
 *                         connection; the failed-unit outcome poll.
 *   tx_runtime.ts       — the ambient runtime: the `sql` proxy, the
 *                         transaction / deferred / commit-only / ceiling-lift
 *                         stores, withTransaction, the maintenance unit,
 *                         savepoints, statement budgets.
 *   cache_channel.ts    — LISTEN/NOTIFY between the processes of one database: a
 *                         write here clears the caches there (RDA-1445).
 *   locks.ts            — advisory locks, the process liveness lease,
 *                         dedicated sessions, closeDatabasePool.
 */

export type { BackendCancelTarget, FailedUnitOutcome } from './backend_cancel.ts';
export {
	cancelBackendStatement,
	outcomeOfFailedUnit,
	readCancelTarget,
	readTransactionStatus,
} from './backend_cancel.ts';
export type { CacheChannelState, CacheDelivery } from './cache_channel.ts';
export {
	announceCacheChange,
	cacheChannelState,
	settleCacheNotices,
	startCacheChannel,
	stopCacheChannel,
} from './cache_channel.ts';
export {
	acquireNodeLock,
	acquireValueClaimLock,
	closeDatabasePool,
	holdProcessLiveness,
	isProcessAlive,
	PROCESS_LIVENESS_LOCK_CLASS,
	processBootId,
	reverifyProcessLiveness,
	withDedicatedSession,
} from './locks.ts';
export {
	getPoolStats,
	MAINTENANCE_LOCK_TIMEOUT,
	maintenanceIdleTimeoutFor,
	poolIdleTimeouts,
	recyclePoolConnections,
} from './pool.ts';
export {
	capQueryText,
	isStaleCachedPlan,
	isTransactionControlStatement,
	nonTransactionalLockClass,
	parseStatementTimeoutDirective,
	retryOnLockNotAvailable,
	sqlStateOf,
	typedMaintenanceLockWait,
} from './statement_policy.ts';
export type { MaintenanceTransactionContext } from './tx_runtime.ts';
export {
	deferPostTransaction,
	getTransactionMemo,
	isInTransaction,
	isTransactionEndedMidUnit,
	pendingTransactionActions,
	registerCommitAction,
	registerCommitActionOnce,
	registerCommitMark,
	registerCommitTail,
	runDetachedFromTransaction,
	runWithoutStatementTimeout,
	savepointStatementOf,
	sql,
	transactionEndedMidUnit,
	withMaintenanceTransaction,
	withSavepoint,
	withSavepointIfInTransaction,
	withStatementBudget,
	withTransaction,
	withUnboundedStatements,
} from './tx_runtime.ts';
