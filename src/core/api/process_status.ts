/**
 * dd_utils_api::get_process_status — the background-process status SSE stream
 * (PHP class.dd_utils_api.php::get_process_status; audit S2-15/DEC-22(a) +
 * S2-35 — the wire the copied client already speaks and the port had left
 * unmounted).
 *
 * CLIENT CONTRACT (common.js update_process_status → data_manager.request_stream
 * → read_stream): POST body `{dd_api:'dd_utils_api', action:'get_process_status',
 * update_rate, options:{pid, pfile}}`; response is an SSE-framed stream of JSON
 * frames `{pid, pfile, is_running, data, errors, total_time}` — the exact
 * JobStatusFrame shape core/media/jobs.ts persists (render_common.js SSE shape).
 * Framing matches the old engines: "data:\n{json}" right-padded to 16 KiB
 * (proxy flush workaround), terminated "\n\n" (the client's
 * create_sse_frame_parser cuts frames there).
 *
 * SOURCE OF TRUTH: the pfile registry under the TS processes dir
 * (../private/processes) via mediaJobs.frame() — which applies the lazy
 * dead-owner reconcile (S2-15), so a crashed job streams ONE terminal
 * 'interrupted' frame instead of spinning forever. Consumers today: the AV
 * transcode jobs and the make_backup widget's pg_dump record (backup.ts).
 *
 * SECURITY: session-gated by the dispatcher (auth + CSRF ran in front — the
 * client stream sends X-Dedalo-Csrf-Token). The pfile option is reduced to a
 * validated job-id BASENAME (no separators, no dot-dot) so the stream can only
 * ever read job records inside the processes dir — never arbitrary files.
 * OWNERSHIP (job_stream.ts mayStreamJob — the one rule): a job record that
 * carries a `user_id` streams and stops ONLY for its owner or a global admin;
 * any other caller gets the same terminal not-found frame as an absent job (no
 * existence oracle). An owned job's frames may carry its owner's payload (a
 * tool or import run). Every maintenance-lane job is owner-mandatory (RCX-140);
 * only an UNOWNED media-lane job is open to any session, and its frames carry
 * operational shape only (progress, state), never record data.
 * THE RIGHT IS ASKED AGAIN BEFORE EVERY FRAME (RDA-121, job_stream.ts
 * createSessionValidator — the one rule of both job wires): a dead session or a
 * maintenance mode that began ends the stream on the typed refusal frame, with nothing
 * of the job. This wire has no `reconnect` hand-over: its clients (common.js
 * update_process_status and the tools that read it themselves) take the end of the
 * stream as the end of the job, so it lives as long as job, session and client do.
 */

import type { Rqo } from '../concepts/rqo.ts';
import { ok } from '../errors/convert.ts';
import { DedaloError } from '../errors/dedalo_error.ts';
import { reportDegraded } from '../errors/swallow.ts';
import { type JobStatusFrame, mediaJobs } from '../media/jobs.ts';
import type { Principal } from '../security/permissions.ts';
import {
	createSessionValidator,
	encodeSseChunk,
	JOB_ID_PATTERN,
	mayStreamJob,
	readerIsBehind,
	refusalFrame,
	SSE_HEADERS,
	type StreamRefusal,
	terminalStream,
} from './job_stream.ts';
import { type ApiResult, streamResult } from './response.ts';
import { jobStreamSlots } from './stream_slots.ts';

/**
 * Reduce the client-supplied pfile (PHP: a filename relative to the process
 * path) to the job id, refusing anything that is not a plain basename.
 */
function jobIdFromPfile(pfile: string): string | null {
	if (pfile.includes('/') || pfile.includes('\\') || pfile.includes('..')) return null;
	const id = pfile.endsWith('.json') ? pfile.slice(0, -'.json'.length) : pfile;
	return JOB_ID_PATTERN.test(id) ? id : null;
}

