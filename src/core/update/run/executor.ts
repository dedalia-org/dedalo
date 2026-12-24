/**
 * THE UPDATE RUN EXECUTOR (update audit 2026-10-29, design §3.1-3.2; U-01,
 * U-02, U-03, U-10, U-13; owner decisions D-1, D-2, D-9).
 *
 * Drives one run through its journal: every step is written BEFORE and AFTER
 * it happens, so a process that dies anywhere — and a code phase dies by
 * design (the swap restarts into the new tree) — is resumed from the file by
 * the next boot, never guessed at.
 *
 *   startUpdateRun   refuse a second run, plan, take the UPDATE_RUN lock,
 *                    maintenance ON, preflight, backup, then drive.
 *   resumeUpdateRun  at boot: the run in flight (if any) — settle the phase
 *                    that was running when the process went away, then drive.
 *   drive            each remaining phase in plan order; a failure takes the
 *                    side exit rollback.ts decides; all done → verify →
 *                    VERIFIED → confirm → CONFIRMED, maintenance restored.
 *
 * A phase that was RUNNING when the process went away is idempotent (design
 * §3.2) and runs again — except the code phase, whose outcome is a fact of the
 * booted tree: the identity the run installs, or the previous one (the swap
 * did not land, or the supervisor already rolled it back).
 *
 * Maintenance mode is held from PREFLIGHT_OK until the run ends (U-13): a run
 * that ends in NEEDS_DB_RESTORE or MANUAL leaves it ON — a human decides. The
 * state the operator had before the run is journaled and restored, never
 * assumed off.
 *
 * Every effect is a seam (`RunEffects`); production wiring lives in
 * run/production.ts.
 */

import { DedaloError, isDedaloError } from '../../errors/dedalo_error.ts';
import { emit } from '../../log/emit.ts';
import type { ReleasePlan, ReleaseStep } from '../catalog_file.ts';
import { IMAGE_UPDATE_OUTSTANDING } from '../image_update_channel.ts';
import {
	type BootedTree,
	blockingRun,
	completedPhases,
	createRunJournal,
	failureSentence,
	finishPhase,
	maintenanceRestored,
	type RunBackup,
	type RunJournal,
	readableInFlightRun,
	runDoorBlock,
	runsTargetTree,
	startPhase,
	transition,
	writeRunJournal,
} from './journal.ts';
import type { UpdateRunLock } from './lock.ts';
import { planRun, type RunPlan, releaseTripleOf, withOwedPhases } from './plan.ts';
import { canAutoRollback, dbRestoreReport, failureExit } from './rollback.ts';
import type { PredicateVerdict } from './verify.ts';

/** What one phase did. `restarting`: the process is about to exit into the new tree. */
export interface PhaseResult {
	outcome: 'ok' | 'failed' | 'skipped';
	evidence: Record<string, unknown>;
	restarting?: boolean;
}

export type PhaseRunner = (
	entry: { release: string; step: ReleaseStep },
	journal: RunJournal,
) => Promise<PhaseResult>;

/** The effects a run has on the install — production: run/production.ts. */
export interface RunEffects {
	/** The journals' directory. */
	root: string;
	lock: () => Promise<UpdateRunLock | null>;
	maintenance: { get: () => boolean; set: (on: boolean) => void };
	/** Null when the run may proceed, else the refusal sentence (nothing mutated yet). */
	preflight: (journal: RunJournal) => Promise<string | null>;
	/** Take the run's verified backup (or record the waiver). Throws on failure. */
	backup: (journal: RunJournal) => Promise<RunBackup>;
	runners: Readonly<Record<ReleaseStep['kind'], PhaseRunner>>;
	verify: (journal: RunJournal) => Promise<{ verified: boolean; verdicts: PredicateVerdict[] }>;
	/**
	 * Flip the code sentinel to confirmed (boot_confirm.ts) — the supervisor stands
	 * down. THROWS when the confirmation did not land: the run then stays VERIFIED
	 * (the next boot retries), never CONFIRMED over a pending sentinel.
	 */
	confirm: (journal: RunJournal) => Promise<void>;
	/** Put the previous code back (a restart follows); only ever after canAutoRollback allowed it. */
	rollbackCode: (journal: RunJournal) => Promise<void>;
	/** The release identity of the tree this process runs. */
	bootedRelease: () => string;
	/** The booted tree's install digest (install_stamp.ts), null when unstamped. */
	bootedDigest?: () => string | null;
	/** Called with every journal the run persists (production: /health's update_run facts). */
	report?: (journal: RunJournal) => void;
	/** NEEDS_DB_RESTORE: flip the code sentinel to needs_restore — no supervisor may roll back. */
	markNeedsRestore: (journal: RunJournal) => Promise<void>;
	/**
	 * AB10: a run that OWNED this boot (it has a code phase: the boot gave the online
	 * migration lane up to the run's confirm) ended on the PREVIOUS tree without
	 * confirming — the swap did not land (FAILED_PRE_SWAP) or the supervisor put
	 * the previous tree back (ROLLED_BACK_CODE). The tree stays and serves, so it
	 * gets back the lane its boot gave up (production: startOnlineMigrations).
	 * NOT on NEEDS_DB_RESTORE: the database waits for a human restore, and nothing
	 * may write schema to it — least of all the previous code over a crossed model.
	 * NOT on a target-tree failure: an ordered-out tree stands still (RCX-152).
	 */
	onEndedOnPreviousTree?: (journal: RunJournal) => void;
	/** The catalog plans (default: the shipped RELEASE_PLANS) — a gate plants its own. */
	plans?: Readonly<Record<string, ReleasePlan>>;
	/**
	 * True once the process is shutting down (server.ts shutdownGracefully). A phase
	 * that fails then is the shutdown closing its pool, not the release: it stays
	 * RUNNING in the journal and the next boot re-runs it.
	 */
	stopping?: () => boolean;
	/**
	 * RDA-398: was the JOB this run belongs to stopped (an operator, the lane deadline)?
	 * Asked once the backup is taken, before the first phase; the phases ask it themselves
	 * at their own last points of no consequence.
	 */
	stopRequested: () => boolean;
	/** RDA-387: an image update is requested or running on the host (production: the channel). */
	imageRequestOutstanding: () => boolean;
	/** The wait between two attempts to take the lock (default Bun.sleep; a gate passes its own). */
	sleep?: (ms: number) => Promise<void>;
	/** Set by {@link fenced}: why this process no longer holds the lock, or null while it does. */
	lockLost?: () => string | null;
	/** Set by {@link fenced}: ask again whether the lock is held; `lockLost` then says why not. */
	askLock?: (moment: string) => Promise<void>;
}

