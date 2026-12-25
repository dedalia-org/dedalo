/**
 * JOB EVENT STREAM — the native (push) status wire for in-process jobs, plus the
 * SSE primitives the legacy poll wire (process_status.ts) shares with it.
 *
 * WHY A SECOND WIRE. `dd_utils_api::get_process_status` is a faithful port of a
 * PHP workaround: PHP forked a detached CLI child that could not talk to the web
 * request, so the child wrote a JSON "process file" and the web layer TAILED it
 * on a timer. The client therefore identifies a job by `{pid, pfile}` and the
 * server re-reads a file every `update_rate` ms. In Bun the job runs inside the
 * process that is serving the stream — there is an object in memory. So here the
 * consumer SUBSCRIBES (core/media/jobs.ts `subscribe`) and every state change is
 * pushed the instant it happens: no timer, no re-read, no 0-1000 ms lag, and the
 * job is addressed by its `job_id` alone.
 *
 * The poll wire is NOT removed: the AV transcodes and the backup widget speak it
 * and are not worth regressing. New consumers use this one.
 *
 * SECURITY. Job ids are DERIVED (<kind>_u<owner>_<instance>_<counter>), i.e. guessable, and a tool
 * job's frames carry that user's payload (an import report: section ids, values,
 * failed rows). An OWNED job therefore streams only to its owner (a global admin
 * sees any job, as in the maintenance area); an UNOWNED job (transcode, backup:
 * operational shape only) keeps the historical behavior. Absent, wrong-owner and
 * malformed all answer the SAME terminal frame — no existence oracle.
 */

import type { Rqo } from '../concepts/rqo.ts';
import { DedaloError, toStreamFrame } from '../errors/index.ts';
import { reportDegraded } from '../errors/swallow.ts';
import { JOB_ID_PATTERN, type JobRecord, type JobStatusFrame, mediaJobs } from '../media/jobs.ts';
import { getServerState } from '../resolve/server_state.ts';
import type { Principal } from '../security/permissions.ts';
import { isSessionActiveForUser } from '../security/session_gate.ts';
import { activityStatusOf } from './activity.ts';
import { type ApiResult, streamResult } from './response.ts';
import { jobStreamSlots } from './stream_slots.ts';

/** Old-engine SSE framing: pad to keep intermediary proxies flushing eagerly. */
const SSE_PAD_LENGTH = 16384;
const encoder = new TextEncoder();

/** Frame → one padded SSE chunk (cut by the client's create_sse_frame_parser at '\n\n'). */
export function encodeSseChunk(frame: Record<string, unknown>): Uint8Array {
	let payload = `data:\n${JSON.stringify(frame)}`;
	if (payload.length < SSE_PAD_LENGTH) {
		payload += ' '.repeat(SSE_PAD_LENGTH - payload.length);
	}
	return encoder.encode(`${payload}\n\n`);
}

/**
 * Has the client not taken the last frame yet? (`desiredSize` follows the socket: a reader
 * that trickles leaves the frame queued.) Both job wires send the job's STATE, so a progress
 * frame is skipped then: the next one says it all. Queued instead, one slow reader held 64 KB
 * more every second for as long as the job ran (RDA-591). A last frame is always sent.
 */
export function readerIsBehind(controller: ReadableStreamDefaultController<Uint8Array>): boolean {
	return controller.desiredSize !== null && controller.desiredSize <= 0;
}

export const SSE_HEADERS: Record<string, string> = {
	'Content-Type': 'text/event-stream',
	'Cache-Control': 'no-cache, must-revalidate',
	Connection: 'keep-alive',
	'X-Accel-Buffering': 'no',
};

/**
 * A single-frame terminal stream (invalid input / unknown job). Errors ride as an
 * SSE frame, never as a JSON envelope the stream reader cannot parse.
 */
export function terminalStream(frame: Record<string, unknown>): ApiResult {
	return streamResult(
		new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(encodeSseChunk(frame));
				controller.close();
			},
		}),
		{ ...SSE_HEADERS },
	);
}

