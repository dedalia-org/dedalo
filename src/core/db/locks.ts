/**
 * POSTGRES LOCKS AND LIVENESS (split out of postgres.ts, plan Q3.8; only its sibling
 * modules import it, every other module the postgres.ts facade): the
 * transaction-scoped advisory node / value-claim locks, the PROCESS LIVENESS
 * LEASE (RCY-144), dedicated sessions outside the lanes, and closeDatabasePool
 * (the lease first, then every lane).
 */

import { randomUUID } from 'node:crypto';
import type { SQL } from 'bun';
import { DedaloError } from '../errors/dedalo_error.ts';
import { reportDegraded } from '../errors/swallow.ts';
import { cancelMaintenanceStatements } from './backend_cancel.ts';
import { closePoolLanes, dedicatedSessions, openDedicatedConnection } from './pool.ts';
import { isInTransaction, sql } from './tx_runtime.ts';

/**
 * Acquire the transaction-scoped advisory lock for one node, byte-identical to
 * PHP matrix_db_manager::acquire_node_lock:
 *   SELECT pg_advisory_xact_lock(hashtext('<section_tipo>_<section_id>'))
 *
 * The hashtext input string MUST match PHP exactly — during PHP↔TS coexistence
 * both servers hash the same key, which is what makes them mutually exclusive
 * on the same node. The lock releases automatically at COMMIT/ROLLBACK. Callable
 * only inside a transaction (an advisory-xact lock outside a tx is a no-op).
 */
/** Dedicated 2-int advisory lock classes (SEC7-098; 17580002–17580008 already assigned). */
const NODE_LOCK_CLASS = 17580009;
const VALUE_CLAIM_LOCK_CLASS = 17580010;

export async function acquireNodeLock(
	sectionTipo: string,
	sectionId: number | string,
): Promise<void> {
	if (!isInTransaction()) {
		throw new DedaloError('internal.invariant', {
			message:
				'acquireNodeLock: called outside a transaction; the lock would be ineffective (call inside withTransaction)',
			coordinates: { section_tipo: sectionTipo, section_id: sectionId },
		});
	}
	const lockKey = `${sectionTipo}_${sectionId}`;
	await sql.unsafe('SELECT pg_advisory_xact_lock($1, hashtext($2))', [NODE_LOCK_CLASS, lockKey]);
}

/**
 * Acquire the transaction-scoped advisory lock of ONE CLAIMED VALUE — "no other
 * record of `sectionTipo` holds `value` on `componentTipo`" (media/stem_rules.ts
 * C20 c, the image_id stem). The uniqueness probe is a READ COMMITTED SELECT over
 * the OTHER rows: two transactions claiming the same new value on two records lock
 * disjoint owner rows, neither sees the other's uncommitted UPDATE, and both
 * commit (the TOCTOU). Serialising the probe-and-write on the claimed value — one
 * key per (section, component, value) — closes it: the second claimant waits for
 * the first's COMMIT and then sees the holder. Releases at COMMIT/ROLLBACK;
 * callable only inside a transaction.
 */
export async function acquireValueClaimLock(
	sectionTipo: string,
	componentTipo: string,
	value: string,
): Promise<void> {
	if (!isInTransaction()) {
		throw new DedaloError('internal.invariant', {
			message:
				'acquireValueClaimLock: called outside a transaction; the lock would be ineffective (call inside withTransaction)',
			coordinates: { section_tipo: sectionTipo, tipo: componentTipo },
		});
	}
	await sql.unsafe('SELECT pg_advisory_xact_lock($1, hashtext($2))', [
		VALUE_CLAIM_LOCK_CLASS,
		`claim:${sectionTipo}:${componentTipo}:${value}`,
	]);
}

// --- PROCESS LIVENESS LEASE (RCY-144) ----------------------------------------

/**
 * The advisory-lock class (int4) of the process liveness lease: the key is
 * (class, hashtext(boot id)). The two-int key space; 17580002–17580006 are the
 * diffusion target fence, the ontology projection / registry mint, the relation
 * targets flight and the hierarchy root link.
 */
export const PROCESS_LIVENESS_LOCK_CLASS = 17580007;

/**
 * THIS process's boot id — a fresh UUID per process, never persisted, never
 * per request. Work a process OWNS in a shared table (a dd1604 pending task it
 * is draining) is stamped with it; {@link isProcessAlive} answers whether its
 * owner still runs.
 */
const PROCESS_BOOT_ID: string = randomUUID();

/** This process's boot id (see PROCESS_BOOT_ID). */
export function processBootId(): string {
	return PROCESS_BOOT_ID;
}

/** The held lease: its OWN one-connection client, and when it was last verified. */
interface LivenessLease {
	client: SQL;
	verifiedAt: number;
}

/** The held lease, or null when it could not be taken (a hash collision). */
let livenessLease: Promise<LivenessLease | null> | null = null;