/** Where a drive left the run. */
export type DriveOutcome =
	| { state: 'restarting'; journal: RunJournal }
	/**
	 * This process lost the update lock while it drove the run (RDA-075): the phase
	 * stays RUNNING in the journal, maintenance stays ON, and NO restart is coming.
	 * Never a success — `why` says what was cut and how the phase itself ended.
	 */
	| { state: 'lock_lost'; journal: RunJournal; why: string }
	/**
	 * Every phase is done and the post-verify could not READ the install (the database went
	 * away — RDA-1762): no verdict on the release. The journal is as its last phase left it,
	 * maintenance stays ON, and whoever resumes the run verifies it again.
	 */
	| { state: 'unverified'; journal: RunJournal; why: string }
	| {
			state: 'ended';
			journal: RunJournal;
			/**
			 * Ended VERIFIED because the confirm is not this tree's to make (`update.refused`
			 * from the confirm effect): no retry in this process can change it (review of RCZ-127).
			 */
			confirmPermanent?: true;
	  };

/** Cut short by an outage, not ended: resumable, and nothing restarts this process to do it. */
type CutShort = Extract<DriveOutcome, { state: 'lock_lost' | 'unverified' }>;

export function isCutShort(outcome: DriveOutcome): outcome is CutShort {
	return outcome.state === 'lock_lost' || outcome.state === 'unverified';
}

function refused(rule: string, message: string): DedaloError {
	return new DedaloError('update.refused', {
		message: `update run refused (${rule}): ${message}`,
		publicMessage: message,
		coordinates: { rule },
	});
}

/** Persist and return — every state the run reaches is on disk before the next step. */
async function saved(effects: RunEffects, journal: RunJournal): Promise<RunJournal> {
	await writeRunJournal(effects.root, journal);
	effects.report?.(journal);
	return journal;
}

/** The run input: where the install stands and where it goes. */
export interface StartRunInput {
	installedRelease: string;
	installedData: readonly number[];
	target: string;
	/** The target's data version (default: derived from the catalog). */
	targetData?: readonly number[];
	/** The archive sha256 the target tree will carry (see RunEndpoint.digest). */
	targetDigest?: string;
}

/**
 * Refused while a database restore is not closed, a code rollback is ordered
 * against the tree the run starts on (RCY-078), a journal cannot be read, or a
 * run is non-terminal — journal.ts runDoorBlock, the SAME answer the panel's
 * `update_run` readiness line reads (RCX-302) — or while an image update is
 * outstanding: the host would swap the container under the run (RDA-387).
 */
