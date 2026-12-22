/**
 * POSTGRES CONNECTIONS — the pools, their lanes and the slot gate (split out of
 * postgres.ts, plan Q3.8; only its sibling modules import it, every other
 * module the postgres.ts facade). Every Bun connection to the system-of-record
 * database is CONSTRUCTED here (sql_confinement T1): the request pool, the lazily
 * built maintenance and non-transactional lanes, and openDedicatedConnection.
 * No request identity lives in this module (module_state_tripwire).
 */

import { randomUUID } from 'node:crypto';
import { SQL } from 'bun';
import { config } from '../../config/config.ts';
import {
	bunSqlTransportOptions,
	pgSocketProblem,
	resolvePgTransport,
} from '../../config/pg_transport.ts';
import { suiteDatabaseRefusal } from '../../config/suite_database.ts';
import { recordPoolWait } from '../api/counter_store.ts';
import { DedaloError } from '../errors/dedalo_error.ts';
import { reportDegraded } from '../errors/swallow.ts';
import { DEDICATED_CONNECTIONS_MAX, DEDICATED_SESSION_CONNECTIONS } from './connection_budget.ts';

/**
 * Operations posture (audit S2-32/S2-37, PERF-11; config catalog `config.ops` —
 * see engineering/PRODUCTION.md §4). `0` disables each bound; the defaults are
 * the catalog's (src/config/catalog/db.ts — the statement ceiling is ON by
 * default since every legitimately long statement entered the unbounded scope
 * or was batched, T1-24).
 *  - DB_POOL_MAX: request-pool connections per process (default 10);
 *  - DB_POOL_ACQUIRE_TIMEOUT_MS: max ms a caller may QUEUE for a connection of
 *    either pool before failing with the typed 503 `db.pool_exhausted`;
 *  - DB_STATEMENT_TIMEOUT_MS: the REQUEST pool's startup `statement_timeout`.
 *    A statement stopped by it is the typed 503 `db.statement_timeout`, never
 *    `internal.unexpected`;
 *  - DB_MAINTENANCE_POOL_MAX: the MAINTENANCE pool (default 2) — a separate,
 *    lazily built pool whose startup `statement_timeout` is 0. Work declared
 *    long (`withUnboundedStatements`) runs there, so the request ceiling never
 *    has to be sized around REINDEX/VACUUM/migrations and NO pooled
 *    connection's GUC is ever mutated to lift it. A session
 *    `SET`/`RESET`/`DISCARD` (a `DO` body's included), a `set_config` not
 *    provably transaction-local, or TRANSACTION CONTROL (`COMMIT`, `BEGIN`, …)
 *    in ANY statement of a pooled or transaction-lane text is refused before it
 *    is sent (the WC-055 leak class, and the atomic unit's COMMIT slip); the
 *    residual blind spot — dynamic SQL a FUNCTION EXECUTEs — is ledgered at
 *    refuseSessionState;
 *  - DEDALO_SLOW_QUERY_MS: statements slower than this log a warn line —
 *    applied by db/query_tap.ts on EVERY lane (OPS-13).
 */
const POOL_MAX = config.ops.dbPoolMax;

const ACQUIRE_TIMEOUT_MS = config.ops.dbAcquireTimeoutMs;

const DB_STATEMENT_TIMEOUT_MS = config.ops.dbStatementTimeoutMs;

const MAINTENANCE_POOL_MAX = config.ops.dbMaintenancePoolMax;

/*
 * THE MAINTENANCE IDLE REAPER — `idleTimeout` on the two maintenance lanes only
 * (maintenance is bursty: its sockets should not linger once the burst is over).
 * Safe ONLY on Bun >= 1.4.4, so it is ARMED only there (maintenanceIdleTimeoutFor —
 * the runtime is checked where the pool is built, never trusted to the pin: a
 * source checkout may boot on an older Bun with only a warning). On 1.4.2/1.4.3 Bun's SQL
 * `idleTimeout` fired on a connection silent on the wire, a statement STILL
 * RUNNING included, and killed it with ERR_POSTGRES_IDLE_TIMEOUT — the former
 * 30 s value rolled back every index rebuild of matrix_time_machine longer than
 * 30 s, so it was removed 2026-10-10. Measured 2026-11-02 on 1.4.4: a running
 * statement completes (pool and transaction), and so does a transaction or a
 * RESERVED connection idle between statements; only a pooled connection nobody
 * holds is closed. The main pool still carries none (request traffic keeps it
 * warm; DB_POOL_MAX bounds it). Gate: test/unit/sql_idle_timeout_canary.test.ts
 * — its canary goes red if a Bun release brings the old semantics back.
 */
