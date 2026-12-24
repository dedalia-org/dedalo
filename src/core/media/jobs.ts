/**
 * MEDIA JOB MANAGER — supervised async jobs with a client-compatible poll wire.
 *
 * PHP ran long media conversions as detached `nohup`/`sh` processes tracked in a
 * `processes` DB table + on-disk process files, and the client polled a status
 * stream. This rewrite keeps the CLIENT contract (a process file + status
 * frames `{pid, pfile, is_running, data, errors, total_time}`) but modernizes
 * the internals: in-process supervised jobs, a concurrency cap, progress ticks,
 * real cancellation, and idempotent recovery (engineering/MEDIA_SPEC.md §5.5). Jobs are
 * TS-visible only — TS never reads PHP's `processes` table or pfiles.
 *
 * Not a persistent queue: on restart, running pfiles are marked interrupted —
 * lazily on pfile-fallback read AND by the boot sweep `reconcileProcessFiles`
 * (audit S2-15/DEC-22: records stamp the owning process pid; a 'running'
 * pfile whose owner is not alive can never complete and is flipped to
 * 'interrupted' so the poll wire stops reporting a dead job as live). A pid is
 * judged only on its own machine and pid namespace (RCY-120: records also stamp
 * HOST_ID and the manager instance, and ids carry the instance, not the pid);
 * another machine's live pfile is judged by its owner's beat (the pfile mtime,
 * touched every JOB_PFILE_BEAT_MS). Terminal pfiles past retention are pruned at
 * boot and while the server runs, and a user's activity read opens only that
 * user's recent pfiles (RCY-294: the owner is in the id). The
 * derivative work is safe to re-request because every derivative rebuilds from
 * the untouched original and outputs are atomic (temp+rename).
 *
 * LANES (PERF-11). There used to be ONE cap for everything: a transcode queue,
 * an ASR batch, a 10k-row import and an operator's code update all drew from the
 * same three slots, so a full ingest starved the update the operator was waiting
 * on. Work is now classed into LANES with independent budgets, and the class is
 * DECLARED at the submit site (`meta.lane`) — never inferred from the `kind`
 * string, which is how a new job silently lands in the wrong lane and the
 * starvation comes back without anyone editing a budget.
 *
 * DEADLINES. Each lane carries a default wall-clock budget (per-submit
 * override), armed from RUN START — after the slot is acquired, not from submit:
 * a job that waited behind a full lane must not be killed for having waited.
 * When it fires it aborts the job's controller (which is now also the AMBIENT
 * job signal, media/job_scope.ts, so an awaited outbound call is cancelled too)
 * with the reason `deadline` (jobAbortReason — a worker tells it from a user's
 * `stop` and a `shutdown` by jobAbortInfo) and marks the record terminal. It does NOT release the lane slot: the slot is
 * released when the worker actually settles, because releasing it while ffmpeg
 * still holds the CPU would over-subscribe the box. A worker that has not
 * settled `JOB_DEADLINE_SETTLE_GRACE_MS` after its abort bumps the
 * `job_deadline_lane_held` counter, so a wedged lane is observable rather than
 * silent.
 *
 * WHICH CHILD PROCESSES AN ABORT REACHES: every ffmpeg that encodes or cuts (the av door,
 * engine/admission.ts withAvSlot → spawn.ts `signal`: killed, nothing published — RDA-773).
 * The other `Bun.spawn` sites (image converters, pg_dump, the transcriber sidecar) do not
 * subscribe: their child runs to its own end, which is what the held-lane counter above
 * measures.
 */

import {
	existsSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	unlinkSync,
	utimesSync,
	writeFileSync,
} from 'node:fs';
import { readdir, readFile, stat, unlink } from 'node:fs/promises';
import { isAbsolute, join, resolve } from 'node:path';
import { OPS_KEYS } from '../../config/catalog/ops.ts';
import { config } from '../../config/config.ts';
import { privateDir, readEnv } from '../../config/env.ts';
import { readNumber, readString } from '../../config/readers.ts';
import { incrementCounter } from '../api/counter_store.ts';
import { runDetachedFromTransaction } from '../db/postgres.ts';
import { toDedaloError, toStructuredErr, wireMessage } from '../errors/convert.ts';
import { DedaloError, isDedaloError } from '../errors/dedalo_error.ts';
import type { ApiErrorBody } from '../errors/schema.ts';
import { replaceFile, tempPathFor } from '../files/temp_path.ts';
import { emit } from '../log/emit.ts';
import {
	currentApplicationLang,
	currentDataLang,
	type RequestLangs,
	runWithRequestLangs,
} from '../resolve/request_lang.ts';
import { assertNotReadOnlyRequest } from '../security/read_only_scope.ts';
import {
	currentRequestContext,
	type RequestContext,
	runWithRequestContext,
} from '../security/request_context.ts';
import { SUPERUSER_ID } from '../security/superuser.ts';
import {
	abandonComponentLock,
	acquireComponentLock,
	type ComponentLockContext,
	type ComponentLockHandle,
	type ComponentShareHooks,
	closeComponentShare,
	componentLockBusy,
	componentLockIsOurs,
	HOST_ID,
	joinComponentShare,
	makeProcessesTreeDir,
	refreshComponentLock,
	relabelComponentLock,
	releaseComponentLock,
} from './component_lock.ts';
import { runAsBackgroundJob, runWithJobHold } from './job_scope.ts';
import {
	assertProcessesMountCoherent,
	MOUNT_REVERIFY_MS,
	type MountProbe,
	verifySmokeProcessesDirMount,
} from './processes_mount.ts';
import {
	resolveProcessesDir,
	TEST_PROCESSES_MARKER,
	testProcessesDirFor,
} from './test_media_root.ts';

/** The sync twin of files/temp_path.ts replaceFile, for one small job record. */
function replaceFileSync(path: string, text: string): void {
	const temp = tempPathFor(path);
	try {
		writeFileSync(temp, text);
		renameSync(temp, path);
	} catch (error) {
		rmSync(temp, { force: true });
		throw error;
	}
}

function isPersistedJobRecord(value: unknown): value is JobRecord {
	return (
		typeof value === 'object' &&
		value !== null &&
		!Array.isArray(value) &&
		typeof (value as { id?: unknown }).id === 'string' &&
		Array.isArray((value as { errors?: unknown }).errors)
	);
}

/** A job's lifecycle status. */
export type JobStatus = 'queued' | 'running' | 'done' | 'error' | 'interrupted' | 'stopped';

/**
 * WHY A JOB'S SIGNAL FIRED. Three different events abort the same per-job
 * controller — the user's stop (`stop`, stop_process), the lane deadline
 * (`deadline`) and the graceful shutdown (`shutdown`, interruptLive) — and a
 * worker that records its own outcome must tell them apart: a stop is the
 * user's choice, a deadline is a limit the operator set, a shutdown is a
 * restart the user did not cause. The cause rides on `signal.reason` (an
 * `AbortError` DOMException, so anything that rejects with the reason still
 * rejects with an AbortError); `jobAbortInfo` reads it back.
 *
 * `lock_lost` (A1-01): a component-scoped job whose cross-process component
 * lock was reclaimed by another instance (its heartbeat found another token).
 * Not a stop: the job FAILS ('error'), and its publication steps refuse
 * (job_scope.ts assertJobHold) — the component belongs to someone else now.
 */
export type JobAbortCause = 'stop' | 'deadline' | 'shutdown' | 'lock_lost';

export interface JobAbortInfo {
	readonly cause: JobAbortCause;
	/** The deadline that fired, for `deadline`. */
	readonly limitMs?: number;
}

const JOB_ABORT_KEY = 'dedaloJobAbort';

/** The abort reason carrying `info` (see JobAbortCause). */
export function jobAbortReason(info: JobAbortInfo): DOMException {
	const reason = new DOMException(`job aborted: ${info.cause}`, 'AbortError');
	Object.defineProperty(reason, JOB_ABORT_KEY, { value: Object.freeze({ ...info }) });
	return reason;
}

const JOB_ABORT_CAUSES: ReadonlySet<unknown> = new Set<JobAbortCause>([
	'stop',
	'deadline',
	'shutdown',
	'lock_lost',
]);

/** Why `signal` was aborted by the job manager; null when it was not (or by someone else). */
export function jobAbortInfo(signal: AbortSignal | null | undefined): JobAbortInfo | null {
	if (signal?.aborted !== true) return null;
	const info = (signal.reason as Record<string, unknown> | null | undefined)?.[JOB_ABORT_KEY];
	return JOB_ABORT_CAUSES.has((info as { cause?: unknown } | undefined)?.cause)
		? (info as JobAbortInfo)
		: null;
}

/**
 * The terminal status an ABORTED signal means: a lost component lock FAILS the
 * job ('error'); every other abort is a stop. null when not aborted.
 */
function abortedStatus(signal: AbortSignal): 'stopped' | 'error' | null {
	if (!signal.aborted) return null;
	return jobAbortInfo(signal)?.cause === 'lock_lost' ? 'error' : 'stopped';
}

/**
 * THE WORK CLASS a job draws its slot from — its LANE.
 *
 * One class per kind of work, because these kinds compete for genuinely different
 * resources and have genuinely different urgencies:
 *
 *  - `media`         ffmpeg/ImageMagick derivative building. CPU + IO heavy, and
 *                    legitimately hours long (a master transcode).
 *  - `transcription` speech-to-text batches: mostly WAITING on a sidecar, so its
 *                    slots are cheap to hold but must not eat the media budget.
 *  - `rag`           embedding/index building against the vector store.
 *  - `maintenance`   the operator's own work — code update, data update, cache
 *                    rebuild, imports, the dev long-process probe. This is the
 *                    lane the single shared cap used to starve, which is the
 *                    whole reason lanes exist.
 *  - `export`        a user's full export (tool_export `build_export_artifact`):
 *                    the record walk + spool. Long, DB- and disk-bound, started
 *                    by ANY reader of a section — which is exactly why it must
 *                    not share the operator's budget: a curator exporting 300k
 *                    records must never be able to hold up the update an
 *                    administrator is waiting on, nor the reverse.
 *  - `export_file`   a file built from a FINISHED export (tool_export
 *                    `build_export_file`: CSV/TSV/HTML/XLSX/ODS/NDJSON/media
 *                    ZIP). The delimited/HTML/spreadsheet/NDJSON formats read
 *                    only the spool, never the database, and are short next
 *                    to a walk; the media ZIP re-reads each record's access +
 *                    stored media from the database and streams every master
 *                    file, so it can run for hours with DB load on this lane.
 *                    Its own lane, not `export`'s: with one shared slot, every
 *                    user's download would queue FIFO behind another user's
 *                    multi-hour walk.
 *
 * THERE IS DELIBERATELY NO `publication` LANE. Publication/diffusion work runs
 * on the DURABLE queue (src/diffusion/), which has its own depth, its own
 * dispatcher and its own budget; a lane here that no call site can reach would
 * publish a permanently-zero row on /api/v1/counters and read as coverage that
 * does not exist. If in-process publication work is ever submitted here, the
 * lane is added WITH its call site, in the same change.
 */
export type JobLane = 'media' | 'transcription' | 'rag' | 'maintenance' | 'export' | 'export_file';

/** Every lane, in the order the counters payload publishes them. */
export const JOB_LANES: readonly JobLane[] = [
	'media',
	'transcription',
	'rag',
	'maintenance',
	'export',
	'export_file',
] as const;

/**
 * Per-lane {active, queued, max} — the in-process twin of the diffusion depth.
 * `reserved` appears only on a lane with OPERATOR slots (RESERVED_OPERATOR_SLOTS):
 * slots beyond `max` that only the superuser's operator doors may take, so
 * `active` may read up to `max + reserved` there.
 */
export interface JobLaneDepth {
	active: number;
	queued: number;
	max: number;
	reserved?: number;
}

/**
 * How long after a deadline abort a still-unsettled worker counts as HOLDING its
 * lane. Generous: a cooperative worker checks its signal at loop boundaries, and
 * a boundary can legitimately be a minute wide.
 */
const JOB_DEADLINE_SETTLE_GRACE_MS = 60_000;

/**
 * PER-LANE SLOT BUDGETS (the shipped defaults; every one is an operator key).
 *
 *  media 3         two heavy transcodes + one CPU-bound image/OCR — the historical
 *                  DEDALO_MEDIA_JOB_CONCURRENCY default, unchanged.
 *  transcription 2 sidecar-bound, so slots are cheap; two keeps a long interview
 *                  from blocking a short one.
 *  rag 2           embedding batches against the vector store.
 *  maintenance 2   the operator's own work. Two, not one: an import must not be
 *                  unable to start because a cache rebuild is running — that is
 *                  the starvation, one lane deeper.
 *  export 1        ONE. An export walks every selected record and writes a
 *                  spool the size of the result; two at once halve each other's
 *                  throughput and double the peak disk use for no gain, and the
 *                  queue position is visible to the user (job_follow). An
 *                  installation with cores and disk to spare raises it.
 *  export_file 2   file builds from finished spools. Two, for maintenance's
 *                  reason one lane over: a large media ZIP must not make the
 *                  next user's CSV wait — ENFORCED at admission, not just
 *                  hoped for: one user may hold every slot but one
 *                  (tool_export export_job.ts admitExportFileJob). Never
 *                  shares `export`'s slot (a finished export's download never
 *                  waits behind a walk).
 */
const DEFAULT_LANE_BUDGETS: Record<JobLane, number> = {
	media: 3,
	transcription: 2,
	rag: 2,
	maintenance: 2,
	export: 1,
	export_file: 2,
};

/**
 * RESERVED OPERATOR SLOTS per lane (RCZ-142; owner ruling 2026-12-18) — slots ON TOP
 * of the lane's budget that only an OPERATOR job may take: a job its door declares
 * `operatorSlot` AND whose owner is the superuser (update_code / restore_code,
 * update_data_version, update_ontology, the backup, release_build). Such a job also
 * waits AHEAD of every other waiter on its lane.
 *
 *  maintenance 1   the shared 2 slots are tool work's (CSV / MARC21 / Zotero import,
 *                  propagate_component_data, update_cache, the acquisition previews,
 *                  the engine's own sweeps); a code update, a migration, an ontology
 *                  update or the restore point must never queue behind them. ONE:
 *                  the operator's doors serialise on the UPDATE_RUN lock anyway, so
 *                  a second reserved slot would only ever idle.
 *
 * A structural constant, not an operator key: it is a guarantee, and a guarantee an
 * installation could set to 0 is a default, not a guarantee.
 */
const RESERVED_OPERATOR_SLOTS: Record<JobLane, number> = {
	media: 0,
	transcription: 0,
	rag: 0,
	maintenance: 1,
	export: 0,
	export_file: 0,
};

/**
 * PER-LANE DEADLINES. Every one is an operator key and its shipped default is declared ONCE,
 * in that key's catalog entry (RDA-144: a second table here said 6 h for media while every
 * server ran with the catalog's 0, and the gate read the table). What they are for:
 *
 *  media 0         NO deadline by default. A 4-hour master transcode is
 *                  legitimate work and killing it would be the defect, not the
 *                  guard. An installation that knows its own ceiling sets one.
 *  transcription 4h a batch longer than this is a wedged sidecar, not an interview.
 *  rag 1h          an embedding pass over one group.
 *  maintenance 6h  generous enough for a full cache rebuild or a large import;
 *                  a code update is minutes.
 *  export 0        NO deadline by default, for the media lane's reason: a
 *                  300k-record export with deep relations is legitimately long,
 *                  its user can stop it (stop_process) and a deadline that killed
 *                  it near the end would throw away hours of finished work. An
 *                  installation that knows its ceiling sets one.
 *  export_file 0   NO deadline by default: a media ZIP of a large selection
 *                  streams every master file, which is legitimately long; its
 *                  user can stop it.
 */
