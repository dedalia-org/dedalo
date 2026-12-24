/**
 * MEDIA COPY RECONCILE — the run of the `media_copy` definition
 * (src/diffusion/api/reconcile.ts; engineering/PUBLICATION_HOST_SPEC.md §5.2; plan M3/M4/M6).
 *
 * STORES. Desired = `pub/` ∩ public-quality files on the work host (desiredPublicFiles —
 * Rule B's own decision, M1) against each COPY-mode publication agent's manifest (files +
 * mirrored pub/ markers). Drift per host = the planned puts, deletions and mark changes.
 *
 * ONE LANE, ONE MODE RULE. Everything host-facing goes through the facade beside this file
 * (src/diffusion/api/media_copy.ts):
 *   - DRY: planMediaCopyHost — Task 9's hostTakesCopy with no n/a write, then planCopy.
 *     Writes NOTHING but the local sha cache (no runtime, no agent mutation).
 *   - APPLY: first, OUTSIDE the lane, withdrawStrayMarkers (a marker the agent holds with
 *     no local pub/: an unpublish made in another process — a runner — must not queue
 *     behind a running round); then inMediaCopyHostLane — ONE unit of the started worker's per-host serialized
 *     lane (direct in a CLI process; the advisory target lock orders it across processes)
 *     holds the pre-plan, the round and the re-plan, so a scheduled run never interleaves
 *     with a pub/ hook run and `applied` never counts a hook run's work. Mode detection, the non-copy verdict (debt
 *     kept: media_copy_status.ts nonCopyRuntime), round failures (transient → pending,
 *     other → failed, by CODE) and the pending-deletion bookkeeping are all Task 9's; this
 *     run writes the runtime ONLY when the lane itself throws (no other writer records
 *     that), as `failed` + the code, with `pending_deletions` untouched.
 *
 * MEASURED, NEVER CLAIMED. An apply plans first (`planned`), syncs, then RE-PLANS against
 * the agent manifest (`remaining`): `applied = planned − remaining`. An unpublish the agent
 * never confirmed stays pending debt (red in the panel past one period) and is never
 * reported as done. A host the agent no longer declares copy while it still holds bytes
 * or debt answers its runtime code (copy_mode_withdrawn) as the outcome error. Hosts run
 * one at a time; one failing host never hides another nor stops the hosts after it: a host
 * whose OWN runtime file is refused (corrupt, wrong mode, locked) answers `runtime_<reason>`
 * as its outcome error, and the round goes on (RCZ-164 / RDA-469). A corrupt REGISTRY still
 * throws (loud, never "no hosts").
 */

import { DedaloError } from '../../core/errors/dedalo_error.ts';
import { reportDegraded } from '../../core/errors/swallow.ts';
import { scheduleProbeAfterCopyBatch } from '../../core/publication_host/probe.ts';
import { loadRegistry, type PublicationHostRecord } from '../../core/publication_host/registry.ts';
import {
	type HostRuntime,
	loadHostRuntime,
	RuntimeStateError,
} from '../../core/publication_host/runtime.ts';
import { pairingOf, updateRuntimeOfPairing } from '../../core/publication_host/same_pairing.ts';
import {
	type ReconcileReport,
	type ReconcileRunOptions,
	type ReconcileScope,
	unjudgedUnits,
} from '../../core/reconcile/registry.ts';
import { type CopyPlan, planCopy } from '../targets/mediastore/media_copy.ts';
import type { CopyApplyReport } from '../targets/mediastore/media_copy_apply.ts';
import {
	inMediaCopyHostLane,
	type LaneSync,
	planMediaCopyHost,
	withdrawStrayMarkers,
} from './media_copy.ts';

export interface MediaCopyHostOutcome {
	/** Task 9's copy-mode verdict; null when it could not be decided (the run failed first). */
	takes_copy: boolean | null;
	/** The plan measured before any change; null on a skip or a failed planning pass. */
	planned: { put: number; del: number; mark: number } | null;
	/** What the lane sent (CopyApplyReport); null on a dry run or a skip. */
	sent: { put: number; deleted: number; marked: number } | null;
	/** The lane's round state (CopyApplyReport.state); null on a dry run or a skip. */
	state: 'ok' | 'pending' | 'failed' | null;
	/** Runtime pending deletions after this run (the unverified-deletion debt). */
	pending_deletions: number;
	/** Plan size re-measured after an error-free apply; null otherwise. */
	remaining: number | null;
	/** A code (DedaloError code, internal.unexpected, deletion_unverified…) — the text goes to the log. */
	error: string | null;
}