const MAINTENANCE_IDLE_TIMEOUT_S = 30;

/** First Bun whose `idleTimeout` spares a running statement (a fact, not the pin). */
const IDLE_REAPER_SAFE_FROM_BUN = '1.4.4';

/** The maintenance lanes' `idleTimeout` on Bun `version`: the reaper, or none below 1.4.4. */
export function maintenanceIdleTimeoutFor(version: string): number | undefined {
	return Bun.semver.order(version, IDLE_REAPER_SAFE_FROM_BUN) >= 0
		? MAINTENANCE_IDLE_TIMEOUT_S
		: undefined;
}

/**
 * The maintenance pool's `application_name`, UNIQUE PER PROCESS BOOT: shutdown
 * finds (and cancels) this process's running maintenance statements by it, and
 * an operator reading pg_stat_activity sees which backends are maintenance.
 * The pid alone is not unique — pg_stat_activity is CLUSTER-wide, and in a
 * container every engine and every one-off CLI container is PID 1 — so a
 * per-boot nonce follows it; the shutdown cancel additionally scopes itself to
 * this database and role (cancelMaintenanceStatements). Well under Postgres's
 * 63-byte identifier limit (a longer name would be truncated, not refused).
 */
const BOOT_NONCE = randomUUID().slice(0, 8);

export const MAINTENANCE_APPLICATION_NAME = `dedalo_maintenance:${process.pid}:${BOOT_NONCE}`;

/**
 * The NON-TRANSACTIONAL maintenance lane's `application_name` (see
 * getNonTransactionalLane) — deliberately NOT the one the shutdown cancel names.
 */
const NON_TRANSACTIONAL_APPLICATION_NAME = `dedalo_maintenance:nontx:${process.pid}:${BOOT_NONCE}`;

/** How long the maintenance lanes may take to close after the shutdown cancel (seconds — Bun's `close({ timeout })` unit; closePoolLanes). */
const MAINTENANCE_CLOSE_TIMEOUT_S = 5;

/**
 * THE MAINTENANCE LOCK BOUND — the transactional maintenance pool's STARTUP
 * `lock_timeout`, and the data-update unit's default `SET LOCAL lock_timeout`.
 * Lifting the statement ceiling must NOT lift the bound on a lock WAIT: a
 * maintenance statement queued for ACCESS EXCLUSIVE (a store rebuild's TRUNCATE,
 * an ALTER) behind a long reader holds every LATER reader of that table queued
 * behind it — Postgres grants locks in queue order — for as long as the long
 * reader runs. Bounded, the waiter gives up (SQLSTATE 55P03, its transaction
 * rolls back) and the readers behind it proceed. Only the WAIT is bounded; a
 * granted lock is held for the work's whole span. The NON-TRANSACTIONAL lane
 * keeps no bound, and only the WEAK-LOCK class runs on it (REINDEX / CREATE /
 * DROP INDEX CONCURRENTLY, plain VACUUM / ANALYZE — SHARE UPDATE EXCLUSIVE, which
 * no reader or writer conflicts with, queued or granted; and a cancelled
 * CONCURRENTLY build leaves an INVALID index behind). Every other statement
 * `runWithoutStatementTimeout` is handed — `REINDEX TABLE` (SHARE: blocks
 * writers), `VACUUM FULL` (ACCESS EXCLUSIVE: blocks everything) — waits under
 * THIS bound on the maintenance pool (nonTransactionalLockClass).
 */
export const MAINTENANCE_LOCK_TIMEOUT = '5s';

/**
 * PostgreSQL's own `sslmode` vocabulary, which Bun.sql accepts verbatim for
 * `tls`. Spelled out rather than derived from @types/bun so a types change
 * cannot silently widen what the catalog is allowed to hand the driver.
 */
