/**
 * Diffusion RUNNER — the data-plane process (DIFFUSION_SPEC §4.2).
 *
 * Spawned by the scheduler as
 * `bun run src/diffusion/runner.ts --job <uuid> --epoch <attempt>`
 * (or run by an out-of-machine runner daemon — it only needs Postgres + the
 * publication targets). One process per run: own memory ceiling, crash-
 * isolated from the interactive server, killable. Communicates EXCLUSIVELY
 * through the job row: heartbeat, progress totals, checkpoint, terminal
 * state. Zero runner↔server RPC by design.
 *
 * THE LEASE (PUB-13). The row can be re-claimed under this process — the
 * sweeper requeues a run whose heartbeat went stale and a later claim hands it
 * to a new runner while this one is merely slow, not dead. The claim's epoch
 * (`attempt`) therefore arrives on the ARGV, is never re-read from the row, and
 * fences every write: the first refused write throws `diffusion.lease_revoked`
 * and this process exits WITHOUT writing anything — a terminal state written by
 * the loser would overwrite the run the live attempt is still doing
 * (engineering/wire_contract/WC-2026-09-05-diffusion-lease-epoch-fence.md).
 *
 * THE TARGET FENCE (DIFF-2, WC-2026-09-30-diffusion-target-fence). The lease
 * fences the job row; the TARGET (a MariaDB database, a files directory) is
 * fenced too: every durable effect of a run — the schema step, each batch, the
 * close — is ONE unit (jobs/target_fence.ts withFencedBatch): one Postgres
 * transaction holding the target's advisory lock, THEN the lease re-read `FOR
 * KEY SHARE`, then the target I/O and the batch's tail (dd1758 rows, run
 * ledger, progress, checkpoint), committed together — except that a failing
 * run-state step never takes the dd1758 rows of what the target committed with
 * it (the target ledger follows the target: RemovalLedger, owner 2026-12-13). A runner revoked while it
 * waited for a busy target writes nothing; the sweeper cannot revoke a runner
 * in the middle of its batch; a record deleted while its batch waited is
 * revalidated under the lock and unpublished, never written.
 *
 * REAL PIPELINE (stages B→G, spec §4.1): compiled plan → resolvePublication
 * async generator (selection → resolution → transform → projection) → format
 * writer session (schema-ensure once, batched idempotent writes). THE RESUME
 * (DIFF-1, WC-2026-09-30-diffusion-run-ledger): each committed batch appends
 * its run-state events (the frontier's queue/open/used, the writer's per-record
 * wrote/removed) to the job's RUN LEDGER and commits the checkpoint
 *   checkpoint = { v: 2, cursor, run_started_at, processed, batch_seq, writer, errors }
 * in the same unit. A resumed runner replays the ledger into the exact frontier
 * the dead one held (resolve/frontier_ledger.ts), restarts the primaries after
 * `cursor`, reopens its writer from `writer`, and its close() consolidates the
 * artifacts of the WHOLE run (the ledger's manifest) — gate:
 * diffusion_resume_ledger_native (crash among the primaries, crash in the
 * frontier drain, kill -9: byte-identical trees). A checkpoint without `v: 2`
 * (pre-ledger) restarts the run from zero. `run_started_at` is captured ONCE
 * on the first attempt and reused on resume so the publish_timestamp system
 * field stays deterministic. A cancelled run never consolidates.
 *
 * STUB MODE (spec.options.stub_run === true): the P0 lifecycle harness —
 * deterministic fake batches, no plan, no writes. Kept for the queue/SSE
 * gates (test/unit/diffusion_actions.test.ts). A TEST-PROCESS seam only
 * (RCX-057): the diffuse door stores it only under isTestProcess, and this
 * runner refuses it again outside one (jobs/runner_options.ts) — a stub run
 * publishes nothing (no dd1758 'published' rows) yet would report done.
 */

// S2-20 boot registration: the runner is its own process — load the component
// registry so the ontology↔components model lookup is registered before plan
// resolution touches component models (see core/ontology/resolver.ts seam note).
import '../core/components/registry.ts';
import { readOptionalString, readString } from '../config/readers.ts';
import { isTestProcess } from '../config/suite_database.ts';
import { closeDatabasePool, withSavepoint, withTransaction } from '../core/db/postgres.ts';
import {
	DECIDED_BY_RUNNER,
	DIFFUSION_ACTION,
	ensureDiffusionActivityTable,
	latestDiffusionActivityRowId,
	ledgerConfirmedWithdrawals,
	logDiffusionActivity,
	supersedeOwedUnpublishesOnPublish,
} from '../core/diffusion_bridge/diffusion_delete.ts';
import { DedaloError, isDedaloError, logError, toErrorBody } from '../core/errors/index.ts';
import { reportDegraded } from '../core/errors/swallow.ts';
import { emit } from '../core/log/emit.ts';
import { resolveLivePrincipal } from '../core/security/live_principal.ts';
import { getPermissions, resolvePrincipal } from '../core/security/permissions.ts';
import {
	assertPublishableElement,
	EXCLUSION_KEY,
	EXCLUSION_TOOL,
} from './api/excluded_elements.ts';
import { startRunnerMediaCopyRelay } from './api/media_copy.ts';
import type { DiffusionJobRow, JobLease } from './jobs/queue.ts';
import {
	checkpointJob,
	failedJobResult,
	finishJob,
	getJobById,
	heartbeatJob,
	isCancelRequested,
	updateJobProgress,
} from './jobs/queue.ts';
import {
	appendRunLedger,
	clearRunLedger,
	openArtifactManifest,
	readRunLedger,
	removedIdsFor,
} from './jobs/run_ledger.ts';
import {
	checkpointErrorLines,
	MAX_PERSISTED_ERRORS,
	persistedErrorLines,
} from './jobs/run_report.ts';
import { assertRunnableStub } from './jobs/runner_options.ts';
import { RUNNER_HEARTBEAT_MS } from './jobs/scheduler.ts';
import {
	assertRunnerPool,
	publicationTargetLockKey,
	withFencedBatch,
} from './jobs/target_fence.ts';
import type { SectionPlan } from './plan/types.ts';
import type { ResolvedBatch } from './resolve/resolver.ts';
import type { WriterCloseContext, WriterRunSummary, WriterSession } from './writers/types.ts';

/** Parse `--<name> <value>` (also tolerates `--<name>=<value>`). */
function parseArgument(argv: string[], name: string): string | null {
	const flagIndex = argv.indexOf(`--${name}`);
	if (flagIndex !== -1 && argv[flagIndex + 1] !== undefined) return argv[flagIndex + 1] ?? null;
	const inline = argv.find((argument) => argument.startsWith(`--${name}=`));
	return inline !== undefined ? inline.slice(`--${name}=`.length) : null;
}

/** The cancellation `msg` line (totals.msg + result.msg) the client renders. */
const CANCELLED_MSG = 'Process cancelled by user';
/**
 * The two running `msg` prefixes — selection, then linked records. Pinned in
 * tool_diffusion's report_model.js MSG (its no-state fallback classifier reads
 * both as 'running'); keep the two in step.
 */