/** Poll cadence clamp (client default 1000ms). */
function clampUpdateRate(value: unknown): number {
	const rate = Number(value ?? 1000) || 1000;
	return Math.min(10000, Math.max(250, rate));
}

/** Frame for a job id, or the terminal not-found frame (a vanished pfile must
 * end the stream, not error it — the client renders errors from the frame). */
function frameFor(id: string, pfile: string): JobStatusFrame | Record<string, unknown> {
	const frame = mediaJobs.frame(id);
	if (frame !== null) return frame;
	return {
		pid: null,
		pfile,
		is_running: false,
		data: { msg: `Error: process '${pfile}' not found` },
		errors: ['process file not found'],
		total_time: 0,
	};
}

/** One poll stream's inputs. */
interface PollPlan {
	readonly id: string;
	readonly pfile: string;
	readonly updateRate: number;
	readonly sessionRefusal: () => StreamRefusal | null;
	/** The client left: the stream was cancelled or its request aborted. */
	readonly gone: () => boolean;
}

/** The frame of one tick: the caller's refusal, or the job's current state. */
function pollFrame(plan: PollPlan): Record<string, unknown> {
	const refusal = plan.sessionRefusal();
	return refusal === null
		? { ...frameFor(plan.id, plan.pfile) }
		: { ...refusalFrame(plan.id, refusal), pid: null, pfile: plan.pfile };
}

/**
 * Push a frame per tick until a terminal one, or until the client is gone. A progress
 * frame is skipped while the client has not taken the last one (readerIsBehind): the
 * next tick sends the state of then.
 */
async function pushFrames(
	controller: ReadableStreamDefaultController<Uint8Array>,
	plan: PollPlan,
): Promise<void> {
	while (!plan.gone()) {
		const frame = pollFrame(plan);
		const last = frame.is_running !== true;
		try {
			if (last || !readerIsBehind(controller)) controller.enqueue(encodeSseChunk(frame));
		} catch {
			// swallow:cleanup client went away mid-enqueue; stream ends cleanly
			return;
		}
		if (last) return;
		await Bun.sleep(plan.updateRate);
	}
}

/** The one terminal frame of a request that names no job this caller may follow. */
function errorStream(
	pfile: string,
	msg: string,
	{ errors }: { errors: string[] },
): { terminal: ApiResult } {
	return {
		terminal: terminalStream({
			pid: null,
			pfile,
			is_running: false,
			data: { msg },
			errors,
			total_time: 0,
		}),
	};
}

/** The job a poll asks for, or the terminal frame that refuses it. */
function polledJob(
	options: { pid?: unknown; pfile?: unknown },
	principal: Principal,
): { id: string; pfile: string } | { terminal: ApiResult } {
	const pfile = typeof options.pfile === 'string' ? options.pfile : '';
	if (pfile === '' || options.pid === undefined || options.pid === null) {
		// PHP: 'Error: pfile and pid are mandatory' — as a terminal SSE frame.
		return errorStream(pfile, 'Error: pfile and pid are mandatory', {
			errors: ['Error: pfile and pid are mandatory'],
		});
	}
	const id = jobIdFromPfile(pfile);
	if (id === null) return errorStream(pfile, 'Error: invalid pfile', { errors: ['invalid pfile'] });
	// Ownership (fail-closed): refuse BEFORE the first frame, and answer exactly as
	// a missing job would — no existence oracle for another user's job id.
	const record = mediaJobs.status(id);
	if (record !== null && !mayStreamJob(record, principal)) {
		return errorStream(pfile, `Error: process '${pfile}' not found`, {
			errors: ['process file not found'],
		});
	}
	return { id, pfile };
}

/**
 * The dispatch handler body (auth/CSRF already enforced by dispatchRqo).
 * Emits one frame immediately, then every `update_rate` ms until the job is
 * terminal, the caller loses the right to it, or the client disconnects.
 */