type PostgresSslMode = 'disable' | 'allow' | 'prefer' | 'require' | 'verify-ca' | 'verify-full';

/** The startup parameters that have a value (an undefined one is not sent at all). */
function definedParameters(values: Record<string, string | undefined>): Record<string, string> {
	return Object.fromEntries(
		Object.entries(values).filter((entry): entry is [string, string] => entry[1] !== undefined),
	);
}

/**
 * Build the Bun SQL options for the configured database. `statementTimeoutMs`
 * is the pool's STARTUP `statement_timeout` (sent in the startup packet, so it
 * takes precedence over ALTER ROLE / ALTER DATABASE defaults — `pg_settings.source`
 * reads `client`); `undefined` sends none (the request pool with the ceiling
 * disabled keeps the server's own default). `lockTimeout` likewise is the
 * STARTUP `lock_timeout` — only the transactional maintenance pool sends one
 * (MAINTENANCE_LOCK_TIMEOUT).
 */
function buildSqlOptions(
	max: number,
	statementTimeoutMs: number | undefined,
	applicationName?: string,
	lockTimeout?: string,
): ConstructorParameters<typeof SQL>[0] {
	const { database, user, password, sslMode } = config.db;
	// A TEST process opens only the database the suite preload armed: a `bun test`
	// run outside the repo root never reads bunfig.toml, so DB_NAME would still
	// name the APPLICATION database (src/config/suite_database.ts).
	const suiteRefusal = suiteDatabaseRefusal(database);
	if (suiteRefusal !== null) {
		throw new DedaloError('internal.invariant', {
			message: suiteRefusal,
			coordinates: { database },
		});
	}
	// A relative DB_SOCKET is no socket to libpq (it would read it as a TCP host
	// name): refuse the pool — at import, so the boot itself refuses.
	const socketProblem = pgSocketProblem(config.db.socket);
	if (socketProblem !== null) {
		throw new DedaloError('internal.invariant', {
			message: `Config key 'DB_SOCKET': ${socketProblem} (../private/.env).`,
			coordinates: { key: 'DB_SOCKET' },
		});
	}
	// Startup parameters (sent in the startup packet — they outrank ALTER ROLE /
	// ALTER DATABASE defaults). Omitted entirely when there are none.
	const startupParameters = definedParameters({
		statement_timeout: statementTimeoutMs?.toString(),
		application_name: applicationName,
		lock_timeout: lockTimeout,
	});
	const commonOptions = {
		database,
		username: user,
		password: password || undefined,
		// ALWAYS explicit (2026-08-25, Bun 1.3.9 -> 1.4.0). Bun 1.4's option parser
		// falls back to the ambient `PGSSLMODE`/`PG_SSLMODE` environment variables
		// when `tls` is absent; 1.3.9's did not read them at all. Those variables
		// are commonly exported for psql/pg_dump, so leaving this unset would let
		// the surrounding shell, systemd unit or CI image decide the engine's TLS
		// mode — an input `readEnv`/the typed catalog cannot see, and one the
		// operator has nothing to correct in ../private/.env. Passing the value
		// always means the fallback can never apply. Gate: ws_a_tripwires.
		tls: sslMode as PostgresSslMode,
		max,
		...(Object.keys(startupParameters).length === 0 ? {} : { connection: startupParameters }),
	};
	// DB_SOCKET > a `/` DB_HOST > TCP — the one decision the install probe and
	// every psql/pg_dump share (src/config/pg_transport.ts). A socket transport
	// also sets `hostname` to the socket path so a missing socket fails loudly
	// instead of Bun.sql's silent fallback to TCP localhost.
	return { ...commonOptions, ...bunSqlTransportOptions(resolvePgTransport(config.db)) };
}

/**
 * The single shared REQUEST pool. Module-level by design: a pool is one of the
 * few legitimate pieces of process-wide state (it holds no request identity —
 * see the persistent-runtime discipline, spec §4). Its ceiling is the startup
 * GUC and nothing ever changes it on a connection (see the session-SET refusal).
 */
function buildRequestPool(): SQL {
	return new SQL(
		buildSqlOptions(POOL_MAX, DB_STATEMENT_TIMEOUT_MS > 0 ? DB_STATEMENT_TIMEOUT_MS : undefined),
	);
}