const LANE_DEADLINES: Record<JobLane, LaneDeadline> = {
	media: laneDeadline('DEDALO_JOB_DEADLINE_MEDIA_S'),
	transcription: laneDeadline('DEDALO_JOB_DEADLINE_TRANSCRIPTION_S'),
	rag: laneDeadline('DEDALO_JOB_DEADLINE_RAG_S'),
	maintenance: laneDeadline('DEDALO_JOB_DEADLINE_MAINTENANCE_S'),
	export: laneDeadline('DEDALO_JOB_DEADLINE_EXPORT_S'),
	export_file: laneDeadline('DEDALO_JOB_DEADLINE_EXPORT_FILE_S'),
};

/** setTimeout's largest delay (a signed 32-bit millisecond count, ~24.8 days). */
const MAX_TIMER_MS = 2_147_483_647;

/** One lane's deadline in ms (0 = none): as shipped, and as this installation set it. */
interface LaneDeadline {
	readonly shipped: number;
	readonly configured: number;
}

/**
 * A lane's deadline from its key (whole SECONDS). `0` means "no deadline"; an unset or
 * unreadable key answers the catalog default (readNumber), and so does a negative one.
 */
function laneDeadline(key: keyof typeof OPS_KEYS): LaneDeadline {
	const shipped = Number(OPS_KEYS[key].default) * 1000;
	const seconds = readNumber(key);
	return { shipped, configured: seconds >= 0 ? Math.trunc(seconds) * 1000 : shipped };
}

/** Every lane's deadline, as shipped or as configured. */
function laneDeadlines(kind: keyof LaneDeadline): Record<JobLane, number> {
	const deadlines = {} as Record<JobLane, number>;
	for (const lane of JOB_LANES) deadlines[lane] = LANE_DEADLINES[lane][kind];
	return deadlines;
}

/**
 * Per-user and total queue depth caps for the media lane (SEC7-035): what a CALLER may ask
 * for. The transcode of an upload already stored is not a request — it adopts the upload's
 * claim (JobSubmitMeta.claim) and always queues: a refusal there came after the commit, so a
 * bulk import of 8 av files reported stored files as failed and never built their versions.
 * It stays bounded: one per component record, each paid for with an accepted upload, run
 * within the lane budget. It counts for ITS OWNER's cap and never fills the shared queue
 * for everybody else.
 */
const MAX_MEDIA_JOBS_PER_USER = 8;
const MAX_MEDIA_QUEUE_DEPTH = 32;

export const __test = { MAX_MEDIA_JOBS_PER_USER, MAX_MEDIA_QUEUE_DEPTH };

/** Read a lane budget from its operator key, falling back to the shipped default. */
function laneBudgetFromEnv(key: string, lane: JobLane): number {
	return Number(readString(key)) || DEFAULT_LANE_BUDGETS[lane];
}

/**
 * WHAT a job is working on — the record/component/tier it will change.
 *
 * Without this a job is addressable only by an id handed to whoever submitted it,
 * so no surface can ask "is anything running for this record?". That gap is why
 * an upload's background transcode was invisible: tool_upload got the id and
 * dropped it, and tool_media_versions — opened afterwards — had nothing to ask.
 *
 * Shaped after the diffusion queue's `spec` target keys
 * (src/diffusion/jobs/schema.ts) so the two job systems read alike; see
 * `hasLiveJobForTarget` for where the two deliberately diverge.
 */
export interface JobTarget {
	section_tipo: string;
	/**
	 * INT, the canonical stored form (WC-2026-08-10-section-id-int-canonical).
	 * A first version minted `String(identity.sectionId)` here and tripped the
	 * section_id writer tripwire — correctly: a new string-form section_id is
	 * exactly the drift that WC entry exists to stop, and a job target is a
	 * writer site like any other.
	 */
	section_id: number;
	component_tipo: string;
	lang: string | null;
	/** The PRIMARY tier being produced: '404', 'audio', 'thumb', … */
	quality: string;
	/**
	 * OTHER tiers this same job also writes.
	 *
	 * The ingest transcode builds the default quality AND the audio tier in one
	 * job. With only `quality` stamped, the duplicate guard covered the default
	 * tier and left `audio` wide open: a click on the audio gear mid-ingest
	 * started a second ffmpeg writing the very file the running job was about to
	 * produce — the exact race this guard exists to close, surviving in the one
	 * path that motivated the whole change.
	 *
	 * Identity stays SINGLE (`jobTargetKey` reads `quality` only), so the index
	 * and the panel still agree on one row per job; this list widens what the
	 * job BLOCKS, not what it is called.
	 */
	also_qualities?: string[];
	/**
	 * `'component'`: this job (or claim) occupies the WHOLE component, not only
	 * its tiers — any other component-scoped holder on the same
	 * section/id/component/lang is refused, whatever tier it writes.
	 *
	 * The av build family (the upload claim, the ingest transcode, every
	 * per-quality build) carries it: v6 held ONE build lock per component
	 * (component_av::get_build_lock_path — every build reads the same master
	 * and shares its sh/target files), and a tier-scoped guard let a 1080
	 * build run while an upload replaced the master it was reading (A1-01).
	 * Like `also_qualities` it widens what the holder BLOCKS, never its name.
	 *
	 * `'component_all'`: the WHOLE component in EVERY lang (A1-01 review F4) —
	 * the record-wide hold of a delete, a wipe or a Time Machine restore, which
	 * moves the files of every lang. It refuses while any lang of the component
	 * is held, and every `'component'` holder of any lang refuses while it is
	 * held — on this instance (memory keys) and on every other (the all-langs
	 * lock file). A CLAIM only, taken through `claimWholeComponents` (never
	 * `claimTarget`, never a job).
	 */
	scope?: 'component' | 'component_all';
	/** Human tier name for the activity tray (never used for identity). */
	label?: string;
}

/**
 * The identity of a target, for indexing and the duplicate guard.
 * `join` coerces the int section_id — deliberately no `String(section_id)`,
 * which is the minting shape the section_id tripwire (rightly) refuses.
 */
export function jobTargetKey(target: JobTarget): string {
	return [
		target.section_tipo,
		target.section_id,
		target.component_tipo,
		target.lang ?? '',
		target.quality,
	].join('|');
}

/**
 * The COMPONENT key a `scope: 'component'` holder also occupies — the target's
 * key with the tier replaced by `*` (never a quality name, so it cannot collide
 * with a tier key).
 */
function componentScopeKey(target: JobTarget): string {
	return jobTargetKey({ ...target, quality: '*' });
}

/** The section|id|component part every component-level key starts with. */
function componentKeyBase(target: JobTarget): string {
	return [target.section_tipo, target.section_id, target.component_tipo].join('|');
}

/**
 * The key EVERY `'component'` holder also occupies, whatever its lang — what a
 * whole-component (`'component_all'`) claim probes. Four fields (a target key
 * has five), so it never collides with one.
 */
function componentAnyLangKey(target: JobTarget): string {
	return `${componentKeyBase(target)}|*any*`;
}

/**
 * The key a whole-component (`'component_all'`) claim occupies — what every
 * `'component'` holder of any lang probes. Four fields, never a target key.
 */
function componentAllLangsKey(target: JobTarget): string {
	return `${componentKeyBase(target)}|*all*`;
}

/** The lock-file lang of a whole-component claim (`*` is never a lang). */
const ALL_LANGS_LOCK_LANG = '*';

/**
 * The CROSS-PROCESS lock key of a component-scoped target (component_lock.ts):
 * the component, every tier — section|id|component|lang; for a whole-component
 * claim section|id|component|*.
 */
function componentLockKey(target: JobTarget): string {
	const lang = target.scope === 'component_all' ? ALL_LANGS_LOCK_LANG : (target.lang ?? '');
	return `${componentKeyBase(target)}|${lang}`;
}

/** The all-langs lock key of a target's component — what a per-lang holder checks after taking its own. */
function allLangsLockKey(target: JobTarget): string {
	return `${componentKeyBase(target)}|${ALL_LANGS_LOCK_LANG}`;
}

/** Does this target take a cross-process component lock? */
function takesFileLock(target: JobTarget): boolean {
	return target.scope === 'component' || target.scope === 'component_all';
}

/**
 * A per-lang holder's join of its component's share (component_lock.ts): the
 * handle with its share, or null — and then its own lock is given back. A
 * failure is typed and propagates, the lock given back all the same.
 */
function joinShareOrRelease(
	handle: ComponentLockHandle,
	target: JobTarget,
	context: ComponentLockContext,
): ComponentLockHandle | null {
	let joined: ComponentLockHandle | null = null;
	try {
		joined = joinComponentShare(handle, componentKeyBase(target), context);
	} finally {
		if (joined === null) releaseComponentLock(handle);
	}
	return joined;
}

/** Heartbeat of a held component lock, and the age past which another instance reclaims it. */
const COMPONENT_LOCK_HEARTBEAT_MS = 15_000;
const COMPONENT_LOCK_STALE_AFTER_MS = 120_000;

/**
 * The key PREFIX every target on one record shares.
 *
 * `jobsForRecord` filters with this rather than comparing the record-id field
 * directly: an inline equality on that field is exactly the locator-law shape
 * the S2-04/DEC-21 ratchet refuses to let grow (the canonical comparison lives
 * in concepts/locator.ts, and it is loose-numeric — a stored '05' matches 5,
 * where a strict inline test would not). Matching on the composed key is both
 * the honest identity comparison and one fewer place that can drift from
 * `jobTargetKey`.
 *
 * (The prose here deliberately avoids writing that comparison out as code: the
 * ratchet's scanner reads source text, so an illustrative snippet in a comment
 * counts as a real offender — a trap the tripwire's own header warns about.)
 */
function recordKeyPrefix(sectionTipo: string, sectionId: number): string {
	return `${sectionTipo}|${sectionId}|`;
}

/** The record key prefix a target names (the same shape as recordKeyPrefix). */
function recordPrefixOfTarget(target: JobTarget): string {
	return recordKeyPrefix(target.section_tipo, target.section_id);
}

/** The persisted job record (also the poll payload the client reads). */
export interface JobRecord {
	id: string;
	kind: string;
	/**
	 * The work class this job draws its slot from — DECLARED at the submit site.
	 * Stamped on the record (and its pfile) so a lane census and a post-mortem can
	 * both answer "which budget was this job spending?" without re-deriving it
	 * from the kind string.
	 */
	lane: JobLane;
	/**
	 * The job's wall-clock budget in ms, measured from RUN START. 0 = no deadline
	 * (the `media` lane's default: a legitimate master transcode is hours long).
	 */
	deadline_ms: number;
	pid: number | null;
	/** The SERVER process that owns this in-process job (reconcile identity,
	 * audit S2-15). Optional: pfiles written before stamping lack it. */
	owner_pid?: number;
	/**
	 * The owning process's MACHINE identity (component_lock HOST_ID: hostname + boot
	 * id + pid namespace) and its manager instance (RCY-120 / RCX-093). A pid is judged
	 * only on the machine and namespace it belongs to: two containers sharing the
	 * processes dir are both PID 1. Optional: pfiles written before the stamp lack it.
	 */
	owner_host?: string;
	owner_instance?: string;
	/**
	 * The USER who started the job. Job ids are derived (<kind>_u<owner>_<instance>_<counter>), i.e.
	 * guessable, so any job whose payload is user data must carry its owner — the
	 * status stream refuses a poll from anyone else (see api/process_status.ts).
	 * Absent = unowned (the AV/backup records, whose frames expose only
	 * operational shape); a job that returns record data MUST set it.
	 */
	user_id?: number | null;
	status: JobStatus;
	/** 0..100 progress when the worker reports it, else null. */
	progress: number | null;
	/**
	 * WHAT this job is working on — absent only for the genuinely record-less jobs
	 * (backup, the unit-test runner), which the submit-target gate names with a
	 * reason. See `JobTarget`.
	 */
	target?: JobTarget;
	/** Arbitrary result payload (e.g. built file paths). */
	data: unknown;
	/**
	 * Human-readable failure lines. A TYPED throw (DedaloError) contributes its
	 * WIRE sentence (`wireMessage` — registry English or its vetted public
	 * message), never `.message`, which is LOG-ONLY by the error contract
	 * (ERRORS_SPEC §2.2) and may name a path, a key or an SQL fragment: these
	 * lines reach the job's owner through every frame. An untyped throw (an
	 * ffmpeg wrapper's Error) keeps its raw message, the legacy AV behaviour.
	 */
	errors: string[];
	/**
	 * THE TYPED TERMINAL ERROR — the envelope v2 error body (`toErrorBody`,
	 * the same converter every surface uses, so the disclosure ladder applies:
	 * registry message, details filtered to `details_keys`, debug only under
	 * DEDALO_DEBUG_API_ERRORS). Set when the worker THREW, never on a STOPPED
	 * job — not even when the abort surfaced typed (`export.cancelled`): a stop
	 * is not a failure, and `error` is the client's failure signal. Rides on the frame as
	 * `error` — the `{is_running:false, error}` stream-frame contract
	 * (`toStreamFrame`) — so a client renders `label_key` + `details` in the
	 * user's language instead of guessing from `errors`.
	 */
	error?: ApiErrorBody;
	/**
	 * MONOTONIC start/update marks (performance.now-based, injectable for tests).
	 * They measure ELAPSED time and are not wall-clock instants — `total_time` is
	 * their difference, which is all the poll wire ever needed.
	 */
	startedAt: number;
	updatedAt: number;
	/**
	 * WALL-CLOCK submit instant (Date.now). Added for the activity tray, which
	 * must say "started 4 minutes ago" ACROSS a page reload — impossible from the
	 * monotonic marks above, whose origin dies with the process. Deliberately a
	 * separate field rather than a redefinition of `startedAt`: the poll wire's
	 * `total_time` contract stays exactly as it was.
	 */
	startedAtWall?: number;
	/**
	 * WALL-CLOCK terminal instant (Date.now), set on every terminal transition.
	 *
	 * The activity read needs it to answer "what JUST finished", which is what
	 * makes a tray able to report an outcome at all. Without it the client can
	 * only observe that a job STOPPED APPEARING, and it must then guess what that
	 * absence meant — the guess that painted failed publications green.
	 */
	finishedAtWall?: number;
}

/** The status frame the vendored client expects (render_common.js SSE shape). */
export interface JobStatusFrame {
	pid: number | null;
	/** `<id>.json` — the basename process_status accepts back; never a server path (RCY-212). */
	pfile: string;
	is_running: boolean;
	data: unknown;
	errors: string[];
	total_time: number;
	/** The typed terminal error (JobRecord.error) — present only on a failed terminal frame. */
	error?: ApiErrorBody;
}

/**
 * A worker: does the job, may report progress, returns a result payload.
 * `onData` publishes an INTERMEDIATE payload into the record (and its pfile), so
 * a poller sees something truthful before the job ends — the final return value
 * still overwrites it. Without it a long job streams `data:null` frames and the
 * client's progress line renders "undefined" until completion.
 */
export type JobWorker = (ctx: {
	onProgress: (percent: number) => void;
	onData: (data: unknown) => void;
	signal: AbortSignal;
	/** This job's own id — so the work can record which job produced it. */
	jobId: string;
}) => Promise<unknown>;