async function refuseWhileInFlight(effects: RunEffects): Promise<void> {
	if (effects.imageRequestOutstanding())
		throw refused(IMAGE_UPDATE_OUTSTANDING.rule, IMAGE_UPDATE_OUTSTANDING.sentence);
	const block = await runDoorBlock(effects.root, bootedTreeOf(effects));
	if (block === null) return;
	if (block.reason === 'restore_pending') {
		// D-2: a NEEDS_DB_RESTORE run blocks until a human closes it (B4).
		throw refused(
			'restore_pending',
			`update run ${block.run_id} needs a database restore — restore it, then close the run with: bun run update abort <note>`,
		);
	}
	if (block.reason === 'rollback_ordered') {
		// RCY-078: the run ordered THIS tree out; only the supervisor or a human ends that.
		throw refused(
			'rollback_ordered',
			`update run ${block.run_id} ordered this tree out (ROLLED_BACK_CODE) — the supervisor puts the previous release back; to keep this tree on purpose, close the run with: bun run update abort <note>`,
		);
	}
	throw refused(
		'run_in_flight',
		block.reason === 'run_in_flight'
			? `update run ${block.run_id} is ${block.state} — resume or end it first`
			: `the run journal ${block.file} cannot be read (${block.cause}) — a human must look at it first`,
	);
}

/**
 * Start a run: refused while another is in flight (or a journal is unreadable),
 * when the plan cannot be made, or when the lock is held. Then PLANNED →
 * PREFLIGHT_OK → BACKED_UP and the drive. The lock is held for the life of this
 * process's part of the run; a restart releases it with the session.
 */
export async function startUpdateRun(
	input: StartRunInput,
	effects: RunEffects,
): Promise<DriveOutcome> {
	const plan = planRun({
		...input,
		...(effects.plans === undefined ? {} : { plans: effects.plans }),
	});
	return startPlannedRun(withTargetDigest(plan, input.targetDigest), effects);
}

/** The plan with the archive digest the target tree will carry (RunEndpoint.digest). */
function withTargetDigest(plan: RunPlan, digest: string | undefined): RunPlan {
	return plan.ok && digest !== undefined ? { ...plan, to: { ...plan.to, digest } } : plan;
}

/**
 * Start a run from a plan already made (startUpdateRun's walk, or an
 * ontology-only plan — plan.ts ontologyOnlyPlan): refused while another run is
 * in flight, when the plan was refused, or when the lock is held.
 */
export async function startPlannedRun(plan: RunPlan, effects: RunEffects): Promise<DriveOutcome> {
	await refuseWhileInFlight(effects);
	if (!plan.ok) throw refused(plan.refusal, plan.detail);
	const lock = await effects.lock();
	if (lock === null)
		throw refused('run_locked', 'another update or destructive operation holds the update lock');
	let outcome: DriveOutcome;
	try {
		// Re-checked UNDER the lock: a run that started while this one waited for it
		// releases the lock in its restart window, its journal still in flight
		// (review 2026-10-30 (5) #10).
		await refuseWhileInFlight(effects);
		outcome = await preflightAndDrive(createRunJournal(plan), fenced(effects, lock));
	} finally {
		await lock.release();
	}
	return isCutShort(outcome) ? resumeAfterCut(outcome, effects) : outcome;
}

/** Waits between the attempts to take a lost lock back (a PostgreSQL restart settles in seconds). */
const LOST_LOCK_RETRY_MS: readonly number[] = Object.freeze([1_000, 2_000, 5_000, 10_000, 30_000]);

/**
 * RDA-075: a started run whose lock went while its process lives. Nothing restarts
 * that process, so nothing would resume the run: it is resumed HERE, once, through
 * the boot's own path (the journal re-read under a lock taken again) after a bounded
 * wait. Not taken back, or cut again: the outcome stays as it was, which the
 * caller reports as a failure. A post-verify that could not read the install is the
 * same (RDA-1762). A run cut in its CODE phase is never resumed by the
 * process that swaps the code: the tree that boots next settles it.
 */
async function resumeAfterCut(lost: CutShort, effects: RunEffects): Promise<DriveOutcome> {
	const cut = lost.journal.phases.find((phase) => phase.outcome === 'running');
	if (cut?.step.kind === 'code') return lost;
	try {
		return (await resumeUpdateRun(effects, LOST_LOCK_RETRY_MS, effects.sleep)) ?? lost;
	} catch (error) {
		emit({
			severity: 'error',
			subsystem: 'update_run',
			event: 'resume_after_cut_failed',
			fields: { run: lost.journal.run_id },
			error,
		});
		const code = isDedaloError(error) ? error.code : 'internal.unexpected';
		return { ...lost, why: `${lost.why}; it could not be resumed (${code})` };
	}
}

/**
 * The effects of a run that holds `lock`: every phase asks whether the lock is
 * still held, before it runs and after (#8; review 2026-10-30 (5) #7). A lost lock
 * leaves the phase RUNNING in the journal, resumable — never a failure exit: nothing
 * about the install failed, this process just may no longer drive it. It is NOT a
 * shutdown either (RDA-075: reported as one, an update that was cut off answered
 * "OK"): `lockLost` says so and the drive ends `lock_lost`, carrying the phase's own
 * end — a phase that failed on the same outage says why.
 */