/** How often a holder re-verifies that its session still holds the lease. */
const LEASE_REVERIFY_MS = 30_000;

/**
 * HOLD THIS PROCESS'S LIVENESS LEASE: a session advisory lock on (class,
 * hashtext(boot id)), held for the process lifetime on its OWN one-connection
 * client — never a pool connection: a lease held off the request pool kept one
 * Bun connection out of the slot gate's count, so the gate admitted POOL_MAX
 * while Bun had POOL_MAX − 1 and the last statement hung in Bun's own queue
 * (the PERF-11 class; connection_budget.ts counts it). The database releases
 * the lock when the session ends — a crash, a kill, a lost connection — so a
 * probe that can take it ({@link isProcessAlive}) proves the owner gone, with
 * no clock, heartbeat or expiry to tune. A LOST lease (the session ended
 * under a live process: a server restart, a terminated backend) is noticed:
 * every call re-verifies at most every LEASE_REVERIFY_MS and re-takes it,
 * loudly. False when it cannot be held (no database; a 32-bit hash collision
 * with another live process): the process then reads as dead to a peer — the
 * pre-RCY-144 behaviour, never a false "alive" on its own account. Released by
 * {@link closeDatabasePool}.
 */
export function holdProcessLiveness(): Promise<boolean> {
	if (livenessLease === null) {
		livenessLease = takeLivenessLease().catch((error: unknown) => {
			reportDegraded('liveness', 'lease_hold_failed', error);
			livenessLease = null;
			return null;
		});
		return livenessLease.then((lease) => lease !== null);
	}
	return livenessLease.then((lease) => {
		if (lease === null) return false;
		if (Date.now() - lease.verifiedAt < LEASE_REVERIFY_MS) return true;
		return verifyLivenessLease(lease);
	});
}

/** Verify the lease NOW, whatever its age (test seam + the shutdown-free re-check). */
export async function reverifyProcessLiveness(): Promise<boolean> {
	const lease = livenessLease === null ? null : await livenessLease;
	return lease === null ? holdProcessLiveness() : verifyLivenessLease(lease);
}

/**
 * A DEDICATED SESSION OUTSIDE THE LANE POOLS — one connection of its own, pinned
 * (reserved) for `fn`, closed after it. For a long run that must not hold a lane
 * generation (pool.ts POOL GENERATIONS): the online migration run (migrate.ts
 * runOnlineMigrations) recycles the lanes itself mid-run (id_widening.ts → the
 * stale-statement recycle), and a lane reservation held across that would pin
 * the retired generation — every idle connection it had stayed open for the
 * whole backfill while the new generation opened its own (the per-process
 * connection budget exceeded). This session belongs to no lane, so a recycle
 * leaves nothing held and the retired generation closes at once. Its
 * `application_name` names it in pg_stat_activity, as the liveness lease's does.
 */
export async function withDedicatedSession<T>(
	applicationName: string,
	fn: (session: typeof sql) => Promise<T>,
): Promise<T> {
	// A COUNTED slot (connection_budget.ts DEDICATED_SESSION_CONNECTIONS): the
	// per-process budget stays true by construction — a second caller waits.
	await dedicatedSessions.acquire();
	try {
		const client = openDedicatedConnection(applicationName);
		try {
			const session = await client.reserve();
			try {
				return await fn(session as unknown as typeof sql);
			} finally {
				session.release();
			}
		} finally {
			await client.close({ timeout: 5 }).catch(() => {
				// swallow:cleanup best-effort close of finished dedicated session
			});
		}
	} finally {
		dedicatedSessions.release();
	}
}

/** Open the lease's own client and take the lock on it (see holdProcessLiveness). */
async function takeLivenessLease(): Promise<LivenessLease | null> {
	const client = openDedicatedConnection(`dedalo_liveness:${process.pid}`);
	try {
		if (await armLease(client)) return { client, verifiedAt: Date.now() };
		console.error(
			'[liveness] the liveness lease key is held by another session (hash collision) — this process reads as dead to its peers',
		);
	} catch (error) {
		await client.close({ timeout: 1 }).catch(() => {
			// swallow:cleanup best-effort close after lease arm failure
		});
		throw error;
	}
	await client.close({ timeout: 1 }).catch(() => {
		// swallow:cleanup best-effort close after lease collision
	});
	return null;
}

/** On the lease's session: never reaped while idle, then take the lock. */
async function armLease(client: SQL): Promise<boolean> {
	// An idle holder must never be reaped (it is idle by design, for hours).
	await client.unsafe('SET idle_session_timeout = 0');
	await client.unsafe('SET idle_in_transaction_session_timeout = 0');
	const [row] = (await client.unsafe('SELECT pg_try_advisory_lock($1::int, hashtext($2)) AS got', [
		PROCESS_LIVENESS_LOCK_CLASS,
		PROCESS_BOOT_ID,
	])) as { got: boolean }[];
	return row?.got === true;
}