/**
 * THE IDENTITY A JOB'S WORKER RUNS UNDER — captured by `submit()` in the
 * submitter's synchronous flow, entered by `runWorker` around the worker. Plain
 * values, never the submitter's live scope objects, and NEVER served: it rides
 * the run closure only (not the JobRecord the frames/pfile publish).
 *
 * WHY A PIN, NOT INHERITANCE. Bun restores the submitter's AsyncLocalStorage
 * scope after every await, so today a job would INHERIT the request's langs and
 * its RequestContext OBJECT by accident of the runtime — and only as long as the
 * manager's internals keep that true (a queued job's worker starts from another
 * job's release; a dispatcher / worker-pool refactor would hand it whichever
 * scope that code runs in). Inheriting the OBJECT was itself a bug: the one
 * mutable field, `frontierRefusals`, is appended by noteFrontierRefusal, so a
 * job's refusals landed on a request whose envelope was answered long ago. The
 * job therefore owns its context:
 *   - `langs`: the submitter's two effective langs (install defaults when the
 *     submit ran outside any scope — a boot task, a CLI);
 *   - `context.principal`: the SAME Principal snapshot `currentPrincipal()`
 *     returned at submit — authorization is unchanged vs inheritance. A
 *     snapshot: a long job does not re-resolve it (a handler that must, does so
 *     itself — tool_export's currentExportPrincipal);
 *   - `context.session`: null — the job has no live session (no session SQO
 *     read-back / write-back, no "acting session" for revocation);
 *   - `context.requestId`: the job's own (`job:<id>`), so leaf envelopes and log
 *     lines correlate to the job, not to a request that has ended;
 *   - `context.clientIp`: the submitter's (audit rows a job writes keep their
 *     origin host); `frontierRefusals`: the job's own, absent until noted.
 * Gate: test/unit/media_jobs_reconcile.test.ts ("a job runs under its OWN
 * pinned identity"). Canon: engineering/REQUEST_ISOLATION.md rule 3.
 */
export interface JobRunScope {
	readonly langs: RequestLangs;
	readonly context: RequestContext;
}

/** Capture a job's run scope NOW — called only from submit()'s synchronous flow. */
function captureJobRunScope(jobId: string): JobRunScope {
	const submitter = currentRequestContext();
	const principal = submitter?.principal;
	return {
		langs: { applicationLang: currentApplicationLang(), dataLang: currentDataLang() },
		context: {
			...(principal !== undefined ? { principal } : {}),
			session: null,
			requestId: `job:${jobId}`,
			clientIp: submitter?.clientIp ?? '',
		},
	};
}

/**
 * The processes dir this installation's config names — RESOLVED (the test seam
 * followed), never created: what processesDir below creates, and what the
 * updater hands its pre-swap smoke boot for the read-only mount verdict
 * (core/update/smoke_boot.ts → processes_mount.ts verifySmokeProcessesDirMount).
 */
export function configuredProcessesDir(): string {
	return resolveProcessesDir(readEnv('DEDALO_MEDIA_PROCESSES_DIR'), join(privateDir, 'processes'));
}

/**
 * The LIVE processes dir as the updater's pre-swap SMOKE boot can know it (its
 * own DEDALO_PRIVATE_DIR is a throwaway under the staging dir): the one the
 * updater names (`DEDALO_SMOKE_PROCESSES_DIR`); else — an updater older than
 * that key — an explicit ABSOLUTE `DEDALO_MEDIA_PROCESSES_DIR`, which rides the
 * child env unchanged (envSnapshot carries the live ../private/.env); else
 * undefined: the default lives under the live private dir, which the child
 * cannot resolve.
 */
export function smokeProcessesDir(): string | undefined {
	const named = readEnv('DEDALO_SMOKE_PROCESSES_DIR');
	if (named !== undefined && named !== '') return named;
	const explicit = readEnv('DEDALO_MEDIA_PROCESSES_DIR');
	return explicit !== undefined && isAbsolute(explicit) ? explicit : undefined;
}

/**
 * SMOKE BOOT: the read-only mount verdict on the live processes dir
 * (processes_mount.ts). A dir that cannot be known (an older updater, a default
 * or relative processes dir) is said loudly; nothing is judged — the real boot
 * still judges it.
 */
export function verifySmokeBootProcessesDirMount(probe: MountProbe = {}): void {
	const dir = smokeProcessesDir();
	if (dir === undefined) {
		console.warn(
			'[smoke boot] the live processes dir is not known (the updater named no DEDALO_SMOKE_PROCESSES_DIR and DEDALO_MEDIA_PROCESSES_DIR is not an absolute path) — its mount is NOT verified before the swap (the real boot still verifies it)',
		);
		return;
	}
	verifySmokeProcessesDirMount(dir, probe);
}

/**
 * Directory holding the TS process files (its own private tree, not PHP's).
 * DEDALO_MEDIA_PROCESSES_DIR moves it (read per call so it stays test-settable).
 * UNDER THE TEST-MEDIA SEAM the default is the marked suite sibling
 * `<test media root>.processes`, and whatever directory resolves must carry the
 * `.dedalo_test_processes` marker — asked BEFORE the mkdir, so a refusal
 * creates nothing (assertProcessesDirDeclared below; derivation in
 * src/core/media/test_media_root.ts; gate:
 * test_media_root_tripwire RULE 8). Suites never touch the live
 * ../private/processes tree.
 */
function processesDir(): string {
	const dir = configuredProcessesDir();
	assertProcessesDirDeclared(dir, 'media jobs processesDir');
	// Group-writable + setgid (RCY-352): a second instance under another user of
	// the shared group writes pfiles here too (component_lock.PROCESSES_DIR_MODE).
	if (!existsSync(dir)) makeProcessesTreeDir(dir, true);
	return dir;
}

/**
 * THE ARMED door for the job registry. Inert unless the seam is armed; then
 * `dir` must carry {@link TEST_PROCESSES_MARKER}, or it refuses BEFORE anything
 * is created. The engine never plants the marker: the suite's derived dir is
 * declared by whoever arms the seam (test/helpers/test_media_root.ts
 * ensureTestMediaRoot — the preload, test:db:setup, the client-suite server),
 * the media root's rule.
 */
function assertProcessesDirDeclared(dir: string, door: string): void {
	const testRoot = config.media.testRoot;
	if (testRoot === null) return;
	const resolved = resolve(dir);
	if (existsSync(join(resolved, TEST_PROCESSES_MARKER))) return;
	throw new DedaloError('media.invalid_path', {
		message: `${door} REFUSED: the job-registry directory '${resolved}' carries no '${TEST_PROCESSES_MARKER}' marker file while the test seam is armed, so it has not declared itself disposable — it may be an installation's live processes tree. NOTHING WAS WRITTEN. Leave DEDALO_MEDIA_PROCESSES_DIR unset (the suite derives '${testProcessesDirFor(testRoot)}', declared by ensureTestMediaRoot / 'bun run test:db:setup'), or declare a scratch dir with markProcessesDir() (test/helpers/test_media_root.ts) first.`,
		coordinates: { root: resolved },
	});
}

/**
 * Job id chars as minted by {@link MediaJobManager} (`<kind>_u<owner>_<instance>_<counter>`,
 * claims `claim_<instance>_<counter>`; before RCY-120 `<kind>_<pid>_<counter>`): nothing path-like — no separator, no leading
 * dot. THE law for every id that becomes a pfile name (RCD-15): a status
 * caller's id is REQUEST INPUT, and `join()` would resolve `../x` outside the
 * processes dir. Re-exported by the SSE door (api/job_stream.ts) and the
 * process-status door.
 */
export const JOB_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;

/** Whether `id` is shaped like a minted job id (see {@link JOB_ID_PATTERN}). */
export function isJobId(id: string): boolean {
	return JOB_ID_PATTERN.test(id);
}

/**
 * The pfile path for a job id. A path-shaped id is REFUSED, never joined: the
 * mirror must not read or write outside the processes dir (RCD-15).
 */
export function jobFilePath(id: string): string {
	if (!isJobId(id)) {
		throw new DedaloError('media.invalid_path', {
			message: `job id '${id}' is not a job id (${JOB_ID_PATTERN}) — refused before it became a path`,
		});
	}
	return join(processesDir(), `${id}.json`);
}

/**
 * Where a revocation leaves its STOP MARK (RDA-915): a job is stopped by the process that
 * runs it, and the password of root is changed from a command line. The file holds the
 * instant of the last revocation; the live-pfile beat of every process reads it.
 */
function userStopMarkPath(userId: number): string {
	return join(processesDir(), `stop_u${String(userId)}.mark`);
}

/** The instant (wall ms) every older job of `userId` must stop by, or null. */
function userStopMark(userId: number): number | null {
	try {
		const at = Number(readFileSync(userStopMarkPath(userId), 'utf-8'));
		return Number.isFinite(at) ? at : null;
	} catch {
		// swallow:probe no mark: nothing asked this user's jobs to stop
		return null;
	}
}

/** Whether the job started at or before the mark (no mark: no). */
function isStartedBefore(record: JobRecord, mark: number | null | undefined): boolean {
	return typeof mark === 'number' && (record.startedAtWall ?? 0) <= mark;
}

/**
 * Job ids with a pfile on disk — including jobs from a PREVIOUS process life,
 * which is the whole reason the mirror exists.
 *
 * An unreadable directory yields an empty list rather than throwing: the
 * in-memory registry is authoritative, and a listing that cannot be taken must
 * degrade the discovery, never break the request asking for it.
 */
function tryReaddirSync(dir: string): string[] | null {
	try {
		return readdirSync(dir);
	} catch {
		// swallow:probe unreadable processes directory returns null
		return null;
	}
}

async function tryReaddirAsync(dir: string): Promise<string[] | null> {
	try {
		return await readdir(dir);
	} catch {
		// swallow:probe unreadable processes directory returns null
		return null;
	}
}

async function tryStatMtimeAsync(file: string): Promise<number | null> {
	try {
		return (await stat(file)).mtimeMs;
	} catch {
		// swallow:probe missing job pfile returns null
		return null;
	}
}

function persistedJobIds(): string[] {
	const dir = processesDir();
	const now = Date.now();
	// KEYED BY DIRECTORY. A memo that ignored the dir served one tree's listing
	// for another the moment DEDALO_MEDIA_PROCESSES_DIR moved — which is exactly
	// what the test seam does between cases, and would be a real wrong answer on
	// any install that repointed the tree.
	if (mirrorScan !== null && mirrorScan.dir === dir && now - mirrorScan.at < MIRROR_SCAN_TTL_MS) {
		return mirrorScan.ids;
	}
	const names = tryReaddirSync(dir);
	if (names === null) return [];
	const ids = names
		.filter((name) => name.endsWith('.json'))
		.map((name) => name.slice(0, -'.json'.length));
	mirrorScan = { dir, at: now, ids };
	return ids;
}

/** What tells one content of a pfile from another (mtime + size); null when it is not there. */
async function pfileStamp(id: string): Promise<string | null> {
	try {
		const { mtimeMs, size } = await stat(jobFilePath(id));
		return `${String(mtimeMs)}:${String(size)}`;
	} catch {
		// swallow:probe a pfile that vanished since the listing has no stamp and is not remembered
		return null;
	}
}

/** Async sibling of {@link persistedJobIds} (SEC7-139: avoids sync readdirSync on request paths). */
async function persistedJobIdsAsync(): Promise<string[]> {
	const dir = processesDir();
	const now = Date.now();
	if (mirrorScan !== null && mirrorScan.dir === dir && now - mirrorScan.at < MIRROR_SCAN_TTL_MS) {
		return mirrorScan.ids;
	}
	const names = await tryReaddirAsync(dir);
	if (names === null) return [];
	const ids = names
		.filter((name) => name.endsWith('.json'))
		.map((name) => name.slice(0, -'.json'.length));
	mirrorScan = { dir, at: now, ids };
	return ids;
}

/** Async sibling of {@link pfileTouchedSince} (SEC7-139). */
async function pfileTouchedSinceAsync(id: string, since: number): Promise<boolean> {
	const mtimeMs = await tryStatMtimeAsync(jobFilePath(id));
	return mtimeMs !== null && mtimeMs >= since;
}

/** Whether a job's pfile was written or beaten at or after `since` (wall ms). */
function pfileTouchedSince(id: string, since: number): boolean {
	try {
		return statSync(jobFilePath(id)).mtimeMs >= since;
	} catch {
		return false;
	}
}

/** Drop the listing memo — called whenever THIS process writes a pfile. */
function invalidateMirrorScan(): void {
	mirrorScan = null;
}

/**
 * Short-lived memo of the pfile LISTING (audit: the scan sits on a request
 * path).
 *
 * The activity tray asks per mount and per poll, per tab; the versions panel
 * asks per open. Each ask was a blocking readdir on Bun's single event loop.
 *
 * A one-second memo removes the repetition without weakening the answer: the
 * IN-MEMORY registry is consulted FIRST and is never memoized, so anything this
 * process owns is always current. This caches only WHICH pfiles exist — the
 * previous-life leftovers, which by definition are not changing. Deliberately
 * NOT the parsed records: a stale pfile BODY could report a dead job as
 * running, which is the exact lie the reconcile exists to prevent.
 */
const MIRROR_SCAN_TTL_MS = 1000;
let mirrorScan: { dir: string; at: number; ids: string[] } | null = null;

/**
 * Whether the media lane's caps judge this submit: a caller's own request. Not the
 * superuser's, and not an upload's transcode, admitted with the upload whose claim it
 * adopts (MAX_MEDIA_JOBS_PER_USER).
 */
function isCappedMediaRequest(meta: JobSubmitMeta): boolean {
	return meta.lane === 'media' && meta.userId !== SUPERUSER_ID && meta.claim === undefined;
}

/**
 * Is this status a LIVE one? The `queued || running` pair was written out at five
 * sites and read as a two-branch test at each; one named predicate is the same
 * rule once, and it is the rule the terminal transition, the reconcile and the
 * frame all have to agree on.
 */
function isLiveStatus(status: JobStatus): boolean {
	return status === 'queued' || status === 'running';
}

/**
 * The error body a job record KEEPS: the envelope v2 error body the converter
 * would build (same code, category, wire message, label_key, retryable, and
 * details filtered to `details_keys`) but NEVER its debug block — which is why
 * it is assembled from `toStructuredErr` (the converter's debug-free output)
 * rather than taken from `toErrorBody`. The record is persisted to the pfile
 * and served as long as the pfile lives, so a debug block captured while
 * DEDALO_DEBUG_API_ERRORS was on would outlive the flag; the operator's copy
 * of that detail is the log line.
 */
function persistableErrorBody(error: unknown): ApiErrorBody {
	const typed = toDedaloError(error);
	const wire = toStructuredErr(typed).error;
	return {
		code: wire.code,
		category: typed.spec.category,
		message: wire.message,
		label_key: typed.spec.label_key,
		retryable: typed.spec.retryable,
		...(wire.details === undefined ? {} : { details: wire.details }),
	};
}

/**
 * Terminal visibility (audit S2-15/DEC-22 mandatory logging): a failed or
 * interrupted job must never be memory-only news nobody polls. `logDetail` is
 * the thrown message when there was one — the full, LOG-ONLY text the frame's
 * `errors` may not carry.
 */
function logFailedTerminal(record: JobRecord, status: JobStatus, logDetail?: string): void {
	if (status !== 'error' && status !== 'interrupted') return;
	const detail = logDetail ?? (record.errors.join('; ') || 'no error detail');
	console.error(`[media jobs] job ${record.id} (${record.kind}) finished '${status}': ${detail}`);
}

/**
 * Record why a worker threw, on the FRAME side (the log line is the caller's —
 * failRun → finish logs the full raw text): ONE door for every throw (RCZ-272).
 * A typed throw gives its wire sentence; an untyped one (the AV wrappers'
 * Errors: an ffmpeg stderr tail, an absolute temp path) the sentence of the
 * `internal.*` code it converts to — never its raw text, which the frame (served
 * to the job's owner and kept in the pfile for 30 days) may not carry. The plain
 * abort of a STOPPED job adds no line: nothing failed (endNeverStarted's rule).
 * Unless stopped, the frame's `error` is the converter body.
 */
