/**
 * THE BOOT'S VIEW OF THE UPDATE RUN (update audit 2026-10-29, design §3.2;
 * U-01, U-03): which run, if any, this boot belongs to.
 *
 * A non-terminal run whose code phase started CLAIMS the boot: the new tree
 * boots in maintenance with its schema pending, and the run's own `schema`
 * phase applies the migrations in the release order (D-1: ontology before
 * schema) — the unconditional boot runner stands aside, and so does the direct
 * sentinel confirm (the run confirms only on VERIFIED). A boot without a run
 * (a fresh install, a transport not yet on runs) keeps the boot runner.
 *
 * An unreadable journal claims nothing itself and is said loudly: it blocks any new run
 * until a human looks. A READABLE run in flight beside it still claims the boot and is
 * resumed (SEC7-219); without one the boot runner runs as before.
 */

import type { BootSchemaVerdict } from '../../../../install/db/migrate.ts';
import { sql } from '../../db/postgres.ts';
import { isDedaloError } from '../../errors/dedalo_error.ts';
import { reportDegraded } from '../../errors/swallow.ts';
import { emit } from '../../log/emit.ts';
import { setMaintenanceMode } from '../../security/maintenance_mode.ts';
import { type BootConfirmOutcome, confirmBootedCodeUpdate } from '../boot_confirm.ts';
import type { DataVersionState } from '../boot_state.ts';
import { type DriveOutcome, endsOnPreviousTree, isCutShort, resumeUpdateRun } from './executor.ts';
import {
	type BootedTree,
	blockingRun,
	maintenanceRestored,
	maintenanceToRestore,
	orderedRollback,
	type RunJournal,
	readableInFlightRun,
	runsTargetTree,
	thisTree,
	unclosedRestore,
	updateRunsRoot,
	writeRunJournal,
} from './journal.ts';
import { type ProductionSeams, productionRunEffects } from './production.ts';

/** The tree this process runs (a seam: gates name another) — journal.ts's one definition. */
export type { BootedTree } from './journal.ts';

export interface BootRun {
	journal: RunJournal;
	/** The run's code phase started: its schema phase owns this boot's migrations. */
	ownsBoot: boolean;
	/**
	 * RDA-255: the run swapped the code and THIS tree is not its target — the previous
	 * tree is back. Resuming it only ENDS its journal (executor.ts endOnPreviousTree),
	 * so it is resumed even over a database this tree may not migrate.
	 */
	endsHere?: boolean;
	/**
	 * RCD-11: the run ENDED `NEEDS_DB_RESTORE` and no human closed it (`bun run
	 * update abort <note>`). Terminal — nothing resumes it — but it still claims
	 * the boot's CONFIRMATION: an ok boot of the same tree cannot tell a human's
	 * repair from a restart (OOM, reboot) of the run's own failure, so it never
	 * flips a `needs_restore` sentinel (no Publication API push, no pruning). A
	 * `pending` sentinel — the human's code restore — is still confirmed.
	 */
	restorePending: boolean;
	/**
	 * RCX-152: the newest run ENDED `ROLLED_BACK_CODE`, no human closed it, and
	 * THIS tree is its target — the tree the run ordered out. A restart of it
	 * (Restart=always after a crash, a reboot) is not a recovery: it keeps the run's
	 * facts on /health (red: rollbackOrdered), never confirms the sentinel (the
	 * supervisor's rollback stays armed), and moves no schema.
	 */
	rollbackOrdered: boolean;
}

/**
 * The run in flight at boot — or the unclosed NEEDS_DB_RESTORE run (RCD-11), or
 * the code rollback ordered against this tree (RCX-152) — or null.
 */