function fenced(effects: RunEffects, lock: UpdateRunLock): RunEffects {
	const held = lock.held;
	if (held === undefined) return effects;
	let lost: string | null = null;
	const lose = (why: string): PhaseResult => {
		lost = why;
		return { outcome: 'failed', evidence: { summary: why } };
	};
	const guard =
		(runner: RunEffects['runners'][keyof RunEffects['runners']]): typeof runner =>
		async (entry, journal) => {
			if (!(await held())) return lose('the update lock was lost before the phase ran');
			const result = await runEndingAsResult(runner, entry, journal);
			// …and again AFTER: a phase whose lock went while it ran is not settled
			// by this process — left running, whoever resumes reruns it (idempotent,
			// design §3.2). A code phase handing over to the restart is kept (#7).
			if (result.restarting !== true && !(await held())) {
				return lose(`the update lock was lost while the phase ran${phaseReason(result)}`);
			}
			return result;
		};
	const runners = Object.fromEntries(
		Object.entries(effects.runners).map(([kind, runner]) => [kind, guard(runner)]),
	) as RunEffects['runners'];
	const askLock = async (moment: string): Promise<void> => {
		if (!(await held())) lost = `the update lock was lost ${moment}`;
	};
	return { ...effects, runners, lockLost: () => lost, askLock };
}

/** PLANNED → (REFUSED | PREFLIGHT_OK → BACKED_UP → drive). */
async function preflightAndDrive(planned: RunJournal, effects: RunEffects): Promise<DriveOutcome> {
	let journal = await saved(effects, { ...planned, maintenance_before: effects.maintenance.get() });
	const refusal = await effects.preflight(journal);
	if (refusal !== null) {
		return {
			state: 'ended',
			journal: await saved(effects, transition(journal, 'REFUSED', refusal)),
		};
	}
	effects.maintenance.set(true);
	journal = await saved(effects, transition(journal, 'PREFLIGHT_OK'));
	try {
		const backup = await effects.backup(journal);
		journal = await saved(effects, transition({ ...journal, backup }, 'BACKED_UP'));
	} catch (error) {
		// A typed REFUSAL (no fresh, proven backup and no waiver — preconditions.ts
		// freshBackupRefusal) is REFUSED: nothing ran, and the operator's remedy is a
		// backup, not a retry. Anything else the step threw is a failure.
		const refused = isDedaloError(error) && error.code === 'update.refused';
		return endRun(
			effects,
			transition(
				journal,
				refused ? 'REFUSED' : 'FAILED_PRE_SWAP',
				failureSentence('the run backup failed', error),
			),
		);
	}
	if (effects.stopRequested()) {
		const why = 'stopped before its first phase — nothing changed';
		return endRun(effects, transition(journal, 'FAILED_PRE_SWAP', why));
	}
	return drive(journal, effects);
}

/** The plans a run's phases are judged by: a gate's planted ones, else the journal's own. */
function plansOf(journal: RunJournal, effects: RunEffects): Readonly<Record<string, ReleasePlan>> {
	return effects.plans ?? journal.release_plans;
}

/** Run every remaining phase, then verify and confirm. */
export async function drive(start: RunJournal, effects: RunEffects): Promise<DriveOutcome> {
	let journal = start;
	while (completedPhases(journal) < journal.plan.length) {
		const step = await stepOnce(journal, effects);
		if ('outcome' in step) return step.outcome;
		journal = step.journal;
	}
	return verifyAndConfirm(journal, effects);
}

/** One phase: start, guard, run, settle — the next journal, or how the drive ends. */
async function stepOnce(
	current: RunJournal,
	effects: RunEffects,
): Promise<{ journal: RunJournal } | { outcome: DriveOutcome }> {
	const journal = await saved(effects, startPhase(current));
	// The phase about to run crosses the data model (rollback.ts): from its first
	// statement no supervisor may put the previous code back — the sentinel says
	// so BEFORE the phase runs, and the rollback script never acts on it.
	if (!canAutoRollback(journal, plansOf(journal, effects)).allowed) {
		const unflipped = await flipFailure(effects, journal);
		if (unflipped !== null) return { outcome: await refuseCrossing(effects, journal, unflipped) };
	}
	const entry = journal.plan[completedPhases(journal)] as RunJournal['plan'][number];
	const result = await runPhase(effects, entry, journal);
	const handover = await leftRunning(effects, journal, entry, result);
	if (handover !== null) return { outcome: handover };
	const failed = result.outcome === 'failed';
	const settled = await saved(
		effects,
		finishPhase(journal, failed ? 'failed' : 'ok', result.evidence),
	);
	if (!failed) return { journal: settled };
	return { outcome: await failRun(effects, settled, failureNote(entry, result)) };
}

/**
 * The needs-restore flip's failure as the journal's sentence (journal.ts
 * failureSentence: the raw text to the server log, never the journal — P2-23),
 * or null when it landed.
 */
async function flipFailure(effects: RunEffects, journal: RunJournal): Promise<string | null> {
	try {
		await effects.markNeedsRestore(journal);
		return null;
	} catch (error) {
		return failureSentence('the needs-restore flip failed', error);
	}
}