/**
 * A file run's consolidated artifacts → the client result fields the final SSE
 * chunk renders (consolidated_files / diffusion_data, old engine
 * index.ts:529-563; projected by jobs/sse.ts progressDataFromJob). Writers
 * append them as prefixed zero-count table entries (writers/rdf.ts
 * CONSOLIDATED_* docs); every other entry stays a table.
 *
 * The URL is ADMIN-FACING (the tool's Download button), so it rides the media
 * address the client receives everywhere else — `config.media.webBase`, not the
 * hardcoded same-origin `/dedalo/<mediaDir>`: on a split-origin install that
 * opened the application's address and failed (WC-042 addendum 2026-11-22,
 * owner Q10). Published data is untouched — this is the job report only.
 * EXPORTED for test/unit/diffusion_report_url_split_origin.test.ts.
 */
export async function consolidatedFileResults(
	summaryTables: WriterRunSummary['tables'],
	format: string,
): Promise<{ tables: WriterRunSummary['tables']; fileResultFields: Record<string, unknown> }> {
	const { config } = await import('../config/config.ts');
	const mediaUrl = config.media.webBase;
	const consolidated: { merged_url?: string; zip_url?: string } = {};
	const tables: WriterRunSummary['tables'] = [];
	for (const entry of summaryTables) {
		if (entry.table_name.startsWith('consolidated_merged:')) {
			consolidated.merged_url = mediaUrl + entry.table_name.slice('consolidated_merged:'.length);
		} else if (entry.table_name.startsWith('consolidated_zip:')) {
			consolidated.zip_url = mediaUrl + entry.table_name.slice('consolidated_zip:'.length);
		} else {
			tables.push(entry);
		}
	}
	if (consolidated.merged_url === undefined && consolidated.zip_url === undefined) {
		return { tables, fileResultFields: {} };
	}
	return {
		tables,
		fileResultFields: {
			consolidated_files: consolidated,
			diffusion_data: [consolidated.merged_url, consolidated.zip_url]
				.filter((url): url is string => url !== undefined)
				.map((url) => ({ file_url: url })),
			diffusion_class: `diffusion_${format}`,
		},
	};
}

export const PROCESSING_PREFIX = 'Processing records ';
export const LINKED_PREFIX = 'Publishing linked records: ';

// readEnv (not process.env): keeps the ../private/.env half of the config
// precedence chain working in runner processes too (audit S2-21).
const STUB_BATCH_DELAY_MS = Number(readString('DIFFUSION_RUNNER_STUB_DELAY_MS'));

/** The P0 lifecycle stub (see module header). */
async function runStubJob(job: DiffusionJobRow, lease: JobLease): Promise<void> {
	const jobId = job.job_id;
	const startedAt = Date.now();
	const total = Math.max(1, Math.min(job.spec.estimated_total || 10, 10000));
	const resumeFrom = Number((job.checkpoint as { counter?: unknown }).counter ?? 0) || 0;
	for (let counter = resumeFrom + 1; counter <= total; counter++) {
		if (await isCancelRequested(jobId)) {
			await finishJob(
				lease,
				'cancelled',
				failedJobResult(new DedaloError('diffusion.cancelled'), CANCELLED_MSG),
			);
			return;
		}
		await Bun.sleep(STUB_BATCH_DELAY_MS);
		await updateJobProgress(lease, {
			counter,
			msg: `${PROCESSING_PREFIX}${counter} of ${total}...`,
			current: { section_id: counter, time: STUB_BATCH_DELAY_MS },
			total_ms: Date.now() - startedAt,
		});
		await checkpointJob(lease, { counter });
	}
	await finishJob(lease, 'completed', { ok: true, msg: 'OK. Request done', tables: [] });
}

/** The job's totals.msg while a fenced unit waits for a busy publication target. */
export const TARGET_BUSY_MSG = 'Waiting for the publication target (busy)…';

/** The job's totals.msg when a resumed run finds its element changed (mustStartOver). */
const PLAN_CHANGED_MSG =
	'The element changed since the interrupted attempt: publishing again from the first record…';

/** The resolver's keyset batch when DEDALO_DIFFUSION_BATCH_RECORDS is unset (resolver default). */
const DEFAULT_BATCH_RECORDS = 500;

/** DEDALO_DIFFUSION_BATCH_RECORDS, read at run start (never at module level). */
function batchRecords(): number {
	const configured = Number(readOptionalString('DEDALO_DIFFUSION_BATCH_RECORDS'));
	return Number.isInteger(configured) && configured > 0 ? configured : DEFAULT_BATCH_RECORDS;
}

/**
 * The persisted resume point of a run (`checkpoint` column) — v2, the run
 * ledger's companion (DIFF-1): `batch_seq` counts the committed batches whose
 * events the ledger holds; `cursor` is only the PRIMARY keyset position;
 * `writer` is the writer session's own checkpoint (counters, a streamed
 * file's durable length). A non-empty checkpoint without `v: 2` (pre-ledger)
 * cannot say what the run already published and RESTARTS the run.
 * `errors` is the run's summary error lines so far (capped at
 * MAX_PERSISTED_ERRORS): committed with the batch that produced them, so a
 * resumed run still ends "Partial success" for what the batches BEFORE the
 * crash reported (the writer's own lines ride `writer`).
 */
interface RunCheckpoint {
	v: 2;
	cursor?: number;
	run_started_at: number;
	processed?: number;
	/** Records of LINKED (frontier) batches published so far — the second phase. */
	linked_processed?: number;
	batch_seq: number;
	writer?: unknown;
	errors?: string[];
	/** The plan the committed batches were written under (plan/fingerprint.ts). */
	plan: string;
}

/**
 * Must a stored checkpoint be dropped and the run start over? One without `v: 2` cannot say what
 * was published. One whose batches were written under another plan — the element was corrected
 * before the requeue, or the checkpoint is too old to name its plan — would leave the records
 * before the cursor in the old shape and end "OK" (RDA-793).
 */
async function mustStartOver(
	lease: JobLease,
	stored: Partial<RunCheckpoint>,
	plan: string,
): Promise<boolean> {
	if (stored.v !== 2) return Object.keys(stored).length > 0;
	if (!stored.batch_seq || stored.plan === plan) return false;
	emit({
		severity: 'warn',
		subsystem: 'diffusion.runner',
		event: 'resume_starts_over',
		fields: { job: lease.job_id, msg: PLAN_CHANGED_MSG },
	});
	await updateJobProgress(lease, { counter: 0, msg: PLAN_CHANGED_MSG });
	return true;
}

/** Pay the pending unpublishes a first invocation finds; what is still owed is reported. */
async function payPendingUnpublishes(trackError: (message: string) => void): Promise<void> {
	// lazy:cold only a run's first invocation pays the pending rows
	const { retryPendingUnpublishOpportunistically } = await import('./jobs/pending_retry.ts');
	const retryReport = await retryPendingUnpublishOpportunistically();
	for (const msg of retryReport.log) {
		emit({
			severity: 'info',
			subsystem: 'diffusion.runner',
			event: 'pending_retry',
			fields: { msg },
		});
	}
	// A debt still owed after the retry is a PARTIAL publication in the only
	// sense the operator cares about: records the archive deleted are still
	// live on the public site. It belongs in the job row, not just on stderr.
	for (const line of retryReport.errors) trackError(line);
}

/** `lines` then `extra`, deduplicated, capped at MAX_PERSISTED_ERRORS. */
function mergeErrorLines(lines: readonly string[], extra: readonly string[]): string[] {
	const merged = [...lines];
	for (const line of extra) {
		if (merged.length >= MAX_PERSISTED_ERRORS) break;
		if (!merged.includes(line)) merged.push(line);
	}
	return merged;
}