export async function readBootRun(
	root: string = updateRunsRoot(),
	booted: BootedTree = thisTree(),
): Promise<BootRun | null> {
	const inFlightOf = (journal: RunJournal): BootRun => ({
		journal,
		ownsBoot: journal.phases.some((phase) => phase.step.kind === 'code'),
		endsHere: endsOnPreviousTree(journal, booted),
		restorePending: false,
		rollbackOrdered: false,
	});
	const blocking = await blockingRun(root);
	if (blocking === null) return terminalClaim(root, booted);
	if (!blocking.ok) {
		emit({
			severity: 'error',
			subsystem: 'update_run',
			event: 'journal_unreadable',
			fields: { file: blocking.file, reason: blocking.reason },
		});
		// SEC7-219: an unreadable sibling journal must never mask a readable active in-flight run.
		const inFlight = await readableInFlightRun(root);
		if (inFlight !== null) return inFlightOf(inFlight.journal);
		// RCD-11 review: an unreadable journal must not HIDE a readable unclosed
		// NEEDS_DB_RESTORE run (blockingRun reports the unreadable one first).
		return terminalClaim(root, booted);
	}
	return inFlightOf(blocking.journal);
}

/** A TERMINAL run that still claims the boot: the unclosed restore, else the ordered rollback. */
async function terminalClaim(root: string, booted: BootedTree): Promise<BootRun | null> {
	return (await pendingRestoreRun(root)) ?? (await orderedRollbackRun(root, booted));
}

/** The unclosed NEEDS_DB_RESTORE run as the boot's run (it owns no migration), or null. */
async function pendingRestoreRun(root: string): Promise<BootRun | null> {
	const journal = await unclosedRestore(root);
	return journal === null
		? null
		: { journal, ownsBoot: false, restorePending: true, rollbackOrdered: false };
}

/** The ordered rollback when THIS tree is the one it ordered out (RCX-152), or null. */
async function orderedRollbackRun(root: string, booted: BootedTree): Promise<BootRun | null> {
	const journal = await orderedRollback(root);
	if (journal === null || !runsTargetTree(journal, booted)) return null;
	return { journal, ownsBoot: false, restorePending: false, rollbackOrdered: true };
}

/** What this boot does about migrations and the run (server.ts follows it verbatim). */
export interface BootRunDecision {
	/** The unconditional boot migration runner (runBootSchema) runs pre-listen. */
	bootMigrations: boolean;
	/** The online (CONCURRENTLY) lane starts post-listen; a run's confirm starts it instead. */
	onlineMigrations: boolean;
	/** Post-listen: resume the run (it confirms) instead of the direct sentinel confirm. */
	resumeRun: boolean;
	/**
	 * Post-listen: the direct sentinel confirm (confirmBootedCodeUpdate) — a boot
	 * no run in flight claims (a run in flight confirms itself). Under an unclosed
	 * NEEDS_DB_RESTORE run it still confirms a PENDING sentinel: that is the
	 * human's own remedy (a code restore of the previous release writes one), and
	 * left pending the watchdog would roll the restore back to the failed tree.
	 */
	confirmSentinel: boolean;
	/**
	 * The direct confirm may also flip a `needs_restore` sentinel (ok verdict = a
	 * human repaired forward). False while a NEEDS_DB_RESTORE run is unclosed
	 * (RCD-11): that boot cannot tell a repair from a restart of the failure; the
	 * human's `update abort` says it.
	 */
	confirmNeedsRestore: boolean;
}

/** A boot that runs no migration, resumes nothing and confirms nothing. */
const STAND_STILL: Readonly<BootRunDecision> = Object.freeze({
	bootMigrations: false,
	onlineMigrations: false,
	resumeRun: false,
	confirmSentinel: false,
	confirmNeedsRestore: false,
});

/**
 * THE BOOT'S DECISION, pure. A smoke boot (read-only quarantine) runs nothing and
 * never resumes a run — a production run's phases must not ride a quarantine
 * boot. A run that owns the boot replaces the boot runner and the online lane; any
 * run in flight is resumed after listen; otherwise the boot runs as before.
 *
 * `dataVersion` is the database's data version, classified BEFORE any migration
 * (RCX-069). A database no rung of this engine starts from (`unreachable`: a
 * v6 dump that never went through the v6 → v7 migration) is not touched at all —
 * no boot migration, no search-store backfill, no online lane, nothing confirmed:
 * the migration on the older install owns it, and a v7 schema applied over it
 * first would leave the operator a database neither side can take. `null` (not
 * read) moves nothing either: a boot that did not classify does not migrate.
 */
function dataVersionBlocksBoot(dataVersion: DataVersionState | null): boolean {
	return (
		dataVersion === null || dataVersion.state === 'unreachable' || dataVersion.state === 'ahead'
	);
}