/** Job id chars as minted by MediaJobManager — ONE law, owned by media/jobs.ts (RCD-15). */
export { JOB_ID_PATTERN };

/**
 * May this caller stream this job? See the SECURITY note in the header: an owned
 * job answers only its owner (or a global admin); an unowned one is open.
 */
export function mayStreamJob(record: { user_id?: number | null }, principal: Principal): boolean {
	const owner = record.user_id ?? null;
	if (owner === null) return true;
	return principal.isGlobalAdmin || owner === principal.userId;
}

/**
 * The one answer for absent / wrong-owner / malformed — deliberately identical,
 * and shaped like a real terminal frame so the client renders it as an end state.
 */
function notFoundFrame(jobId: string, reason: string): Record<string, unknown> {
	return {
		job_id: jobId,
		is_running: false,
		data: { msg: `Error: job '${jobId}' not found` },
		errors: [reason],
		total_time: 0,
	};
}

/**
 * Re-send the current frame on this cadence when the job publishes nothing. A
 * silent import (a long DB write between progress ticks) must not look like a
 * dead connection to an intermediary proxy — 15 s is well inside the usual 60 s
 * proxy read timeout.
 */
const KEEPALIVE_MS = 15000;

/**
 * How long ONE stream lives (SEC7-070). A job may run for hours and nothing in-process
 * proves a dropped socket fires `cancel()`, so a stream is handed over, never held for the
 * whole run. The diffusion follow stream's law (FOLLOW_STREAM_MAX_MS): the last frame is
 * the job's current one with `reconnect: true`, and the client subscribes again.
 */
const MAX_STREAM_LIFETIME_MS = 15 * 60 * 1000;

/** Why a stream may no longer be served to its caller. */
export type StreamRefusal = 'auth.not_logged' | 'auth.maintenance';

/**
 * Re-asked before EVERY frame of both job wires (SEC7-070, RDA-121; process_status.ts is the
 * other): the caller's right to the stream, or its refusal.
 */
export function createSessionValidator(
	principal: Principal,
	sessionToken: string | null,
): () => StreamRefusal | null {
	return () => {
		if (sessionToken === null) return null;
		if (!isSessionActiveForUser(sessionToken, principal.userId)) return 'auth.not_logged';
		if (getServerState().maintenance_mode === true && principal.userId !== -1) {
			return 'auth.maintenance';
		}
		return null;
	};
}

/**
 * The last frame of a stream its caller lost the right to: the typed error, and NOTHING of
 * the job (its data may be another session's by now). `is_running: false` ends the FOLLOWING;
 * the error says why, and the client answers it (the relogin overlay, for a dead session).
 */
export function refusalFrame(jobId: string, code: StreamRefusal): Record<string, unknown> {
	const frame = toStreamFrame(new DedaloError(code));
	return {
		...frame,
		job_id: jobId,
		data: { msg: frame.error.message },
		errors: [frame.error.message],
		total_time: 0,
	};
}

/** One subscription's inputs (attachJobStream). */
interface JobStreamPlan {
	readonly jobId: string;
	/** null = served; a code = the stream ends on that refusal. */
	readonly sessionRefusal: () => StreamRefusal | null;
	readonly lifetimeMs: number;
	readonly clientSignal: AbortSignal | undefined;
	/** Gives the user's stream slot back; runs once, when the stream ends (any way). */
	readonly release: () => void;
}

/**
 * The push side of one stream: `push` writes a frame (or ends, when the client is gone);
 * a progress frame waits while the reader is behind, and `owed` says one was skipped.
 * `end` runs the teardown and closes, once.
 */