/** What an UNFINISHED run (cancelled, failed) tells: jobs/run_report.ts, read when it ends. */
interface RunReport {
	errors: () => string[];
}

/**
 * The records of a batch this run PUBLISHES — the dd1758 'published' ledger
 * rows and the vanished-record check are theirs: gate 'publish', MINUS the
 * records the resolver held back on an external OUTAGE (owner C49,
 * ResolvedBatch.skipped — no row written, no row removed, the previous
 * publication and its ledger row stand; the next run retries). PURE, exported
 * for the gate (diffusion_external_chain_native).
 */
export function publishedRecordsOf(
	batch: Pick<ResolvedBatch, 'records' | 'skipped'>,
): ResolvedBatch['records'] {
	const held = new Set(batch.skipped.map((entry) => String(entry.sectionId)));
	return batch.records.filter(
		(record) => record.status === 'publish' && !held.has(String(record.sectionId)),
	);
}

/**
 * What one removal did ON THE TARGET, as the dd1758 rows that record it: the ids
 * the writer PROVED removed ('unpublished', RCY-246) and the ids it could not
 * (unpublish_pending debt, ruling D7).
 *
 * THESE ROWS MUST OUTLIVE THEIR UNIT. The target's statements commit apart from
 * the fenced unit (MariaDB autocommit, a file unlink), the rows are written in
 * it: a unit that throws AFTER the removal (a later tail statement, the COMMIT
 * itself) rolled the debt back while the removal stood, and the run ended
 * 'failed' — terminal, never resumed — with no row left for the retry drain to
 * re-run (RCY-244, residue of the RCX-065 class). Two halves:
 * - THE TAIL UNDER A SAVEPOINT. Once a unit has written the target, its run
 *   state (run ledger, progress, checkpoint) runs in a SAVEPOINT taken AFTER the
 *   target ledger (these removal rows, and the 'published' rows + supersede of
 *   what it published — the ledger follows the target, owner 2026-12-13): a tail
 *   statement that fails rolls back to it, the unit COMMITS the target ledger
 *   while it still holds the target lock, and the run then fails. Written under
 *   the lock, the rows are ordered before any later publish of the same record
 *   (whose supersedeOwedUnpublishesOnPublish then settles them).
 * - THE REPLAY, for a unit that cannot commit at all (the connection lost, the
 *   COMMIT refused, the ledger write itself failing): the runner kept each
 *   ledger and writes it again after the rollback IN ITS OWN FENCED UNIT
 *   (replayTargetLedgers — removals and publications alike) — the lease re-read (a revoked runner writes
 *   nothing; the new epoch repeats the batch) and the target lock taken.
 *   RESIDUAL (narrow, ledgered here): between the rollback and that unit
 *   another job may take the lock and republish the record; the replayed debt
 *   then postdates its supersede and the retry drain removes the republished
 *   record — an over-withdrawal the next publication heals, chosen over losing
 *   a debt whose record may still be public.
 * A crash mid-unit needs neither: the run resumes from the last committed
 * checkpoint and repeats the removal.
 */
export interface RemovalLedger {
	kind: 'removal';
	sectionTipo: string;
	elementTipo: string;
	userId: number;
	/** Proved removed → 'unpublished' (only a record this element had published). */
	confirmed: (number | string)[];
	/** Not proved removed → one unpublish_pending row each. */
	pending: (number | string)[];
}

/**
 * The publication half of a unit's target ledger: the records its target phase
 * published (rows / documents written), whose 'published' rows (primary only)
 * and supersede of owed runner debt follow the target like the removal's.
 */
export interface PublicationLedger {
	kind: 'publication';
	sectionTipo: string;
	elementTipo: string;
	userId: number;
	/** The records written to the target (vanished ones already filtered out). */
	published: number[];
	/** A PRIMARY batch: one 'published' row per record (linked records ride their primary's). */
	logged: boolean;
	/**
	 * The newest dd1758 row when the target was written (under the lock): a REPLAY
	 * supersedes only debt up to it — never one another job ledgered in the gap
	 * between this unit's rollback and its replay (review round 2 #2).
	 */
	debtUpTo: number;
	/**
	 * Settle the owed debt of these records (supersede). FALSE for what a FAILED write
	 * left on the target (heldPublication): the target may hold an EARLIER run's row or
	 * file there, never this publication — settling the debt would keep stale (or a
	 * dead generation's) content public with nothing owed (review round 2 F1). Its
	 * 'published' rows still say what the public tier holds.
	 */
	supersede: boolean;
}

/** One entry of a unit's target ledger (what its target phase committed apart from it). */
export type TargetLedger = RemovalLedger | PublicationLedger;

/**
 * Write one publication's dd1758 rows on the ambient connection: the supersede
 * first (W7 review 2 #1 — a retry can never remove what was just made public),
 * then one 'published' row per primary record. FATAL on failure (the unit fails;
 * a unit that cannot commit replays it).
 */
async function writePublicationLedger(ledger: PublicationLedger, bounded = false): Promise<void> {
	if (ledger.supersede)
		await supersedeOwedUnpublishesOnPublish(
			ledger.sectionTipo,
			ledger.published,
			ledger.elementTipo,
			undefined,
			bounded ? ledger.debtUpTo : undefined,
		);
	if (!ledger.logged) return;
	for (const sectionId of ledger.published) {
		await logDiffusionActivity({
			sectionTipo: ledger.sectionTipo,
			sectionId,
			elementTipo: ledger.elementTipo,
			action: DIFFUSION_ACTION.published,
			userId: ledger.userId,
		});
	}
}

/**
 * The part of `publication` the target HOLDS after a write that threw
 * (WriterSession.holds) — null when it holds none, or when the writer cannot be
 * asked / the probe fails: then the ledger stays silent, LOUDLY (never a
 * 'published' row, never a supersede, for a record the target may not hold).
 */
async function heldPublication(
	session: Pick<WriterSession, 'holds'>,
	section: SectionPlan,
	publication: PublicationLedger,
): Promise<PublicationLedger | null> {
	if (publication.published.length === 0) return null;
	const unknown = `[diffusion runner] a failed write's partial effect on ${section.sectionTipo} is NOT ledgered (${publication.published.length} record(s))`;
	if (session.holds === undefined) {
		console.error(`${unknown}: the writer cannot say what the target holds`);
		return null;
	}
	try {
		const held = new Set(
			(await session.holds(section, publication.published)).map((sectionId) => String(sectionId)),
		);
		const published = publication.published.filter((sectionId) => held.has(String(sectionId)));
		return published.length > 0 ? { ...publication, published, supersede: false } : null;
	} catch (error) {
		console.error(`${unknown}: the target could not be asked:`, error);
		return null;
	}
}

/** Write one target-ledger entry (removal or publication). */
async function writeTargetLedger(ledger: TargetLedger): Promise<void> {
	if (ledger.kind === 'removal') await writeRemovalLedger(ledger);
	else await writePublicationLedger(ledger);
}

/** Write one removal's dd1758 rows on the ambient connection (the unit's, in the runner). */
async function writeRemovalLedger(ledger: RemovalLedger): Promise<void> {
	await ledgerConfirmedWithdrawals({
		sectionTipo: ledger.sectionTipo,
		sectionIds: ledger.confirmed,
		elementTipo: ledger.elementTipo,
		userId: ledger.userId,
	});
	for (const sectionId of ledger.pending) {
		await logDiffusionActivity({
			sectionTipo: ledger.sectionTipo,
			sectionId: Number(sectionId),
			elementTipo: ledger.elementTipo,
			action: DIFFUSION_ACTION.unpublishPending,
			userId: ledger.userId,
			// The runner's full gate decided it (plan override / failed gate / flag) and
			// the rows are already gone: a restore never supersedes it (W7 review #6).
			decidedBy: DECIDED_BY_RUNNER,
		});
	}
}