export function bootRunDecision(
	smokeBoot: boolean,
	bootRun: BootRun | null,
	dataVersion: DataVersionState | null,
): BootRunDecision {
	// RCX-152: a tree its own run ordered out moves nothing and confirms nothing —
	// it waits, red, for the supervisor (or a human's `update abort`).
	if (smokeBoot || bootRun?.rollbackOrdered === true) return { ...STAND_STILL };
	// RDA-255: over a database AHEAD of this tree (a rung of the target committed, the
	// previous tree is back) nothing is migrated or confirmed, but the run still ends here:
	// its journal gets its verdict, and the restore report that names the backup.
	if (dataVersionBlocksBoot(dataVersion)) {
		const ends = dataVersion?.state === 'ahead' && bootRun?.endsHere === true;
		return { ...STAND_STILL, resumeRun: ends };
	}
	// SEC7-057: an unclosed NEEDS_DB_RESTORE run blocks schema/online migrations
	// and never confirms `needs_restore`; `confirmSentinel` stays true so the
	// documented code-restore remedy can still confirm (WC-2026-11-28-restore-pending-confirm-scope).
	if (bootRun?.restorePending === true) {
		return {
			bootMigrations: false,
			onlineMigrations: false,
			resumeRun: false,
			confirmSentinel: true,
			confirmNeedsRestore: false,
		};
	}
	const owns = bootRun?.ownsBoot === true;
	const inFlight = bootRun !== null;
	return {
		bootMigrations: !owns,
		onlineMigrations: !owns,
		resumeRun: inFlight,
		confirmSentinel: !inFlight,
		confirmNeedsRestore: bootRun === null,
	};
}

/**
 * The PRE-LISTEN schema seams (W8 review1 #4, RCX-069). run/boot_schema_seams.ts
 * builds the production closures server.ts passes (boot_state readers over the
 * strict data-version reader, runBootSchema + its verdict, the search-store
 * self-provisioning); the boot gate supplies spies — so the ORDER of the
 * composition below is measured, not only the pure decision.
 */
export interface BootSchemaSeams {
	/** The run in flight (production: readBootRun). */
	readRun: () => Promise<BootRun | null>;
	/** Called with the run read, when there is one (production: recordUpdateRunFacts). */
	recordRun: (run: BootRun) => void;
	/**
	 * Classify the installed data version — read BEFORE any migration (RCX-069).
	 * `null`: the read FAILED (RCY-079/113) — retried, never classified as migratable.
	 */
	readDataVersion: () => Promise<DataVersionState | null>;
	/** Re-read the data version into the state /health reports. */
	refreshDataVersion: () => Promise<void>;
	/**
	 * The boot schema migrations (production: runBootSchema + its recorded verdict).
	 * `unreached`: the run failed AND the database no longer answers — an outage,
	 * not a schema verdict: nothing was recorded, no sentinel was touched (RCY-113).
	 */
	runMigrations: () => Promise<'ran' | 'unreached'>;
	/** The derived search-store self-provisioning (DDL + one-time backfill). */
	provisionSearchStores: () => Promise<void>;
	/** The wait between two data-version reads (production: Bun.sleep). */
	wait: (ms: number) => Promise<void>;
	/**
	 * The database cannot be reached pre-listen (RCY-113 + S3-48, OWNER 2026-12-12):
	 * serve the HOLDING listener — /health answers red (`db: down`, `boot_schema:
	 * waiting`), every other request `db.unreachable` 503 — so monitoring and the
	 * installer read WHY nothing serves, while nothing reaches an unclassified,
	 * unmigrated database. Idempotent: called on every failed attempt, binds once.
	 * server.ts releases it right before the real listener binds.
	 */
	hold: (reason: string) => Promise<void>;
}

/**
 * RCY-113: the waits between two pre-listen data-version reads while the database
 * does not answer — the LAST one repeats for as long as it takes. Short first, so a
 * host reboot racing PostgreSQL's start settles in the first attempts; a minute at
 * most, so a database that comes back is met within one.
 */
export const BOOT_DATA_VERSION_RETRY_MS: readonly number[] = Object.freeze([
	2_000, 5_000, 10_000, 30_000, 60_000,
]);

