/**
 * OPPORTUNISTIC dd1758 unpublish retry (DIFFUSION_SPEC §3 "Delete propagation
 * + retry": retried on boot / OPPORTUNISTICALLY / manually).
 *
 * A record deleted while its publication target was unreachable leaves a
 * dd1758 row with action `unpublish_pending` (3): the work-system delete
 * always succeeds, the removal from the public site is owed. PHP redeemed that
 * debt on every publish run — `dd_diffusion_api::diffuse` :171-183 calls
 * `diffusion_delete::retry_pending()` before resolving anything, guarded by a
 * catch-all, on the first chunk only:
 *
 *   "if the engine/targets are up for publishing, they are up for deleting.
 *    Fire-and-forget — never fails the publish run."
 *
 * The TS port kept only the MANUAL door (the `retry_pending_deletions` action
 * behind the diffusion_server_control widget), so a deleted interview whose
 * delete propagation failed stayed live on the public site until an
 * administrator happened to press a button — indefinitely, in practice
 * (audit 2026-08_oh1_beta §5.3). This restores the automatic half.
 *
 * TWO AUTOMATIC CALLERS: a publish run's start (runner.ts), and a `media_index`
 * reconcile apply that held the publication targets' fence (diffusion/api/
 * reconcile.ts runMediaIndexReconcile) — that hold leaves request-path deletes
 * pending on an install where no publish run may follow, so the run that held
 * the fence pays what it left (closure review 2026-10-22). There is no boot
 * drain of its own: the boot `media_index` run drains only when it fenced.
 *
 * SERIALIZATION (why this file owns a lock). The manual door was implicitly
 * single-operator: one administrator, one button. The automatic door is not —
 * the scheduler runs DEDALO_DIFFUSION_MAX_RUNNERS runners concurrently (2 by
 * default, jobs/scheduler.ts), and `retryPendingDiffusion` SELECTs up to 100
 * pending rows with no claim and no lock, then deletes + UPDATEs them. Two
 * publish jobs starting together would drain the SAME rows in parallel:
 * duplicate delete propagation to the target and duplicate jsonb_set UPDATEs.
 * The whole retry therefore runs under a Postgres SESSION advisory lock; a
 * runner that does not win it simply does not retry this pass (the queue is
 * drained by the one that did, and the next publish run retries again).
 *
 * EVERY drain door takes that lock — not only the automatic ones (RCX-204). The
 * explicit doors (the `retry_pending_deletions` action and the maintenance
 * widget's retry, both through retryPendingDeletionsExplicitly) run inside the
 * same single-flight: an administrator pressing retry while a run's opening
 * drain is working would otherwise SELECT the same unclaimed rows and attempt
 * each twice (duplicate target deletes, `attempts` stamped twice). Losing the
 * lock there is answered, not silent — `{ busy: true }`, "a drain is already
 * running" — and the caller's `limit` is clamped at the door to an integer in
 * [1, MAX_EXPLICIT_RETRY_LIMIT]: the drain is serial, so the limit bounds the
 * work of one request.
 *
 * CONNECTIONS (RCX-212): a drain holds TWO Postgres connections — the reserved
 * one carrying the session lock, and each row's delete-door transaction beside
 * it (core/diffusion_bridge/target_lock.ts withDeleteDoorLock, held for the
 * whole target DELETE). A publication runner drains at its start while its
 * heartbeat must keep running, so a runner needs THREE
 * (jobs/target_fence.ts assertRunnerPool, the DB_POOL_MAX floor).
 *
 * THE RETURN CONTRACT, precisely (the previous version documented "report
 * lines the run report prints" while the runner only console.error'd them —
 * the job row, which the same change calls the operator's only view of a
 * partial publication, saw nothing):
 *
 *   - `log`    — informational lines for the run log. A fully drained queue is
 *                NOT an error: it is the system working.
 *   - `errors` — lines that belong in the job row's `errors[]`, i.e. a debt
 *                still owed after the attempt, or an attempt that could not
 *                run at all. Those flip the run to "Partial success", which is
 *                exactly what they are: records still live on the public site
 *                that the archive has deleted.
 *
 * It NEVER throws: a retry that cannot run is a line, not a failed publication.
 *
 * Gate: test/unit/diffusion_compile_degrade_native.test.ts (behaviour + the
 * tripwire that the runner actually calls this AND routes both buckets).
 */