export const pool = buildRequestPool();

/**
 * POOL ACQUIRE GATE (S2-32, PERF-11): Bun's pool queues silently and
 * indefinitely when saturated — an exhausted pool was an invisible, unbounded
 * hang. A semaphore fronts EACH pool with the SAME capacity, so saturation
 * becomes observable (every wait feeds the db_pool_waits counter via
 * recordPoolWait) and bounded (a waiter fails with the typed 503
 * `db.pool_exhausted` after DB_POOL_ACQUIRE_TIMEOUT_MS).
 *
 * THE RULE: every path that takes a Bun connection takes a slot. A pooled
 * statement holds one for its own span; a transaction holds ONE for its whole
 * span (acquired around pool.begin — queries routed onto the ambient tx
 * connection bypass the gate: they consume no extra connection, and gating
 * them would deadlock at capacity); a `sql.reserve()` holds one until its
 * `release()` (before PERF-11 reserve was ungated, so reserved connections
 * could exhaust the pool BEHIND the gate and the next pooled query hung).
 */
interface PoolSlotWaiter {
	grant: () => void;
	cancelled: boolean;
}

interface SlotGate {
	/** Take a slot; rejects with `signal.reason` if `signal` aborts first (the waiter leaves the queue). */
	acquire(signal?: AbortSignal): Promise<void>;
	release(): void;
	stats(): { max: number; inUse: number; waiters: number };
}

/** The typed 503 of a waiter that outlived DB_POOL_ACQUIRE_TIMEOUT_MS. */
function poolExhausted(poolName: 'main' | 'maintenance', max: number): DedaloError {
	return new DedaloError('db.pool_exhausted', {
		message:
			`postgres: no ${poolName} connection became available within ` +
			`DB_POOL_ACQUIRE_TIMEOUT_MS=${ACQUIRE_TIMEOUT_MS}ms (pool max ${max} saturated — ` +
			'S2-32 fail-loud instead of an indefinite hang)',
		coordinates: { pool: poolName, pool_max: max, acquire_timeout_ms: ACQUIRE_TIMEOUT_MS },
	});
}

/** One acquire gate for one pool — both pools share this implementation. */
function makeSlotGate(poolName: 'main' | 'maintenance', max: number): SlotGate {
	let available = max;
	const waiters: PoolSlotWaiter[] = [];
	/** Queue for a slot until granted, timed out (`db.pool_exhausted`) or aborted. */
	const waitForSlot = (signal: AbortSignal | undefined) =>
		new Promise<void>((resolve, reject) => {
			const waiter: PoolSlotWaiter = { grant: resolve, cancelled: false };
			// Leave the queue with `error` — once: a granted, timed-out or aborted
			// waiter is `cancelled`, and a later exit is a no-op.
			const leave = (error: unknown) => {
				if (waiter.cancelled) return;
				waiter.cancelled = true;
				const index = waiters.indexOf(waiter);
				if (index !== -1) waiters.splice(index, 1);
				reject(error);
			};
			const onAbort = () => leave(signal?.reason);
			waiter.grant = () => {
				signal?.removeEventListener('abort', onAbort);
				resolve();
			};
			waiters.push(waiter);
			signal?.addEventListener('abort', onAbort, { once: true });
			if (ACQUIRE_TIMEOUT_MS > 0) {
				const timer = setTimeout(() => leave(poolExhausted(poolName, max)), ACQUIRE_TIMEOUT_MS);
				// Do not keep the process alive for a pending acquire timeout.
				timer.unref?.();
			}
		});
	return {
		async acquire(signal?: AbortSignal): Promise<void> {
			signal?.throwIfAborted();
			if (available > 0) {
				available--;
				return;
			}
			const startedAt = performance.now();
			await waitForSlot(signal);
			recordPoolWait(performance.now() - startedAt);
		},
		release(): void {
			for (;;) {
				const waiter = waiters.shift();
				if (waiter === undefined) {
					available++;
					return;
				}
				if (waiter.cancelled) continue; // timed out — already rejected
				waiter.cancelled = true; // consume: the pending timeout becomes a no-op
				waiter.grant();
				return;
			}
		},
		stats() {
			return { max, inUse: max - available, waiters: waiters.length };
		},
	};
}