const UNREAD_DATA_VERSION =
	'[boot] the installed data version could not be read (the database does not answer, or refuses the read): nothing was migrated — holding (only /health answers) and retrying';

/**
 * The pre-listen read, retried until the database answers — the FIRST failure
 * raises the holding listener (seams.hold), so /health says why from the start.
 */
async function readDataVersionWhenReachable(seams: BootSchemaSeams): Promise<DataVersionState> {
	for (let attempt = 0; ; attempt += 1) {
		const state = await seams.readDataVersion();
		if (state !== null) return state;
		await seams.hold(UNREAD_DATA_VERSION);
		const last = BOOT_DATA_VERSION_RETRY_MS.length - 1;
		await seams.wait(BOOT_DATA_VERSION_RETRY_MS[Math.min(attempt, last)] as number);
	}
}

/** What the pre-listen preamble decided, carried to the rest of the boot. */
export interface BootSchemaPreamble {
	bootRun: BootRun | null;
	dataVersion: DataVersionState | null;
	decision: BootRunDecision;
}

/**
 * The preamble's schema step, following `decision` (split out for the complexity cap).
 * `unreached`: the migration run failed on a database that stopped answering — an
 * outage, nothing recorded (RCY-113); the preamble holds and classifies again.
 */
async function applyBootSchemaDecision(
	bootRun: BootRun | null,
	dataVersion: DataVersionState | null,
	decision: BootRunDecision,
	seams: BootSchemaSeams,
): Promise<'applied' | 'unreached'> {
	if (dataVersion?.state === 'unreachable') {
		await seams.refreshDataVersion();
		console.error(
			'[boot] no migration ran and nothing was backfilled: this database was not migrated from its older major (see the line above)',
		);
		return 'applied';
	}
	if (bootRun !== null && !decision.bootMigrations) {
		console.log(ownedBootLine(bootRun));
		await seams.refreshDataVersion();
		return 'applied';
	}
	if (!decision.bootMigrations) return 'applied';
	if ((await seams.runMigrations()) === 'unreached') return 'unreached';
	await seams.refreshDataVersion();
	await seams.provisionSearchStores();
	return 'applied';
}

const MIGRATIONS_CUT =
	'[boot] the database stopped answering during the boot migrations: no verdict is recorded and no update sentinel is touched — holding (only /health answers) and classifying it again';

function ownedBootLine(bootRun: BootRun): string {
	const run = `[boot] update run ${bootRun.journal.run_id}`;
	if (bootRun.rollbackOrdered)
		return `${run} ordered this tree out (ROLLED_BACK_CODE): no migration runs, nothing is confirmed`;
	// RDA-289: nothing resumes a terminal run — the schema waits for the human's close
	if (bootRun.restorePending)
		return `${run} ended NEEDS_DB_RESTORE: no migration runs until it is closed (bun run update abort <note>) and the server is restarted`;
	if (bootRun.endsHere === true)
		return `${run} swapped the code to ${bootRun.journal.to.release}, which is not the tree running: the run ends here after listen, and no migration runs`;
	return `${run} owns this boot: migrations are its schema phase (resumed after listen)`;
}

/**
 * THE PRE-LISTEN PREAMBLE, one composition: read the run in flight, classify the
 * data version BEFORE anything moves the schema (RCX-069), decide (pure
 * bootRunDecision), then migrate + backfill only when decided. A database of an
 * older major (`unreachable`) gets no migration and no backfill; a run that owns
 * the boot gets neither either (its own schema phase applies them post-listen).
 *
 * FAIL CLOSED ON AN UNREAD VERSION (RCY-079/113): a read that fails is retried
 * ({@link BOOT_DATA_VERSION_RETRY_MS}, the last wait repeating) behind the HOLDING
 * listener (seams.hold — /health red and saying why, S3-48), and so is a migration
 * run the outage cut: nothing moves until the version is read — never "unknown,
 * so migrate", and never a boot that serves on, latched red, after the database
 * came back (it classifies then, and the boot goes on).
 */
