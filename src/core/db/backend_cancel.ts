/**
 * POSTGRES BACKEND CANCEL (split out of postgres.ts, plan Q3.8; only its sibling
 * modules import it, every other module the postgres.ts facade): a cancel, or a
 * pg_xact_status read, on a SHORT-LIVED DEDICATED connection — never a pooled
 * one, which may be saturated exactly when this is needed — and the
 * failed-unit outcome poll built on it.
 */

import type { SQL } from 'bun';
import { DedaloError } from '../errors/dedalo_error.ts';
import { reportDegraded } from '../errors/swallow.ts';
import {
	dedicatedConnections,
	MAINTENANCE_APPLICATION_NAME,
	openDedicatedConnection,
} from './pool.ts';

/**
 * Cancel bound: how long one cancel (a stopped maintenance run's, or the
 * shutdown's of every running maintenance statement — sendCancel) may take.
 * (The maintenance pool's close bound after the shutdown cancel is
 * pool.ts MAINTENANCE_CLOSE_TIMEOUT_S.)
 */
const MAINTENANCE_CANCEL_BUDGET_MS = 2000;

/** How long one `pg_xact_status` read (readTransactionStatus) may take. */
const XACT_STATUS_BUDGET_MS = 2000;

/**
 * pg_cancel_backend for this process's active maintenance backends, bounded;
 * never throws. Scoped THREE ways, because pg_stat_activity is cluster-wide: the
 * per-boot application_name (another process — another install, a CLI container
 * that is also PID 1 — never carries it), this DATABASE, and this ROLE (a
 * foreign role's row would make pg_cancel_backend raise and abort the whole
 * SELECT, leaving this process's own statements running).
 */
export async function cancelMaintenanceStatements(): Promise<void> {
	await sendCancel(
		`SELECT pg_cancel_backend(pid) FROM pg_stat_activity
		 WHERE application_name = $1 AND datname = current_database() AND usename = current_user
		   AND state <> 'idle' AND pid <> pg_backend_pid()`,
		[MAINTENANCE_APPLICATION_NAME],
		'shutdown',
	);
}

/**
 * Run `work` on a SHORT-LIVED DEDICATED connection (application_name
 * `dedalo_<label>:<pid>`), bounded by `budgetMs`: `{ value }`, or 'timed out'
 * (a rejection propagates). Never a pooled connection: both pools — and their
 * gates — may be saturated exactly when this is needed (a stop under load, a
 * shutdown, the verdict of a run whose released slot went straight to the next
 * queued maintenance waiter), and work queued behind the traffic it should
 * relieve or judge is no bound at all. The connection takes no pool slot — only
 * one of the DEDICATED_CONNECTIONS_MAX dedicated slots (makeDedicatedCounter),
 * whose wait counts inside `budgetMs` — and is closed in the background right
 * after (a statement still pending past the budget gets one more second, then
 * the connection is closed forcibly); its slot returns when the close settles.
 */
async function onDedicatedConnection<T>(
	label: string,
	work: (connection: SQL) => Promise<T>,
	budgetMs: number,
): Promise<{ value: T } | 'timed out'> {
	let connection: SQL | null = null;
	let finished = false;
	const closeOnce = () => {
		if (connection === null) return;
		const opened = connection;
		connection = null;
		void opened
			.close({ timeout: 1 })
			.catch((error: unknown) => reportDegraded('db', 'dedicated_close_failed', error))
			.finally(() => dedicatedConnections.release());
	};
	const running = (async (): Promise<{ value: T } | 'timed out'> => {
		await dedicatedConnections.acquire();
		// The budget ran out while this waited for a slot: hand it straight back.
		// The race already answered 'timed out' — this is that same verdict, never
		// a failure (nothing reads it; a throw here was an untyped zero-tier site).
		if (finished) {
			dedicatedConnections.release();
			return 'timed out';
		}
		connection = openDedicatedConnection(`dedalo_${label}:${process.pid}`);
		return { value: await work(connection) };
	})();
	// A rejection after the budget lost the race must not surface as unhandled.
	running.catch(() => {
		// swallow:cleanup losing race rejection discarded after timeout budget elapsed
	});
	try {
		return await Promise.race([running, Bun.sleep(budgetMs).then(() => 'timed out' as const)]);
	} finally {
		finished = true;
		closeOnce();
	}
}

/**
 * A running statement's CANCEL TARGET: its backend pid and the start of the
 * transaction it runs in (`pg_stat_activity.xact_start`, as text). Read INSIDE
 * that transaction (readCancelTarget); a cancel names both
 * (cancelBackendStatement), so it can never reach a later transaction on the
 * same backend — a pooled connection outlives the work that read the target.
 */
export interface BackendCancelTarget {
	pid: number;
	xactStart: string;
}

/**
 * The cancel target of the transaction `executor` is in — the ambient
 * transaction through `sql`, or a `sql.reserve()`d connection after its BEGIN.
 * `undefined` outside a transaction (no xact_start to guard the cancel by).
 */
export async function readCancelTarget(executor: {
	unsafe(statement: string, params: never[]): Promise<unknown>;
}): Promise<BackendCancelTarget | undefined> {
	const [row] = (await executor.unsafe(
		'SELECT pid, xact_start::text AS xact_start FROM pg_stat_activity WHERE pid = pg_backend_pid()',
		[],
	)) as { pid: number; xact_start: string | null }[];
	if (row === undefined || row.xact_start === null) return undefined;
	return { pid: row.pid, xactStart: row.xact_start };
}