/**
 * The sentinel could not say needs_restore: the crossing phase does NOT run
 * (review 2026-10-30 (4) #4). It is journaled `skipped` — the model was not
 * crossed — and the run fails on its own terms (the previous code still fits).
 */
async function refuseCrossing(
	effects: RunEffects,
	journal: RunJournal,
	why: string,
): Promise<DriveOutcome> {
	const summary = `not run: the code sentinel could not be set to needs_restore (${why})`;
	const settled = await saved(effects, finishPhase(journal, 'skipped', { not_run: true, summary }));
	return failRun(effects, settled, summary);
}

/**
 * A phase this process does not close: it stays RUNNING for the next boot.
 * A phase that restarts the process (its outcome is a fact of the tree that
 * boots next — settleCodePhase), a phase that failed WHILE the process stops
 * (the shutdown ended it, not the phase — review #10), and one whose update lock
 * went ({@link fenced}, RDA-075). Null otherwise.
 */
async function leftRunning(
	effects: RunEffects,
	journal: RunJournal,
	entry: RunJournal['plan'][number],
	result: PhaseResult,
): Promise<DriveOutcome | null> {
	const failed = result.outcome === 'failed';
	if (result.restarting === true && !failed) {
		const running = await saved(effects, withEvidence(journal, result.evidence));
		return { state: 'restarting', journal: running };
	}
	return failed ? cutOff(effects, journal, `${entry.release} ${entry.step.kind}`) : null;
}

/**
 * A failed step (a phase, the post-verify) the process or the lock ended, not the step
 * itself; null: its own failure. Every step that ends in {@link failRun} asks this first.
 */
function cutOff(effects: RunEffects, journal: RunJournal, step: string): DriveOutcome | null {
	// The shutdown first: it closes the pool, and the lock goes with it.
	if (effects.stopping?.() === true) {
		emit({
			severity: 'warn',
			subsystem: 'update_run',
			event: 'phase_ended_by_shutdown',
			fields: {
				run: journal.run_id,
				phase: step,
				left: 'running, for the next boot',
			},
		});
		return { state: 'restarting', journal };
	}
	const why = effects.lockLost?.() ?? null;
	if (why === null) return null;
	emit({
		severity: 'error',
		subsystem: 'update_run',
		event: 'lock_lost',
		fields: {
			run: journal.run_id,
			phase: step,
			why,
			left: 'running, maintenance stays on',
		},
	});
	return { state: 'lock_lost', journal, why };
}

/**
 * The run's note for a failed phase: which, and WHY — the phase's own summary,
 * else the vetted sentence of the error it threw (runPhase `failure`). Without
 * the second, a gate's refusal ("Release checksum mismatch") reached the
 * operator as a bare "<release> code failed" (refuse.ts: never launder the
 * reason away).
 */
function failureNote(entry: RunJournal['plan'][number], result: PhaseResult): string {
	return `${entry.release} ${entry.step.kind} failed${phaseReason(result)}`;
}

/** `: <the phase's own words>` for a phase that said why it ended, else ''. */
function phaseReason(result: PhaseResult): string {
	const reason = result.evidence.summary ?? result.evidence.failure;
	return typeof reason === 'string' ? `: ${reason}` : '';
}

/** The running phase's evidence, recorded without closing it. */
function withEvidence(journal: RunJournal, evidence: Record<string, unknown>): RunJournal {
	const phases = journal.phases.map((phase) =>
		phase.outcome === 'running'
			? { ...phase, evidence: { ...phase.evidence, ...evidence } }
			: phase,
	);
	return { ...journal, phases };
}

/** A runner that throws is a failed phase, its error the evidence — never an escaped exception. */
async function runPhase(
	effects: RunEffects,
	entry: RunJournal['plan'][number],
	journal: RunJournal,
): Promise<PhaseResult> {
	holdMaintenance(effects, `${entry.release} ${entry.step.kind}`);
	return runEndingAsResult(effects.runners[entry.step.kind], entry, journal);
}

/**
 * Maintenance mode is on for EVERY phase, not only at the run's start (RDA-379): the switch
 * refuses to be turned off under a run (door_class.ts), but the state file can be edited or
 * replaced by hand. Put back and said, before the phase touches anything.
 */
function holdMaintenance(effects: RunEffects, phase: string): void {
	if (effects.maintenance.get()) return;
	emit({
		severity: 'warn',
		subsystem: 'update_run',
		event: 'maintenance_turned_on_again',
		fields: { phase, why: 'it was OFF before the phase, and the run needs it until it ends' },
	});
	effects.maintenance.set(true);
}

/** {@link runPhase}'s catch, shared with the lock guard: a throw is judged like any failed end. */
async function runEndingAsResult(
	runner: PhaseRunner,
	entry: RunJournal['plan'][number],
	journal: RunJournal,
): Promise<PhaseResult> {
	try {
		return await runner(entry, journal);
	} catch (error) {
		const where = `phase ${entry.release} ${entry.step.kind} threw`;
		// The typed CODE travels beside the sentence (a public registry code, never
		// the raw text): run/start.ts outcomeOrThrow keeps a pre-swap REFUSAL
		// `update.refused` instead of laundering it into `update.failed`.
		const code = isDedaloError(error) ? { code: error.code } : {};
		return { outcome: 'failed', evidence: { failure: failureSentence(where, error), ...code } };
	}
}