export async function runBootSchemaPreamble(
	smokeBoot: boolean,
	seams: BootSchemaSeams,
): Promise<BootSchemaPreamble> {
	const bootRun = smokeBoot ? null : await seams.readRun();
	if (bootRun !== null) seams.recordRun(bootRun);
	if (smokeBoot)
		return { bootRun, dataVersion: null, decision: bootRunDecision(true, bootRun, null) };
	for (let cut = 0; ; cut += 1) {
		const dataVersion = await readDataVersionWhenReachable(seams);
		const decision = bootRunDecision(false, bootRun, dataVersion);
		if ((await applyBootSchemaDecision(bootRun, dataVersion, decision, seams)) === 'applied') {
			return { bootRun, dataVersion, decision };
		}
		await seams.hold(MIGRATIONS_CUT);
		const last = BOOT_DATA_VERSION_RETRY_MS.length - 1;
		await seams.wait(BOOT_DATA_VERSION_RETRY_MS[Math.min(cut, last)] as number);
	}
}

/**
 * POST-LISTEN, DB reachable (server.ts): the boot's half of the confirmation,
 * following `decision` verbatim — resume the run in flight (its confirm runs
 * `afterConfirmed`), or confirm the sentinel directly — while a NEEDS_DB_RESTORE
 * run waits for a human (RCD-11), said loudly and a `pending` sentinel only (a
 * code restore's), never a `needs_restore` one. `confirm` is a
 * test seam (production: confirmBootedCodeUpdate with the production sentinel).
 */
export async function settleBootConfirmation(
	decision: BootRunDecision,
	bootRun: BootRun | null,
	verdict: BootSchemaVerdict | null,
	afterConfirmed: (() => void) | null,
	stopping?: () => boolean,
	confirm: (
		afterConfirmed: (() => void) | null,
		verdict: BootSchemaVerdict | null,
		needsRestore: boolean,
	) => Promise<BootConfirmOutcome> = (hook, schema, needsRestore) =>
		confirmBootedCodeUpdate(undefined, undefined, undefined, hook, schema, needsRestore),
): Promise<BootConfirmOutcome | 'resumed'> {
	// a resumed run whose confirm did not land answers 'failed': the caller's backoff
	// loop resumes it again (RCZ-127)
	if (decision.resumeRun) return resumeBootRun(afterConfirmed, stopping);
	if (bootRun?.restorePending === true) reportRestorePending(bootRun.journal);
	if (bootRun?.rollbackOrdered === true) reportRollbackOrdered(bootRun.journal);
	if (!decision.confirmSentinel) return 'nothing_to_do';
	return confirm(afterConfirmed, verdict, decision.confirmNeedsRestore);
}

/**
 * RCX-153: the waits between two attempts of the post-listen confirmation — the
 * first ones short (a pool still busy with the boot's detached lanes), then one
 * a minute FOR AS LONG AS the process lives. One missed ping used to leave the
 * sentinel pending until the next restart: /health went green beside it and any
 * later red armed the watchdog's rollback of a healthy tree.
 */
export const BOOT_CONFIRM_RETRY_MS: readonly number[] = Object.freeze([
	2_000, 5_000, 10_000, 30_000,
]);
const BOOT_CONFIRM_STEADY_MS = 60_000;

/** The wait after attempt `attempt` (0-based). */
export function bootConfirmRetryDelay(attempt: number): number {
	return BOOT_CONFIRM_RETRY_MS[attempt] ?? BOOT_CONFIRM_STEADY_MS;
}

/** How long one confirmation probe waits for `SELECT 1` — its own, never the cached /health probe. */
const BOOT_CONFIRM_PROBE_TIMEOUT_MS = 10_000;

/** Does the database answer now? Uncached, bounded, never throws. */
export async function probeDatabaseForConfirmation(
	timeoutMs: number = BOOT_CONFIRM_PROBE_TIMEOUT_MS,
): Promise<boolean> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		await Promise.race([
			sql.unsafe('SELECT 1', []),
			new Promise((_, reject) => {
				timer = setTimeout(() => reject(new Error('timed out')), timeoutMs);
			}),
		]);
		return true;
	} catch {
		return false;
	} finally {
		clearTimeout(timer);
	}
}

/**
 * POST-LISTEN (server.ts): THE CONFIRMATION AS A RETRIED STATE TRANSITION
 * (RCX-153, RCY-315). `settle` (settleBootConfirmation) runs once the database
 * answers — and runs AGAIN when it reports `failed` (the sentinel could not be
 * read or written: ENOSPC, EIO, EROFS on the backup root), on the same backoff,
 * until it lands or the process stops. A probe that misses is said once, then
 * retried quietly. Never throws (a `settle` that throws is logged: its own doors
 * keep the run/sentinel for the next boot).
 */