function recordFailure(record: JobRecord, error: unknown, aborted: boolean): void {
	if (isDedaloError(error)) record.errors.push(wireMessage(error));
	else if (!aborted) record.errors.push(wireMessage(toDedaloError(error)));
	// A STOPPED job carries no typed error, whatever shape the abort surfaced in
	// (a stopped export throws the typed `export.cancelled`): the frame's `error`
	// is the client's FAILURE signal (normalize_stream_error), and a user's own
	// stop is not a failure.
	if (!aborted) record.error = persistableErrorBody(error);
}

/** The client status frame for an already-resolved record (no reconcile read). */
function frameOf(record: JobRecord): JobStatusFrame {
	return {
		pid: record.pid,
		// THE BASENAME, never the absolute path (RCY-212): the frame goes to the
		// client, and the processes dir is a private server path. `<id>.json` is what
		// the submit doors already return and what process_status accepts back
		// (jobIdFromPfile refuses anything with a slash). jobFilePath stays internal.
		pfile: `${record.id}.json`,
		is_running: isLiveStatus(record.status),
		data: record.data,
		errors: record.errors,
		total_time: record.updatedAt - record.startedAt,
		...(record.error === undefined ? {} : { error: record.error }),
	};
}

/** True when a pid answers signal 0 (still running, same host). */
function pidIsAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

/** How long a legacy pfile (no owner_pid stamp) may sit 'running' before the
 * reconcile treats it as stale — generous, transcodes are long. */
const LEGACY_STALE_AFTER_MS = 60 * 60 * 1000;

/** Terminal pfiles older than this are pruned — at boot and while running (S3-46/62, RCY-294). */
const PFILE_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

/** How often a manager prunes terminal pfiles while it runs (RCY-294), at most. */
const PFILE_PRUNE_EVERY_MS = 6 * 60 * 60 * 1000;

/**
 * How often a manager touches the pfiles of its LIVE jobs (RCY-120): the beat a
 * reader on another machine judges by, and what keeps a long, quiet job's pfile
 * inside the activity tray's recency window (RCY-294 reads by mtime first).
 */
export const JOB_PFILE_BEAT_MS = 60 * 1000;

/** A foreign live pfile not touched for this long is a dead owner's (10 beats). */
export const FOREIGN_JOB_STALE_AFTER_MS = 10 * JOB_PFILE_BEAT_MS;

/** In-memory retention of TERMINAL records; the pfile mirror stays readable. */
const TERMINAL_EVICT_AFTER_MS = 60 * 60 * 1000;

/**
 * Whether a persisted record claims to be live but provably is not: jobs are
 * IN-PROCESS, so a 'running'/'queued' pfile is genuine only while its owning
 * process is alive AND is not us (a registry-missed read in the owner process
 * means a previous life with a reused pid). Legacy pfiles without the stamp
 * fall back to an mtime staleness window.
 */
function isStaleLiveRecord(record: JobRecord, pfileMtimeMs: number): boolean {
	if (!isLiveStatus(record.status)) return false;
	// ANOTHER MACHINE OR PID NAMESPACE (RCY-120): its pid means nothing here. Its
	// owner beats the pfile while the job lives (MediaJobManager.beatPfilesNow), so
	// only a pfile that stopped beating is stale — the component_lock rule.
	if (typeof record.owner_host === 'string' && record.owner_host !== HOST_ID) {
		return Date.now() - pfileMtimeMs > FOREIGN_JOB_STALE_AFTER_MS;
	}
	if (typeof record.owner_pid === 'number') {
		if (record.owner_pid === process.pid) return true; // pid reuse of ourselves
		return !pidIsAlive(record.owner_pid);
	}
	return Date.now() - pfileMtimeMs > LEGACY_STALE_AFTER_MS;
}

/**
 * BOOT: verify the processes dir's mount before anything uses it
 * (processes_mount.ts — throws a typed `media.not_configured`; server.ts
 * refuses to start on it).
 */
export function verifyProcessesDirMount(probe: MountProbe = {}): void {
	assertProcessesMountCoherent(processesDir(), probe);
}

/**
 * Boot sweep (audit S2-15 mandatory reconcile + S3-46 residue GC): flip stale
 * live pfiles to 'interrupted' (console.error each — a crashed transcode must
 * never be silent) and prune terminal pfiles past retention. Idempotent; safe
 * with a second live server instance sharing ../private/processes (its live
 * jobs' owner pids answer signal 0 and are left alone).
 */
export function reconcileProcessFiles(): { interrupted: string[]; pruned: number } {
	const dir = processesDir();
	const interrupted: string[] = [];
	let pruned = 0;
	for (const name of readdirSync(dir)) {
		if (!name.endsWith('.json')) continue;
		const filePath = join(dir, name);
		try {
			const mtimeMs = statSync(filePath).mtimeMs;
			const record = JSON.parse(readFileSync(filePath, 'utf-8')) as JobRecord;
			if (isStaleLiveRecord(record, mtimeMs)) {
				record.status = 'interrupted';
				record.errors.push('interrupted: owning server process died (boot reconcile)');
				replaceFileSync(filePath, JSON.stringify(record));
				interrupted.push(record.id);
				console.error(
					`[media jobs] reconcile: job ${record.id} (${record.kind}) was 'running' under a dead process — marked interrupted`,
				);
			} else if (isExpiredTerminal(record, mtimeMs, Date.now())) {
				unlinkSync(filePath);
				pruned += 1;
			}
		} catch {
			// Unparseable/vanished pfile: leave it; never let hygiene break boot.
		}
	}
	return { interrupted, pruned };
}

/** A terminal record whose pfile is past retention. */
function isExpiredTerminal(record: JobRecord, mtimeMs: number, now: number): boolean {
	return !isLiveStatus(record.status) && now - mtimeMs > PFILE_RETENTION_MS;
}

/**
 * RUNTIME PRUNE (RCY-294 / RCX-253): drop terminal pfiles past retention while the
 * server runs — before, only the boot sweep did, so a long-lived server's processes
 * dir (and every activity read over it) grew with its uptime. Reads by mtime FIRST:
 * a file inside retention is never opened. Best effort, never throws.
 */
export async function pruneExpiredTerminalPfiles(now: number = Date.now()): Promise<number> {
	let dir: string;
	try {
		dir = processesDir();
	} catch {
		return 0;
	}
	invalidateMirrorScan(); // a fresh listing: the memo is for request paths, not this
	let pruned = 0;
	for (const id of persistedJobIds()) {
		if (await prunePfileIfExpired(join(dir, `${id}.json`), now)) pruned += 1;
	}
	if (pruned > 0) invalidateMirrorScan();
	return pruned;
}

/**
 * Unlink one pfile past retention whose record is terminal; mtime BEFORE parse.
 * Async: the prune rides a job's finish, which a served request may be waiting on.
 */
async function prunePfileIfExpired(filePath: string, now: number): Promise<boolean> {
	try {
		const mtimeMs = (await stat(filePath)).mtimeMs;
		if (now - mtimeMs <= PFILE_RETENTION_MS) return false;
		const record = JSON.parse(await readFile(filePath, 'utf-8')) as JobRecord;
		if (!isExpiredTerminal(record, mtimeMs, now)) return false;
		await unlink(filePath);
		return true;
	} catch {
		return false; // vanished / unreadable: hygiene never breaks the caller
	}
}

/** The component-lock timing of a manager: the options' seams, else the defaults. */
function lockTimingOf(options: MediaJobManagerOptions): {
	heartbeatMs: number;
	staleAfterMs: number;
} {
	return {
		heartbeatMs: options.lockHeartbeatMs ?? COMPONENT_LOCK_HEARTBEAT_MS,
		staleAfterMs: options.lockStaleAfterMs ?? COMPONENT_LOCK_STALE_AFTER_MS,
	};
}

/** The instance segment of a job id: the instance id's alphanumerics, ≤ 12 chars (RCY-120). */
function instanceTagOf(instance: string): string {
	return instance.replace(/[^A-Za-z0-9]/g, '').slice(0, 12) || 'i';
}

/**
 * The OWNER INDEX in a job id (RCY-294): `<kind>_u<user id|x>_<instance>_<n>`.
 * Read from the RIGHT — a kind may itself contain underscores. Null for an id
 * minted before the index (`<kind>_<pid>_<n>`): such a pfile is judged by mtime.
 */
const OWNER_SEGMENT = /_u(-?[0-9]+|x)_[A-Za-z0-9]+_[0-9]+$/;

/** The user id a job id names, 'none' for an unowned job, null for a legacy id. */
export function jobIdOwner(id: string): number | 'none' | null {
	const match = OWNER_SEGMENT.exec(id);
	if (match === null) return null;
	return match[1] === 'x' ? 'none' : Number(match[1]);
}

/**
 * The job manager: a bounded-concurrency supervisor. Default 3 lanes (2 heavy
 * transcodes + 1 CPU-bound image/OCR); tune via DEDALO_MEDIA_JOB_CONCURRENCY.
 */
/**
 * One per-lane number map: the caller's overrides over the shipped defaults, each
 * truncated and floored. Shared by the budget and the deadline maps — the same
 * resolution written twice inside the constructor is the same rule with two
 * chances to drift.
 */
function resolveLaneMap(
	overrides: Partial<Record<JobLane, number>> | undefined,
	defaults: Record<JobLane, number>,
	floor: number,
): Record<JobLane, number> {
	const resolved = {} as Record<JobLane, number>;
	for (const lane of JOB_LANES) {
		resolved[lane] = Math.max(floor, Math.trunc(overrides?.[lane] ?? defaults[lane]));
	}
	return resolved;
}

/** Construction options: per-lane budgets/deadlines and the injectable clock. */
export interface MediaJobManagerOptions {
	budgets?: Partial<Record<JobLane, number>>;
	/** Per-lane deadline in ms; 0 disables. Per-submit override: `JobSubmitMeta.deadlineMs`. */
	deadlinesMs?: Partial<Record<JobLane, number>>;
	clock?: () => number;
	/** This manager's identity in a component lock file (default: random per manager). */
	instanceId?: string;
	/**
	 * Component-lock heartbeat period and stale bound (ms) — see
	 * component_lock.ts. A period of 0 arms NO timer: the heartbeat runs only
	 * through `heartbeatNow()` (the gates' deterministic tick).
	 */
	lockHeartbeatMs?: number;
	lockStaleAfterMs?: number;
	/** The lock READER's clock for staleness sightings (monotonic by default; gates inject one). */
	lockClock?: () => number;
	/** The share protocol's publish→look seam (gates only: the crossed interleavings). */
	lockShareHooks?: ComponentShareHooks;
	/** Where the lock door reads the processes dir's mount (the real host by default; gates inject). */
	lockMountProbe?: MountProbe;
	/**
	 * The live-pfile beat period (default {@link JOB_PFILE_BEAT_MS}). 0 arms NO
	 * timer: the beat runs only through `beatPfilesNow()` (the gates' tick).
	 */
	pfileBeatMs?: number;
}

/**
 * A MAINTENANCE-lane job always has an owner (RC deep RCX-140). The status
 * stream treats an unowned job as open (the AV transcodes' path), and a
 * maintenance job is operator work on stored data whose frames carry its report
 * and whose stop aborts it — an unowned one was readable and stoppable by any
 * session once maintenance mode was lifted. Refused before an id is spent.
 */
function assertMaintenanceOwner(kind: string, meta: JobSubmitMeta): void {
	if (meta.lane !== 'maintenance' || Number.isSafeInteger(meta.userId)) return;
	throw new DedaloError('internal.invariant', {
		message: `maintenance job '${kind}' submitted without an owner (meta.userId) — refused`,
	});
}

/** What a submit site must declare. `lane` is REQUIRED — see `submit`. */
export interface JobSubmitMeta {
	/** The work class. Explicit at the call site; never inferred from `kind`. */
	lane: JobLane;
	/** The owner. REQUIRED on the maintenance lane (assertMaintenanceOwner). */
	userId?: number;
	target?: JobTarget;
	/** Override the lane's default deadline for THIS job (ms; 0 = none). */
	deadlineMs?: number;
	/**
	 * Called ONCE, on the record's FIRST terminal transition (done / error /
	 * stopped / interrupted), after the terminal frame is committed. It is the
	 * only signal a submitter gets for a job whose worker NEVER RAN — stopped
	 * while still queued for a lane slot, or interrupted by a shutdown before
	 * its turn — so a submitter keeping its own record (background.ts) can end
	 * it instead of reporting it 'running' until the process dies. A throwing
	 * callback is swallowed: it must never take down the job manager.
	 */
	onTerminal?: (record: JobRecord) => void;
	/**
	 * EXCLUSIVE submit: refuse with `media.build_running` when any tier this job
	 * would occupy (`target.quality` + `also_qualities`) is already live — a job
	 * OR a claim (claimTarget). The check and the index entry happen in the same
	 * synchronous block, so two exclusive submits for one target can never both
	 * pass. Requires `target`. The av builds set it (av_versions.ts); nothing
	 * else does today.
	 */
	exclusive?: boolean;
	/**
	 * A claim the submitter holds on this job's target (claimTarget). The job
	 * ADOPTS it: the claim leaves the index and the job enters it in one
	 * synchronous step, so the target is never free in between. Must still be
	 * held and name the same target — anything else is an engine defect.
	 */
	claim?: JobTargetClaim;
	/**
	 * OPERATOR DOOR (RCZ-142): this job is the superuser's own maintenance work and
	 * may take the lane's RESERVED operator slot, waiting ahead of every other
	 * waiter. A DECLARATION, not a privilege: it takes effect only when the owner
	 * (`userId`) IS the superuser and the lane reserves a slot; otherwise the job
	 * shares the lane like any other. Only the operator doors set it — census:
	 * maintenance_lane_cap_tripwire.
	 */
	operatorSlot?: boolean;
}

/**
 * A HELD RESERVATION of a job target, before any job exists (claimTarget).
 *
 * Why it exists: the av upload refuses while a build of the same component is
 * live (A1-01), but between that check and the transcode submit lie the file
 * move, the posterframe and the caller's files_info persist — all awaited. A
 * bare `hasLiveJobForTarget` check there lets two concurrent uploads both pass
 * and both replace the master. A claim occupies the target in the live index
 * from the check onward, so the second upload sees it as a running build.
 */
export interface JobTargetClaim {
	readonly id: string;
	readonly target: JobTarget;
	/** Give the target back. Idempotent; a no-op once a job adopted the claim. */
	release(): void;
}