type Counts = NonNullable<MediaCopyHostOutcome['planned']>;
type MediaCopyRow = HostRuntime['media_copy'];

function emptyOutcome(): MediaCopyHostOutcome {
	return {
		takes_copy: null,
		planned: null,
		sent: null,
		state: null,
		pending_deletions: 0,
		remaining: null,
		error: null,
	};
}

function countsOf(plan: CopyPlan): Counts {
	return { put: plan.put.length, del: plan.del.length, mark: plan.mark.length };
}

function sizeOf(counts: Counts | null): number {
	return counts === null ? 0 : counts.put + counts.del + counts.mark;
}

function loggedCode(name: string, phase: string, error: unknown): string {
	console.error(`[media_copy] ${name} (${phase}) failed:`, error);
	if (error instanceof RuntimeStateError) return `runtime_${error.reason}`;
	return error instanceof DedaloError ? error.code : 'internal.unexpected';
}

async function runtimeRow(name: string): Promise<MediaCopyRow | undefined> {
	return (await loadHostRuntime(name))?.media_copy;
}

async function pendingDeletions(name: string): Promise<number> {
	return (await runtimeRow(name))?.pending_deletions.length ?? 0;
}

/** The recorded debt of a host that already FAILED: a record that cannot be read counts 0 here. */
async function knownDebt(name: string): Promise<number> {
	const [read] = await Promise.allSettled([pendingDeletions(name)]);
	if (read.status === 'fulfilled') return read.value;
	reportDegraded('media_copy', 'pending_deletions', read.reason, { host: name });
	return 0;
}

function selectHosts(scope: ReconcileScope | undefined): PublicationHostRecord[] {
	const hosts = loadRegistry().hosts;
	if (scope === undefined) return hosts;
	const unknown = scope.filter((name) => !hosts.some((host) => host.name === name));
	if (unknown.length > 0) {
		throw new DedaloError('resource.not_found', {
			message: `media_copy: unknown publication host(s): ${unknown.join(', ')}`,
			// The names are the operator's own input: said back, so a typing error reads as one.
			publicMessage: `No publication host is registered under this name: ${unknown.join(', ')}`,
			coordinates: { publication_host: unknown.join(',') },
		});
	}
	return hosts.filter((host) => scope.includes(host.name));
}

/** The dry pass: writes nothing (but the sha cache). Also the apply's `planned` measurement. */
async function dryOutcome(name: string): Promise<MediaCopyHostOutcome> {
	const found = await planMediaCopyHost(name);
	const planned = found.takesCopy ? countsOf(found.plan) : null;
	return {
		...emptyOutcome(),
		takes_copy: found.takesCopy,
		planned,
		pending_deletions: await pendingDeletions(name),
	};
}

async function remainingAfter(name: string, report: CopyApplyReport): Promise<number | null> {
	if (report.error !== null) return null;
	try {
		return sizeOf(countsOf(await planCopy(name)));
	} catch (error) {
		loggedCode(name, 're-plan', error);
		return null;
	}
}

/** The lane itself threw: the one outcome no other writer records. Debt untouched. */
async function laneThrew(
	name: string,
	pairing: string | null,
	error: unknown,
	planned: Counts | null,
): Promise<MediaCopyHostOutcome> {
	const code = loggedCode(name, 'apply', error);
	try {
		await updateRuntimeOfPairing(name, pairing, (cur) => ({
			...cur,
			media_copy: { ...cur.media_copy, state: 'failed', error: code },
		}));
	} catch (unrecorded) {
		reportDegraded('media_copy', 'failure_unrecorded', unrecorded, { host: name });
	}
	return {
		...emptyOutcome(),
		takes_copy: true,
		planned,
		state: 'failed',
		pending_deletions: await knownDebt(name),
		error: code,
	};
}

/** Skipped as non-copy: the runtime verdict decides whether debt is still held (copy_mode_withdrawn). */
async function notCopyOutcome(name: string): Promise<MediaCopyHostOutcome> {
	const row = await runtimeRow(name);
	const error = row?.state === 'failed' ? (row.error ?? 'failed') : null;
	return {
		...emptyOutcome(),
		takes_copy: false,
		pending_deletions: row?.pending_deletions.length ?? 0,
		error,
	};
}

async function sentOutcome(
	name: string,
	planned: Counts | null,
	report: CopyApplyReport,
): Promise<MediaCopyHostOutcome> {
	return {
		takes_copy: true,
		planned,
		sent: {
			put: report.put,
			deleted: report.deleted,
			marked: report.withdrawn + report.published,
		},
		state: report.state,
		pending_deletions: report.pending_deletions,
		remaining: await remainingAfter(name, report),
		error: report.error,
	};
}