export async function settleBootConfirmationWhenReachable(options: {
	probe: () => Promise<boolean>;
	settle: () => Promise<BootConfirmOutcome | 'resumed'> | Promise<void>;
	stopping: () => boolean;
	wait?: (ms: number) => Promise<void>;
}): Promise<'settled' | 'stopped'> {
	const wait = options.wait ?? ((ms: number) => Bun.sleep(ms));
	for (let attempt = 0; !options.stopping(); attempt++) {
		const reached = await options.probe();
		if (reached && (await settledOnce(options.settle))) return 'settled';
		if (!reached) sayWaitingOnce(attempt);
		await wait(bootConfirmRetryDelay(attempt));
	}
	return 'stopped';
}

/** The first missed probe is said; the rest are retried quietly. */
function sayWaitingOnce(attempt: number): void {
	if (attempt !== 0) return;
	console.warn(
		'[code update] boot confirmation waits: the database does not answer yet — retried until it does (the sentinel stays pending meanwhile)',
	);
}

/** One settle attempt: true unless the confirmation itself FAILED (RCY-315: retried). */
async function settledOnce(
	settle: () => Promise<BootConfirmOutcome | 'resumed'> | Promise<void>,
): Promise<boolean> {
	const outcome = await settle().catch((error) => {
		console.error('[code update] boot confirmation errored:', error);
		return 'errored' as const;
	});
	return outcome !== 'failed';
}

/** What the boot decided before listen (readBootRun → bootRunDecision), carried to post-listen. */
export interface BootConfirmationPlan {
	decision: BootRunDecision;
	bootRun: BootRun | null;
	/** Read at settle time: the boot schema verdict recorded before listen. */
	verdict: () => BootSchemaVerdict | null;
	/** What a confirmed boot runs (server.ts: the Publication API push). */
	afterConfirmed: (() => void) | null;
	/** server.ts: true once shutdownGracefully started — ends the retrying AND the resumed run's phases. */
	stopping: () => boolean;
	/** Maintenance mode back after a code rollback, on the tree that stays (never throws). */
	restoreMaintenance?: typeof restoreRollbackMaintenance;
}

/** What server.ts knows at listen time — the facts its post-listen plan is built from. */
export interface ServerBootFacts {
	decision: BootRunDecision;
	bootRun: BootRun | null;
	verdict: () => BootSchemaVerdict | null;
	/** A smoke boot never reaches here (server.ts guard); the push re-checks it anyway. */
	smokeBoot: boolean;
	/** server.ts's shutdown flag, read live. */
	isShuttingDown: () => boolean;
}

/** The publication-host push module, loaded on demand (seam: a gate observes the load). */
export type PublicationPushLoader = () => Promise<{
	triggerPublicationApiPush: (options: { smokeBoot: boolean }) => void;
}>;

const loadPublicationPush: PublicationPushLoader = () =>
	import('../../publication_host/api_reconcile.ts');

/**
 * THE PLAN server.ts hands confirmBootWhenReachable (W9 review3 #10: built here,
 * so the state-machine gate drives the SAME hook and stopping flag the server
 * passes, never a closure the gate invents).
 *
 * PUBLICATION API LOCKSTEP (PUBLICATION_HOST_SPEC §3, phase 4): once THIS tree is
 * confirmed, its verified API releases are pushed to every paired publication
 * host — detached, never throwing. The module is loaded INSIDE the hook, AFTER
 * the flip (CONVENTIONS §2 rationale 3: a cold path, once per confirmed boot): a
 * publication-host module that fails to load is logged and can never veto the
 * confirmation (an unconfirmed sentinel makes the supervisor roll back a
 * healthy update). The trigger re-checks the smoke flag itself.
 */