export class MediaJobManager {
	private readonly registry = new Map<string, JobRecord>();
	/**
	 * RCZ-136 — the RECORD INDEX of the pfile mirror: job id → its target's record key
	 * prefix (`<section_tipo>|<section_id>|`, '' = no target). A job's target never
	 * changes, so each pfile is opened ONCE per process life to learn it; jobsForRecord
	 * then opens only the pfiles of the asked record. Ids gone from the listing are
	 * dropped, so it is bounded by the 30-day pfile window.
	 */
	private readonly pfileRecordPrefix = new Map<string, string>();
	/** Pfiles that read as no job, with the file stamp they had then (loadPersisted). */
	private readonly unreadablePfiles = new Map<string, string>();
	private readonly controllers = new Map<string, AbortController>();
	/** Per-lane budget (slots) and per-lane deadline (ms, 0 = none). */
	private readonly budgets: Record<JobLane, number>;
	private readonly deadlinesMs: Record<JobLane, number>;
	/**
	 * Per-lane occupancy: `active` slots taken (`operatorActive` of them by OPERATOR
	 * jobs), `queue` of waiters for a free one, `operatorQueue` of OPERATOR waiters
	 * (served first, may take a reserved slot).
	 */
	private readonly lanes = {} as Record<
		JobLane,
		{
			active: number;
			operatorActive: number;
			queue: (() => void)[];
			operatorQueue: (() => void)[];
		}
	>;
	/** Live jobs admitted to a reserved operator slot (submit → settle). */
	private readonly operatorJobs = new Set<string>();
	/** The live jobs that adopted an upload's claim: not counted in the shared media queue depth. */
	private readonly adoptedJobs = new WeakSet<JobRecord>();
	private counter = 0;
	/** Live push consumers per job id (see subscribe) — empty sets are dropped. */
	private readonly subscribers = new Map<string, Set<(frame: JobStatusFrame) => void>>();
	/**
	 * LIVE jobs by target key (queued/running only) — the index that makes
	 * "what is running for this record?" answerable, and the duplicate-build
	 * guard's arbiter. Entries are added at submit and removed at every terminal
	 * transition, so a key present here always names live work.
	 */
	private readonly liveByTarget = new Map<string, Set<string>>();
	/** Held, not-yet-adopted target claims by claim id (claimTarget) — they live in liveByTarget too. */
	private readonly claims = new Map<string, JobTarget>();
	/** A monotonic clock injected for determinism in tests (default Date.now via performance origin). */
	private readonly clock: () => number;
	/** Armed deadline timers by job id — cleared on every settle. */
	private readonly deadlineTimers = new Map<string, ReturnType<typeof setTimeout>>();
	/** Armed deadline EXPIRIES by job id — the timer's body, also the gates' deterministic tick (deadlineNow). */
	private readonly deadlineExpiries = new Map<string, () => void>();
	/** Submit-site terminal callbacks by job id (JobSubmitMeta.onTerminal) — fired once, then dropped. */
	private readonly terminalCallbacks = new Map<string, (record: JobRecord) => void>();
	/**
	 * CROSS-PROCESS component locks held by this manager, by holder (claim or
	 * job) id — taken with the in-memory index (memory first, then the file) for
	 * every `scope: 'component'` holder, released with it (component_lock.ts).
	 */
	private readonly fileLocks = new Map<string, ComponentLockHandle>();
	/** This manager's own sightings of other holders' locks (component_lock.ts staleness). */
	private readonly lockObservations = new Map<string, { signature: string; since: number }>();
	/** Jobs whose WORKER has not settled yet (a deadline makes the record terminal first). */
	private readonly activeWorkers = new Set<string>();
	private readonly lockClock: (() => number) | undefined;
	private readonly lockShareHooks: ComponentShareHooks | undefined;
	private readonly lockMountProbe: MountProbe | undefined;
	/** The processes dir whose mount this manager verified, and when (re-verified when the dir changes or the bound lapses). */
	private verifiedMountDir: string | null = null;
	private verifiedMountAt = 0;
	private readonly instance: string;
	private readonly lockHeartbeatMs: number;
	private readonly lockStaleAfterMs: number;
	private heartbeat: ReturnType<typeof setInterval> | null = null;
	/** The live-pfile beat (RCY-120) and its period; armed while a job of ours lives. */
	private pfileBeat: ReturnType<typeof setInterval> | null = null;
	private readonly pfileBeatMs: number;
	/** This manager's id segment (RCY-120): its instance, never the bare pid. */
	private readonly instanceTag: string;
	/** When this manager last pruned expired pfiles (RCY-294 runtime prune). */
	private lastPruneAt = Date.now();

	constructor(options: MediaJobManagerOptions = {}) {
		this.budgets = resolveLaneMap(options.budgets, DEFAULT_LANE_BUDGETS, 1);
		this.deadlinesMs = resolveLaneMap(options.deadlinesMs, laneDeadlines('shipped'), 0);
		for (const lane of JOB_LANES) {
			this.lanes[lane] = { active: 0, operatorActive: 0, queue: [], operatorQueue: [] };
		}
		this.clock = options.clock ?? (() => Math.round(globalThis.performance.now()));
		this.instance = options.instanceId ?? crypto.randomUUID();
		this.instanceTag = instanceTagOf(this.instance);
		this.pfileBeatMs = options.pfileBeatMs ?? JOB_PFILE_BEAT_MS;
		({ heartbeatMs: this.lockHeartbeatMs, staleAfterMs: this.lockStaleAfterMs } =
			lockTimingOf(options));
		this.lockClock = options.lockClock;
		this.lockShareHooks = options.lockShareHooks;
		this.lockMountProbe = options.lockMountProbe;
	}

	/**
	 * Allocate a deterministic job id (no Date/Math.random — resume-safe):
	 * `<kind>_u<owner>_<instance>_<n>` (RCY-120: the instance, not the bare pid —
	 * two containers are both PID 1 and overwrote each other's pfiles; RCY-294: the
	 * owner, so a user's activity read lists only their own pfiles).
	 */
	private nextId(kind: string, userId: number | null = null): string {
		// The kind is the id's head: a kind that would mint a path-shaped id
		// (whose pfile mirror would land outside the processes dir) is refused
		// loud before anything is registered (RCD-15).
		if (!isJobId(kind)) {
			throw new DedaloError('media.invalid_path', {
				message: `job kind '${kind}' would mint a path-shaped job id — refused`,
			});
		}
		this.counter += 1;
		const owner = userId === null || !Number.isSafeInteger(userId) ? 'x' : String(userId);
		return `${kind}_u${owner}_${this.instanceTag}_${this.counter}`;
	}

	/**
	 * Persist the record to its pfile (best-effort mirror), replaced WHOLE as every pfile
	 * write here: another instance opens it at any moment, and read while emptied the job
	 * looked unknown (RDA-343).
	 */
	private persist(record: JobRecord): void {
		try {
			replaceFileSync(jobFilePath(record.id), JSON.stringify(record));
			// Our own write changes the listing: a memo that outlived it would hide
			// a job this process just created for up to a second.
			invalidateMirrorScan();
		} catch (error) {
			// The pfile is a best-effort mirror (the in-memory registry is
			// authoritative) — EXCEPT the armed test seam's refusal: a job file
			// aimed at an undeclared directory is a defect to surface, not an IO
			// hiccup to swallow (assertProcessesDirDeclared; inert on a real install).
			if (isDedaloError(error) && error.code === 'media.invalid_path') throw error;
		}
	}

	/**
	 * Commit one state change: mirror it to the pfile AND wake every live
	 * subscriber. Every mutation goes through here, so a PUSH consumer can never
	 * miss a transition the pfile mirror recorded.
	 */
	private commit(record: JobRecord): void {
		this.persist(record);
		const listeners = this.subscribers.get(record.id);
		if (listeners === undefined) return;
		const frame = frameOf(record);
		for (const listener of listeners) {
			try {
				listener(frame);
			} catch {
				/* a broken consumer must never take down the job */
			}
		}
	}

	/**
	 * Subscribe to a job's frames (PUSH). Returns the unsubscribe function.
	 *
	 * This is the native transport: the job runs IN THIS PROCESS, so a consumer
	 * can be woken on the state change itself instead of re-reading a file on a
	 * timer. `get_process_status` keeps its poll loop for the pfile-shaped
	 * consumers (AV transcodes, the backup widget); anything new should subscribe.
	 */
	subscribe(id: string, listener: (frame: JobStatusFrame) => void): () => void {
		let listeners = this.subscribers.get(id);
		if (listeners === undefined) {
			listeners = new Set();
			this.subscribers.set(id, listeners);
		}
		listeners.add(listener);
		return () => {
			const live = this.subscribers.get(id);
			if (live === undefined) return;
			live.delete(listener);
			if (live.size === 0) this.subscribers.delete(id);
		};
	}

	/** The tier keys of a target: its own tier and every companion tier (`also_qualities`). */
	private tierKeys(target: JobTarget): string[] {
		const keys = [jobTargetKey(target)];
		for (const quality of target.also_qualities ?? []) {
			keys.push(jobTargetKey({ ...target, quality }));
		}
		return keys;
	}

	/**
	 * Every key a holder OCCUPIES: its own tier, any companion tier the same job
	 * also writes (`also_qualities` — the ingest transcode's audio tier), and,
	 * component-scoped, the component in its lang plus the any-lang marker; a
	 * whole-component claim occupies the all-langs key alone.
	 */
	private occupiedKeys(target: JobTarget): string[] {
		if (target.scope === 'component_all') return [componentAllLangsKey(target)];
		const keys = this.tierKeys(target);
		if (target.scope === 'component') {
			keys.push(componentScopeKey(target), componentAnyLangKey(target));
		}
		return keys;
	}

	/**
	 * Every key whose holder REFUSES this target — not the same set it occupies:
	 * a per-lang holder is refused by its own tiers, its lang's component and a
	 * whole-component claim (never by another lang's marker); a whole-component
	 * claim is refused by another whole-component claim and by any lang's holder.
	 */
	private probeKeys(target: JobTarget): string[] {
		if (target.scope === 'component_all') {
			return [componentAllLangsKey(target), componentAnyLangKey(target)];
		}
		const keys = this.tierKeys(target);
		if (target.scope === 'component') {
			keys.push(componentScopeKey(target), componentAllLangsKey(target));
		}
		return keys;
	}

	/** Enter a targeted job into the live-by-target index (no-op when untargeted). */
	private indexLive(record: JobRecord): void {
		if (record.target === undefined) return;
		this.indexKeys(record.id, record.target);
	}

	/**
	 * Drop a job from the live-by-target index AND its component lock. Idempotent
	 * (the terminal transition and the worker's settle may both call it).
	 */
	private unindexLive(record: JobRecord): void {
		if (record.target === undefined) return;
		this.unindexKeys(record.id, record.target);
		this.dropFileLock(record.id);
	}

	/**
	 * The TERMINAL transition's unindex. A component-scoped job whose worker is
	 * still running (a deadline finished the record first) keeps the component
	 * until the worker SETTLES — like its lane slot (A1-01 review L4): ffmpeg
	 * does not observe the abort, and freeing the component under a running
	 * encode would admit a second writer of the same files. run()'s settle
	 * releases it.
	 */
	private unindexAtTerminal(record: JobRecord): void {
		if (
			record.target !== undefined &&
			takesFileLock(record.target) &&
			this.activeWorkers.has(record.id)
		) {
			return;
		}
		this.unindexLive(record);
	}

	/**
	 * Where and as whom this manager takes component locks (the SHARED processes
	 * dir). The dir's MOUNT is verified first (processes_mount.ts): an NFS mount
	 * that caches lookups or attributes refuses every lock call, typed.
	 */
	private lockContext(): ComponentLockContext {
		const dir = processesDir();
		this.verifyMountOf(dir);
		return {
			dir: join(dir, 'component_locks'),
			instance: this.instance,
			staleAfterMs: this.lockStaleAfterMs,
			observations: this.lockObservations,
			...(this.lockClock === undefined ? {} : { now: this.lockClock }),
			...(this.lockShareHooks === undefined ? {} : { shareHooks: this.lockShareHooks }),
		};
	}

	/**
	 * The lock door's mount check (processes_mount.ts): read again when the dir
	 * changed or MOUNT_REVERIFY_MS lapsed (this manager's clock) — a remount
	 * while the instance runs is refused within that bound, never trusted
	 * forever. A refusal is not remembered: the next call reads again.
	 */
	private verifyMountOf(dir: string): void {
		const now = this.clock();
		if (this.verifiedMountDir === dir && now - this.verifiedMountAt < MOUNT_REVERIFY_MS) return;
		assertProcessesMountCoherent(dir, this.lockMountProbe);
		this.verifiedMountDir = dir;
		this.verifiedMountAt = now;
	}

	/**
	 * Take the cross-process lock for a component-scoped holder, AFTER the
	 * in-memory check passed. False when another instance holds the component.
	 * An unscoped target takes no lock (true).
	 *
	 * A per-lang holder then JOINS its component's share (component_lock.ts
	 * SHARED COMPONENTS): it registers — a `link()` into the share dir, which
	 * the server refuses (ENOTDIR) while a whole-component holder's TOMBSTONE
	 * stands at the dir's name; then its own lock is given back and it
	 * refuses. The whole-component side (claimWholeComponents →
	 * closeComponentShare) empties the dir at the server (`rmdir`) and links its
	 * tombstone at the name. Each side's step is ONE server answer, so of two
	 * racing holders exactly the later one is refused; two langs never refuse
	 * each other.
	 */
	private takeFileLock(holderId: string, target: JobTarget): boolean {
		if (!takesFileLock(target)) return true;
		const context = this.lockContext();
		const handle = acquireComponentLock(componentLockKey(target), holderId, context);
		if (handle === null) return false;
		const held =
			target.scope === 'component' ? joinShareOrRelease(handle, target, context) : handle;
		if (held === null) return false;
		this.fileLocks.set(holderId, held);
		this.armHeartbeat();
		return true;
	}

	/** Give a holder's component lock back (never throws: called on terminal paths). */
	private dropFileLock(holderId: string): void {
		const handle = this.fileLocks.get(holderId);
		if (handle === undefined) return;
		this.fileLocks.delete(holderId);
		if (this.fileLocks.size === 0) this.disarmHeartbeat();
		try {
			releaseComponentLock(handle);
		} catch (error) {
			console.error(
				`[media lock] releasing ${handle.key} (${holderId}) failed: ${(error as Error).message}`,
			);
		}
	}

	/**
	 * A job ADOPTING a claim keeps the claim's lock file: the component is never
	 * free in between. The lock's heartbeat is re-labelled with the job id (L7),
	 * so the directory names the job that holds it, not a finished claim.
	 */
	private moveFileLock(fromId: string, toId: string): void {
		const handle = this.fileLocks.get(fromId);
		if (handle === undefined) return;
		this.fileLocks.delete(fromId);
		let relabelled = handle;
		try {
			relabelled = relabelComponentLock(handle, toId);
		} catch (error) {
			console.error(
				`[media lock] relabel ${handle.key} → ${toId} failed: ${(error as Error).message}`,
			);
		}
		this.fileLocks.set(toId, relabelled);
	}

	/** Refresh every held lock's heartbeat while any is held (unref'd: never keeps the process up). */
	private armHeartbeat(): void {
		if (this.heartbeat !== null || this.lockHeartbeatMs <= 0) return;
		this.heartbeat = setInterval(() => this.heartbeatNow(), this.lockHeartbeatMs);
		this.heartbeat.unref?.();
	}

	private disarmHeartbeat(): void {
		if (this.heartbeat === null) return;
		clearInterval(this.heartbeat);
		this.heartbeat = null;
	}

	/**
	 * One heartbeat pass (the interval's tick; public as the gates' deterministic
	 * tick). A lock that is no longer ours — another instance reclaimed it — is a
	 * LOST hold: forgotten (never released: it is someone else's now) and, for a
	 * job, its controller is aborted with `lock_lost`, which fails the job; its
	 * publication steps refuse on their own (assertHolds).
	 */
	heartbeatNow(): void {
		for (const [holderId, handle] of [...this.fileLocks]) {
			try {
				if (refreshComponentLock(handle)) continue;
				this.loseFileLock(holderId, handle);
			} catch (error) {
				console.error(`[media lock] heartbeat ${handle.key} failed: ${(error as Error).message}`);
			}
		}
	}

