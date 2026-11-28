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
 * An unreadable journal claims nothing — the boot runner runs as before — and
 * is said loudly: it also blocks any new run until a human looks.
 */

import type { BootSchemaVerdict } from '../../../../install/db/migrate.ts';
import { confirmBootedCodeUpdate } from '../boot_confirm.ts';
import { resumeUpdateRun } from './executor.ts';
import { blockingRun, type RunJournal, unclosedRestore, updateRunsRoot } from './journal.ts';
import { productionRunEffects } from './production.ts';

export interface BootRun {
	journal: RunJournal;
	/** The run's code phase started: its schema phase owns this boot's migrations. */
	ownsBoot: boolean;
	/**
	 * RCD-11: the run ENDED `NEEDS_DB_RESTORE` and no human closed it (`bun run
	 * update abort <note>`). Terminal — nothing resumes it — but it still claims
	 * the boot's CONFIRMATION: an ok boot of the same tree cannot tell a human's
	 * repair from a restart (OOM, reboot) of the run's own failure, so it never
	 * flips a `needs_restore` sentinel (no Publication API push, no pruning). A
	 * `pending` sentinel — the human's code restore — is still confirmed.
	 */
	restorePending: boolean;
}

/** The run in flight at boot — or the unclosed NEEDS_DB_RESTORE run (RCD-11) — or null. */
export async function readBootRun(root: string = updateRunsRoot()): Promise<BootRun | null> {
	const blocking = await blockingRun(root);
	if (blocking === null) return pendingRestoreRun(root);
	if (!blocking.ok) {
		console.error(
			`[update run] the run journal ${blocking.file} cannot be read (${blocking.reason}) — the boot runs its own migrations; no update can start until a human looks at it`,
		);
		// RCD-11 review: an unreadable journal must not HIDE a readable unclosed
		// NEEDS_DB_RESTORE run (blockingRun reports the unreadable one first).
		return pendingRestoreRun(root);
	}
	const ownsBoot = blocking.journal.phases.some((phase) => phase.step.kind === 'code');
	return { journal: blocking.journal, ownsBoot, restorePending: false };
}

/** The unclosed NEEDS_DB_RESTORE run as the boot's run (it owns no migration), or null. */
async function pendingRestoreRun(root: string): Promise<BootRun | null> {
	const journal = await unclosedRestore(root);
	return journal === null ? null : { journal, ownsBoot: false, restorePending: true };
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

/**
 * THE BOOT'S DECISION, pure. A smoke boot (read-only quarantine) runs nothing and
 * never resumes a run — a production run's phases must not ride a quarantine
 * boot. A run that owns the boot replaces the boot runner and the online lane; any
 * run in flight is resumed after listen; otherwise the boot runs as before.
 */
export function bootRunDecision(smokeBoot: boolean, bootRun: BootRun | null): BootRunDecision {
	if (smokeBoot) {
		return {
			bootMigrations: false,
			onlineMigrations: false,
			resumeRun: false,
			confirmSentinel: false,
			confirmNeedsRestore: false,
		};
	}
	const owns = bootRun?.ownsBoot === true;
	const inFlight = bootRun !== null && !bootRun.restorePending;
	return {
		bootMigrations: !owns,
		onlineMigrations: !owns,
		resumeRun: inFlight,
		confirmSentinel: !inFlight,
		confirmNeedsRestore: bootRun === null,
	};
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
	) => Promise<void> = (hook, schema, needsRestore) =>
		confirmBootedCodeUpdate(undefined, undefined, undefined, hook, schema, needsRestore),
): Promise<void> {
	if (decision.resumeRun) return resumeBootRun(afterConfirmed, stopping);
	if (bootRun?.restorePending === true) reportRestorePending(bootRun.journal);
	if (decision.confirmSentinel) {
		return confirm(afterConfirmed, verdict, decision.confirmNeedsRestore);
	}
}

/** RCD-11: the boot never confirms a needs_restore sentinel — a human closes the restore first. */
function reportRestorePending(journal: RunJournal): void {
	console.error(
		`[update run] ${journal.run_id} ended NEEDS_DB_RESTORE and no human has closed it: this boot does NOT confirm a needs_restore sentinel (no Publication API push, no restore-point pruning; a pending sentinel — a code restore — is still confirmed). Restore the database backup with the previous code, or repair forward, then close the run with: bun run update abort <note>`,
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
): Promise<void> {
	try {
		const outcome = await resumeUpdateRun(
			productionRunEffects(null, afterConfirmed, stopping),
			RESUME_LOCK_RETRY_MS,
		);
		if (outcome !== null) {
			console.log(
				`[update run] ${outcome.journal.run_id}: ${outcome.journal.state} (${outcome.state})`,
			);
		}
	} catch (error) {
		console.error('[update run] resume failed — the journal keeps the run in flight:', error);
	}
}