/**
 * All phases done: VERIFIED on evidence, then CONFIRMED; a red predicate is a
 * failure. A run resumed AT VERIFIED (the process died, or the confirm did not
 * land) goes straight to the confirm: its verdicts are on the journal.
 */
async function verifyAndConfirm(journal: RunJournal, effects: RunEffects): Promise<DriveOutcome> {
	if (journal.state === 'VERIFIED') return confirmRun(journal, effects);
	const result = await effects.verify(journal);
	// `notice` and `unread` are the run's, not the journal's (its verify shape is the wire's)
	const verdicts = {
		...journal,
		verify: result.verdicts.map(({ notice: _, unread: __, ...verdict }) => verdict),
	};
	// An ok verdict with a NOTICE (C33: an offer — the root command the run names,
	// never runs — or guidance without one, e.g. hand-managed units) is said in
	// the log too; the journal and `bun run update status` carry it as well.
	for (const verdict of result.verdicts) {
		if (verdict.ok && verdict.notice) {
			console.warn(`[update run] ${journal.run_id}: ${verdict.id} — ${verdict.detail}`);
		}
	}
	if (!result.verified) {
		const red = result.verdicts.filter((verdict) => !verdict.ok);
		return redVerify(effects, journal, verdicts, red);
	}
	return confirmRun(await saved(effects, transition(verdicts, 'VERIFIED')), effects);
}

/** A verify with red predicates: cut short (`journal` untouched), or the run's failure (`verdicts`). */
async function redVerify(
	effects: RunEffects,
	journal: RunJournal,
	verdicts: RunJournal,
	red: readonly PredicateVerdict[],
): Promise<DriveOutcome> {
	const cut = await verifyCut(effects, journal, red);
	if (cut !== null) return cut;
	return failRun(effects, verdicts, `post-verify failed — ${namedVerdicts(red)}`);
}

const namedVerdicts = (verdicts: readonly PredicateVerdict[]): string =>
	verdicts.map((verdict) => `${verdict.id}: ${verdict.detail}`).join('; ');

/**
 * A red post-verify that judges no release (RDA-1762): the process is stopping, the lock is
 * gone, or every red predicate is one that could not be READ. The journal is left as its last
 * phase wrote it, so whoever resumes the run verifies it again. Null: a real verdict.
 */
async function verifyCut(
	effects: RunEffects,
	journal: RunJournal,
	red: readonly PredicateVerdict[],
): Promise<DriveOutcome | null> {
	await effects.askLock?.('during the post-verify');
	const cut = cutOff(effects, journal, 'post-verify');
	if (cut !== null) return cut;
	if (red.length === 0 || red.some((verdict) => verdict.unread !== true)) return null;
	const why = `the installation could not be verified (${namedVerdicts(red)})`;
	emit({
		severity: 'error',
		subsystem: 'update_run',
		event: 'verify_unreadable',
		fields: { run: journal.run_id, why, left: 'to verify again, maintenance stays on' },
	});
	return { state: 'unverified', journal, why };
}

/** The confirm, then CONFIRMED; a confirm that did not land leaves the run VERIFIED, noted. */
/**
 * The confirm-failure note, BEST-EFFORT (review of RCZ-127): the volume that refused the
 * sentinel write (ENOSPC / EIO / EROFS — the very case the retry exists for) usually holds
 * the run journal too, and a throw here would unwind the resume as if it had settled. The
 * journal on disk stays VERIFIED either way; the outcome still says so, so the boot
 * confirmation loop retries.
 */
async function noteBestEffort(effects: RunEffects, journal: RunJournal): Promise<RunJournal> {
	try {
		return await saved(effects, journal);
	} catch (error) {
		console.error(
			`[update run] ${journal.run_id}: the confirm-failure note could not be journaled either — the run stays VERIFIED and is retried:`,
			error,
		);
		return journal;
	}
}

async function confirmRun(verified: RunJournal, effects: RunEffects): Promise<DriveOutcome> {
	try {
		await effects.confirm(verified);
	} catch (error) {
		if (error instanceof DedaloError && error.code === 'update.refused') {
			const note = failureSentence('the confirm is not this tree’s to make', error);
			return {
				state: 'ended',
				journal: await noteBestEffort(effects, { ...verified, note }),
				confirmPermanent: true,
			};
		}
		const note = failureSentence(
			'the confirm did not land — retried by this process (the boot confirmation loop, RCZ-127) and by the next boot',
			error,
		);
		return { state: 'ended', journal: await noteBestEffort(effects, { ...verified, note }) };
	}
	return endRun(effects, transition(verified, 'CONFIRMED'));
}