	/** A hold found LOST: forget it, abort its job, say so. */
	private loseFileLock(holderId: string, handle: ComponentLockHandle): void {
		this.fileLocks.delete(holderId);
		if (this.fileLocks.size === 0) this.disarmHeartbeat();
		try {
			abandonComponentLock(handle);
		} catch (error) {
			console.error(`[media lock] abandoning ${handle.key} failed: ${(error as Error).message}`);
		}
		console.error(
			`[media lock] ${handle.key} (${holderId}) was reclaimed by another instance — hold LOST`,
		);
		this.controllers.get(holderId)?.abort(jobAbortReason({ cause: 'lock_lost' }));
	}

	/**
	 * The running job's hold check (job_scope.ts assertJobHold): a
	 * component-scoped job must still hold its lock — in memory AND on disk —
	 * immediately before it publishes. Throws media.build_running when the
	 * component is someone else's now.
	 */
	private assertHolds(record: JobRecord): void {
		if (record.target === undefined) return;
		this.assertFileLockHeld(record.id, record.target, 'media job');
	}

	/**
	 * A HELD CLAIM's hold check (A1-01 review F3) — the claim's twin of
	 * assertHolds: a component-scoped claim must still hold its lock in memory
	 * AND on disk. A claim already released or adopted by its job answers
	 * nothing (the job's own check takes over). Throws media.build_running when
	 * another instance reclaimed it.
	 */
	assertClaimHolds(claimId: string): void {
		const target = this.claims.get(claimId);
		if (target === undefined) return;
		this.assertFileLockHeld(claimId, target, 'media claim');
	}

	/**
	 * Run `work` under `claim`'s hold check: every publication step inside it
	 * (media/atomic.ts writeAtomically, the files_info write-back) asks
	 * assertClaimHolds immediately before it acts — so an operation whose claim
	 * was lost while it awaited publishes nothing after the loss.
	 */
	runUnderClaim<T>(claim: JobTargetClaim, work: () => T): T {
		return runWithJobHold(() => this.assertClaimHolds(claim.id), work);
	}

	/** The shared hold check: a file-locked holder's lock must still be ours on disk. */
	private assertFileLockHeld(holderId: string, target: JobTarget, what: string): void {
		if (!takesFileLock(target)) return;
		const handle = this.fileLocks.get(holderId);
		if (handle !== undefined && componentLockIsOurs(handle)) return;
		if (handle !== undefined) this.loseFileLock(holderId, handle);
		throw new DedaloError('media.build_running', {
			message: `${what} ${holderId}: the component lock of '${jobTargetKey(target)}' was lost — nothing published`,
			coordinates: { target: jobTargetKey(target) },
		});
	}

	/** Enter one holder (a job id or a claim id) under every key its target occupies. */
	private indexKeys(holderId: string, target: JobTarget): void {
		for (const key of this.occupiedKeys(target)) {
			let ids = this.liveByTarget.get(key);
			if (ids === undefined) {
				ids = new Set();
				this.liveByTarget.set(key, ids);
			}
			ids.add(holderId);
		}
	}

	/** Drop one holder from every key its target occupies. */
	private unindexKeys(holderId: string, target: JobTarget): void {
		for (const key of this.occupiedKeys(target)) {
			const ids = this.liveByTarget.get(key);
			if (ids === undefined) continue;
			ids.delete(holderId);
			if (ids.size === 0) this.liveByTarget.delete(key);
		}
	}

	/**
	 * Is ANY key this target would occupy held by someone other than `exceptId`?
	 * The exclusive guard's question — wider than hasLiveJobForTarget, which
	 * asks about one tier: an ingest transcode also writes `also_qualities`,
	 * and a component-scoped target occupies the whole component.
	 */
	private occupiedByOther(target: JobTarget, exceptId: string | null): boolean {
		for (const key of this.probeKeys(target)) {
			for (const holder of this.liveByTarget.get(key) ?? []) {
				if (holder !== exceptId) return true;
			}
		}
		return false;
	}

	/**
	 * CLAIM a target before its job exists — see JobTargetClaim. Synchronous: the
	 * check and the index entry cannot interleave with another claim or submit.
	 * Returns null when any tier the target occupies is already live (a job or
	 * another claim); the caller refuses. The holder MUST end the claim: adopt it
	 * in `submit({claim})` or `release()` it (try/finally).
	 */
	claimTarget(target: JobTarget): JobTargetClaim | null {
		if (target.scope === 'component_all') {
			throw new DedaloError('internal.invariant', {
				message: 'claimTarget: a whole-component claim is taken through claimWholeComponents',
				coordinates: { target: jobTargetKey(target) },
			});
		}
		return this.claimHeld(target);
	}

	/** The claim proper: memory check, the file lock, the index entry — one synchronous step. */
	private claimHeld(target: JobTarget): JobTargetClaim | null {
		if (this.occupiedByOther(target, null)) return null;
		this.counter += 1;
		const id = `claim_${this.instanceTag}_${this.counter}`;
		// Memory first, then the file: another INSTANCE may hold the component.
		if (!this.takeFileLock(id, target)) return null;
		this.claims.set(id, target);
		this.indexKeys(id, target);
		return { id, target, release: () => this.releaseClaim(id) };
	}

	/**
	 * CLAIM WHOLE av components — every lang — of one record (A1-01 review F4):
	 * the hold a record delete, a data wipe or a Time Machine restore takes over
	 * the components whose files it moves. One synchronous step: each
	 * component's all-langs claim (memory, then its all-langs lock file), then,
	 * after every all-langs lock is published, each component's share CLOSED AT
	 * THE SERVER (closeComponentShare: `rmdir` of its share dir — never a
	 * listing — then the tombstone at its name), refusing when any lang of any
	 * of them is held by another instance. Null when anything is held; every
	 * claim already taken is given back (its release removes its tombstone). The
	 * caller releases the claims (AvRecordHold).
	 */
	claimWholeComponents(
		sectionTipo: string,
		sectionId: number,
		componentTipos: readonly string[],
		tier: string,
	): JobTargetClaim[] | null {
		const claims: JobTargetClaim[] = [];
		const giveBack = (): null => {
			for (const claim of claims) claim.release();
			return null;
		};
		// A THROW anywhere below (an acquire error, the mount re-verified and
		// refused, an rmdir/link/readdir failure closing a share) gives back
		// everything already taken — memory keys, whole locks, tombstones — then
		// propagates: nothing stays held until a restart (final review F1).
		try {
			for (const componentTipo of componentTipos) {
				const claim = this.claimHeld({
					section_tipo: sectionTipo,
					section_id: sectionId,
					component_tipo: componentTipo,
					lang: null,
					quality: tier,
					label: tier,
					scope: 'component_all',
				});
				if (claim === null) return giveBack();
				claims.push(claim);
			}
			const context = this.lockContext();
			for (const claim of claims) {
				if (!this.closeShareOf(claim, context)) return giveBack();
			}
			return claims;
		} catch (error) {
			giveBack();
			throw error;
		}
	}

	/**
	 * Close the share of a whole claim's component: its held handle is replaced
	 * by the one carrying the tombstone (released with it). False when a lang is
	 * held — and when the claim holds no file lock at all (a whole claim always
	 * takes one; without it nothing excludes the langs, so it is refused).
	 */
	private closeShareOf(claim: JobTargetClaim, context: ComponentLockContext): boolean {
		const handle = this.fileLocks.get(claim.id);
		if (handle === undefined) return false;
		const closed = closeComponentShare(handle, componentKeyBase(claim.target), context);
		if (closed === null) return false;
		this.fileLocks.set(claim.id, closed);
		return true;
	}

	/** End a held claim (idempotent: an adopted or released claim is a no-op). */
	private releaseClaim(id: string): void {
		const target = this.claims.get(id);
		if (target === undefined) return;
		this.claims.delete(id);
		this.unindexKeys(id, target);
		this.dropFileLock(id);
	}

	/**
	 * The synchronous admission of a targeted submit (`exclusive` / `claim`):
	 * validate the claim, refuse a busy target, then release the claim — the
	 * caller indexes the job in the SAME tick, so nothing can slip in between.
	 */
	private admitTargeted(meta: JobSubmitMeta, jobId: string): void {
		const claimId = this.adoptableClaimId(meta);
		if (meta.exclusive === true) this.assertTargetFree(meta.target, claimId);
		if (claimId !== null) {
			this.moveFileLock(claimId, jobId);
			this.releaseClaim(claimId);
		} else if (meta.exclusive === true && meta.target !== undefined) {
			this.assertFileLockTaken(jobId, meta.target);
		}
	}

	/**
	 * The claim a submit may adopt (null when it hands none): held, naming the
	 * job's own target, and — review F3 — still OURS on disk (a claim another
	 * instance reclaimed while its holder awaited the upload's move, posterframe
	 * and persist is not adopted). A whole-component target is never a job.
	 */
	private adoptableClaimId(meta: JobSubmitMeta): string | null {
		if (meta.target?.scope === 'component_all') {
			throw new DedaloError('internal.invariant', {
				message: 'media job submit: a whole-component target is a claim, never a job',
				coordinates: { target: jobTargetKey(meta.target) },
			});
		}
		if (meta.claim === undefined) return null;
		const claimId = this.assertClaimHeld(meta.claim, meta.target);
		this.assertClaimHolds(claimId);
		return claimId;
	}

	/** The exclusive submit's cross-process half: another instance holding the component refuses. */
	private assertFileLockTaken(jobId: string, target: JobTarget): void {
		if (this.takeFileLock(jobId, target)) return;
		throw new DedaloError('media.build_running', {
			message: `media job submit: '${jobTargetKey(target)}' is held by another server instance`,
			coordinates: { target: jobTargetKey(target) },
		});
	}

	/** A claim handed to submit must still be held and name the job's own target. */
	private assertClaimHeld(claim: JobTargetClaim, target: JobTarget | undefined): string {
		const held = this.claims.get(claim.id);
		if (held === undefined || target === undefined || jobTargetKey(held) !== jobTargetKey(target)) {
			throw new DedaloError('internal.invariant', {
				message: 'media job submit: the claim is not held or names another target',
				coordinates: { claim_id: claim.id },
			});
		}
		return claim.id;
	}

	/** The exclusive refusal: any tier the target occupies is held by someone but `claimId`. */
	private assertTargetFree(target: JobTarget | undefined, claimId: string | null): void {
		if (target === undefined) {
			throw new DedaloError('internal.invariant', {
				message: 'media job submit: an exclusive submit needs a target',
			});
		}
		if (this.occupiedByOther(target, claimId)) {
			throw new DedaloError('media.build_running', {
				message: `media job submit: '${jobTargetKey(target)}' already has a live build`,
				coordinates: { target: jobTargetKey(target) },
			});
		}
	}

	/**
	 * Is a job already live for this exact target? The duplicate-build guard.
	 *
	 * WHY IN MEMORY, when diffusion enforces its equivalent with a DB partial
	 * unique index (src/diffusion/jobs/schema.ts): that queue dispatches to
	 * SEPARATE runner processes, possibly on another host, so only the database
	 * can arbitrate. Media jobs run in-process under one manager, where this
	 * registry IS the arbiter. Not a lesser copy of diffusion's guard — a
	 * different problem.
	 *
	 * THE LIMIT, stated rather than discovered: a SECOND server instance sharing
	 * ../private/processes (a deployment `isStaleLiveRecord` explicitly
	 * contemplates) has its own registry, so THIS question answers for this
	 * instance only — for a generic target the cost is a wasted duplicate encode
	 * whose loser is discarded by the atomic rename, never corruption. The av
	 * build family (`scope: 'component'`, A1-01) does NOT live with that limit:
	 * its claims and exclusive submits also take the cross-process component lock
	 * file (component_lock.ts; `isOccupied` asks it), so an upload on instance B
	 * sees a transcode on instance A — provided both share the processes dir
	 * (engineering/PRODUCTION.md §8.1).
	 *
	 * A held CLAIM (claimTarget) counts as live: an av upload between its check
	 * and its transcode submit occupies the tier exactly as the job will.
	 */
	hasLiveJobForTarget(target: JobTarget): boolean {
		return (this.liveByTarget.get(jobTargetKey(target))?.size ?? 0) > 0;
	}

	/**
	 * Stop this process's live jobs of `kind` on `target`. Asked of the live index, never
	 * of the pfiles: only a job of this process can be stopped, and the PDF upload that
	 * calls this used to parse a month of job files first, blocking every request (RDA-278).
	 */
	stopLiveJobsForTarget(kind: string, target: JobTarget): void {
		for (const id of [...(this.liveByTarget.get(jobTargetKey(target)) ?? [])]) {
			if (this.registry.get(id)?.kind === kind) this.stop(id);
		}
	}

	/**
	 * Would `target` be refused right now? The exclusive guard's own question
	 * (every key it occupies: tier, companion tiers, the component when scoped —
	 * and, scoped, the cross-process component lock of ANOTHER instance), for a
	 * pre-flight that must answer BEFORE it awaits anything. A question, not a
	 * reservation: the answer that holds is the exclusive submit's.
	 */
	isOccupied(target: JobTarget): boolean {
		if (this.occupiedByOther(target, null)) return true;
		if (target.scope !== 'component') return false;
		const context = this.lockContext();
		return (
			componentLockBusy(componentLockKey(target), context) ||
			componentLockBusy(allLangsLockKey(target), context)
		);
	}

	private seedRegistryRecords(): Map<string, JobRecord> {
		const records = new Map<string, JobRecord>();
		for (const record of this.registry.values()) records.set(record.id, record);
		return records;
	}

	/**
	 * One persisted job read into `records`. A pfile that reads as no job (corrupt, or
	 * caught half-written by an instance that does not write atomically) is skipped only
	 * WHILE IT IS THE SAME FILE — same mtime and size, taken before the read. It used to be
	 * indexed as "of no record" for good, so one bad read hid the job from its record's
	 * panel until the server restarted (RDA-343).
	 */
	private async loadPersisted(records: Map<string, JobRecord>, id: string): Promise<void> {
		const stamp = await pfileStamp(id);
		if (stamp !== null && this.unreadablePfiles.get(id) === stamp) return;
		const record = await this.statusAsync(id);
		if (record !== null) {
			records.set(record.id, record);
			this.unreadablePfiles.delete(id);
		} else if (stamp !== null) this.unreadablePfiles.set(id, stamp);
	}

	/**
	 * Every job this process knows about: the in-memory registry FIRST, then the
	 * pfile mirror for ids the registry has evicted or never owned (a previous
	 * process life). Pfile reads go through `status()`, so the lazy reconcile
	 * applies and a job orphaned by a dead server is reported 'interrupted' rather
	 * than eternally 'running'.
	 *
	 * The directory scan is bounded by the 30-day pfile retention the boot sweep
	 * enforces. It runs on a tray load and a widget open, not per frame.
	 */
	private allKnownRecords(keep: (id: string) => boolean = () => true): JobRecord[] {
		const records = this.seedRegistryRecords();
		for (const id of persistedJobIds()) {
			if (records.has(id) || !keep(id)) continue;
			const record = this.status(id);
			if (record !== null) records.set(record.id, record);
		}
		return [...records.values()];
	}

	/** Async sibling of {@link allKnownRecords} (SEC7-139: avoids sync fs on request paths). */
	private async allKnownRecordsAsync(
		keep: (id: string) => boolean | Promise<boolean> = () => true,
		listedIds?: readonly string[],
	): Promise<JobRecord[]> {
		const records = this.seedRegistryRecords();
		const ids = listedIds ?? (await persistedJobIdsAsync());
		for (const id of ids) {
			if (records.has(id) || !(await keep(id))) continue;
			await this.loadPersisted(records, id);
		}
		return [...records.values()];
	}