import { sql } from '../../core/db/postgres.ts';
import { reportFailureText } from '../report_line.ts';

/** What `retryPendingDiffusion` reports back (kept structural, not imported). */
export interface PendingRetryOutcome {
	total: number;
	retried: number;
	remaining: number;
}

/** The retry implementation; injectable so the policy can be gated purely. */
export type PendingRetryFn = () => Promise<PendingRetryOutcome>;

/**
 * Cross-runner mutual exclusion. Returns the outcome, or null when another
 * runner is already draining the queue (nothing to report: the work is being
 * done). Injectable so the gate can pin both branches without a database.
 */
export type PendingRetrySingleFlight = (
	work: PendingRetryFn,
) => Promise<PendingRetryOutcome | null>;

/** What the runner does with the outcome (see the header's return contract). */
export interface PendingRetryReport {
	/** Informational lines for the run log. */
	log: string[];
	/** Lines that must reach the job row's errors[] (debt still owed). */
	errors: string[];
}

/**
 * Advisory-lock key for the dd1758 drain. Postgres advisory locks share ONE
 * global keyspace, so every key in this engine is picked to be distinct and
 * greppable: `LOCK_KEY` in src/ai/rag/queue.ts (918273645) is the only other
 * session-level one; matrix node locks are xact-scoped hashtext values.
 */
export const PENDING_RETRY_LOCK_KEY = 17581758;

/**
 * Default: the native dd1758 retry (src/core/diffusion_bridge/diffusion_delete.ts,
 * the SAME implementation the manual admin action drives — one retry engine,
 * two doors). Lazily imported so a runner that never publishes does not pull
 * the delete subsystem in.
 */
function defaultPendingRetry(): Promise<PendingRetryOutcome> {
	return defaultExplicitRetry(DEFAULT_EXPLICIT_RETRY_LIMIT);
}

/**
 * Default single-flight: `pg_try_advisory_lock` on a RESERVED connection.
 *
 * Reserved, because a session-level advisory lock belongs to the connection
 * that took it — issued through the pool, the unlock could land on a different
 * connection and leak the lock for the life of the process. Session-level
 * rather than xact-level, because the retry propagates deletes to EXTERNAL
 * targets (MariaDB / files), and a transaction that spans target I/O is a
 * FENCE UNIT's (core/diffusion_bridge/target_lock.ts withTargetLock; the
 * runner's is jobs/target_fence.ts withFencedBatch): one target's I/O, no
 * matrix row lock, bounded by FENCE_IDLE_BOUND_MS. A drain-long transaction
 * would be neither. The retry's SQL executor
 * (targets/mariadb/delete_record.ts) takes each target's fence itself —
 * inside this drain's patient scope (withPatientDeleteWait: one bounded budget)
 * — so a target a publication run is writing is left pending, never raced.
 *
 * Not winning the lock is not an error and not a skip worth reporting: another
 * runner is draining the very same rows right now.
 */
async function defaultSingleFlight(work: PendingRetryFn): Promise<PendingRetryOutcome | null> {
	const reserved = await sql.reserve();
	try {
		const rows = (await reserved.unsafe('SELECT pg_try_advisory_lock($1) AS got', [
			PENDING_RETRY_LOCK_KEY,
		])) as { got: boolean | string }[];
		const got = rows[0]?.got;
		if (got !== true && got !== 't' && got !== 'true') return null;
		try {
			return await work();
		} finally {
			await reserved.unsafe('SELECT pg_advisory_unlock($1)', [PENDING_RETRY_LOCK_KEY]);
		}
	} finally {
		reserved.release();
	}
}

/** Default `limit` of an explicit drain that names none (retryPendingDiffusion's own default). */
export const DEFAULT_EXPLICIT_RETRY_LIMIT = 100;