/** A pool, its gate, and the statement ceiling its connections carry. */
export interface PoolLane {
	readonly name: 'main' | 'maintenance';
	/** The lane's CURRENT pool generation — replaced by recyclePoolConnections (RCZ-017). */
	generation: PoolGeneration;
	/** Retired generations still held by a running span (closed by their last holder). */
	retired: readonly PoolGeneration[];
	/** Builds a fresh pool with the lane's options (a new generation). */
	readonly build: () => SQL;
	readonly gate: SlotGate;
	/** The startup `statement_timeout` in ms; 0 = unbounded (never mapped). */
	readonly ceilingMs: number;
}

export const mainLane: PoolLane = {
	name: 'main',
	generation: firstGeneration(pool),
	retired: [],
	build: buildRequestPool,
	gate: makeSlotGate('main', POOL_MAX),
	ceilingMs: DB_STATEMENT_TIMEOUT_MS,
};

/**
 * The MAINTENANCE pool, built on first use (most processes — a diffusion
 * runner, a CLI — never run maintenance). Its startup `statement_timeout` is an
 * EXPLICIT '0', which overrides both the catalog ceiling and any ALTER ROLE /
 * ALTER DATABASE default; its startup `lock_timeout` is MAINTENANCE_LOCK_TIMEOUT
 * (the ceiling is lifted, the lock-wait bound never is — a 55P03 that escapes a
 * declared widget action reaches the wire as `db.lock_timeout`,
 * typedMaintenanceLockWait). Process-wide like the request pool; holds no identity.
 */
let maintenanceLane: PoolLane | null = null;

function buildMaintenancePool(): SQL {
	return new SQL({
		...buildSqlOptions(
			MAINTENANCE_POOL_MAX,
			0,
			MAINTENANCE_APPLICATION_NAME,
			MAINTENANCE_LOCK_TIMEOUT,
		),
		idleTimeout: maintenanceIdleTimeoutFor(Bun.version),
	} as ConstructorParameters<typeof SQL>[0]);
}

function buildNonTransactionalPool(): SQL {
	return new SQL({
		...buildSqlOptions(MAINTENANCE_POOL_MAX, 0, NON_TRANSACTIONAL_APPLICATION_NAME),
		idleTimeout: maintenanceIdleTimeoutFor(Bun.version),
	} as ConstructorParameters<typeof SQL>[0]);
}

export function getMaintenanceLane(): PoolLane {
	maintenanceLane ??= {
		name: 'maintenance',
		generation: firstGeneration(buildMaintenancePool()),
		retired: [],
		build: buildMaintenancePool,
		gate: makeSlotGate('maintenance', MAINTENANCE_POOL_MAX),
		ceilingMs: 0,
	};
	return maintenanceLane;
}

/**
 * The maintenance pool's NON-TRANSACTIONAL twin — the lane of
 * runWithoutStatementTimeout's WEAK-LOCK class (REINDEX / CREATE / DROP INDEX
 * CONCURRENTLY, plain VACUUM / ANALYZE — nonTransactionalLockClass). Same GATE as the maintenance pool (DB_MAINTENANCE_POOL_MAX bounds
 * the two lanes' IN-USE connections together — not their open sockets: each Bun
 * pool keeps its own idle connections, so the physical budget counts both,
 * connection_budget.ts), same startup `statement_timeout` 0, its OWN
 * application_name, which the shutdown cancel does NOT name
 * (cancelMaintenanceStatements).
 *
 * WHY A SEPARATE IDENTITY: these statements are not transactions. A cancelled
 * transaction rolls back; a cancelled `REINDEX … CONCURRENTLY` leaves an INVALID
 * `<index>_ccnew` behind — every write keeps maintaining it, and a later
 * `REINDEX TABLE CONCURRENTLY` skips invalid indexes, so it is permanent until
 * someone drops it. Shutdown therefore never cancels them: the bounded close
 * drops the client connection and the server finishes the statement on its own
 * (unless an operator set `client_connection_check_interval`, which aborts it —
 * the optimize door sweeps such leftovers: database_info.ts
 * sweepInvalidConcurrentIndexes).
 */