/**
 * A unit that could not commit: its target ledger, written again after its
 * rollback inside `fence` (the runner's fenced unit: lease + target lock — see
 * RemovalLedger). A failure is logged, never thrown (the caller rethrows the
 * unit's own error). 'unpublished' is idempotent (ledgerConfirmedWithdrawals
 * skips a record already recorded so). A pending row is not: when the
 * COMMIT's answer was lost after the server committed, the replay adds a
 * second one — harmless (the retry is idempotent), whereas skipping it could
 * lose the only debt. A publication is replayed only for the records still
 * present (`stillPresent`, asked under the lock): one deleted since was
 * handled by its delete door, and a 'published' row after its withdrawal would
 * show it public again; a duplicate 'published' row is accepted (owner,
 * 2026-12-13).
 */
async function tryReplayRemovalLedgers(
	removals: readonly RemovalLedger[],
	fence: (work: () => Promise<void>) => Promise<{ acquired: boolean }>,
): Promise<{ acquired: boolean } | null> {
	try {
		return await fence(async () => {
			for (const ledger of removals) await writeRemovalLedger(ledger);
		});
	} catch (error) {
		reportDegraded('diffusion.runner', 'removal_ledger_replay_failed', error);
		return null;
	}
}

async function tryReplayPublicationLedgers(
	publications: readonly PublicationLedger[],
	fence: (work: () => Promise<void>) => Promise<{ acquired: boolean }>,
	stillPresent: (sectionTipo: string, sectionIds: number[]) => Promise<Set<string>>,
): Promise<{ acquired: boolean } | null> {
	try {
		return await fence(async () => {
			for (const ledger of publications) {
				const present = await stillPresent(ledger.sectionTipo, ledger.published);
				const kept = ledger.published.filter((sectionId) => present.has(String(sectionId)));
				if (kept.length > 0) await writePublicationLedger({ ...ledger, published: kept }, true);
			}
		});
	} catch (error) {
		reportDegraded('diffusion.runner', 'publication_ledger_replay_failed', error);
		return null;
	}
}

export async function replayTargetLedgers(
	ledgers: readonly TargetLedger[],
	fence: (work: () => Promise<void>) => Promise<{ acquired: boolean }>,
	stillPresent: (sectionTipo: string, sectionIds: number[]) => Promise<Set<string>>,
): Promise<{ replayed: true } | { replayed: false; error: string }> {
	if (ledgers.length === 0) return { replayed: true };
	const removals = ledgers.filter((ledger) => ledger.kind === 'removal');
	const publications = ledgers.filter((ledger) => ledger.kind === 'publication');
	const pending = removals.reduce((sum, ledger) => sum + ledger.pending.length, 0);
	const confirmed = removals.reduce((sum, ledger) => sum + ledger.confirmed.length, 0);
	const published = publications.reduce((sum, ledger) => sum + ledger.published.length, 0);
	const lost = `a failed unit's target ledger was NOT replayed (${pending} pending, ${confirmed} confirmed, ${published} published)`;
	// SEC7-062: isolate RemovalLedger and PublicationLedger in separate fence() units
	// so a throwing stillPresent/writePublicationLedger can NEVER roll back unpublish_pending debt.
	let acquiredAny = true;
	let errorMsg: string | null = null;
	if (removals.length > 0) {
		const remOutcome = await tryReplayRemovalLedgers(removals, fence);
		if (remOutcome === null) {
			acquiredAny = false;
			errorMsg = `${lost}: removal replay failed`;
		} else if (!remOutcome.acquired) {
			acquiredAny = false;
			errorMsg = `${lost}: the target fence was not acquired for removal ledger`;
			emit({
				severity: 'error',
				subsystem: 'diffusion.runner',
				event: 'target_ledger_replay_skipped',
				fields: { msg: errorMsg },
			});
		}
	}
	if (publications.length > 0) {
		const pubOutcome = await tryReplayPublicationLedgers(publications, fence, stillPresent);
		if (pubOutcome === null) {
			acquiredAny = false;
			if (errorMsg === null) errorMsg = `${lost}: publication replay failed`;
		} else if (!pubOutcome.acquired) {
			acquiredAny = false;
			const msg = `${lost}: the target fence was not acquired for publication ledger`;
			if (errorMsg === null) errorMsg = msg;
			emit({
				severity: 'error',
				subsystem: 'diffusion.runner',
				event: 'target_ledger_replay_skipped',
				fields: { msg },
			});
		}
	}
	return acquiredAny ? { replayed: true } : { replayed: false, error: errorMsg ?? lost };
}

/**
 * Run a batch's unpublish (session.removeRecords) and, when the writer could
 * not PROVE it complete (RCX-065 — e.g. the media markers were not withdrawn),
 * turn that into a run error AND durable debt: one dd1758 unpublish_pending
 * row per id for this element, inside the fenced unit, which the retry drain
 * re-runs (idempotent DELETE + withdrawal) after asking the matrix verdict
 * (ruling D7: an unpublish that cannot prove removal stays PENDING, never
 * reported done). The ids it DID prove removed get their 'unpublished' row
 * (RCY-246 — ledgerConfirmedWithdrawals: only a record this element had
 * published), so the inspector never keeps showing a withdrawn record as
 * published. `context.survivors` receives the removal's ledger BEFORE its rows
 * are written, so a unit that dies on those very writes replays them too
 * (RemovalLedger). Exported for the gates (diffusion_unpublish_fault_matrix_native,
 * diffusion_unpublish_identity_native).
 */
export async function removeOrLedgerDebt(
	session: Pick<WriterSession, 'removeRecords'>,
	section: SectionPlan,
	sectionIds: (number | string)[],
	context: {
		elementTipo: string;
		userId: number;
		errorLines: string[];
		survivors?: TargetLedger[];
	},
): Promise<void> {
	const removal = await session.removeRecords(section, sectionIds);
	const unconfirmed = new Set((removal.unconfirmed?.sectionIds ?? []).map(String));
	const ledger: RemovalLedger = {
		kind: 'removal',
		sectionTipo: section.sectionTipo,
		elementTipo: context.elementTipo,
		userId: context.userId,
		confirmed: sectionIds.filter((sectionId) => !unconfirmed.has(String(sectionId))),
		pending: [...(removal.unconfirmed?.sectionIds ?? [])],
	};
	context.survivors?.push(ledger);
	// reported before the ledger is written: a write that fails must not silence the debt
	if (removal.unconfirmed !== undefined)
		context.errorLines.push(
			`${section.sectionTipo} ${removal.unconfirmed.sectionIds.length} record(s) not fully unpublished: ${removal.unconfirmed.reason} — ledgered pending for the retry queue`,
		);
	await writeTargetLedger(ledger);
}

/**
 * DIFF-01 / SEC7-001 / SEC7-051: re-derive the enqueuing principal at execution
 * time and re-verify live section grant + global-admin status for
 * skip_publication_state_check.
 */