	/**
	 * The record's jobs, persisted ones included (SEC7-139: one async listing; the index
	 * remembers which record each pfile belongs to). There is no synchronous form: it parsed
	 * a month of job files on the event loop.
	 */
	async jobsForRecordAsync(sectionTipo: string, sectionId: number): Promise<JobRecord[]> {
		const prefix = recordKeyPrefix(sectionTipo, sectionId);
		const index = this.pfileRecordPrefix;
		const keep = (id: string): boolean => {
			const known = index.get(id);
			return known === undefined || known === prefix;
		};
		const listed = await persistedJobIdsAsync();
		const records = await this.allKnownRecordsAsync(keep, listed);
		for (const record of records) {
			index.set(record.id, record.target === undefined ? '' : recordPrefixOfTarget(record.target));
		}
		this.pruneRecordIndex(listed);
		return records.filter((record) =>
			record.target === undefined ? false : jobTargetKey(record.target).startsWith(prefix),
		);
	}

	/** Forget index entries whose pfile left the listing (pruned or expired). */
	private pruneRecordIndex(listedIds: readonly string[]): void {
		const listed = new Set(listedIds);
		for (const id of this.pfileRecordPrefix.keys()) {
			if (!listed.has(id)) this.pfileRecordPrefix.delete(id);
		}
		for (const id of this.unreadablePfiles.keys()) {
			if (!listed.has(id)) this.unreadablePfiles.delete(id);
		}
	}

	jobsForUser(userId: number, since?: number): JobRecord[] {
		const keep = (id: string): boolean => {
			const owner = jobIdOwner(id);
			if (owner !== null && owner !== userId) return false;
			return since === undefined || pfileTouchedSince(id, since);
		};
		return this.allKnownRecords(keep).filter((record) => record.user_id === userId);
	}

	/** Async sibling of {@link jobsForUser} (SEC7-139). */
	async jobsForUserAsync(userId: number, since?: number): Promise<JobRecord[]> {
		const keep = async (id: string): Promise<boolean> => {
			const owner = jobIdOwner(id);
			if (owner !== null && owner !== userId) return false;
			return since === undefined || (await pfileTouchedSinceAsync(id, since));
		};
		return (await this.allKnownRecordsAsync(keep)).filter((record) => record.user_id === userId);
	}

	/**
	 * Acquire a slot IN ONE LANE: resolves `true` when the slot is taken, or
	 * `false` when `signal` aborts while the job is still WAITING — the waiter
	 * leaves the queue at once. A stop of a queued job must end it NOW: left in
	 * the queue it would stay 'queued' (and its submitter's record 'running')
	 * until every job ahead of it finished, holding a place it will never use.
	 */
	private acquire(lane: JobLane, signal: AbortSignal, operator = false): Promise<boolean> {
		const state = this.lanes[lane];
		if (signal.aborted) return Promise.resolve(false);
		if (state.active < this.slotLimit(lane, operator)) {
			state.active += 1;
			if (operator) state.operatorActive += 1;
			return Promise.resolve(true);
		}
		const waiters = operator ? state.operatorQueue : state.queue;
		return new Promise<boolean>((resolve) => {
			const onAbort = (): void => {
				const at = waiters.indexOf(grant);
				if (at !== -1) waiters.splice(at, 1);
				resolve(false);
			};
			// `release` has ALREADY counted the slot as ours when it calls this.
			const grant = (): void => {
				signal.removeEventListener('abort', onAbort);
				resolve(true);
			};
			waiters.push(grant);
			signal.addEventListener('abort', onAbort, { once: true });
		});
	}

	/**
	 * How many slots a job of this class may see taken and still start. An operator:
	 * the budget plus the reserve. Any other job: the budget plus the reserve slots
	 * running operator jobs FILL — an operator job sits in the reserve first, so while
	 * root's update runs the tool work keeps its whole budget (review 2026-12-18: a
	 * plain budget check counted the update against the tools' slots).
	 */
	private slotLimit(lane: JobLane, operator: boolean): number {
		const reserve = RESERVED_OPERATOR_SLOTS[lane];
		const filled = operator ? reserve : Math.min(reserve, this.lanes[lane].operatorActive);
		return this.budgets[lane] + filled;
	}

	/**
	 * Release a slot in one lane and start the next job WAITING ON THAT LANE: an
	 * OPERATOR waiter first (it may take the reserve), else the oldest other waiter
	 * — but only into a budget slot, never into the reserve.
	 */
	private release(lane: JobLane, operator: boolean): void {
		const state = this.lanes[lane];
		state.active -= 1;
		if (operator) state.operatorActive -= 1;
		const next = this.nextWaiter(lane);
		if (next === null) return;
		state.active += 1;
		if (next.operator) state.operatorActive += 1;
		next.grant();
	}

	/** The waiter a freed slot goes to: an OPERATOR first (it may take the reserve), else a tool waiter into a budget slot; null when none may start. */
	private nextWaiter(lane: JobLane): { grant: () => void; operator: boolean } | null {
		const state = this.lanes[lane];
		const operatorGrant =
			state.active < this.slotLimit(lane, true) ? state.operatorQueue.shift() : undefined;
		if (operatorGrant !== undefined) return { grant: operatorGrant, operator: true };
		const toolGrant = state.active < this.slotLimit(lane, false) ? state.queue.shift() : undefined;
		return toolGrant === undefined ? null : { grant: toolGrant, operator: false };
	}

	/** Mark a submit as an OPERATOR job when it may take the lane's reserved slot. */
	private registerOperatorClass(id: string, meta: JobSubmitMeta): void {
		if (this.takesOperatorSlot(meta)) this.operatorJobs.add(id);
	}

	/**
	 * Whether a submit may take the lane's reserved operator slot: its door declared
	 * `operatorSlot`, its owner IS the superuser, and the lane reserves one.
	 */
	private takesOperatorSlot(meta: JobSubmitMeta): boolean {
		return (
			meta.operatorSlot === true &&
			meta.userId === SUPERUSER_ID &&
			RESERVED_OPERATOR_SLOTS[meta.lane] > 0
		);
	}

	/**
	 * The owner's LIVE (queued or running) jobs on one lane IN THIS PROCESS — what a
	 * per-user admission counts (tools/background.ts, RCZ-142). Synchronous, from
	 * the registry: called in the same step as the submit it admits, nothing
	 * interleaves.
	 */
	liveJobCount(lane: JobLane, userId: number): number {
		let count = 0;
		for (const record of this.registry.values()) {
			if (record.lane === lane && record.user_id === userId && isLiveStatus(record.status)) {
				count += 1;
			}
		}
		return count;
	}

	/** Note a job that adopted an upload's claim (requestedMediaQueueDepth reads it). */
	private registerAdopted(record: JobRecord, meta: JobSubmitMeta): void {
		if (meta.claim !== undefined) this.adoptedJobs.add(record);
	}

	/** The media jobs WAITING that a caller asked for: an upload's own transcode is not one. */
	private requestedMediaQueueDepth(): number {
		let adopted = 0;
		for (const record of this.registry.values()) {
			if (record.status === 'queued' && this.adoptedJobs.has(record)) adopted += 1;
		}
		return Math.max(0, this.lanes.media.queue.length - adopted);
	}

	/**
	 * Per-lane {active, queued, max} — what /api/v1/counters publishes. The
	 * in-process twin of the diffusion queue's depth: a boolean "has headroom"
	 * could not tell an operator WHICH work is backed up, which is the only
	 * question worth asking of a saturated box.
	 */
	laneDepths(): Record<JobLane, JobLaneDepth> {
		const depths = {} as Record<JobLane, JobLaneDepth>;
		for (const lane of JOB_LANES) {
			const state = this.lanes[lane];
			const reserved = RESERVED_OPERATOR_SLOTS[lane];
			depths[lane] = {
				active: state.active,
				queued: state.queue.length + state.operatorQueue.length,
				max: this.budgets[lane],
				...(reserved > 0 ? { reserved } : {}),
			};
		}
		return depths;
	}

	/**
	 * Submit a job. Returns the record immediately (status 'queued'); the worker
	 * runs under the concurrency cap OF ITS LANE. Poll `status(id)` for
	 * progress/completion. `meta.userId` stamps the owner — REQUIRED for any job
	 * whose payload is user data, because the status stream authorizes the poll
	 * against it. `meta.lane` is REQUIRED and has no default: a lane that could be
	 * omitted would be a lane inferred, and an inferred class is how a new job
	 * silently spends another kind of work's budget.
	 */
	private assertMediaLaneCapacity(meta: JobSubmitMeta): void {
		if (!isCappedMediaRequest(meta)) return;
		const queued = this.requestedMediaQueueDepth();
		if (queued >= MAX_MEDIA_QUEUE_DEPTH) {
			throw new DedaloError('rate.limited', {
				details: { limit: MAX_MEDIA_QUEUE_DEPTH },
				coordinates: {
					lane: 'media',
					reason: 'queue_full',
					queued,
					limit: MAX_MEDIA_QUEUE_DEPTH,
				},
			});
		}
		if (typeof meta.userId !== 'number') return;
		const live = this.liveJobCount('media', meta.userId);
		if (live < MAX_MEDIA_JOBS_PER_USER) return;
		throw new DedaloError('rate.limited', {
			details: { limit: MAX_MEDIA_JOBS_PER_USER },
			coordinates: {
				lane: 'media',
				reason: 'per_user_cap',
				user_id: meta.userId,
				live,
				limit: MAX_MEDIA_JOBS_PER_USER,
			},
		});
	}

	submit(kind: string, worker: JobWorker, meta: JobSubmitMeta): JobRecord {
		assertNotReadOnlyRequest('MediaJobManager.submit');
		assertMaintenanceOwner(kind, meta);
		// SEC7-035: bound media lane queue depth and per-user live jobs for non-superusers.
		this.assertMediaLaneCapacity(meta);
		// The id first (a refused submit spends one counter value, nothing else),
		// so the component lock is taken under the job's own name. Then, before
		// anything is registered: a refusal here leaves no trace.
		const id = this.nextId(kind, meta.userId ?? null);
		this.admitTargeted(meta, id);
		// The worker's identity, read NOW — the request's synchronous flow is the
		// only moment it is the submitter's (JobRunScope).
		const scope = captureJobRunScope(id);
		const now = this.clock();
		const record: JobRecord = {
			id,
			kind,
			lane: meta.lane,
			deadline_ms: Math.max(0, Math.trunc(meta.deadlineMs ?? this.deadlinesMs[meta.lane])),
			pid: null,
			owner_pid: process.pid,
			owner_host: HOST_ID,
			owner_instance: this.instance,
			user_id: meta.userId ?? null,
			status: 'queued',
			progress: null,
			target: meta.target,
			data: null,
			errors: [],
			startedAt: now,
			updatedAt: now,
			startedAtWall: Date.now(),
		};
		this.registry.set(id, record);
		this.armPfileBeat();
		this.indexLive(record);
		// The terminal callback is stored HERE, in submit's own body: the RCY-239 census
		// (mcp_stdio_write_hooks_native) derives submit's slot from this store.
		if (meta.onTerminal !== undefined) this.terminalCallbacks.set(id, meta.onTerminal);
		this.registerOperatorClass(id, meta);
		this.registerAdopted(record, meta);
		const controller = new AbortController();
		this.controllers.set(id, controller);
		try {
			this.commit(record);
		} catch (error) {
			// ATOMIC SUBMIT: the only throw here is the armed seam's processes-dir
			// refusal (persist). The job never existed — undo EVERY registration, or
			// a phantom 'queued' record would hold its target forever
			// (hasLiveJobForTarget true, no worker to end it). No onTerminal: the
			// caller gets the throw instead. Gate: test_media_root_tripwire RULE 8.
			this.registry.delete(id);
			this.unindexLive(record);
			this.terminalCallbacks.delete(id);
			this.operatorJobs.delete(id);
			this.controllers.delete(id);
			throw error;
		}

		// DETACHED: submit() is called synchronously from a request handler, so the
		// worker would otherwise inherit that request's AsyncLocalStorage stores —
		// including a `withTransaction` handle the request expires (S2-14) long
		// before a transcode ends. A job outlives its submitter, so it must own no
		// part of the submitter's connection state; its queries go to the pool.
		// Its request identity is not inherited either: runWorker enters the
		// job-owned `scope` captured above.
		void runDetachedFromTransaction(() => this.run(record, worker, controller, scope));
		return record;
	}

	private async run(
		record: JobRecord,
		worker: JobWorker,
		controller: AbortController,
		scope: JobRunScope,
	): Promise<void> {
		const operator = this.operatorJobs.has(record.id);
		const acquired = await this.acquire(record.lane, controller.signal, operator);
		if (!acquired || controller.signal.aborted) {
			this.operatorJobs.delete(record.id);
			this.endNeverStarted(record, acquired, controller.signal, operator);
			return;
		}
		record.status = 'running';
		record.updatedAt = this.clock();
		this.commit(record);
		// THE DEADLINE IS ARMED HERE, not at submit: a job that waited behind a full
		// lane must not be killed for having waited (the clock decision, header).
		this.armDeadline(record, controller);
		this.activeWorkers.add(record.id);
		try {
			const result = await this.runWorker(
				record,
				controller,
				worker,
				{
					onProgress: (percent: number) => {
						record.progress = Math.max(0, Math.min(100, Math.round(percent)));
						record.updatedAt = this.clock();
						this.commit(record);
					},
					onData: (data: unknown) => {
						record.data = data;
						record.updatedAt = this.clock();
						this.commit(record);
					},
					signal: controller.signal,
					jobId: record.id,
				},
				scope,
			);
			this.activeWorkers.delete(record.id);
			record.data = result;
			this.finish(record, abortedStatus(controller.signal) ?? 'done');
		} catch (error) {
			this.activeWorkers.delete(record.id);
			this.failRun(record, error, controller.signal);
		} finally {
			this.activeWorkers.delete(record.id);
			this.clearDeadline(record.id);
			this.operatorJobs.delete(record.id);
			this.release(record.lane, operator);
			// THE SETTLE: a component held past a deadline is released here (L4).
			this.unindexLive(record);
		}
	}

	/**
	 * The worker THREW: the frame gets what the disclosure ladder allows
	 * (recordFailure — see JobRecord.errors / .error), the log line the full
	 * (log-only) message.
	 */
	private failRun(record: JobRecord, error: unknown, signal: AbortSignal): void {
		const status = abortedStatus(signal) ?? 'error';
		if (isLiveStatus(record.status)) recordFailure(record, error, status === 'stopped');
		this.finish(record, status, error instanceof Error ? error.message : String(error));
	}

	/**
	 * NEVER STARTED: stopped (or interrupted) while waiting for its slot. The
	 * worker does not run; the terminal transition (and its onTerminal callback)
	 * happens NOW, not when the lane would have freed. `acquired` = the slot was
	 * granted in the same tick the stop landed, so it is handed straight on.
	 *
	 * The FRAME says nothing beyond `stopped`: no errors[] line. Nothing went
	 * wrong, and every frame consumer reads a line as a failure
	 * (update_code_phases resolve_final_frame; the pre-lane wire served
	 * `errors: []` here too). The operator log gets the line instead.
	 */
	private endNeverStarted(
		record: JobRecord,
		acquired: boolean,
		signal: AbortSignal,
		operator: boolean,
	): void {
		if (isLiveStatus(record.status)) {
			console.log(
				`[media jobs] job ${record.id} (${record.kind}, lane ${record.lane}) stopped before it started (was queued)`,
			);
		}
		// A hold lost while queued FAILS the job ('error'); any other abort is a stop.
		this.finish(record, abortedStatus(signal) ?? 'stopped');
		if (acquired) this.release(record.lane, operator);
	}