export function serverBootConfirmationPlan(
	facts: ServerBootFacts,
	load: PublicationPushLoader = loadPublicationPush,
): BootConfirmationPlan {
	const afterConfirmed = () => {
		void load()
			.then(({ triggerPublicationApiPush }) => {
				triggerPublicationApiPush({ smokeBoot: facts.smokeBoot });
			})
			.catch((error) =>
				console.error('[publication_apis] post-confirm trigger failed to load:', error),
			);
	};
	return {
		decision: facts.decision,
		bootRun: facts.bootRun,
		verdict: facts.verdict,
		afterConfirmed,
		stopping: facts.isShuttingDown,
		restoreMaintenance: restoreRollbackMaintenance,
	};
}

/**
 * A code rollback left maintenance ON for the tree that failed (SEC7-221); this boot is
 * of the tree that stays, so the operator's own value comes back — once, journaled: a
 * maintenance the operator switches on later is never undone. The journal first: a crash
 * between the two leaves maintenance on, never a flag flipped again at every boot.
 * Never throws (the boot's confirmation does not wait on it).
 */
async function restoreRollbackMaintenance(
	root: string = updateRunsRoot(),
	booted: BootedTree = thisTree(),
	setMaintenance: (on: boolean) => void = setMaintenanceMode,
): Promise<void> {
	try {
		const journal = await maintenanceToRestore(root, booted);
		if (journal === null) return;
		await writeRunJournal(root, maintenanceRestored(journal));
		setMaintenance(journal.maintenance_before === true);
		emit({
			severity: 'info',
			subsystem: 'update_run',
			event: 'maintenance_restored',
			fields: { run: journal.run_id, maintenance: journal.maintenance_before === true },
		});
	} catch (error) {
		reportDegraded('update_run', 'maintenance_restore_failed', error);
	}
}

/** Test seams of the post-listen composition; production leaves them all unset. */
export interface BootConfirmationSeams {
	probe?: () => Promise<boolean>;
	wait?: (ms: number) => Promise<void>;
	confirm?: Parameters<typeof settleBootConfirmation>[5];
	resume?: (
		afterConfirmed: (() => void) | null,
		stopping: () => boolean,
	) => Promise<'resumed' | 'failed'>;
}

/**
 * POST-LISTEN, THE WHOLE COMPOSITION (W9 review S3-9): server.ts hands only its
 * closures; the boot state-machine gate drives this same function. The database
 * is probed (its own uncached `SELECT 1`) until it answers or `stopping` flips;
 * then the decision is settled — a run in flight resumed with the same
 * `stopping`, else the sentinel confirmed with the verdict read NOW.
 */
export function confirmBootWhenReachable(
	plan: BootConfirmationPlan,
	seams: BootConfirmationSeams = {},
): Promise<'settled' | 'stopped'> {
	const resume = seams.resume ?? resumeBootRun;
	return settleBootConfirmationWhenReachable({
		probe: seams.probe ?? (() => probeDatabaseForConfirmation()),
		settle: async () => {
			if (plan.decision.resumeRun) return resume(plan.afterConfirmed, plan.stopping);
			// a boot that stands still (ordered out, a database it cannot take) lifts nothing
			if (plan.decision.confirmSentinel) await plan.restoreMaintenance?.();
			return settleBootConfirmation(
				plan.decision,
				plan.bootRun,
				plan.verdict(),
				plan.afterConfirmed,
				plan.stopping,
				seams.confirm,
			);
		},
		stopping: plan.stopping,
		wait: seams.wait,
	});
}

/** RCD-11: the boot never confirms a needs_restore sentinel — a human closes the restore first. */
function reportRestorePending(journal: RunJournal): void {
	emit({
		severity: 'error',
		subsystem: 'update_run',
		event: 'needs_db_restore_not_closed',
		fields: {
			run: journal.run_id,
			state: 'NEEDS_DB_RESTORE',
			withheld: 'this boot runs NO migration and provisions no search store',
			sentinel:
				'a needs_restore sentinel is NOT confirmed (no Publication API push, no restore-point pruning); a pending one (a code restore) still is',
			do: 'restore the database backup with the previous code, or repair forward',
			after_that:
				'close the run (bun run update abort <note>) and RESTART the server: that start applies the withheld migrations',
		},
	});
}

/** RCX-152: this tree was ordered out by its own run — said at every boot of it. */
function reportRollbackOrdered(journal: RunJournal): void {
	console.error(
		`[update run] ${journal.run_id} ended ROLLED_BACK_CODE and this tree is the one it ordered out: /health stays red and the update is NOT confirmed — the supervisor puts ${journal.from.release} back. To keep this tree on purpose instead, close the run with: bun run update abort <note>`,
	);
}