/** Inside ONE lane unit: planned → round → remaining (no hook run between them). */
async function applyInLane(name: string, sync: LaneSync): Promise<MediaCopyHostOutcome> {
	// A pre-plan that fails (an unreachable agent) yields planned null; the round runs
	// anyway, so Task 9 records the round failure through its own writer.
	const pairing = pairingOf(name);
	const { planned } = await failureAsOutcome(name, 'plan', dryOutcome(name));
	let report: CopyApplyReport | null;
	try {
		report = await sync();
	} catch (error) {
		return laneThrew(name, pairing, error, planned);
	}
	if (report === null) return notCopyOutcome(name);
	// Phase 6 (P3): a reconcile apply is the other copy-apply driver (its round runs as a
	// lane unit, so the worker's afterSync never sees it); same trigger, same coalesced lane.
	void scheduleProbeAfterCopyBatch(name, report);
	return sentOutcome(name, planned, report);
}

/**
 * BEFORE the lane: withdraw every marker the agent holds that no local `pub/` backs
 * (withdrawStrayMarkers — no lane, no lock). The lane may be busy with a long first copy
 * or AV round; an unpublish no in-process flip reached (made by a runner) must not wait
 * for it. Best-effort: a failure is logged (0) and the lane round withdraws again.
 */
async function withdrawBeforeLane(name: string): Promise<number> {
	try {
		return await withdrawStrayMarkers(name);
	} catch (error) {
		loggedCode(name, 'pre-lane withdrawal', error);
		return 0;
	}
}

/** The pre-lane withdrawals are planned mark changes, sent: measured like the lane's own. */
function withEarlyMarks(outcome: MediaCopyHostOutcome, early: number): MediaCopyHostOutcome {
	if (early === 0 || outcome.planned === null) return outcome;
	return {
		...outcome,
		planned: { ...outcome.planned, mark: outcome.planned.mark + early },
		sent: outcome.sent === null ? null : { ...outcome.sent, marked: outcome.sent.marked + early },
	};
}

async function applyOutcome(name: string): Promise<MediaCopyHostOutcome> {
	const early = await withdrawBeforeLane(name);
	const outcome = await inMediaCopyHostLane(name, (sync) => applyInLane(name, sync));
	return withEarlyMarks(outcome, early);
}

/** One host's turn: the hosts after a failed one still run. */
function hostOutcome(name: string, apply: boolean): Promise<MediaCopyHostOutcome> {
	return failureAsOutcome(name, 'round', apply ? applyOutcome(name) : dryOutcome(name));
}

/** What `turn` answers, or its failure as this host's outcome: the code and the debt recorded. */
async function failureAsOutcome(
	name: string,
	phase: string,
	turn: Promise<MediaCopyHostOutcome>,
): Promise<MediaCopyHostOutcome> {
	const [settled] = await Promise.allSettled([turn]);
	if (settled.status === 'fulfilled') return settled.value;
	const error = loggedCode(name, phase, settled.reason);
	return { ...emptyOutcome(), pending_deletions: await knownDebt(name), error };
}

/** A failed host's drift is its known debt (at least 1: its state is unknown). */
function hostDrift(outcome: MediaCopyHostOutcome): number {
	if (outcome.error !== null) return Math.max(1, outcome.pending_deletions);
	const debt = outcome.takes_copy === false ? outcome.pending_deletions : 0;
	return Math.max(sizeOf(outcome.planned), outcome.remaining ?? 0, debt);
}

function hostApplied(outcome: MediaCopyHostOutcome): number {
	if (outcome.planned === null || outcome.remaining === null) return 0;
	return Math.max(0, sizeOf(outcome.planned) - outcome.remaining);
}

export async function runMediaCopyReconcile({
	apply,
	scope,
}: ReconcileRunOptions): Promise<ReconcileReport> {
	const hosts: Record<string, MediaCopyHostOutcome> = {};
	for (const host of selectHosts(scope)) {
		hosts[host.name] = await hostOutcome(host.name, apply);
	}
	const outcomes = Object.values(hosts);
	return {
		drift: outcomes.reduce((sum, outcome) => sum + hostDrift(outcome), 0),
		applied: outcomes.reduce((sum, outcome) => sum + hostApplied(outcome), 0),
		unjudged: unjudgedUnits({ failed: outcomes.filter(({ error }) => error !== null).length }),
		detail: { hosts },
	};
}