	/**
	 * Run the worker INSIDE the job's own scopes, opened here, once, rather than
	 * threaded through every provider signature:
	 *   - its REQUEST IDENTITY (`scope`, captured at submit — JobRunScope): the
	 *     request context and the two langs are ENTERED here, whatever scope the
	 *     caller of this method happens to run in, so the worker reads the
	 *     submitter's langs and principal and its own request id / refusal log
	 *     however the manager comes to schedule it;
	 *   - its CANCELLATION scope (media/job_scope.ts), so an awaited outbound call
	 *     three frames down aborts with the job instead of outliving it holding a
	 *     socket.
	 *
	 * PROTECTED, not private, as a TEST SEAM: the gate subclasses the manager and
	 * calls `super.runWorker` from inside a FOREIGN scope — the shape of a future
	 * dispatcher / pool refactor — and the worker must still see its own pin
	 * (test/unit/media_jobs_reconcile.test.ts).
	 */
	protected runWorker(
		record: JobRecord,
		controller: AbortController,
		worker: JobWorker,
		ctx: Parameters<JobWorker>[0],
		scope: JobRunScope,
	): Promise<unknown> {
		return runWithRequestContext(scope.context, () =>
			runWithRequestLangs(scope.langs, () =>
				runAsBackgroundJob(controller.signal, () =>
					runWithJobHold(
						() => this.assertHolds(record),
						() => worker(ctx),
					),
				),
			),
		);
	}

	/**
	 * Arm the per-job deadline. On expiry: abort (which cancels awaited outbound
	 * work through the ambient scope) and mark the record terminal — but do NOT
	 * release the lane slot, which stays held until the worker actually settles.
	 * A worker still unsettled after the grace bumps `job_deadline_lane_held`.
	 */
	private armDeadline(record: JobRecord, controller: AbortController): void {
		if (record.deadline_ms <= 0) return;
		const expire = (): void => {
			clearTimeout(this.deadlineTimers.get(record.id));
			this.deadlineTimers.delete(record.id);
			if (!isLiveStatus(record.status)) return;
			incrementCounter('job_deadline_fired');
			record.errors.push(
				`deadline: exceeded ${record.deadline_ms} ms in lane '${record.lane}' — aborted`,
			);
			controller.abort(jobAbortReason({ cause: 'deadline', limitMs: record.deadline_ms }));
			this.finish(record, 'stopped');
			console.error(
				`[media jobs] job ${record.id} (${record.kind}, lane ${record.lane}) exceeded its ${record.deadline_ms} ms deadline — aborted`,
			);
			const grace = setTimeout(() => {
				// The worker never settled: its lane slot is STILL held. Say so.
				incrementCounter('job_deadline_lane_held');
				console.error(
					`[media jobs] job ${record.id} still holds a '${record.lane}' slot ${JOB_DEADLINE_SETTLE_GRACE_MS} ms after its deadline abort`,
				);
			}, JOB_DEADLINE_SETTLE_GRACE_MS);
			unrefTimer(grace);
			this.deadlineTimers.set(`${record.id}::grace`, grace);
		};
		this.armDeadlineTimer(record.id, record.deadline_ms, expire);
		this.deadlineExpiries.set(record.id, expire);
	}

	/**
	 * Run `expire` after `leftMs`. A delay past setTimeout's range fires AT ONCE, so a deadline
	 * of 25 days or more stopped every job as it started (RDA-1356): it is walked in steps.
	 */
	private armDeadlineTimer(id: string, leftMs: number, expire: () => void): void {
		const step = Math.min(leftMs, MAX_TIMER_MS);
		const timer = setTimeout(
			step < leftMs ? () => this.armDeadlineTimer(id, leftMs - step, expire) : expire,
			step,
		);
		unrefTimer(timer);
		this.deadlineTimers.set(id, timer);
	}

	/**
	 * Fire a job's ARMED deadline now — public as the gates' deterministic tick
	 * (like heartbeatNow): a gate drives the expiry instead of racing a short
	 * real timer. False when no deadline is armed (none, already fired, settled).
	 */
	deadlineNow(jobId: string): boolean {
		const expire = this.deadlineExpiries.get(jobId);
		if (expire === undefined) return false;
		expire();
		return true;
	}

	/** Disarm a job's deadline (and its held-lane grace) — called on every settle. */
	private clearDeadline(id: string): void {
		this.deadlineExpiries.delete(id);
		for (const key of [id, `${id}::grace`]) {
			const timer = this.deadlineTimers.get(key);
			if (timer !== undefined) {
				clearTimeout(timer);
				this.deadlineTimers.delete(key);
			}
		}
	}

	private finish(record: JobRecord, status: JobStatus, logDetail?: string): void {
		// IDEMPOTENT. A deadline finishes the record the moment it fires; the worker
		// settles afterwards and calls in again. The FIRST terminal transition is
		// the true one — a second would overwrite 'stopped' with 'error' (the abort
		// exception) and tell the operator the wrong story about why the job ended.
		if (!isLiveStatus(record.status)) return;
		this.clearDeadline(record.id);
		record.status = status;
		record.progress = status === 'done' ? 100 : record.progress;
		record.updatedAt = this.clock();
		record.finishedAtWall = Date.now();
		// Out of the live index BEFORE the frame is published: a subscriber woken by
		// the terminal commit may immediately re-submit the same target (the panel's
		// retry), and it must not be refused by the job that just ended. (A
		// component-scoped job still RUNNING past a deadline keeps it — L4.)
		this.unindexAtTerminal(record);
		// The TERMINAL frame: subscribers see is_running:false and close their
		// stream. Committed before the subscriber set is dropped below.
		this.commit(record);
		this.subscribers.delete(record.id);
		this.controllers.delete(record.id);
		// Terminal visibility (audit S2-15/DEC-22 mandatory logging): a failed or
		// interrupted job must never be memory-only news nobody polls.
		logFailedTerminal(record, status, logDetail);
		this.notifyTerminal(record);
		// Bounded registry (S3-62): evict terminal records after a grace period —
		// status() falls back to the pfile mirror, so nothing observable changes.
		// `unrefTimer` (the shared helper the deadline timers use) instead of an
		// inlined `typeof … .unref` test: the same guard written twice is the same
		// rule with two chances to drift.
		unrefTimer(setTimeout(() => this.registry.delete(record.id), TERMINAL_EVICT_AFTER_MS));
		this.pruneWhileRunning();
	}

	/** The runtime prune (RCY-294), at most every PFILE_PRUNE_EVERY_MS per manager. */
	private pruneWhileRunning(): void {
		const now = Date.now();
		if (now - this.lastPruneAt < PFILE_PRUNE_EVERY_MS) return;
		this.lastPruneAt = now;
		// Fire and forget: best effort, never rejects (every read is caught per file).
		void pruneExpiredTerminalPfiles(now);
	}

	/** Arm the live-pfile beat (unref'd: never keeps the process up). */
	private armPfileBeat(): void {
		if (this.pfileBeat !== null || this.pfileBeatMs <= 0) return;
		this.pfileBeat = setInterval(() => this.beatPfilesNow(), this.pfileBeatMs);
		this.pfileBeat.unref?.();
	}

	/**
	 * One live-pfile beat (the interval's tick; public as the gates' tick): touch the
	 * pfile of every job of ours still live, so a reader elsewhere sees it alive
	 * (RCY-120) and the activity read's recency window keeps it (RCY-294). Disarms
	 * itself once nothing is live. Best effort: a beat that fails is the next one's.
	 */
	beatPfilesNow(): void {
		const now = new Date();
		let live = 0;
		const stopMarks = new Map<number, number | null>();
		for (const record of this.registry.values()) {
			if (!isLiveStatus(record.status)) continue;
			live += 1;
			this.honourStopMark(record, stopMarks);
			try {
				utimesSync(jobFilePath(record.id), now, now);
			} catch {
				// a missing mirror is re-written by the next commit
			}
		}
		if (live === 0 && this.pfileBeat !== null) {
			clearInterval(this.pfileBeat);
			this.pfileBeat = null;
		}
	}

	/** Stop a job started before its owner's stop mark ({@link stopJobsOfUser}). `marks`: one read per user and beat. */
	private honourStopMark(record: JobRecord, marks: Map<number, number | null>): void {
		const owner = record.user_id;
		if (typeof owner !== 'number') return;
		if (!marks.has(owner)) marks.set(owner, userStopMark(owner));
		if (isStartedBefore(record, marks.get(owner))) this.stop(record.id);
	}

	/** Fire (once) and drop the submit site's onTerminal callback. */
	private notifyTerminal(record: JobRecord): void {
		const callback = this.terminalCallbacks.get(record.id);
		if (callback === undefined) return;
		this.terminalCallbacks.delete(record.id);
		try {
			callback(record);
		} catch (error) {
			console.error(`[media jobs] onTerminal callback of job ${record.id} threw`, error);
		}
	}

	/** Async sibling of {@link status} (SEC7-139: avoids sync fs on request paths). */
	async statusAsync(id: string): Promise<JobRecord | null> {
		if (!isJobId(id)) return null;
		const record = this.registry.get(id);
		if (record) return record;
		const file = jobFilePath(id);
		try {
			const raw = await readFile(file, 'utf-8');
			const decoded: unknown = JSON.parse(raw);
			if (!isPersistedJobRecord(decoded)) return null;
			const st = await stat(file);
			if (isStaleLiveRecord(decoded, st.mtimeMs)) {
				decoded.status = 'interrupted';
				decoded.errors.push('interrupted: owning server process died (lazy reconcile)');
				await replaceFile(file, JSON.stringify(decoded));
				emit({
					severity: 'error',
					subsystem: 'media.jobs',
					event: 'lazy_reconcile_interrupted',
					fields: { job_id: decoded.id, kind: decoded.kind },
				});
			}
			return decoded;
		} catch {
			// swallow:probe missing, unreadable, or corrupt job file reads as unknown job
			return null;
		}
	}

	/** Current record, or null (in-memory first, then the pfile mirror). */
	status(id: string): JobRecord | null {
		// Caller input (RCD-15): a path-shaped id is no job — the same answer an
		// unknown id gets, before it can become a path (no oracle, no write).
		if (!isJobId(id)) return null;
		const record = this.registry.get(id);
		if (record) return record;
		const file = jobFilePath(id);
		if (existsSync(file)) {
			try {
				const persisted = JSON.parse(readFileSync(file, 'utf-8')) as JobRecord;
				// Lazy reconcile (audit S2-15): a registry miss on a 'running' pfile
				// means the owning process life is over — a dead job must not report
				// is_running:true forever. Flip, persist, log; the caller sees truth.
				if (isStaleLiveRecord(persisted, statSync(file).mtimeMs)) {
					persisted.status = 'interrupted';
					persisted.errors.push('interrupted: owning server process died (lazy reconcile)');
					replaceFileSync(file, JSON.stringify(persisted));
					console.error(
						`[media jobs] reconcile: job ${persisted.id} (${persisted.kind}) was 'running' under a dead process — marked interrupted`,
					);
				}
				return persisted;
			} catch {
				return null;
			}
		}
		return null;
	}

	/**
	 * Graceful-shutdown hook (audit S2-17): abort every live job and mark its
	 * record 'interrupted' in the pfile so post-restart polls see the truth.
	 * Returns the interrupted job ids.
	 */
	interruptLive(reason: string): string[] {
		const interrupted: string[] = [];
		for (const record of this.registry.values()) {
			if (!isLiveStatus(record.status)) continue;
			this.controllers.get(record.id)?.abort(jobAbortReason({ cause: 'shutdown' }));
			this.clearDeadline(record.id);
			record.status = 'interrupted';
			record.errors.push(`interrupted: ${reason}`);
			record.updatedAt = this.clock();
			record.finishedAtWall = Date.now();
			this.unindexLive(record);
			this.commit(record);
			this.subscribers.delete(record.id);
			this.controllers.delete(record.id);
			this.notifyTerminal(record);
			interrupted.push(record.id);
		}
		// Held claims own lock FILES too (L3): a shutdown between an upload's claim
		// and its transcode must not leave the component locked for the fleet.
		for (const claimId of [...this.claims.keys()]) this.releaseClaim(claimId);
		this.disarmHeartbeat();
		this.beatPfilesNow(); // nothing live any more: disarms
		return interrupted;
	}

	/** The client SSE status frame for a job. */
	frame(id: string): JobStatusFrame | null {
		const record = this.status(id);
		if (record === null) return null;
		return frameOf(record);
	}

	/**
	 * The owner user id stamped on a job (TOOLS-09 owner-scoping): a number when
	 * owned, null when the job carries no user data, or undefined when the id is
	 * unknown. The job id is PREDICTABLE (<kind>_u<owner>_<instance>_<counter>), so status callers must
	 * confirm ownership rather than treat the id as an unguessable capability.
	 */
	ownerOf(id: string): number | null | undefined {
		const record = this.status(id);
		return record === null ? undefined : (record.user_id ?? null);
	}

	/** Request cancellation. Returns true when the job was live. */
	stop(id: string): boolean {
		const controller = this.controllers.get(id);
		if (controller === undefined) return false;
		controller.abort(jobAbortReason({ cause: 'stop' }));
		return true;
	}

	/**
	 * Stop EVERY live job of one account: its access was revoked (security/revocation.ts,
	 * RDA-915). Same cooperative cancel as {@link stop}: what a job committed stays. The jobs
	 * of this process are told now; the mark reaches those of another process sharing the
	 * processes dir at its next beat (JOB_PFILE_BEAT_MS). Returns how many of this process.
	 */
	stopJobsOfUser(userId: number): number {
		const live = [...this.registry.values()].filter(
			(record) =>
				record.user_id === userId && this.controllers.get(record.id)?.signal.aborted === false,
		);
		for (const record of live) this.stop(record.id);
		replaceFileSync(userStopMarkPath(userId), String(Date.now()));
		return live.length;
	}

	/**
	 * Whether a slot is free in ONE lane (PHP get_server_ready_status equivalent).
	 * Defaults to `media` — the lane that question was always about — rather than
	 * to "any lane", which would answer true while the asked-about work is queued.
	 */
	hasHeadroom(lane: JobLane = 'media'): boolean {
		return this.lanes[lane].active < this.slotLimit(lane, false);
	}
}

/** `unref` a timer when the runtime supports it (a job timer must not hold the process). */
function unrefTimer(timer: ReturnType<typeof setTimeout>): void {
	if (typeof (timer as { unref?: () => void }).unref === 'function') {
		(timer as unknown as { unref: () => void }).unref();
	}
}

/** The process-wide media job manager (single instance per server). */
export const mediaJobs = new MediaJobManager({
	budgets: {
		// readEnv, NOT process.env: keeps ../private/.env — the documented config
		// home — working for these keys (audit S2-21; the runtime-reproduced trap).
		// DEDALO_MEDIA_JOB_CONCURRENCY is UNCHANGED and un-renamed: it was always
		// the media budget, and it keeps being exactly that.
		media: laneBudgetFromEnv('DEDALO_MEDIA_JOB_CONCURRENCY', 'media'),
		transcription: laneBudgetFromEnv('DEDALO_JOB_LANE_TRANSCRIPTION_CONCURRENCY', 'transcription'),
		rag: laneBudgetFromEnv('DEDALO_JOB_LANE_RAG_CONCURRENCY', 'rag'),
		maintenance: laneBudgetFromEnv('DEDALO_JOB_LANE_MAINTENANCE_CONCURRENCY', 'maintenance'),
		export: laneBudgetFromEnv('DEDALO_JOB_LANE_EXPORT_CONCURRENCY', 'export'),
		export_file: laneBudgetFromEnv('DEDALO_JOB_LANE_EXPORT_FILE_CONCURRENCY', 'export_file'),
	},
	deadlinesMs: laneDeadlines('configured'),
});
