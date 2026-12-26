/**
 * THE UPDATE RUN'S PRODUCTION EFFECTS (update audit 2026-10-29, design §3.1):
 * executor.ts's seams bound to the engine's existing executors — the run adds
 * order, journal, lock and verdicts; it re-implements none of them.
 *
 *   code       code_update.ts updateCode (verify, quarantine, smoke boot, swap,
 *              restart) — the phase stays running across the restart
 *   ontology   run/ontology_phase.ts → ontology_update.ts updateOntology
 *   schema     install/db/migrate.ts runMigrations (the boot files; ONLINE
 *              files run post-confirm, as before)
 *   data       engine.ts updateVersion with every declared step of the rung
 *   ancillary  ancillary.ts runAncillaryPhase (tools, observer mirrors, search
 *              stores, media rules)
 *
 *   backup     the newest PROVEN restorable dump (preconditions.ts
 *              backupFreshness), journaled under the run's OWN name
 *              (run_backup.ts, RCY-081), or a journaled waiver — its mtime
 *              opens the loss window a NEEDS_DB_RESTORE report names
 *   confirm    boot_confirm.ts confirmBootedCodeUpdate, then the online lane
 *   rollback   ordered through /health (health_payload.ts: ROLLED_BACK_CODE on
 *              the target tree is red), so the supervisor's own watchdog and
 *              rollback script put the previous tree back — one mechanism
 *   needs_restore  the sentinel flipped (boot_confirm.ts markFailedBootSchema
 *              with a moved-schema verdict): the rollback script never acts
 */

import { readFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { runMigrations, startOnlineMigrations } from '../../../../install/db/migrate.ts';
import { getCurrentDataVersion } from '../../area_maintenance/backup.ts';
import { DedaloError } from '../../errors/dedalo_error.ts';
import { getServerState } from '../../resolve/server_state.ts';
import { setMaintenanceMode } from '../../security/maintenance_mode.ts';
import { type Principal, SUPERUSER_ID } from '../../security/permissions.ts';
import {
	type BootConfirmOutcome,
	codeUpdateSentinelPath,
	confirmBootedCodeUpdate,
	markCrossingSentinel,
	markFailedBootSchema,
} from '../boot_confirm.ts';
import { dataVersionState, recordUpdateRunFacts } from '../boot_state.ts';
import { DEDALO_ENGINE_VERSION } from '../build_stamp.ts';
import { getMatchedDescriptor, UPDATE_CATALOG, type UpdateDescriptor } from '../catalog.ts';
import { updateCode } from '../code_update.ts';
import { updateVersion } from '../engine.ts';
import { requestOutstanding } from '../image_update_channel.ts';
import { INSTALLED_DIGEST } from '../install_stamp.ts';
import { backupFreshness, checkUpdatePreconditions, freshBackupRefusal } from '../preconditions.ts';
import { runAncillaryPhase } from './ancillary.ts';
import { rungVerdict } from './data_rung.ts';
import type { PhaseResult, RunEffects } from './executor.ts';
import {
	type BootedTree,
	failureSentence,
	type RunJournal,
	runsTargetTree,
	thisTree,
	unclosedRestore,
	updateRunsRoot,
} from './journal.ts';
import { tryAcquireUpdateRunLock } from './lock.ts';
import { runOntologyPhase } from './ontology_phase.ts';
import { ownRunBackup, reclaimRunBackups } from './run_backup.ts';
import { isTerminal } from './states.ts';
import { verifyRun } from './verify.ts';

/**
 * The superuser, as a run resumed at boot acts (no request, no session). It IS
 * the actor who started the run: the preflight (checkUpdatePreconditions) and
 * the update_run door (door_class.ts requireSuperuser) admit only SUPERUSER_ID,
 * so no run is ever started by anyone else — a resume never re-attributes a
 * write (review 2026-10-30 #4).
 */
const SUPERUSER: Principal = { userId: SUPERUSER_ID, isGlobalAdmin: true, isDeveloper: true };

/** What the panel / CLI hands a run it starts (a resumed run has only the journal). */
export interface RunStartContext {
	principal: Principal;
	/** The code update request (code_update.ts parseUpdateRequest's input). */
	codeRequest: unknown;
	waiveBackup: boolean;
	onPhase?: (frame: unknown) => void;
	signal?: AbortSignal;
	/** Runs after the sentinel flipped to confirmed (server.ts: the Publication API push). */
	afterConfirmed?: () => void;
}

/** Every declared step of the rung the database stands on, checked (the run runs them all, D-1). */
async function allStepsChecked(): Promise<Record<string, boolean>> {
	const descriptor = getMatchedDescriptor(await getCurrentDataVersion(), UPDATE_CATALOG);
	const keys = [
		...(descriptor?.sqlUpdate ?? []).map((_, index) => `SQL_update_${index}`),
		...(descriptor?.runScripts ?? []).map((_, index) => `run_scripts_${index}`),
	];
	return Object.fromEntries(keys.map((key) => [key, true]));
}

/** dataPhase's seams (the gate injects them; production: the engine's own). */
export interface DataPhaseDeps {
	currentDataVersion: () => Promise<number[]>;
	catalog: Readonly<Record<string, UpdateDescriptor>>;
	runRung: () => Promise<{ ok: boolean; msg?: unknown; errors?: unknown }>;
}

/**
 * The production data-phase seams. Exported for the door gate only
 * (update_engine.test.ts "no shipped door lifts the rung-above-code ceiling",
 * engineering/wire_contract/WC-2026-10-31-update-rung-above-code.md): `runRung`
 * is a door into the engine, and the gate drives it with a rung above the code.
 */
export const DATA_PHASE_DEPS: DataPhaseDeps = {
	currentDataVersion: getCurrentDataVersion,
	catalog: UPDATE_CATALOG,
	runRung: async () => updateVersion(await allStepsChecked()),
};

/** This release's rung, and only it — already applied after a resume is ok, a misplaced walk runs nothing (#2). */
export async function dataPhase(
	entry: { release: string },
	deps: DataPhaseDeps = DATA_PHASE_DEPS,
): Promise<PhaseResult> {
	const verdict = rungVerdict(entry.release, await deps.currentDataVersion(), deps.catalog);
	if (verdict.kind === 'applied') {
		return {
			outcome: 'ok',
			evidence: { already_applied: true, data_version: verdict.dataVersion },
		};
	}
	if (verdict.kind === 'refuse')
		return { outcome: 'failed', evidence: { summary: verdict.summary } };
	const response = await deps.runRung();
	return {
		outcome: response.ok ? 'ok' : 'failed',
		evidence: { msg: response.msg, errors: response.errors },
	};
}

/** A release's default ontology step (it declared no steps) inside a code run — see OntologyPhaseDeps.sourceOptional. */
export function isDefaultOntologyStep(entry: { release: string }, journal: RunJournal): boolean {
	const declared = journal.release_plans[entry.release]?.declared === true;
	return !declared && journal.plan.some((planned) => planned.step.kind === 'code');
}

/** This release's migrations (and earlier ones still pending) — never a later release's (B2). */
async function schemaPhase(entry: { release: string }): Promise<PhaseResult> {
	const run = await runMigrations({ throughRelease: entry.release });
	return { outcome: 'ok', evidence: { applied: run.applied, deferred: run.deferred } };
}

/**
 * confirmBootedCodeUpdate reports a failure by LOGGING (it must never kill a
 * boot); the run needs the fact: the sentinel it leaves behind must say
 * `confirmed`, or the run stays VERIFIED (executor.ts confirmRun) — a CONFIRMED
 * journal over a pending sentinel would let the watchdog roll back a tree the
 * run calls done. No sentinel at all (no backup root, or no file) has nothing to
 * flip.
 */
export async function assertSentinelConfirmed(path: string | null): Promise<void> {
	await assertSentinelStatus(path, 'confirmed');
}

/**
 * The run-owned confirm's read-back, telling WHY a sentinel stayed unconfirmed (review of
 * RCZ-127): a FAILED flip (the write did not land — ENOSPC / EIO / EROFS) is transient and
 * stays `update.failed`, which the boot confirmation loop retries; a sentinel this tree may
 * not flip (`nothing_to_do` — another tree's — or `refused`) cannot change in this process
 * and is `update.refused`, which the loop settles on (a human, or the next boot).
 */
async function assertSentinelConfirmedFor(
	path: string | null,
	verdict: BootConfirmOutcome,
): Promise<void> {
	try {
		await assertSentinelConfirmed(path);
	} catch (error) {
		if (verdict !== 'nothing_to_do' && verdict !== 'refused') throw error;
		throw new DedaloError('update.refused', {
			message: `the code sentinel ${path} is not this tree's to confirm (${verdict}) — left to the next boot or a human`,
			publicMessage:
				'The code update sentinel belongs to another tree; this boot does not confirm it',
			coordinates: { rule: 'sentinel_not_this_tree', verdict },
		});
	}
}

/** The phase a run is about to start (`<release> <kind>`), for the crossing log line. */
function crossingPhase(journal: RunJournal): string {
	const running = journal.phases.find((phase) => phase.outcome === 'running');
	return running === undefined ? 'its next phase' : `${running.release} ${running.step.kind}`;
}

/**
 * The sentinel at `path` says `wanted`, or there is none — else throw. The
 * confirm's read-back, and the needs-restore flip's (review 2026-10-30 (4) #4:
 * markFailedBootSchema only LOGS a failed write; a model-crossing phase must
 * never run over a sentinel the watchdog would still roll back).
 */
export async function assertSentinelStatus(
	path: string | null,
	wanted: 'confirmed' | 'needs_restore',
): Promise<void> {
	if (path === null) return;
	const text = await readFile(path, 'utf8').catch((error: NodeJS.ErrnoException) => {
		if (error.code === 'ENOENT') return null;
		throw error;
	});
	if (text === null) return;
	const status = (JSON.parse(text) as { status?: unknown }).status;
	if (status === wanted) return;
	throw new DedaloError('update.failed', {
		message: `the code sentinel ${path} is '${String(status)}', not '${wanted}'`,
		publicMessage: `The code update sentinel could not be set (status: ${String(status)}, wanted ${wanted})`,
	});
}

function codePhase(context: RunStartContext | null): () => Promise<PhaseResult> {
	return async () => {
		if (context === null) {
			return {
				outcome: 'failed',
				evidence: { error: 'a resumed run cannot start a code swap — start the run again' },
			};
		}
		const response = await updateCode(context.codeRequest, context.principal, {
			...(context.onPhase === undefined ? {} : { onPhase: context.onPhase }),
			...(context.signal === undefined ? {} : { signal: context.signal }),
		} as Parameters<typeof updateCode>[2]);
		return { outcome: 'ok', evidence: { response }, restarting: true };
	};
}

/**
 * The /health facts of a journal: the run, its target, whether it owns this boot.
 * `booted`: the tree the facts are judged on — THIS process's (production); a
 * gate names another and still runs this rule, never a copy of it (RCY-396).
 */
export function runFactsOf(
	journal: RunJournal,
	booted: BootedTree = thisTree(),
): Parameters<typeof recordUpdateRunFacts>[0] {
	return {
		run_id: journal.run_id,
		state: journal.state,
		target: journal.to.release,
		// A terminal run owns no boot (RCD-11: an unclosed NEEDS_DB_RESTORE run is
		// still reported, but the boot runner applied this boot's migrations).
		owns_boot:
			!isTerminal(journal.state) && journal.phases.some((phase) => phase.step.kind === 'code'),
		on_target: runsTargetTree(journal, booted),
		terminal: isTerminal(journal.state),
		phase: runningPhaseOf(journal),
	};
}

/** The phase a run is executing now: the last one journaled `running`, or null. */
export function runningPhaseOf(journal: RunJournal): { kind: string; started: string } | null {
	const phase = [...journal.phases].reverse().find((record) => record.outcome === 'running');
	return phase === undefined ? null : { kind: phase.step.kind, started: phase.started };
}

/**
 * The production effects' own seams — defaults are the engine's; a gate drives
 * the REAL effects with them (review 2026-10-30 (5) #2/#4): the backup verdict,
 * the data phase's version/catalog/rung, the sentinel file.
 */
export interface ProductionSeams {
	freshness?: typeof backupFreshness;
	dataPhase?: DataPhaseDeps;
	sentinelPath?: string | null;
	/** The run journals' root (default: the production one). */
	runsRoot?: string;
	/** The run lock (default: the advisory lock of this database). */
	lock?: RunEffects['lock'];
	/** The post-verify (default: verify.ts over this installation). */
	verify?: RunEffects['verify'];
	/** Start the post-listen online migration lane (default: migrate.ts startOnlineMigrations). */
	startOnlineLane?: () => void;
	/** Is an image update outstanding (default: the installation's own channel)? */
	imageRequestOutstanding?: () => boolean;
}

/**
 * Start the online lane this boot gave up to the run — unless the process is
 * shutting down (R2-6): stopOnlineMigrations has then snapshotted the live runs,
 * and a CREATE INDEX CONCURRENTLY (statement_timeout 0) started after it is
 * cancelled by nobody while closeDatabasePool waits for it. LEFTOVER (migrate.ts
 * is not this lane's file): the latch belongs in migrate.ts itself — set by
 * stopOnlineMigrations, refused by startOnlineMigrations — so no caller can miss it.
 */
function startLaneUnlessStopping(stopping: (() => boolean) | undefined, start: () => void): void {
	if (stopping?.() === true) {
		console.warn(
			'[update run] the process is shutting down: the online migration lane is not started',
		);
		return;
	}
	start();
}

/** The runs whose own backup the next reclaim keeps: this one, and any unclosed NEEDS_DB_RESTORE run. */
async function runBackupsToKeep(root: string, journal: RunJournal): Promise<Set<string>> {
	const pending = await unclosedRestore(root);
	return new Set([journal.run_id, ...(pending === null ? [] : [pending.run_id])]);
}

/** Where a run reads and writes: this installation's own places, or the test's. */
function productionPlaces(seams: ProductionSeams) {
	return {
		sentinelPath: seams.sentinelPath === undefined ? codeUpdateSentinelPath() : seams.sentinelPath,
		freshnessOf: seams.freshness ?? backupFreshness,
		runsRoot: seams.runsRoot ?? updateRunsRoot(),
	};
}

/** The run's own backup: the fresh verified dump, linked under the run's name — or the refusal. */
async function adoptFreshBackup(
	freshness: Awaited<ReturnType<typeof backupFreshness>>,
	runsRoot: string,
	journal: RunJournal,
): ReturnType<RunEffects['backup']> {
	// The ONE refusal builder (preconditions.ts freshBackupRefusal): it names
	// the dump that did not verify and why — never a generic sentence.
	const refusal = freshBackupRefusal(freshness);
	if (refusal !== null || freshness.verdict === null) {
		throw refusal ?? new DedaloError('update.refused');
	}
	// RCY-081: the run's OWN name for the dump (run_backup.ts) — the nightly
	// series' retention may delete the adopted file; never the run's link.
	const source = freshness.verdict.filePath;
	await reclaimRunBackups(dirname(source), await runBackupsToKeep(runsRoot, journal));
	return {
		path: await ownRunBackup(source, journal.run_id),
		taken: new Date(freshness.verdict.mtimeMs).toISOString(),
		waivedBy: null,
	};
}

/** The production effects; `context` null = a run resumed at boot (`afterConfirmed` then given apart). */
export function productionRunEffects(
	context: RunStartContext | null,
	afterConfirmed: (() => void) | null = null,
	stopping?: () => boolean,
	seams: ProductionSeams = {},
): RunEffects {
	const principal = context?.principal ?? SUPERUSER;
	const { sentinelPath, freshnessOf, runsRoot } = productionPlaces(seams);
	const startLane = () =>
		startLaneUnlessStopping(
			stopping,
			seams.startOnlineLane ??
				(() => {
					void startOnlineMigrations();
				}),
		);
	return {
		...(stopping === undefined ? {} : { stopping }),
		stopRequested: () => context?.signal?.aborted === true,
		imageRequestOutstanding: seams.imageRequestOutstanding ?? (() => requestOutstanding()),
		root: runsRoot,
		lock: seams.lock ?? tryAcquireUpdateRunLock,
		maintenance: {
			get: () => getServerState().maintenance_mode === true,
			set: (on) => void setMaintenanceMode(on),
		},
		preflight: async () => {
			try {
				checkUpdatePreconditions(principal, { maintenance: false });
				return null;
			} catch (error) {
				return failureSentence('the update preflight refused', error);
			}
		},
		backup: async (journal) =>
			context?.waiveBackup === true
				? { path: null, taken: null, waivedBy: principal.userId }
				: await adoptFreshBackup(await freshnessOf(), runsRoot, journal),
		runners: {
			code: codePhase(context),
			ontology: (entry, journal) =>
				runOntologyPhase(entry.step, principal.userId, {
					...(journal.ontology_scope === undefined ? {} : { scope: journal.ontology_scope }),
					...(journal.ontology_source === undefined ? {} : { source: journal.ontology_source }),
					sourceOptional: isDefaultOntologyStep(entry, journal),
					...(context?.signal === undefined ? {} : { signal: context.signal }),
				}),
			schema: schemaPhase,
			data: (entry) => dataPhase(entry, seams.dataPhase),
			ancillary: (_entry, journal) => runAncillaryPhase(journal),
		},
		verify: seams.verify ?? ((journal) => verifyRun(journal)),
		confirm: async (journal) => {
			// Only a run that swapped code has a sentinel to flip and an online lane
			// the boot left to the run (an ontology-only run has neither).
			if (!journal.plan.some((entry) => entry.step.kind === 'code')) return;
			const verdict = await confirmBootedCodeUpdate(
				sentinelPath,
				undefined,
				undefined,
				context?.afterConfirmed ?? afterConfirmed,
				{
					state: 'ok',
					applied: [],
					deferred: [],
					schemaMoved: false,
					error: null,
				},
			);
			await assertSentinelConfirmedFor(sentinelPath, verdict);
			startLane();
		},
		// AB10: the boot gave the online lane up to this run's confirm; ended on the
		// previous tree, which keeps serving, the lane is started here instead.
		// NOT over a database AHEAD of this tree (RDA-255): it moves no schema there.
		onEndedOnPreviousTree: () => {
			if (dataVersionState()?.state !== 'ahead') startLane();
		},
		rollbackCode: async (journal) => {
			console.error(
				`[update run] ${journal.run_id}: code rollback ORDERED (${journal.note ?? 'a phase failed'}) — /health is red on this tree, the supervisor puts ${journal.from.release} back`,
			);
		},
		markNeedsRestore: async (journal) => {
			// TWO callers (executor.ts): BEFORE a model-crossing phase starts — a
			// precaution on a healthy run, said as such — and when a failed run ends
			// NEEDS_DB_RESTORE. The sentinel ends `needs_restore` either way.
			if (journal.state !== 'NEEDS_DB_RESTORE') {
				await markCrossingSentinel(journal.run_id, crossingPhase(journal), sentinelPath);
				await assertSentinelStatus(sentinelPath, 'needs_restore');
				return;
			}
			await markFailedBootSchema(
				{
					state: 'failed',
					applied: [],
					deferred: [],
					schemaMoved: true,
					error: `update run ${journal.run_id}: the data model is being crossed — a rollback needs a database restore`,
				},
				sentinelPath,
			);
			await assertSentinelStatus(sentinelPath, 'needs_restore');
		},
		bootedRelease: () => DEDALO_ENGINE_VERSION,
		bootedDigest: () => INSTALLED_DIGEST,
		report: (journal) => recordUpdateRunFacts(runFactsOf(journal)),
	};
}