/**
 * Does the lease's session still hold the lock? If not (its session ended and
 * the client reconnected), re-take it — loudly — on the new session. The first
 * statement after a lost session fails on the dead socket, so the check is
 * tried twice (the client reconnects in between); a database still unreachable
 * answers false and is retried on the next call.
 */
async function verifyLivenessLease(lease: LivenessLease): Promise<boolean> {
	let failure: unknown;
	for (let attempt = 0; attempt < 2; attempt++) {
		try {
			return await checkOrRetakeLease(lease);
		} catch (error) {
			failure = error;
		}
	}
	console.error('[liveness] verifying the liveness lease failed:', failure);
	return false;
}

/** One check of the lease's lock on its session; re-takes it when the session lost it. */
async function checkOrRetakeLease(lease: LivenessLease): Promise<boolean> {
	const [row] = (await lease.client.unsafe(
		`SELECT EXISTS (SELECT 1 FROM pg_locks
		   WHERE locktype = 'advisory' AND pid = pg_backend_pid() AND granted
		     AND classid = $1 AND objid = hashtext($2)::oid AND objsubid = 2) AS held`,
		[PROCESS_LIVENESS_LOCK_CLASS, PROCESS_BOOT_ID],
	)) as { held: boolean }[];
	if (row?.held === true) {
		lease.verifiedAt = Date.now();
		return true;
	}
	const retaken = await armLease(lease.client);
	console.error(
		retaken
			? '[liveness] the liveness lease was LOST (its session ended) — re-taken; peers may have read this process as dead in between'
			: '[liveness] the liveness lease was LOST and could not be re-taken (held by another session) — this process reads as dead to its peers',
	);
	if (retaken) lease.verifiedAt = Date.now();
	return retaken;
}

/** Release the lease (closeDatabasePool, before `pool.end()`); never throws. */
async function releaseProcessLiveness(): Promise<void> {
	const held = livenessLease;
	livenessLease = null;
	const lease =
		held === null
			? null
			: await held.catch(() => {
					// swallow:probe failed lease attempt already logged during hold; null means none to release
					return null;
				});
	if (lease === null) return;
	try {
		await lease.client.unsafe('SELECT pg_advisory_unlock($1::int, hashtext($2))', [
			PROCESS_LIVENESS_LOCK_CLASS,
			PROCESS_BOOT_ID,
		]);
	} catch (error) {
		// The session is gone: it took the lock with it.
		reportDegraded('liveness', 'lease_unlock_failed', error);
	} finally {
		await lease.client.close({ timeout: 1 }).catch(() => {
			// swallow:cleanup best-effort close during pool shutdown
		});
	}
}

/**
 * Is the process of `bootId` alive — does a session still hold its liveness
 * lease? THIS process always is. Probed in ONE statement (take the lock; if
 * taken, give it straight back) through the gated `sql`: inside a claim's
 * transaction it runs on THAT connection (a session lock taken and released in
 * one statement leaves nothing behind), never a second connection held across
 * the claim's row lock. A lease nobody holds is a dead owner. A probe racing
 * another prober may read "alive" for an instant — the safe answer (the work
 * is left, never taken twice).
 */
export async function isProcessAlive(bootId: string): Promise<boolean> {
	if (bootId === PROCESS_BOOT_ID) return true;
	const [row] = (await sql.unsafe(
		`SELECT CASE WHEN pg_try_advisory_lock($1::int, hashtext($2))
		             THEN NOT pg_advisory_unlock($1::int, hashtext($2))
		             ELSE true END AS alive`,
		[PROCESS_LIVENESS_LOCK_CLASS, bootId],
	)) as { alive: boolean }[];
	return row?.alive === true;
}

/**
 * Close both pools (tests and graceful shutdown), MAINTENANCE FIRST and BOUNDED.
 * A maintenance statement is unbounded by design (a data update, a REINDEX), so
 * an unconditional `end()` would wait for it — hours — and the orphaned
 * backend would keep its locks (and the update engine's advisory lock) until
 * its statement ended. So: cancel every running statement of THIS process's
 * maintenance pool (found by its application_name, on a dedicated connection —
 * neither pool, which may both be saturated at shutdown — bounded by
 * MAINTENANCE_CANCEL_BUDGET_MS), then close the maintenance pool
 * with a timeout (a connection still busy after it is closed forcibly), then
 * the request pool. A cancelled transaction rolls back — for the update engine
 * that is its documented restart semantics (the rerun is the resume). The
 * NON-TRANSACTIONAL lane (runWithoutStatementTimeout) is closed with the same
 * bound but never cancelled: its statements do not roll back (a cancelled
 * CONCURRENTLY build leaves an invalid index).
 */
export async function closeDatabasePool(): Promise<void> {
	// The liveness lease's reserved connection first: held, it keeps `pool.end()` waiting.
	await releaseProcessLiveness();
	await closePoolLanes(cancelMaintenanceStatements);
}