async function resolveAuthorizedOwner(job: DiffusionJobRow): Promise<{
	ownerPrincipal: Awaited<ReturnType<typeof resolvePrincipal>> | undefined;
	skipPublicationStateCheck: boolean;
}> {
	const options = job.spec.options as { skip_publication_state_check?: unknown };
	const ownerId = job.owner_user_id;
	const ownerPrincipal =
		ownerId === -1
			? await resolvePrincipal(-1)
			: ownerId > 0
				? await resolveLivePrincipal(ownerId, 'diffusion.runner')
				: undefined;
	if (ownerPrincipal !== undefined) {
		const primaryGrant = await getPermissions(
			ownerPrincipal,
			job.spec.section_tipo,
			job.spec.section_tipo,
		);
		if (primaryGrant < 1) {
			throw new DedaloError('perm.denied', {
				message: `diffusion.runner: owner ${ownerId} no longer holds read grant on ${job.spec.section_tipo}`,
				coordinates: { user_id: ownerId, section_tipo: job.spec.section_tipo },
			});
		}
		if (options.skip_publication_state_check === true && !ownerPrincipal.isGlobalAdmin) {
			throw new DedaloError('perm.denied', {
				message: `diffusion.runner: owner ${ownerId} is no longer global admin; refusing skip_publication_state_check`,
				coordinates: { user_id: ownerId, section_tipo: job.spec.section_tipo },
			});
		}
	}
	return {
		ownerPrincipal,
		skipPublicationStateCheck:
			options.skip_publication_state_check === true &&
			(ownerPrincipal === undefined || ownerPrincipal.isGlobalAdmin),
	};
}

/** Finish a publication run with its consolidated artifacts and final job record. */
async function finalizeClosedRun(
	lease: JobLease,
	plan: { target: { kind: string }; format: string },
	summary: WriterRunSummary,
	errors: string[],
): Promise<void> {
	const allErrors = [...errors, ...summary.errors];
	const { tables, fileResultFields } =
		plan.target.kind === 'files'
			? await consolidatedFileResults(summary.tables, plan.format)
			: { tables: summary.tables, fileResultFields: {} };
	await clearRunLedger(lease);
	await finishJob(lease, 'completed', {
		ok: true,
		msg:
			allErrors.length === 0
				? 'OK. Request done'
				: `Partial success: ${allErrors.length} error(s) — see errors`,
		tables,
		errors: persistedErrorLines(errors, summary.errors),
		...fileResultFields,
	});
}

/** Mark publishing records absent from `present` (or all when `present` is null) as vanished. */
function collectVanishedRecords(
	publishing: ReturnType<typeof publishedRecordsOf>,
	present: Set<string> | null,
	vanished: Set<string>,
	unpublishIds: (number | string)[],
): void {
	for (const record of publishing) {
		const key = String(record.sectionId);
		if (present?.has(key)) continue;
		vanished.add(key);
		unpublishIds.push(record.sectionId);
	}
}

/**
 * Revalidate publishing records against the archive under the target fence:
 * records deleted while waiting (or whose table lookup returned null, SEC7-062)
 * are moved to unpublishIds and filtered from rows and rdf documents.
 */
async function revalidateBatchRecords(
	batch: ResolvedBatch,
	getMatrixTableFromTipo: (sectionTipo: string) => Promise<string | null>,
	existingSectionIds: (
		table: string,
		sectionTipo: string,
		ids: (number | string)[],
	) => Promise<Set<string>>,
): Promise<{
	rows: ResolvedBatch['rows'];
	documents: NonNullable<ResolvedBatch['graphs']>;
	unpublishIds: (number | string)[];
	publishing: ReturnType<typeof publishedRecordsOf>;
	vanished: Set<string>;
	unpublishSet: Set<string>;
}> {
	let rows = batch.rows;
	const unpublishIds: (number | string)[] = [...batch.unpublishIds];
	const publishing = publishedRecordsOf(batch);
	const vanished = new Set<string>();
	if (publishing.length > 0) {
		const table = await getMatrixTableFromTipo(batch.section.sectionTipo);
		// SEC7-062: fail closed when matrix table lookup returns null (treat as vanished, never publish).
		const present =
			table === null
				? null
				: await existingSectionIds(
						table,
						batch.section.sectionTipo,
						publishing.map((record) => record.sectionId),
					);
		collectVanishedRecords(publishing, present, vanished, unpublishIds);
		if (vanished.size > 0) rows = rows.filter((row) => !vanished.has(String(row.sectionId)));
	}
	// Ensure withdrawn/vanished ids are never written in the same batch.
	const unpublishSet = new Set(unpublishIds.map(String));
	if (unpublishSet.size > 0) {
		rows = rows.filter((row) => !unpublishSet.has(String(row.sectionId)));
	}
	const documents = (batch.graphs ?? []).filter(
		(document) =>
			!vanished.has(String(document.sectionId)) && !unpublishSet.has(String(document.sectionId)),
	);
	return { rows, documents, unpublishIds, publishing, vanished, unpublishSet };
}