let nonTransactionalLane: PoolLane | null = null;

export function getNonTransactionalLane(): PoolLane {
	nonTransactionalLane ??= {
		name: 'maintenance',
		generation: firstGeneration(buildNonTransactionalPool()),
		retired: [],
		build: buildNonTransactionalPool,
		gate: getMaintenanceLane().gate,
		ceilingMs: 0,
	};
	return nonTransactionalLane;
}

/**
 * POOL GENERATIONS (RCZ-017 — E9). Bun prepares every statement on a pooled
 * connection (named, per connection). When DDL changes a cached statement's
 * RESULT type — the E9 online widening swaps a log table's `id` int4 → int8
 * (install/db/id_widening.ts) — a pooled statement outside a transaction is
 * re-prepared by Bun transparently, but INSIDE a transaction (or on a reserved
 * connection) the stale statement answers 0A000 'cached plan must not change
 * result type' and aborts the transaction (measured on Bun 1.4.5 / PG 18), once
 * per stale statement per connection — a bulk import's TM pair, a dd15 history
 * read in a write, … until the process restarts.
 *
 * So a lane's pool is a GENERATION: `recyclePoolConnections` gives every built
 * lane a fresh pool (no prepared statement) and RETIRES the old one. A retired
 * pool is closed when its last holder lets go — a statement, a transaction or a
 * reservation already running on it finishes there, undisturbed (Bun's
 * `close()` would reject the next statement of a transaction caught between two
 * statements, so it is never called on a held pool). The gate is the lane's, not
 * the pool's: in-use connections stay bounded by the lane's max across
 * generations. Triggers: the widening swap (this process, at once), and the
 * first 0A000 any statement of a CURRENT generation meets (every other process
 * on the database — a peer instance, a worker — heals itself after one failed
 * transaction per stale connection instead of failing until restart).
 */
export interface PoolGeneration {
	readonly pool: SQL;
	/** Spans (statement / transaction / reservation) running on it right now. */
	holders: number;
	retired: boolean;
}

/** A lane's first generation. */
function firstGeneration(pool: SQL): PoolGeneration {
	return { pool, holders: 0, retired: false };
}

/** Take the lane's current generation for one span (a statement, a transaction, a reservation). */
export function holdPool(lane: PoolLane): PoolGeneration {
	const generation = lane.generation;
	generation.holders++;
	return generation;
}

/** End a span taken with holdPool; the last holder of a retired generation closes it. */
export function releasePool(lane: PoolLane, generation: PoolGeneration): void {
	generation.holders = Math.max(0, generation.holders - 1);
	if (generation.retired && generation.holders === 0) closeRetiredGeneration(lane, generation);
}

function closeRetiredGeneration(lane: PoolLane, generation: PoolGeneration): void {
	lane.retired = lane.retired.filter((held) => held !== generation);
	void generation.pool.close().catch((error: unknown) => {
		reportDegraded('db', 'retired_pool_close_failed', error);
	});
}

/** The lanes built so far (the maintenance lanes are lazy). */
function builtLanes(): PoolLane[] {
	return [mainLane, maintenanceLane, nonTransactionalLane].filter(
		(lane): lane is PoolLane => lane !== null,
	);
}

/**
 * Give every built lane a fresh pool generation and retire the old ones (see
 * POOL GENERATIONS). Returns how many lanes were recycled. Never throws.
 */
export function recyclePoolConnections(reason: string): number {
	const lanes = builtLanes();
	for (const lane of lanes) {
		const retired = lane.generation;
		lane.generation = firstGeneration(lane.build());
		retired.retired = true;
		if (retired.holders === 0) closeRetiredGeneration(lane, retired);
		else lane.retired = [...lane.retired, retired];
	}
	console.warn(`[postgres] pool connections recycled (${lanes.length} lane(s)): ${reason}`);
	return lanes.length;
}

/**
 * Read-only snapshot of the acquire-gate counters, for status surfaces (the
 * check_config maintenance widget). NOT a request-identity carrier — it exposes
 * only the process-wide pool gauges (max capacity, slots currently held, and
 * queued waiters), never a connection handle or any per-request state.
 * `maintenance` reads zeros until the maintenance pool is first used.
 */