/**
 * Ceiling of an explicit drain's `limit`: the drain retries its rows serially,
 * each one possibly waiting on its target, inside ONE request — a caller's
 * 1e6 would retry the whole queue in one call (RCX-204).
 */
export const MAX_EXPLICIT_RETRY_LIMIT = 1000;

/**
 * A caller-supplied drain limit made safe BEFORE the work: an integer in
 * [1, MAX_EXPLICIT_RETRY_LIMIT]; anything that is not a finite number (absent,
 * a string, NaN, ±Infinity) is the default. Never a value that renders as
 * `1e+21` in SQL.
 */
export function clampExplicitRetryLimit(limit: unknown): number {
	if (typeof limit !== 'number' || !Number.isFinite(limit)) return DEFAULT_EXPLICIT_RETRY_LIMIT;
	return Math.min(MAX_EXPLICIT_RETRY_LIMIT, Math.max(1, Math.floor(limit)));
}

/** An explicit drain's answer: the outcome, or `busy` when another drain holds the lock. */
export type ExplicitRetryOutcome = (PendingRetryOutcome & { busy: false }) | { busy: true };

/** The explicit drain's work for one clamped limit; injectable for the gate. */
export type ExplicitRetryFn = (limit: number) => Promise<PendingRetryOutcome>;

/**
 * Default drain work, every door: the native retry, PATIENT — a drain exists to
 * pay the debt, so it waits (one bounded budget) for a busy target.
 */
async function defaultExplicitRetry(limit: number): Promise<PendingRetryOutcome> {
	const { retryPendingDiffusion } = await import('../../core/diffusion_bridge/diffusion_delete.ts');
	const { withPatientDeleteWait } = await import('../../core/diffusion_bridge/target_lock.ts');
	return withPatientDeleteWait(() => retryPendingDiffusion(limit));
}

/**
 * THE EXPLICIT DRAIN DOOR (the action and the widget, through the api facade):
 * the caller's limit clamped, the work inside the SAME single-flight as the
 * automatic drains. It never waits for the lock — losing it answers
 * `{ busy: true }` at once (the rows are being drained right now).
 */
export async function retryPendingDeletionsExplicitly(
	limit?: unknown,
	retry: ExplicitRetryFn = defaultExplicitRetry,
	singleFlight: PendingRetrySingleFlight = defaultSingleFlight,
): Promise<ExplicitRetryOutcome> {
	const bounded = clampExplicitRetryLimit(limit);
	const outcome = await singleFlight(() => retry(bounded));
	return outcome === null ? { busy: true } : { ...outcome, busy: false };
}

/**
 * Drain what can be drained of the pending-unpublish queue, and describe it.
 *
 * Everything is empty when the queue was empty or another runner holds the
 * drain lock (nothing to say). A drained queue produces a log line. Rows still
 * owed after the attempt — or an attempt that threw — produce an ERROR line,
 * because a record the archive deleted is still live on the public site.
 */
export async function retryPendingUnpublishOpportunistically(
	retry: PendingRetryFn = defaultPendingRetry,
	singleFlight: PendingRetrySingleFlight = defaultSingleFlight,
): Promise<PendingRetryReport> {
	try {
		const outcome = await singleFlight(retry);
		// null = another runner owns the drain this pass; 0 rows = nothing owed.
		if (outcome === null || outcome.total === 0) return { log: [], errors: [] };
		const summary =
			`pending unpublish queue: ${outcome.total} row(s) owed, retried ${outcome.retried}, ` +
			`${outcome.remaining} still pending`;
		return outcome.remaining > 0 ? { log: [], errors: [summary] } : { log: [summary], errors: [] };
	} catch (error) {
		// PHP catches Throwable here for exactly this reason: an unreachable
		// target must never fail a publication run. It must not be INVISIBLE
		// either — an un-attempted retry is a debt, so it goes to errors[]: the
		// registered sentence + code (the job's result.errors[] reaches non-admin
		// readers); the thrown value goes to the server log (P2-23).
		return {
			log: [],
			errors: [
				`pending unpublish retry failed: ${reportFailureText(error, { subsystem: 'diffusion' })}`,
			],
		};
	}
}