/** The real publication pipeline. */
async function runPublicationJob(
	job: DiffusionJobRow,
	lease: JobLease,
	report: RunReport,
): Promise<void> {
	const jobId = job.job_id;
	const startedAt = Date.now();

	// Lazy imports keep the stub path (and the scheduler's spawn) light.
	const { getCompiledPlan } = await import('./plan/cache.ts');
	const { getDiffusionWriter } = await import('./writers/registry.ts');
	const { resolvePublication } = await import('./resolve/resolver.ts');
	const { replayFrontier } = await import('./resolve/frontier_ledger.ts');
	const { existingSectionIds } = await import('./resolve/selection.ts');
	const { planDegradationReportLines } = await import('./plan/compile.ts');
	// lazy:cold read with the plan, once the run holds its lease
	const { planFingerprint } = await import('./plan/fingerprint.ts');
	const { getMatrixTableFromTipo } = await import('../core/ontology/resolver.ts');

	// RUNNER_POOL_MIN (3) connections: the run-start drain's advisory lock, the fenced unit, the heartbeat beside it.
	assertRunnerPool();
	const plan = await getCompiledPlan(job.spec.diffusion_element_tipo);
	const planPrint = await planFingerprint(plan);
	const writer = getDiffusionWriter(plan.format);
	const targetKey = publicationTargetLockKey(plan);
	// DDL outside every unit: its memo must never record a CREATE a rolled-back
	// unit undid.
	await ensureDiffusionActivityTable();

	const stored = job.checkpoint as Partial<RunCheckpoint> & Record<string, unknown>;
	// Deterministic across resumes: the publish timestamp is the FIRST
	// attempt's start, persisted in the checkpoint (never re-stamped — a legacy
	// checkpoint keeps it too).
	const runStartedAt = Number(stored.run_started_at) || Math.floor(startedAt / 1000);
	let batchSeq = stored.v === 2 ? Number(stored.batch_seq) || 0 : 0;
	let afterSectionId = stored.v === 2 ? Number(stored.cursor) || 0 : 0;
	let processed = stored.v === 2 ? Number(stored.processed) || 0 : 0;
	let linkedProcessed = stored.v === 2 ? Number(stored.linked_processed) || 0 : 0;
	let errors: string[] = [];
	const trackError = (message: string): void => {
		errors = mergeErrorLines(errors, [message]);
		console.error(`[diffusion runner] ${message}`);
	};
	const trackErrors = (messages: readonly string[]): void => messages.forEach(trackError);
	// Before the writer session opens; a restart (batchSeq 0) republishes what it left behind.
	report.errors = () =>
		persistedErrorLines(errors, batchSeq > 0 ? checkpointErrorLines(stored) : []);

	/** A run that cannot resume starts over (lease-fenced; the ledger and checkpoint together). */
	const resetRun = async (): Promise<void> => {
		await withTransaction(async () => {
			await clearRunLedger(lease);
			await checkpointJob(lease, { v: 2, run_started_at: runStartedAt, batch_seq: 0 });
		});
		batchSeq = 0;
		afterSectionId = 0;
		processed = 0;
		linkedProcessed = 0;
	};
	if (await mustStartOver(lease, stored, planPrint)) await resetRun();

	// COMPILE-TIME degradations (audit B3): fields whose ddo chain was narrowed
	// so the element could publish at all. They are seeded into the run's error
	// list — the operator's only view of a partial publication — so the run
	// finishes "Partial success" naming every column that publishes empty
	// instead of quietly shipping nulls forever.
	for (const line of planDegradationReportLines(plan)) trackError(line);

	// Opportunistic dd1758 unpublish retry (PHP dd_diffusion_api::diffuse
	// :171-183): if the targets are up for publishing they are up for deleting.
	// Fire-and-forget by construction — the helper never throws, and it
	// single-flights itself across concurrent runners; its SQL executor takes
	// each target's fence lock itself (bounded).
	//
	// FIRST INVOCATION ONLY, like the oracle (`if (empty($rqo->sqo->offset))`,
	// :174): a RESUME (committed batches in the ledger) is the continuation of a
	// run that already paid this debt, not a new occasion to pay it.
	const isFirstInvocation = batchSeq === 0;
	if (isFirstInvocation) await payPendingUnpublishes(trackError);

	// Resume: the frontier the committed batches left, replayed from the run
	// ledger; the writer from its own checkpoint.
	let resume = batchSeq > 0 ? await replayFrontier(readRunLedger(jobId)) : undefined;
	let session = await writer.open(plan, {
		jobId,
		resume: batchSeq > 0 ? (stored.writer ?? null) : null,
	});
	if (session.continuity === 'restart_required') {
		console.error(
			`[diffusion runner] job ${jobId}: the writer cannot honour the checkpoint — the run restarts`,
		);
		await session.abort();
		await resetRun();
		resume = undefined;
		session = await writer.open(plan, { jobId, resume: null });
	}
	// A resumed run's summary covers the WHOLE run: the lines the committed
	// batches reported (re-seeded lines — a plan degradation — are not doubled).
	if (batchSeq > 0 && Array.isArray(stored.errors)) {
		errors = mergeErrorLines(errors, stored.errors.map(String));
	}

	report.errors = () => persistedErrorLines(errors, session.runSummary().errors);

	/** Every durable effect is ONE fenced unit on the target (jobs/target_fence.ts). */
	const reportTargetBusy = () =>
		updateJobProgress(lease, {
			counter: processed,
			msg: TARGET_BUSY_MSG,
			total_ms: Date.now() - startedAt,
		});
	const fenced = <T>(work: () => Promise<T>) =>
		withFencedBatch(lease, targetKey, work, {
			onBusy: reportTargetBusy,
			shouldStop: () => isCancelRequested(jobId),
		});

	/** Cancelled: the session releases its handles; NOTHING is consolidated (DIFF-1). */
	const finishCancelled = async (): Promise<void> => {
		await session.abort();
		await finishJob(
			lease,
			'cancelled',
			failedJobResult(new DedaloError('diffusion.cancelled'), CANCELLED_MSG, {
				tables: session.runSummary().tables,
				errors: report.errors(),
			}),
		);
	};

	try {
		// Schema first, its own unit, OUTSIDE any row transaction (DDL commits).
		const schema = await fenced(() => session.ensureSchema());
		if (!schema.acquired) {
			await finishCancelled();
			return;
		}

		const options = job.spec.options as { levels?: unknown };
		const { ownerPrincipal, skipPublicationStateCheck } = await resolveAuthorizedOwner(job);
		const batches = resolvePublication(plan, {
			sectionTipo: job.spec.section_tipo,
			// Sanitized at enqueue (sanitizeClientSqo) — stored as plain jsonb,
			// re-typed here for the resolver's Sqo signature.
			sqo: job.spec.sqo as Parameters<typeof resolvePublication>[1]['sqo'],
			runStartedAt,
			afterSectionId,
			batchSize: batchRecords(),
			skipPublicationStateCheck,
			maxLevels: Number(options.levels) > 0 ? Number(options.levels) : undefined,
			principal: ownerPrincipal,
			...(resume !== undefined ? { resume } : {}),
			// RCY-247: the same probe, asked between the records of a batch too.
			shouldStop: () => isCancelRequested(jobId),
		})[Symbol.asyncIterator]();

		for (;;) {
			// Resolution and the cancel check hold no transaction.
			let step: IteratorResult<ResolvedBatch>;
			try {
				step = await batches.next();
			} catch (error) {
				// Cancelled mid-batch: the batch is discarded, nothing consolidated.
				if (error instanceof DedaloError && error.code === 'diffusion.cancelled') {
					await finishCancelled();
					return;
				}
				throw error;
			}
			if (step.done === true) break;
			const batch = step.value;
			if (await isCancelRequested(jobId)) {
				await finishCancelled();
				return;
			}
			// The dd1758 ledger keys on the section tipo (unchanged); PROGRESS keys on
			// the selection: only primary batches advance the counter, so it stays
			// comparable to the estimate, which counted the selection alone.
			const isPrimary = batch.section.sectionTipo === job.spec.section_tipo;
			const nextSeq = batchSeq + 1;
			const batchErrorLines = batch.errors.map(
				(fieldError) =>
					`${fieldError.sectionTipo}:${fieldError.sectionId} ${fieldError.columnName}: ${fieldError.message}`,
			);

			// The target ledger of THIS unit (RemovalLedger / PublicationLedger —
			// RCY-244, owner 2026-12-13): committed by it even when its tail fails (the
			// savepoint below), written again in a fenced unit of their own when it
			// cannot commit at all.
			const survivors: TargetLedger[] = [];
			let tailFailure: { error: unknown } | null = null;
			const unit = await fenced(async () => {
				// ── TARGET PHASE ── revalidate under the lock: a record deleted from
				// the archive while this batch waited is unpublished, never written.
				const { rows, documents, unpublishIds, publishing, vanished, unpublishSet } =
					await revalidateBatchRecords(batch, getMatrixTableFromTipo, existingSectionIds);
				if (documents.length > 0 && session.writeGraphs === undefined) {
					throw new DedaloError('internal.invariant', {
						message: `diffusion runner: plan '${plan.planId}' resolved rdf graphs but its writer has no writeGraphs`,
					});
				}
				// SEC7-001 / SEC7-004 / SEC7-010: RETRACTIONS FIRST!
				// Withdrawals/deletions MUST execute and enter `survivors` strictly
				// BEFORE writeRows/writeGraphs so a sibling row's publish failure
				// (e.g. errno 1406/1264/1366) can never leave withdrawn records live
				// with zero durable dd1758 unpublish_pending debt.
				if (unpublishIds.length > 0) {
					await removeOrLedgerDebt(session, batch.section, unpublishIds, {
						elementTipo: job.spec.diffusion_element_tipo,
						userId: job.owner_user_id,
						errorLines: batchErrorLines,
						survivors,
					});
				}
				// THE PUBLICATION LEDGER of what the target holds (PublicationLedger). Its
				// debt bound is read right BEFORE writes touch the target (and after
				// unpublishIds above settled), under the lock: debt written after it is
				// never this publication's to settle (review round 2 #2).
				const publication: PublicationLedger = {
					kind: 'publication',
					sectionTipo: batch.section.sectionTipo,
					elementTipo: job.spec.diffusion_element_tipo,
					userId: job.owner_user_id,
					published: publishing
						.filter(
							(record) =>
								!vanished.has(String(record.sectionId)) &&
								!unpublishSet.has(String(record.sectionId)),
						)
						.map((record) => Number(record.sectionId)),
					logged: isPrimary,
					debtUpTo: 0,
					supersede: true,
				};
				if (publication.published.length > 0)
					publication.debtUpTo = await latestDiffusionActivityRowId();
				// A write that THROWS may stand in part (a per-record file before the
				// failing one, a lost COMMIT answer, the marker mirror after the commit):
				// the target is asked what it holds, and that is ledgered (review round 2 #3).
				const write = async (attempt: () => Promise<unknown>): Promise<void> => {
					try {
						await attempt();
					} catch (error) {
						const held = await heldPublication(session, batch.section, publication);
						if (held !== null) survivors.push(held);
						throw error;
					}
				};
				if (rows.length > 0) await write(() => session.writeRows(batch.section, rows));
				// a DIRECT member call (never a bound reference): the target-lock census
				// follows calls by member name, so this sink stays visibly fenced
				if (documents.length > 0)
					await write(async () => {
						if (session.writeGraphs !== undefined)
							await session.writeGraphs(batch.section, documents);
					});
				// What the target now holds is kept BEFORE anything else can fail:
				// a unit that cannot commit replays it.
				if (publication.published.length > 0) survivors.push(publication);
				// ── TARGET LEDGER ── the dd1758 rows of what the target phase COMMITTED
				// (MariaDB autocommit, files) — the ledger follows the target (owner,
				// 2026-12-13): written BEFORE the savepoint below, so a failing tail never
				// rolls them back while the publication stands. A requeued resume repeats
				// the batch and may add a second 'published' row: accepted.
				// dd1758 publication ledger (PublicationLedger): one 'published' row per
				// PRIMARY record per element (PHP diffusion_activity_logger convention;
				// linked frontier records ride their primary's trail) — the inspector's
				// publication history — and the supersede of any unpublish still owed
				// for them on this element (W7 review 2 #1).
				if (publication.published.length > 0) await writePublicationLedger(publication);
				// ── TAIL ── (run ledger, progress, checkpoint) under a SAVEPOINT once the
				// target was written: a tail that fails rolls back to it — nothing of the
				// batch's RUN state commits (DIFF-1) — and the unit still COMMITS the target
				// ledger (removal + publication rows) under the target lock; the run fails after.
				const tail = async (): Promise<{ processed: number; linked: number } | null> => {
					// Owner C49: a record held back on an external OUTAGE keeps its previous
					// publication — for a file writer that publication is a per-record file
					// the close consolidates FROM THE MANIFEST, so the held records are carried
					// into it here (kept, not rewritten); otherwise they vanished from the
					// merged document and zip, and a run holding every record withdrew both.
					if (batch.skipped.length > 0 && session.keepPublished !== undefined) {
						await session.keepPublished(
							batch.section,
							batch.skipped.map((entry) => entry.sectionId),
						);
					}
					const artifacts = session.takeArtifacts();
					const writerCheckpoint = await session.checkpoint();

					let nextProcessed = processed;
					// TWO PHASES, reported apart. The selection (primary batches) is what
					// the estimate counted; the linked records (frontier: every record the
					// selection points at, `levels` deep) come after and can be several
					// times the work — a types run writes ~4x its own rows in coins. With
					// one counter the bar sat at 100% for most of the run; the phase and
					// its own counter let every display say what is actually happening.
					let nextLinked = linkedProcessed;
					if (batch.primary) nextProcessed += batch.records.length;
					else nextLinked += batch.records.length;
					await appendRunLedger(lease, nextSeq, [...batch.ledger, ...artifacts]);
					const lastRecord = batch.records[batch.records.length - 1];
					await updateJobProgress(lease, {
						counter: nextProcessed,
						phase: batch.primary ? 'selection' : 'linked',
						linked_counter: nextLinked,
						msg: batch.primary
							? `${PROCESSING_PREFIX}${nextProcessed}${job.spec.estimated_total > 0 ? ` of ${job.spec.estimated_total}` : ''}...`
							: `${LINKED_PREFIX}${nextLinked} (${batch.section.tableName})...`,
						current: { section_id: lastRecord?.sectionId, time: Date.now() - startedAt },
						total_ms: Date.now() - startedAt,
					});
					const checkpoint: RunCheckpoint = {
						v: 2,
						cursor: batch.cursor,
						run_started_at: runStartedAt,
						processed: nextProcessed,
						linked_processed: nextLinked,
						batch_seq: nextSeq,
						writer: writerCheckpoint,
						errors: mergeErrorLines(errors, batchErrorLines),
						plan: planPrint,
					};
					await checkpointJob(lease, checkpoint as unknown as Record<string, unknown>);
					return { processed: nextProcessed, linked: nextLinked };
				};
				const wroteTarget = rows.length > 0 || documents.length > 0 || unpublishIds.length > 0;
				if (!wroteTarget) return tail();
				try {
					return await withSavepoint(tail);
				} catch (error) {
					tailFailure = { error };
					// The undo of the savepoint must have left a LIVE transaction: a fresh
					// savepoint is refused in an aborted one (25P02), so the unit throws and
					// the replay runs — never a COMMIT that Postgres silently turns into a
					// ROLLBACK, losing the target ledger.
					await withSavepoint(async () => undefined);
					return null;
				}
			}).catch(async (error: unknown) => {
				trackErrors(batchErrorLines); // the runner is alive to tell them: `[]` means none
				// No shouldStop: a cancel must not drop the ledger of what the target already holds.
				const replay = await replayTargetLedgers(
					survivors,
					(work) => withFencedBatch(lease, targetKey, work, { onBusy: reportTargetBusy }),
					async (sectionTipo, sectionIds) => {
						const table = await getMatrixTableFromTipo(sectionTipo);
						// SEC7-062: fail closed when table lookup returns null (do not claim records are present).
						return table === null
							? new Set<string>()
							: existingSectionIds(table, sectionTipo, sectionIds);
					},
				);
				if (!replay.replayed) trackError(replay.error);
				throw error;
			});
			if (tailFailure !== null) {
				trackErrors(batchErrorLines); // the target took the batch: what it reported is owed
				throw (tailFailure as { error: unknown }).error;
			}
			if (!unit.acquired) {
				await finishCancelled();
				return;
			}
			if (unit.value === null)
				throw new DedaloError('internal.invariant', {
					message: 'diffusion runner: a unit without a tail outcome',
				});
			processed = unit.value.processed;
			linkedProcessed = unit.value.linked;
			batchSeq = nextSeq;
			trackErrors(batchErrorLines);
		}

		// ── CLOSE ── the run's consolidated artifacts from the run's manifest,
		// the terminal state and the ledger's end: one unit.
		const closed = await fenced(async () => {
			const context: WriterCloseContext = {
				manifest: () => openArtifactManifest(jobId),
				removed: (sectionTipo) => removedIdsFor(jobId, sectionTipo),
				// This close IS the target's fence holder (a leftover temp is a dead one's).
				fenced: true,
				partialIsOrphan: async (otherJobId) => {
					const other = await getJobById(otherJobId);
					return other === null || other.state === 'completed';
				},
			};
			const summary = await session.close(context);
			await finalizeClosedRun(lease, plan, summary, errors);
		});
		if (!closed.acquired) await finishCancelled();
	} catch (error) {
		await session.abort().catch(() => {});
		throw error;
	}
}