export function getUtilsProcessStatus(
	rqo: Rqo,
	principal: Principal,
	caller: PollCaller = {},
): ApiResult {
	const options = (rqo.options ?? {}) as { pid?: unknown; pfile?: unknown; snapshot?: unknown };
	const job = polledJob(options, principal);
	if ('terminal' in job) return job.terminal;
	// One frame and no slot: a job that ended (or is unknown), and a client past the cap.
	const now = frameFor(job.id, job.pfile);
	if (options.snapshot === true || now.is_running !== true) return terminalStream({ ...now });
	return pollStream({ ...job, updateRate: clampUpdateRate(rqo.update_rate) }, principal, caller);
}

/** Whose stream it is: what is asked again before every frame. */
interface PollCaller {
	sessionToken?: string | null;
	clientSignal?: AbortSignal;
}

/** The stream of an admitted poll. */
function pollStream(
	job: Pick<PollPlan, 'id' | 'pfile' | 'updateRate'>,
	principal: Principal,
	caller: PollCaller,
): ApiResult {
	const release = jobStreamSlots.admit(principal.userId);
	let cancelled = false;
	const plan: PollPlan = {
		...job,
		sessionRefusal: createSessionValidator(principal, caller.sessionToken ?? null),
		gone: () => cancelled || caller.clientSignal?.aborted === true,
	};
	const stream = new ReadableStream<Uint8Array>({
		async start(controller) {
			try {
				await pushFrames(controller, plan);
			} catch (error) {
				// A check that cannot be made fails closed: no frame, the stream ends.
				reportDegraded('job_stream', 'session_check_failed', error);
			}
			release();
			try {
				controller.close();
			} catch {
				// swallow:cleanup stream controller already closed or errored
			}
		},
		cancel() {
			cancelled = true;
			release();
		},
	});
	return streamResult(stream, { ...SSE_HEADERS });
}

/**
 * Stop a background job (PHP dd_utils_api::stop_process — the wire the copied
 * client's generic Stop button has ALWAYS posted; it 400'd until this handler
 * existed, WC-043). `options: {pid, pfile}` — the same handle pair the status
 * stream uses; the job id is the pfile basename. Aborts the job's controller
 * (MediaJobManager.stop): the handler observes `signal.aborted` at its next
 * loop boundary and returns a partial summary — never a mid-write kill.
 *
 * Fail-closed and oracle-free: an unknown, terminal, or FOREIGN job answers the
 * same `resource.not_found` refusal — a guessable job id must not reveal existence.
 */
export function stopUtilsProcess(rqo: Rqo, principal: Principal, requestId: string): ApiResult {
	const options = (rqo.options ?? {}) as { pid?: unknown; pfile?: unknown };
	const pfile = typeof options.pfile === 'string' ? options.pfile : '';
	const id = pfile !== '' ? jobIdFromPfile(pfile) : null;
	if (id === null) {
		throw new DedaloError('request.invalid_options', {
			publicMessage: 'options.pfile must be a valid job id',
		});
	}
	// ONE refusal for unknown / terminal / FOREIGN: `resource.not_found` (404).
	// A guessable job id must not reveal existence — same code, same status,
	// whichever of the three it is (isStoppable collapses them deliberately).
	if (!isStoppable(mediaJobs.status(id), principal)) {
		throw new DedaloError('resource.not_found', {
			message: `stop_process: process '${pfile}' is not running`,
			coordinates: { job_id: id },
		});
	}
	mediaJobs.stop(id);
	return { status: 200, body: ok(true, { requestId }) };
}

/**
 * May THIS caller stop THIS job? Unknown, foreign and already-terminal all
 * answer false — one predicate, so the caller has one refusal and cannot tell
 * the three apart (fail-closed, oracle-free).
 */
function isStoppable(record: ReturnType<typeof mediaJobs.status>, principal: Principal): boolean {
	if (record === null) return false;
	if (!mayStreamJob(record, principal)) return false;
	return record.status === 'running' || record.status === 'queued';
}