export function getPoolStats(): {
	max: number;
	inUse: number;
	waiters: number;
	maintenance: { max: number; inUse: number; waiters: number };
} {
	return {
		...mainLane.gate.stats(),
		maintenance: maintenanceLane?.gate.stats() ?? {
			max: MAINTENANCE_POOL_MAX,
			inUse: 0,
			waiters: 0,
		},
	};
}

/**
 * The `idleTimeout` each pool was actually built with, read back from the Bun
 * pool's own options (undefined = none). Builds the lazy maintenance lanes. The
 * evidence of the maintenance idle-reaper rule (see the note above the pool constants):
 * test/unit/sql_idle_timeout_canary.test.ts. Holds no handle, no identity.
 */
export function poolIdleTimeouts(): Record<'main' | 'maintenance' | 'nonTransactional', unknown> {
	const idleOf = (lane: PoolLane): unknown =>
		(lane.generation.pool as unknown as { options?: { idleTimeout?: unknown } }).options
			?.idleTimeout;
	return {
		main: idleOf(mainLane),
		maintenance: idleOf(getMaintenanceLane()),
		nonTransactional: idleOf(getNonTransactionalLane()),
	};
}

/**
 * The DEDICATED-connection counter: at most DEDICATED_CONNECTIONS_MAX open at
 * once, so the per-process budget (connection_budget.ts) is a bound on physical
 * backends and not a hope. A slot is held from before the connection opens until
 * its close SETTLES — not until the work returns: an open socket is what
 * max_connections counts. FIFO; no timeout of its own (the caller's budget
 * races the wait — onDedicatedConnection).
 */
function makeDedicatedCounter(max: number): { acquire(): Promise<void>; release(): void } {
	let available = max;
	const waiters: (() => void)[] = [];
	return {
		acquire() {
			if (available > 0) {
				available--;
				return Promise.resolve();
			}
			return new Promise<void>((grant) => waiters.push(grant));
		},
		release() {
			const next = waiters.shift();
			if (next === undefined) available++;
			else next();
		},
	};
}

export const dedicatedConnections = makeDedicatedCounter(DEDICATED_CONNECTIONS_MAX);

/** withDedicatedSession's slots (DEDICATED_SESSION_CONNECTIONS) — connections only, no request identity. */
export const dedicatedSessions = makeDedicatedCounter(DEDICATED_SESSION_CONNECTIONS);

/**
 * A ONE-CONNECTION client of its own, outside every lane and gate, named
 * `applicationName` in pg_stat_activity — the ONE constructor of such a
 * connection (the liveness lease, withDedicatedSession, backend_cancel.ts's
 * dedicated connection). The CALLER owns its budget (connection_budget.ts's
 * dedicated counters, above) and its close.
 */
export function openDedicatedConnection(applicationName: string): SQL {
	return new SQL(buildSqlOptions(1, undefined, applicationName));
}

/**
 * Close every lane, MAINTENANCE FIRST and BOUNDED (closeDatabasePool, locks.ts,
 * is the one caller and holds the why). `cancelMaintenance` runs only when the
 * maintenance lane was ever built, before that lane closes.
 */
export async function closePoolLanes(cancelMaintenance: () => Promise<void>): Promise<void> {
	const closing: Promise<unknown>[] = [];
	if (maintenanceLane !== null) {
		await cancelMaintenance();
		closing.push(maintenanceLane.generation.pool.close({ timeout: MAINTENANCE_CLOSE_TIMEOUT_S }));
	}
	// NEVER cancelled (getNonTransactionalLane): closed with the same bound, and
	// a statement still running is finished by the server, not interrupted.
	if (nonTransactionalLane !== null) {
		closing.push(
			nonTransactionalLane.generation.pool.close({ timeout: MAINTENANCE_CLOSE_TIMEOUT_S }),
		);
	}
	// Retired generations still held (POOL GENERATIONS): same bounded close.
	for (const lane of builtLanes()) {
		for (const retired of lane.retired) {
			closing.push(retired.pool.close({ timeout: MAINTENANCE_CLOSE_TIMEOUT_S }));
		}
		lane.retired = [];
	}
	await Promise.all(closing);
	await mainLane.generation.pool.end();
}