/**
 * The `msg` line of a failed run. The publication guard's two refusals (DIFF-Q6)
 * are NOT run failures — nothing ran — so they say so, parallel to the stale-job
 * sweeper's lines; every other failure keeps the 'Error. Diffusion run failed: '
 * prefix the report model reads.
 */
function runFailureMsg(error: DedaloError, refusedBeforeRun: boolean): string {
	if (refusedBeforeRun && error.code === 'diffusion.element_excluded') {
		return `Not run: publication to this element is disabled (${EXCLUSION_TOOL} ${EXCLUSION_KEY})`;
	}
	if (refusedBeforeRun && error.code === 'tool.config_invalid') {
		return `Not run: the ${EXCLUSION_TOOL} ${EXCLUSION_KEY} configuration is malformed`;
	}
	return `Error. Diffusion run failed: ${toErrorBody(error).message}`;
}

/**
 * `testProcess` is THIS process's identity (isTestProcess) — a parameter only
 * so the gate can drive the refusal of a stored `stub_run` outside a test
 * process through the real runner (diffusion_runner_native.test.ts).
 */
async function runJob(
	jobId: string,
	epoch: number,
	testProcess: boolean = isTestProcess(),
): Promise<void> {
	const lease: JobLease = { job_id: jobId, attempt: epoch };
	const job = await getJobById(jobId);
	if (job === null) {
		console.error(`[diffusion runner] job not found: ${jobId}`);
		return;
	}
	if (job.state !== 'running') {
		// Claimed state is a precondition — the scheduler transitions it. A
		// re-spawn on an already-terminal job is a no-op (idempotent restart).
		console.error(`[diffusion runner] job ${jobId} not in running state (${job.state})`);
		return;
	}

	// The row may already belong to a newer attempt (a re-spawn after a sweep):
	// refuse before any work rather than publish under a revoked lease.
	if (job.attempt !== epoch) {
		console.error(
			`[diffusion runner] job ${jobId} lease revoked (row attempt ${job.attempt}, argv epoch ${epoch})`,
		);
		return;
	}

	// A missed heartbeat is non-fatal (the sweeper heals on staleness) but a
	// floating rejection kills the runner process outright (S1-15) — catch it.
	// A REVOKED heartbeat is different: the row is gone to a newer attempt, so
	// the interval stops beating instead of logging once per tick forever.
	const heartbeat = setInterval(
		() =>
			void heartbeatJob(lease).catch((error) => {
				if (isDedaloError(error) && error.code === 'diffusion.lease_revoked') {
					clearInterval(heartbeat);
					console.error(`[diffusion runner] heartbeat stopped: ${error.code}`);
					return;
				}
				console.error('[diffusion runner] heartbeat failed:', error);
			}),
		RUNNER_HEARTBEAT_MS,
	);
	// Set when the publication guard (not the run) threw — its msg says "Not run".
	let refusedBeforeRun = false;
	// Until the run itself reports: what a resumed run's committed batches left behind.
	const report: RunReport = { errors: () => checkpointErrorLines(job.checkpoint) };
	try {
		// DIFF-Q6 (owner ruling 2026-11-27): the publication guard is re-checked on
		// EVERY execution — first claim, resumed/requeued attempt, stub and real,
		// in-process or spawned — BEFORE any plan compile, checkpoint, run ledger,
		// dd1758 row or target I/O. A job queued before its element was added to
		// tool_diffusion EXCLUDE_DIFFUSION_ELEMENTS is refused here (the catch
		// below records it, lease-fenced) instead of publishing as queued. Same
		// function as the diffuse door / requeue / sweeper: one rule, one place.
		try {
			await assertPublishableElement(job.spec.diffusion_element_tipo);
		} catch (error) {
			refusedBeforeRun = true;
			throw error;
		}
		if ((job.spec.options as { stub_run?: unknown }).stub_run === true) {
			assertRunnableStub(testProcess);
			await runStubJob(job, lease);
		} else {
			await runPublicationJob(job, lease, report);
		}
	} catch (error) {
		// The persisted job `result` is a FAILURE RECORD (`{ok:false, error:{code,
		// …}, msg}` — toFailureRecord; progressDataFromJob copies it into the
		// follow stream's terminal chunk as `result`), plus the `msg` line the
		// report model reads. A typed failure (a PlanCompileError — public, its
		// cause list is the message) keeps its code; anything else is
		// `diffusion.run_failed` with the raw error as LOG-ONLY cause
		// (engineering/ERRORS_SPEC.md §5).
		const typed = isDedaloError(error)
			? error
			: new DedaloError('diffusion.run_failed', { cause: error, coordinates: { job: jobId } });
		logError(typed, { subsystem: 'diffusion runner' });
		// A REVOKED LEASE is not this run's outcome to record: the row belongs to
		// a newer attempt that is publishing right now, and a terminal write here
		// would overwrite it. Abort silently — the live epoch owns the ending.
		if (typed.code === 'diffusion.lease_revoked') {
			clearInterval(heartbeat);
			return;
		}
		await finishJob(
			lease,
			'failed',
			failedJobResult(typed, runFailureMsg(typed, refusedBeforeRun), {
				errors: report.errors(),
			}),
		).catch((finishError) => {
			// The lease can be revoked between the failure and its record — the
			// same law applies, and the abort must not become an unhandled throw.
			if (isDedaloError(finishError) && finishError.code === 'diffusion.lease_revoked') return;
			throw finishError;
		});
	} finally {
		clearInterval(heartbeat);
	}
}