/** The side exit for a failure (rollback.ts), journaled, then its effect. */
async function failRun(
	effects: RunEffects,
	journal: RunJournal,
	why: string,
): Promise<DriveOutcome> {
	const exit = failureExit(journal, plansOf(journal, effects));
	if (exit === 'NEEDS_DB_RESTORE') {
		const report = dbRestoreReport(journal, plansOf(journal, effects));
		const ended = await saved(effects, { ...transition(journal, exit, why), restore: report });
		await effects.markNeedsRestore(ended);
		return { state: 'ended', journal: ended };
	}
	const ended = transition(journal, exit, why);
	if (exit === 'ROLLED_BACK_CODE') {
		// SEC7-221: persist ROLLED_BACK_CODE BEFORE rollbackCode, and keep maintenance ON on the
		// failed target tree until the restored previous tree boots (never lift maintenance early):
		// that boot puts it back (boot.ts restoreRollbackMaintenance).
		await saved(effects, ended);
		await effects.rollbackCode(ended);
		return { state: 'restarting', journal: ended };
	}
	return endRun(effects, ended);
}

/** A run that ended on its own terms: maintenance back to what the operator had. */
async function endRun(effects: RunEffects, journal: RunJournal): Promise<DriveOutcome> {
	effects.maintenance.set(journal.maintenance_before === true);
	// a rollback's maintenance is put back once: said here, or the next boot does it again
	const ended = journal.state === 'ROLLED_BACK_CODE' ? maintenanceRestored(journal) : journal;
	return { state: 'ended', journal: await saved(effects, ended) };
}

/**
 * At boot: resume the run in flight, or null when there is none. An unreadable
 * journal is reported and nothing runs (maintenance stays as it is: a human
 * looks). The lock is taken for this process's part of the run.
 */
export async function resumeUpdateRun(
	effects: RunEffects,
	/**
	 * Waits between lock attempts (boot.ts: bounded). A lock still held at boot is
	 * usually a DEAD session the database has not noticed yet (a power-cycled app
	 * host over TCP): give up at once and the run stays in flight, maintenance ON,
	 * until the next reboot (review 2026-10-30 #10). Default: one attempt.
	 */
	lockRetryMs: readonly number[] = [],
	sleep: (ms: number) => Promise<void> = Bun.sleep,
): Promise<DriveOutcome | null> {
	const blocking = await blockingRun(effects.root);
	if (blocking === null) return null;
	let active = blocking;
	if (!active.ok) {
		emit({
			severity: 'error',
			subsystem: 'update_run',
			event: 'journal_unreadable',
			fields: { file: active.file, reason: active.reason },
		});
		// SEC7-219: still resume a readable in-flight run even if a sibling journal is unreadable.
		const fallback = await readableInFlightRun(effects.root);
		if (fallback === null) return null;
		active = fallback;
	}
	const lock = await lockWithRetry(effects, active.journal.run_id, lockRetryMs, sleep);
	if (lock === null) return null;
	try {
		// Re-read UNDER the lock: while this boot waited (up to the retry window)
		// the holder may have driven or aborted the run — never resume a snapshot
		// (review 2026-10-30 (4) #3).
		const current = await stillInFlight(effects.root, active.journal.run_id);
		return current === null ? null : await resumeFrom(current, fenced(effects, lock));
	} finally {
		await lock.release();
	}
}

/** The run `runId` as it stands now, or null when it ended (or is unreadable). */
async function stillInFlight(root: string, runId: string): Promise<RunJournal | null> {
	// SEC7-219: match resumeUpdateRun / readBootRun so an unrelated unreadable sibling
	// journal does not prevent resuming a valid readable in-flight run.
	const current = await readableInFlightRun(root);
	if (current === null) return null;
	return current.journal.run_id === runId ? current.journal : null;
}

/** The lock, tried once and then after each wait (no retry once the process stops); null = still held elsewhere. */
async function lockWithRetry(
	effects: RunEffects,
	runId: string,
	waits: readonly number[],
	sleep: (ms: number) => Promise<void>,
): Promise<UpdateRunLock | null> {
	for (const wait of [0, ...waits]) {
		if (wait > 0) {
			if (effects.stopping?.() === true) return null;
			await sleep(wait);
		}
		const lock = await effects.lock();
		if (lock !== null) return lock;
		console.error(
			`[update run] ${runId}: the update lock is held elsewhere — not resumed by this process${retrySuffix(wait, waits)}`,
		);
	}
	return null;
}

function retrySuffix(wait: number, waits: readonly number[]): string {
	return wait === 0 && waits.length > 0 ? ' yet (retrying)' : '';
}