function streamSink(
	controller: ReadableStreamDefaultController<Uint8Array>,
	teardown: () => void,
): {
	push: (frame: Record<string, unknown>, last: boolean) => void;
	end: () => void;
	ended: () => boolean;
	owed: () => boolean;
} {
	let closed = false;
	let skipped = false;
	const end = (): void => {
		if (closed) return;
		closed = true;
		teardown();
		try {
			controller.close();
		} catch {
			// swallow:cleanup stream controller already closed or errored
		}
	};
	const push = (frame: Record<string, unknown>, last: boolean): void => {
		if (closed) return;
		skipped = !last && readerIsBehind(controller);
		if (skipped) return;
		try {
			controller.enqueue(encodeSseChunk(frame));
		} catch {
			// swallow:cleanup client went away mid-enqueue; end stops further pushes
			end();
		}
	};
	return { push, end, ended: () => closed, owed: () => skipped };
}

/**
 * The last frame of a job that ENDED: it says how, in the words of get_activity (a stop, a
 * deadline and a shutdown carry no typed error, so `is_running: false` alone does not tell).
 */
function endedFrame(jobId: string, frame: JobStatusFrame): Record<string, unknown> {
	const record = mediaJobs.status(jobId);
	return {
		...frame,
		job_id: jobId,
		...(record === null ? {} : { status: activityStatusOf(record.status) }),
	};
}

/**
 * The frame one wake-up sends and whether the stream ends on it: the refusal of a caller
 * who lost the right, the job's terminal frame, the hand-over at the lifetime limit
 * (`reconnect: true`), or an ordinary progress frame.
 */
function nextStreamFrame(
	plan: JobStreamPlan,
	frame: JobStatusFrame,
	atLifetime: boolean,
): { frame: Record<string, unknown>; last: boolean } {
	const refusal = plan.sessionRefusal();
	if (refusal !== null) return { frame: refusalFrame(plan.jobId, refusal), last: true };
	if (frame.is_running !== true) return { frame: endedFrame(plan.jobId, frame), last: true };
	const sent = { ...frame, job_id: plan.jobId };
	if (atLifetime) return { frame: { ...sent, reconnect: true }, last: true };
	return { frame: sent, last: false };
}

/** What the stream's own callbacks run: `end` on cancel, `resume` when the reader caught up. */
interface AttachedStream {
	readonly end: () => void;
	/** Send the job's state of now if a frame was skipped while the reader was behind. */
	readonly resume: () => void;
}

/** Subscribe `controller` to the job. */
function attachJobStream(
	controller: ReadableStreamDefaultController<Uint8Array>,
	plan: JobStreamPlan,
): AttachedStream {
	const { jobId, clientSignal, release } = plan;
	const timers: { keepalive?: Timer; lifetime?: Timer } = {};
	let unsubscribe: (() => void) | null = null;
	const teardown = (): void => {
		clientSignal?.removeEventListener('abort', sink.end);
		unsubscribe?.();
		clearInterval(timers.keepalive);
		clearTimeout(timers.lifetime);
		release();
	};
	const sink = streamSink(controller, teardown);

	/** One wake-up. A frame-less job (evicted) ends the stream; a failed check fails closed. */
	const wake = (frame: JobStatusFrame | null, atLifetime = false): void => {
		if (sink.ended()) return;
		if (frame === null) {
			sink.end();
			return;
		}
		try {
			const next = nextStreamFrame(plan, frame, atLifetime);
			sink.push(next.frame, next.last);
			if (next.last) sink.end();
		} catch (error) {
			reportDegraded('job_stream', 'session_check_failed', error);
			sink.end();
		}
	};

	clientSignal?.addEventListener('abort', sink.end, { once: true });
	timers.lifetime = setTimeout(() => wake(mediaJobs.frame(jobId), true), plan.lifetimeMs);
	timers.lifetime.unref();
	timers.keepalive = setInterval(() => wake(mediaJobs.frame(jobId)), KEEPALIVE_MS);
	timers.keepalive.unref();
	unsubscribe = mediaJobs.subscribe(jobId, (frame) => wake(frame));

	// The state as of NOW, read AFTER subscribing: the client must not wait for the next
	// publish to see that the job is alive, and a job that ended before the subscription
	// (a terminal commit with no subscriber to wake) ends the stream here.
	wake(mediaJobs.frame(jobId));
	// a client gone before the listener was attached fires no event
	if (clientSignal?.aborted === true) sink.end();
	return {
		end: sink.end,
		resume: () => {
			if (sink.owed()) wake(mediaJobs.frame(jobId));
		},
	};
}