if (import.meta.main) {
	const jobId = parseArgument(process.argv, 'job');
	const epochArgument = parseArgument(process.argv, 'epoch');
	const epoch = Number(epochArgument);
	if (jobId === null || epochArgument === null || !Number.isInteger(epoch)) {
		console.error('Usage: bun run src/diffusion/runner.ts --job <uuid> --epoch <attempt>');
		process.exit(2);
	}
	// SIGTERM (cancel_process on this host / systemd stop): exit promptly; the
	// job row keeps its checkpoint, and the sweeper or cancel flag settles state.
	process.on('SIGTERM', () => process.exit(143));
	// The pub/ seam reaches only this process's sinks: an unpublish this run flips must
	// reach every copy host's agent now, not at the server's next reconcile
	// (PUBLICATION_HOST_SPEC §5.2 M2). Drained, bounded, before exit.
	const relay = startRunnerMediaCopyRelay();
	await runJob(jobId, epoch);
	await relay.stop();
	await closeDatabasePool();
	process.exit(0);
}

/**
 * Exported for test/unit/diffusion_runner_native.test.ts, which drives a
 * claimed job IN-PROCESS on the suite database (enqueue → claim → runJob →
 * job row + published files) — the gate that executes this module's real
 * pipeline rather than spawning it in stub mode. The second argument is the
 * claim's EPOCH (the claimed row's `attempt`), exactly what the argv carries.
 */
export { runJob };
