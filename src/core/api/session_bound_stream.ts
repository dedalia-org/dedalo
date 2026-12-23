/**
 * A TOOL'S STREAM LIVES AS LONG AS ITS CALLER'S SESSION (RDA-692, the SEC7-070 law of the two job
 * wires). A tool answers its gates once, before its stream opens; the bytes go on for as long as
 * the work does (an agent turn: 20 minutes and more). So the right is asked again before every
 * chunk, and on a timer for a stream that says nothing meanwhile.
 *
 * Applied at the one door every streaming tool passes (dd_tools_api.tool_request), so no tool has
 * to remember it. Chunks are relayed as they came: a tool enqueues whole records.
 */

import { DedaloError, toErrorBody } from '../errors/index.ts';
import { ignoreRejection, reportDegraded } from '../errors/swallow.ts';
import type { StreamRefusal } from './job_stream.ts';

/** How often a silent stream asks. The keepalive cadence of the job wires. */
const SESSION_CHECK_MS = 15_000;

export interface SessionBoundOptions {
	/** null = still served; a code = the stream ends on that refusal (createSessionValidator). */
	readonly sessionRefusal: () => StreamRefusal | null;
	/** An event stream is told why it ends; any other body is cut (no 'end' line = aborted). */
	readonly eventStream: boolean;
	/** The browser's own connection: gone, the source is cancelled whether or not cancel() fires. */
	readonly clientSignal?: AbortSignal | undefined;
	/** Test seam: SESSION_CHECK_MS. */
	readonly checkMs?: number;
}

/** The refusal now; undefined when the check itself failed (its caller fails closed). */
function refusalNow(options: SessionBoundOptions): StreamRefusal | null | undefined {
	try {
		return options.sessionRefusal();
	} catch (error) {
		reportDegraded('session_bound_stream', 'session_check_failed', error);
		return undefined;
	}
}

/** End `controller` on the refusal, in the form its reader understands. */
function endRefused(
	controller: ReadableStreamDefaultController<Uint8Array>,
	code: StreamRefusal,
	eventStream: boolean,
): void {
	const error = new DedaloError(code);
	if (!eventStream) {
		controller.error(error);
		return;
	}
	const frame = `event: error\ndata: ${JSON.stringify(toErrorBody(error))}\n\n`;
	controller.enqueue(new TextEncoder().encode(frame));
	controller.close();
}

/** `source`, for as long as its caller may read it. Ending it early cancels `source`. */
export function sessionBoundStream(
	source: ReadableStream<Uint8Array>,
	options: SessionBoundOptions,
): ReadableStream<Uint8Array> {
	const reader = source.getReader();
	let ended = false;
	let timer: Timer | undefined;
	let onGone = (): void => {};
	/** Once: whoever ends the stream first (true) is the one that says how. */
	const finish = (): boolean => {
		if (ended) return false;
		ended = true;
		clearInterval(timer);
		options.clientSignal?.removeEventListener('abort', onGone);
		return true;
	};
	/** Ends the stream when the right is lost; true when nothing more may be sent. */
	const refused = (controller: ReadableStreamDefaultController<Uint8Array>): boolean => {
		if (ended) return true;
		const code = refusalNow(options);
		if (code === null) return false;
		finish();
		// a check that could not answer serves nothing more
		endRefused(controller, code ?? 'auth.not_logged', options.eventStream);
		ignoreRejection(reader.cancel());
		return true;
	};
	return new ReadableStream<Uint8Array>({
		start(controller) {
			onGone = () => {
				if (!finish()) return;
				controller.close();
				ignoreRejection(reader.cancel());
			};
			options.clientSignal?.addEventListener('abort', onGone, { once: true });
			timer = setInterval(() => refused(controller), options.checkMs ?? SESSION_CHECK_MS);
			timer.unref();
			// a client gone before the listener was attached fires no event
			if (options.clientSignal?.aborted === true) onGone();
		},
		async pull(controller) {
			let read = false;
			try {
				const chunk = await reader.read();
				read = true;
				if (chunk.done) {
					if (finish()) controller.close();
				} else if (!refused(controller)) controller.enqueue(chunk.value);
			} finally {
				// the source's own failure is the stream's: a pull that throws errors it
				if (!read) finish();
			}
		},
		// Awaited: a source may hold a pooled connection until its cancel resolves.
		async cancel(reason) {
			if (finish()) await reader.cancel(reason);
		},
	});
}
