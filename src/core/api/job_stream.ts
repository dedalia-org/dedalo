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
import { reportDegraded } from '../errors/swallow.ts';
import { JOB_ID_PATTERN, type JobRecord, type JobStatusFrame, mediaJobs } from '../media/jobs.ts';
import { getServerState } from '../resolve/server_state.ts';
import type { Principal } from '../security/permissions.ts';
import { getSession } from '../security/session_store.ts';
import { type ApiResult, streamResult } from './response.ts';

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
 * dd_utils_api::get_job_events — subscribe to one job's frames and push them.
 *
 * Contract: POST `{dd_api:'dd_utils_api', action:'get_job_events',
 * options:{job_id}}` → an SSE stream of `JobStatusFrame` (the same frame shape
 * the poll wire emits, so the client's read_stream is unchanged) with `job_id`
 * added. The stream ENDS on the first frame whose `is_running` is false, which
 * is the frame that carries the job's return value in `data` — for an import,
 * the full report.
 */
const MAX_STREAM_LIFETIME_MS = 15 * 60 * 1000;

function createSessionValidator(
	principal: Principal,
	startedAt: number,
	sessionToken: string | null,
	clientSignal?: AbortSignal,
): () => Promise<boolean> {
	return async (): Promise<boolean> => {
		if (Date.now() - startedAt >= MAX_STREAM_LIFETIME_MS) return false;
		if (clientSignal?.aborted === true) return false;
		if (sessionToken === null) return true;
		const live = getSession(sessionToken);
		if (live === null || live.userId !== principal.userId) return false;
		if (getServerState().maintenance_mode === true && principal.userId !== -1) return false;
		return true;
	};
}

interface StreamResources {
	unsubscribe: (() => void) | null;
	keepalive: ReturnType<typeof setInterval> | null;
	lifetimeTimer: ReturnType<typeof setTimeout> | null;
}

function clearStreamResources(resources: StreamResources): void {
	resources.unsubscribe?.();
	if (resources.keepalive !== null) clearInterval(resources.keepalive);
	if (resources.lifetimeTimer !== null) clearTimeout(resources.lifetimeTimer);
}

function attachJobStream(
	controller: ReadableStreamDefaultController<Uint8Array>,
	jobId: string,
	startedAt: number,
	sessionStillValid: () => Promise<boolean>,
	resources: StreamResources,
	clientSignal?: AbortSignal,
): () => void {
	const withId = (frame: JobStatusFrame): Record<string, unknown> => ({
		...frame,
		job_id: jobId,
	});
	let closed = false;
	const onAbort = (): void => close();
	const close = (): void => {
		if (closed) return;
		closed = true;
		clientSignal?.removeEventListener('abort', onAbort);
		clearStreamResources(resources);
		try {
			controller.close();
		} catch {
			// swallow:cleanup stream controller already closed or errored
		}
	};
	clientSignal?.addEventListener('abort', onAbort, { once: true });
	resources.lifetimeTimer = setTimeout(close, MAX_STREAM_LIFETIME_MS);
	resources.lifetimeTimer.unref?.();
	const send = (frame: JobStatusFrame): void => {
		if (closed) return;
		if (Date.now() - startedAt >= MAX_STREAM_LIFETIME_MS || clientSignal?.aborted === true) {
			close();
			return;
		}
		try {
			controller.enqueue(encodeSseChunk(withId(frame)));
		} catch {
			// swallow:cleanup client went away mid-enqueue; close stops further pushes
			close();
			return;
		}
		if (frame.is_running !== true) close();
	};

	let sendChain: Promise<void> = Promise.resolve();
	const checkAndSend = (resolveFrame: () => JobStatusFrame | null) => {
		sendChain = sendChain
			.then(() => sessionStillValid())
			.then((valid) => {
				if (closed) return;
				if (!valid) {
					close();
					return;
				}
				const frame = resolveFrame();
				if (frame === null) {
					close();
					return;
				}
				send(frame);
			})
			.catch((error) => {
				reportDegraded('job_stream', 'session_check_failed', error);
				close();
			});
	};

	resources.unsubscribe = mediaJobs.subscribe(jobId, (frame) => {
		checkAndSend(() => frame);
	});

	// The state as of NOW, before any further change — the client must not wait
	// for the next publish to see that the job is alive.
	const first = mediaJobs.frame(jobId);
	if (first !== null) send(first);

	// The job may have finished in the window between the status() read above
	// and subscribe() — that terminal commit had no subscriber to wake. Re-read
	// and close on it rather than hanging until the keepalive notices.
	const afterSubscribe = mediaJobs.frame(jobId);
	if (afterSubscribe !== null && afterSubscribe.is_running !== true) send(afterSubscribe);

	resources.keepalive = setInterval(() => {
		checkAndSend(() => mediaJobs.frame(jobId));
	}, KEEPALIVE_MS);
	if (typeof (resources.keepalive as { unref?: () => void }).unref === 'function') {
		(resources.keepalive as { unref: () => void }).unref();
	}
	return close;
}

function resolveStreamJob(
	rqo: Rqo,
	principal: Principal,
): { jobId: string } | { terminal: ApiResult } {
	const rqoOptions = (rqo.options ?? {}) as { job_id?: unknown };
	const jobId = typeof rqoOptions.job_id === 'string' ? rqoOptions.job_id : '';
	if (jobId === '' || !JOB_ID_PATTERN.test(jobId)) {
		return { terminal: terminalStream(notFoundFrame(jobId, 'invalid job_id')) };
	}
	const record: JobRecord | null = mediaJobs.status(jobId);
	if (record === null || !mayStreamJob(record, principal)) {
		return { terminal: terminalStream(notFoundFrame(jobId, 'job not found')) };
	}
	// Already terminal (a poll that arrives after the job finished — e.g. the client
	// reconnecting after a reload): one frame carrying the report, then close.
	const current = mediaJobs.frame(jobId);
	if (current !== null && current.is_running !== true) {
		return { terminal: terminalStream({ ...current, job_id: jobId }) };
	}
	return { jobId };
}

export function getJobEvents(
	rqo: Rqo,
	principal: Principal,
	options?: { sessionToken?: string | null; clientSignal?: AbortSignal },
): ApiResult {
	const resolved = resolveStreamJob(rqo, principal);
	if ('terminal' in resolved) return resolved.terminal;
	const { jobId } = resolved;

	const startedAt = Date.now();
	const sessionToken = options?.sessionToken ?? null;
	const clientSignal = options?.clientSignal;
	const sessionStillValid = createSessionValidator(principal, startedAt, sessionToken, clientSignal);

	const resources: StreamResources = { unsubscribe: null, keepalive: null, lifetimeTimer: null };
	let teardown: (() => void) | null = null;
	const stream = new ReadableStream<Uint8Array>({
		start(controller) {
			teardown = attachJobStream(
				controller,
				jobId,
				startedAt,
				sessionStillValid,
				resources,
				clientSignal,
			);
		},
		cancel() {
			if (teardown !== null) {
				teardown();
			} else {
				clearStreamResources(resources);
			}
		},
	});

	return streamResult(stream, { ...SSE_HEADERS });
}