/** Settle the phase that was running when the process went away, then drive. */
async function resumeFrom(journal: RunJournal, effects: RunEffects): Promise<DriveOutcome> {
	if (journal.state === 'PLANNED' || journal.state === 'PREFLIGHT_OK') {
		return endRun(
			effects,
			transition(
				journal,
				journal.state === 'PLANNED' ? 'REFUSED' : 'FAILED_PRE_SWAP',
				'the process went away before the backup — nothing changed; start again',
			),
		);
	}
	const booted = bootedTreeOf(effects);
	if (endsOnPreviousTree(journal, booted)) {
		return endOnPreviousTree(journal, effects, booted);
	}
	return resumePhases(journal, effects);
}

/** The run resumes on its own tree (or before the swap settled): settle the interrupted phase, drive on. */
async function resumePhases(journal: RunJournal, effects: RunEffects): Promise<DriveOutcome> {
	const running = journal.phases.find((phase) => phase.outcome === 'running');
	if (running === undefined) return drive(journal, effects);
	if (running.step.kind !== 'code') {
		const interrupted = await saved(
			effects,
			finishPhase(journal, 'failed', { interrupted: true, rerun: true }),
		);
		return drive(interrupted, effects);
	}
	return settleCodePhase(journal, effects);
}

/** The tree this process runs, as the effects report it. */
function bootedTreeOf(effects: RunEffects): BootedTree {
	return { release: effects.bootedRelease(), digest: effects.bootedDigest?.() ?? null };
}

/** Did the run swap the code, and is the tree resuming it not its target? Then it ends there. */
export function endsOnPreviousTree(journal: RunJournal, booted: BootedTree): boolean {
	return codeSwapped(journal) && !runsTargetTree(journal, booted);
}

/** The run's code phase finished ok: its target tree was put in place. */
function codeSwapped(journal: RunJournal): boolean {
	return journal.phases.some((phase) => phase.step.kind === 'code' && phase.outcome === 'ok');
}

/**
 * RCY-080: the run swapped code, and the tree resuming it is NOT its target — the
 * supervisor put the previous tree back during a post-swap phase (a crash loop, a
 * watchdog probe timeout). That tree must never drive the target release's
 * remaining phases, verify itself or confirm: the run ENDS here. An interrupted
 * phase is closed failed first, so the exit is judged as for any post-swap
 * failure (rollback.ts failureExit): ROLLED_BACK_CODE — maintenance back to what
 * the operator had, no second rollback ordered (it already happened) — or, when
 * a model-crossing phase had started, NEEDS_DB_RESTORE with its report
 * (maintenance stays on, D-2). The sentinel names the target tree, so this tree
 * cannot flip it: a refused flip is logged, the journal carries the verdict.
 */
async function endOnPreviousTree(
	journal: RunJournal,
	effects: RunEffects,
	booted: BootedTree,
): Promise<DriveOutcome> {
	const settled = journal.phases.some((phase) => phase.outcome === 'running')
		? await saved(effects, finishPhase(journal, 'failed', { interrupted: true, booted }))
		: journal;
	const why = `the supervisor put ${booted.release} back after the code swap — the target ${journal.to.release} is not the tree running, so the run ends here`;
	const exit = failureExit(settled, plansOf(settled, effects));
	if (exit === 'NEEDS_DB_RESTORE') {
		const report = dbRestoreReport(settled, plansOf(settled, effects));
		const ended = await saved(effects, { ...transition(settled, exit, why), restore: report });
		await effects.markNeedsRestore(ended).catch((error: unknown) => {
			console.error(
				`[update run] ${ended.run_id}: the sentinel could not say needs_restore:`,
				error,
			);
		});
		return { state: 'ended', journal: ended };
	}
	return endedOnPreviousTree(effects, transition(settled, exit, why));
}

/** End a boot-owning run on the previous tree, which keeps serving: its lane back (AB10). */
async function endedOnPreviousTree(
	effects: RunEffects,
	journal: RunJournal,
): Promise<DriveOutcome> {
	const outcome = await endRun(effects, journal);
	effects.onEndedOnPreviousTree?.(outcome.journal);
	return outcome;
}

/** The code phase's outcome is the booted tree: the run's target, or the previous release. */
async function settleCodePhase(journal: RunJournal, effects: RunEffects): Promise<DriveOutcome> {
	const booted = effects.bootedRelease();
	if (runsTargetTree(journal, bootedTreeOf(effects))) {
		// The tree that planned the run may be older than the owed-phases rule (RDA-088):
		// the target tree closes the plan with what the swap it settles owes.
		const plan = withOwedPhases(journal.plan, releaseTripleOf(journal.to.release));
		return drive(
			await saved(effects, finishPhase({ ...journal, plan }, 'ok', { booted })),
			effects,
		);
	}
	const failed = await saved(
		effects,
		finishPhase(journal, 'failed', { booted, expected: journal.to.release }),
	);
	// The previous tree answers: the swap did not land, or the supervisor already put it back.
	return endedOnPreviousTree(
		effects,
		transition(
			failed,
			'FAILED_PRE_SWAP',
			`the code swap did not land: booted ${booted}, expected ${journal.to.release}`,
		),
	);
}