/**
 * Post-listen, DB reachable: drive the run in flight to its end (or to the next
 * restart). Never throws into the boot path — a run that cannot be resumed is
 * logged, and its journal keeps it in flight for the next attempt or a human.
 * `afterConfirmed`: what a confirmed boot runs (server.ts: the Publication API push).
 */
/**
 * How long a boot keeps trying a held lock before it leaves the run to the next
 * boot: every 30 s for two hours — the Linux default TCP keepalive window in
 * which PostgreSQL still believes a dead peer's session holds it (#10). Runs
 * detached after listen (server.ts), so it never delays the boot.
 */
const RESUME_LOCK_RETRY_MS: readonly number[] = Array.from({ length: 240 }, () => 30_000);

export async function resumeBootRun(
	afterConfirmed: (() => void) | null = null,
	/** server.ts: true once shutdownGracefully started (a phase it kills stays resumable). */
	stopping?: () => boolean,
	/** Test seams (scratch runs root, sentinel, online lane); production passes none. */
	seams: ProductionSeams = {},
): Promise<'resumed' | 'failed'> {
	const settled = await resumeOutcome(afterConfirmed, stopping, seams);
	if ('thrown' in settled) return answerOfFailedResume(settled.thrown);
	const { outcome } = settled;
	if (outcome !== null) {
		console.log(
			`[update run] ${outcome.journal.run_id}: ${outcome.journal.state} (${outcome.state})`,
		);
	}
	return confirmDidNotLand(outcome) ? 'failed' : 'resumed';
}

/** One resume attempt: how the drive ended, or what it threw. */
async function resumeOutcome(
	afterConfirmed: (() => void) | null,
	stopping: (() => boolean) | undefined,
	seams: ProductionSeams,
): Promise<{ outcome: DriveOutcome | null } | { thrown: unknown }> {
	try {
		const effects = productionRunEffects(null, afterConfirmed, stopping, seams);
		return { outcome: await resumeUpdateRun(effects, RESUME_LOCK_RETRY_MS) };
	} catch (error) {
		return { thrown: error };
	}
}

/** A resume that threw: logged, and 'failed' (tried again) unless it is a refusal. */
function answerOfFailedResume(thrown: unknown): 'resumed' | 'failed' {
	emit({
		severity: 'error',
		subsystem: 'update_run',
		event: 'resume_failed',
		fields: { effect: 'the journal keeps the run in flight' },
		error: thrown,
	});
	// a refusal is an answer: nothing in this process changes it
	return isDedaloError(thrown) && thrown.code === 'update.refused' ? 'resumed' : 'failed';
}

/**
 * RCZ-127 (the RCY-315 class on the RUN-OWNED confirm): a resumed run that ENDED at
 * VERIFIED is one whose confirm did not land (the sentinel write failed: ENOSPC,
 * EIO, EROFS). Nothing restarts the process then — /health is green, maintenance
 * stays ON, the online lane never starts and the sentinel stays pending for the
 * watchdog — so it is a FAILED settle: the post-listen loop
 * (settleBootConfirmationWhenReachable) resumes the run again on its backoff until
 * it reaches CONFIRMED or the process stops, exactly like the direct confirm. The same
 * holds for a journal WRITE that failed anywhere in the drive (RDA-254: ENOSPC / EIO at
 * VERIFIED or CONFIRMED): it throws out of the resume, which answers 'failed' too.
 */
function confirmDidNotLand(outcome: DriveOutcome | null): boolean {
	// a lock lost mid-resume (a PostgreSQL restart): nothing restarts this process, so the
	// same loop resumes the run again instead of waiting for a boot that is not coming (RDA-075);
	// a post-verify that could not read the database is the same outage (RDA-1762)
	if (outcome !== null && isCutShort(outcome)) return true;
	// a confirm that is not this tree's to make (another tree's sentinel) cannot change in
	// this process: settled, never retried every minute for the life of the process
	return (
		outcome?.state === 'ended' &&
		outcome.journal.state === 'VERIFIED' &&
		outcome.confirmPermanent !== true
	);
}