/** Is one frame the whole answer? The job has ended, or the client asked for its state of now. */
function isOneFrameAnswer(frame: JobStatusFrame, snapshot: unknown): boolean {
	return snapshot === true || frame.is_running !== true;
}

/** The one frame of such an answer: how the job ended, or its state of now. */
function oneFrameOf(jobId: string, current: JobStatusFrame) {
	return current.is_running === true ? { ...current, job_id: jobId } : endedFrame(jobId, current);
}

function resolveStreamJob(
	rqo: Rqo,
	principal: Principal,
): { jobId: string } | { terminal: ApiResult } {
	const rqoOptions = (rqo.options ?? {}) as { job_id?: unknown; snapshot?: unknown };
	const jobId = typeof rqoOptions.job_id === 'string' ? rqoOptions.job_id : '';
	if (jobId === '' || !JOB_ID_PATTERN.test(jobId)) {
		return { terminal: terminalStream(notFoundFrame(jobId, 'invalid job_id')) };
	}
	const record: JobRecord | null = mediaJobs.status(jobId);
	if (record === null || !mayStreamJob(record, principal)) {
		return { terminal: terminalStream(notFoundFrame(jobId, 'job not found')) };
	}
	// Already terminal (a poll that arrives after the job finished — e.g. the client
	// reconnecting after a reload): one frame carrying the report, then close. A `snapshot`
	// asks for that one frame of a running job too, and takes no slot (stream_slots.ts).
	const current = mediaJobs.frame(jobId);
	if (current !== null && isOneFrameAnswer(current, rqoOptions.snapshot)) {
		return { terminal: terminalStream(oneFrameOf(jobId, current)) };
	}
	return { jobId };
}

/**
 * dd_utils_api::get_job_events — subscribe to one job's frames and push them.
 *
 * Contract: POST `{dd_api:'dd_utils_api', action:'get_job_events',
 * options:{job_id}}` → an SSE stream of `JobStatusFrame` (the same frame shape
 * the poll wire emits, so the client's read_stream is unchanged) with `job_id`
 * added. The stream ENDS on the first frame whose `is_running` is false, which
 * is the frame that carries the job's return value in `data` — for an import,
 * the full report; its `status` says how the job ended, in get_activity's words. A stream that reaches its own lifetime ends on a frame still
 * running with `reconnect: true`: the job goes on, ask again with the same id
 * (WC-2026-12-22-job-events-reconnect-frame). `options.snapshot: true` answers the state
 * of now as one frame; past JOB_STREAMS_PER_USER open streams that is the one way
 * (`request.too_many_streams`, WC-2026-12-23-job-streams-per-user).
 */
export function getJobEvents(
	rqo: Rqo,
	principal: Principal,
	options: {
		sessionToken?: string | null;
		clientSignal?: AbortSignal;
		/** Test seam: the stream's own lifetime (MAX_STREAM_LIFETIME_MS). */
		lifetimeMs?: number;
	} = {},
): ApiResult {
	const resolved = resolveStreamJob(rqo, principal);
	if ('terminal' in resolved) return resolved.terminal;
	const plan: JobStreamPlan = {
		jobId: resolved.jobId,
		sessionRefusal: createSessionValidator(principal, options.sessionToken ?? null),
		lifetimeMs: options.lifetimeMs ?? MAX_STREAM_LIFETIME_MS,
		clientSignal: options.clientSignal,
		release: jobStreamSlots.admit(principal.userId),
	};
	let attached: AttachedStream | null = null;
	const stream = new ReadableStream<Uint8Array>({
		start(controller) {
			attached = attachJobStream(controller, plan);
		},
		pull() {
			attached?.resume();
		},
		cancel() {
			attached?.end();
		},
	});
	return streamResult(stream, { ...SSE_HEADERS });
}