/**
 * Cancel the statement `target`'s transaction is running NOW —
 * `pg_cancel_backend`, sent on a short-lived DEDICATED connection (sendCancel),
 * so it can starve behind neither pool, and guarded by the transaction's start:
 * once that transaction ended the cancel matches no row and reaches nothing.
 * ONE-SHOT: it reaches only a statement RUNNING when it lands (PostgreSQL
 * discards a cancel that finds the backend idle between two statements), so a
 * caller makes its abort sticky at its own statement door. Never throws (a
 * failed cancel is logged). The one cancel door of the maintenance unit's abort
 * (OPS-6) and the export selection cursor's Stop (selection_cursor.ts).
 */
export function cancelBackendStatement(target: BackendCancelTarget, label: string): Promise<void> {
	return sendCancel(
		'SELECT pg_cancel_backend(pid) FROM pg_stat_activity WHERE pid = $1 AND xact_start = $2::timestamptz',
		[target.pid, target.xactStart],
		label,
	);
}

/**
 * Send ONE cancel statement on a dedicated connection (onDedicatedConnection),
 * bounded by MAINTENANCE_CANCEL_BUDGET_MS; never throws (a failed cancel is
 * logged).
 */
async function sendCancel(
	statement: string,
	params: (string | number)[],
	_label: string,
): Promise<void> {
	try {
		await onDedicatedConnection(
			'cancel',
			(connection) => connection.unsafe(statement, params),
			MAINTENANCE_CANCEL_BUDGET_MS,
		);
	} catch (error) {
		reportDegraded('db', 'backend_cancel_failed', error);
	}
}

/**
 * PostgreSQL's own record of transaction `xid` (xid8 text — the
 * MaintenanceTransactionContext `xid`): 'committed' | 'aborted' |
 * 'in progress' | null (too old, or never assigned). Read on a dedicated
 * connection (onDedicatedConnection) bounded by XACT_STATUS_BUDGET_MS, so the
 * verdict of a finished run never queues behind either pool. Throws when the
 * read fails or outlives its budget — the caller reports "outcome unknown".
 */
export async function readTransactionStatus(xid: string): Promise<string | null> {
	const outcome = await onDedicatedConnection(
		'xact_status',
		async (connection) =>
			(await connection.unsafe('SELECT pg_xact_status($1::xid8) AS status', [xid])) as {
				status: string | null;
			}[],
		XACT_STATUS_BUDGET_MS,
	);
	if (outcome === 'timed out') {
		throw new DedaloError('internal.unexpected', {
			message: `postgres: reading transaction ${xid}'s status outlived its ${XACT_STATUS_BUDGET_MS}ms budget`,
			coordinates: { xid },
		});
	}
	return outcome.value[0]?.status ?? null;
}

/** What a failed maintenance unit did (outcomeOfFailedUnit). */
export type FailedUnitOutcome = 'committed' | 'rolled_back' | 'unknown';

/** How long outcomeOfFailedUnit waits for a transaction PostgreSQL still reports in progress. */
const XACT_STATUS_POLL_MS: readonly number[] = [100, 200, 400, 800, 1500];

/** pg_xact_status's final answers, as a verdict. */
const XACT_VERDICT: Readonly<Record<string, 'committed' | 'rolled_back'>> = {
	committed: 'committed',
	aborted: 'rolled_back',
};

/**
 * What a failure its caller did not decide itself did to a maintenance unit
 * (MaintenanceTransactionContext `xid`). Such a failure — a lost connection, a
 * cancel, a pool force-closed at shutdown — may strike DURING COMMIT, when the
 * outcome is decided server-side, so PostgreSQL is asked about THIS attempt's
 * transaction (`pg_xact_status`, outside the dead transaction): 'committed' /
 * 'aborted' are the answer; 'in progress' (a COMMIT still waiting, e.g. on a
 * synchronous standby) is polled briefly; still in progress, NULL, or a failed
 * read is UNKNOWN — never "rolled back" on a guess. No xid means the attempt
 * failed before its transaction did any work: a certain rollback. The ONE
 * classifier of the update engine and the move_* transform engine.
 */
export async function outcomeOfFailedUnit(
	xid: string | undefined,
	options: { label: string; readStatus?: (xid: string) => Promise<string | null> },
): Promise<FailedUnitOutcome> {
	if (xid === undefined) return 'rolled_back';
	return (
		(await readFailedUnitOutcome(options.readStatus ?? readTransactionStatus, xid)) ?? 'unknown'
	);
}

/** Poll transaction status; null reports a failed read (caller maps to 'unknown'). */
async function readFailedUnitOutcome(
	readStatus: (xid: string) => Promise<string | null>,
	xid: string,
): Promise<FailedUnitOutcome | null> {
	try {
		return await pollXactStatus(readStatus, xid);
	} catch (error) {
		reportDegraded('db', 'xact_status_read_failed', error);
		return null;
	}
}

/** Read the status, polling while it is 'in progress'; anything else unfinal is unknown. */
async function pollXactStatus(
	readStatus: (xid: string) => Promise<string | null>,
	xid: string,
): Promise<FailedUnitOutcome> {
	for (const delayMs of [...XACT_STATUS_POLL_MS, null]) {
		const status = await readStatus(xid);
		const verdict = XACT_VERDICT[status ?? ''];
		if (verdict !== undefined) return verdict;
		if (status !== 'in progress' || delayMs === null) return 'unknown';
		await Bun.sleep(delayMs);
	}
	return 'unknown';
}
