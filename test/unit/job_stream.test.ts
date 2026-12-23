/**
 * JOB EVENT STREAM gate (src/core/api/job_stream.ts) — the native PUSH status wire.
 *
 * The thing under test is that a consumer is woken BY THE STATE CHANGE, not by a
 * timer: the job runs in this process, so `subscribe` must see every commit, and
 * the SSE handler must end the stream on the terminal frame (the frame that
 * carries the job's return value — for an import, the whole report).
 *
 * Also gated: the ownership refusal. Job ids are derived (kind_pid_counter), so a
 * logged-in user can guess another user's id, and a tool job's frames carry that
 * user's records.
 */

import { describe, expect, test } from 'bun:test';
import { getJobEvents } from '../../src/core/api/job_stream.ts';
import type { Rqo } from '../../src/core/concepts/rqo.ts';
import { type JobStatusFrame, mediaJobs } from '../../src/core/media/jobs.ts';
import type { Principal } from '../../src/core/security/permissions.ts';
import { createSession, destroySession } from '../../src/core/security/session_store.ts';

const OWNER = 4242;
const OTHER = 9999;

function principal(userId: number, isGlobalAdmin = false): Principal {
	return { userId, isGlobalAdmin } as unknown as Principal;
}

function rqo(jobId: string): Rqo {
	return { options: { job_id: jobId } } as unknown as Rqo;
}

/** Drain an SSE stream into the frames it carried. */
async function drain(stream: ReadableStream<Uint8Array>): Promise<Record<string, unknown>[]> {
	const frames: Record<string, unknown>[] = [];
	const decoder = new TextDecoder();
	let buffer = '';
	for await (const chunk of stream as unknown as AsyncIterable<Uint8Array>) {
		buffer += decoder.decode(chunk, { stream: true });
		// Framing is "data:\n{json}<padding>\n\n".
		let boundary = buffer.indexOf('\n\n');
		while (boundary !== -1) {
			const raw = buffer
				.slice(0, boundary)
				.replace(/^data:\n/, '')
				.trim();
			if (raw !== '') frames.push(JSON.parse(raw) as Record<string, unknown>);
			buffer = buffer.slice(boundary + 2);
			boundary = buffer.indexOf('\n\n');
		}
	}
	return frames;
}

describe('mediaJobs.subscribe — every state change wakes the consumer', () => {
	test('a subscriber sees the intermediate publishes AND the terminal frame', async () => {
		const seen: JobStatusFrame[] = [];
		let release: () => void = () => {};
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});

		const record = mediaJobs.submit(
			'test_subscribe',
			async ({ onData }) => {
				await gate;
				onData({ step: 1 });
				onData({ step: 2 });
				return { done: true };
			},
			{ lane: 'media', userId: OWNER },
		);
		const unsubscribe = mediaJobs.subscribe(record.id, (frame) => seen.push(frame));
		release();

		// Let the worker run to completion.
		await Bun.sleep(30);
		unsubscribe();

		const payloads = seen.map((frame) => frame.data);
		expect(payloads).toContainEqual({ step: 1 });
		expect(payloads).toContainEqual({ step: 2 });
		// The LAST frame is terminal and carries the worker's return value — this is
		// where the import's report reaches the client.
		const last = seen[seen.length - 1] as JobStatusFrame;
		expect(last.is_running).toBe(false);
		expect(last.data).toEqual({ done: true });
	});
});

describe('get_job_events', () => {
	test('an ALREADY-FINISHED job answers one terminal frame with its result', async () => {
		const record = mediaJobs.submit('test_finished', async () => ({ report: 'ok' }), {
			lane: 'media',
			userId: OWNER,
		});
		await Bun.sleep(20);

		const result = getJobEvents(rqo(record.id), principal(OWNER));
		const frames = await drain(result.stream as ReadableStream<Uint8Array>);
		expect(frames).toHaveLength(1);
		expect(frames[0]?.is_running).toBe(false);
		expect(frames[0]?.data).toEqual({ report: 'ok' });
		expect(frames[0]?.job_id).toBe(record.id);
	});

	test('a LIVE job streams its pushes and CLOSES on the terminal frame', async () => {
		let release: () => void = () => {};
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const record = mediaJobs.submit(
			'test_live',
			async ({ onData }) => {
				onData({ msg: 'working' });
				await gate;
				return { report: 'done' };
			},
			{ lane: 'media', userId: OWNER },
		);

		const result = getJobEvents(rqo(record.id), principal(OWNER));
		// The stream must not hang: releasing the worker ends it.
		setTimeout(() => release(), 10);
		const frames = await drain(result.stream as ReadableStream<Uint8Array>);

		expect(frames.length).toBeGreaterThan(0);
		const last = frames[frames.length - 1] as Record<string, unknown>;
		expect(last.is_running).toBe(false);
		expect(last.data).toEqual({ report: 'done' });
	});

	test("another user's job is refused — and looks exactly like a job that does not exist", async () => {
		const record = mediaJobs.submit('test_owned', async () => ({ secret: 'records' }), {
			lane: 'media',
			userId: OWNER,
		});
		await Bun.sleep(20);

		const denied = await drain(
			getJobEvents(rqo(record.id), principal(OTHER)).stream as ReadableStream<Uint8Array>,
		);
		const absent = await drain(
			getJobEvents(rqo('test_owned_0_999'), principal(OTHER)).stream as ReadableStream<Uint8Array>,
		);

		expect(denied[0]?.data).toEqual({ msg: `Error: job '${record.id}' not found` });
		expect(denied[0]?.is_running).toBe(false);
		// No existence oracle: the two answers differ only in the id they echo.
		expect(absent[0]?.errors).toEqual(denied[0]?.errors);
		// The payload never leaked.
		expect(JSON.stringify(denied)).not.toContain('secret');
	});

	test('a global admin may stream any job', async () => {
		const record = mediaJobs.submit('test_admin', async () => ({ report: 'ok' }), {
			lane: 'media',
			userId: OWNER,
		});
		await Bun.sleep(20);
		const frames = await drain(
			getJobEvents(rqo(record.id), principal(OTHER, true)).stream as ReadableStream<Uint8Array>,
		);
		expect(frames[0]?.data).toEqual({ report: 'ok' });
	});

	test('a malformed job_id is refused without touching the registry', async () => {
		const frames = await drain(
			getJobEvents(rqo('../../etc/passwd'), principal(OWNER)).stream as ReadableStream<Uint8Array>,
		);
		expect(frames).toHaveLength(1);
		expect(frames[0]?.errors).toEqual(['invalid job_id']);
	});

	/** A job that runs until `release` is called. */
	function heldJob(kind: string) {
		let release: () => void = () => {};
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		let publish: (data: unknown) => void = () => {};
		const record = mediaJobs.submit(
			kind,
			async ({ onData }) => {
				publish = onData;
				onData({ step: 1 });
				await gate;
				return { report: 'done' };
			},
			{ lane: 'media', userId: OWNER },
		);
		return { id: record.id, release: () => release(), publish: (data: unknown) => publish(data) };
	}

	// SEC7-070 closed the stream at its lifetime with NO frame: every client read a running
	// job as lost or finished. The hand-over frame says "still running, ask again".
	test('a stream at its lifetime ends on the current state + reconnect; the next one gets the report', async () => {
		const job = heldJob('test_lifetime');
		await Bun.sleep(10);
		const frames = await drain(
			getJobEvents(rqo(job.id), principal(OWNER), { lifetimeMs: 40 })
				.stream as ReadableStream<Uint8Array>,
		);
		const last = frames.at(-1) as Record<string, unknown>;
		expect(last).toMatchObject({
			job_id: job.id,
			is_running: true,
			reconnect: true,
			data: { step: 1 },
		});
		// only the hand-over carries the key
		expect(frames.filter((frame) => 'reconnect' in frame)).toHaveLength(1);

		const again = getJobEvents(rqo(job.id), principal(OWNER));
		setTimeout(job.release, 10);
		const resumed = await drain(again.stream as ReadableStream<Uint8Array>);
		expect(resumed.at(-1)).toMatchObject({ is_running: false, data: { report: 'done' } });
		expect(resumed.at(-1)).not.toHaveProperty('reconnect');
	});

	test('a session that dies mid-stream: the typed refusal, nothing of the job, and the end', async () => {
		const token = createSession(OWNER, 'zzjobstream', false);
		const job = heldJob('test_dead_session');
		await Bun.sleep(10);
		const stream = getJobEvents(rqo(job.id), principal(OWNER), { sessionToken: token })
			.stream as ReadableStream<Uint8Array>;
		destroySession(token);
		job.publish({ secret: 'after the logout' });
		const frames = await drain(stream);
		job.release();
		expect(frames[0]).toMatchObject({ is_running: true, data: { step: 1 } });
		expect(frames.at(-1)).toMatchObject({
			job_id: job.id,
			is_running: false,
			error: { code: 'auth.not_logged' },
		});
		expect(JSON.stringify(frames)).not.toContain('after the logout');
	});

	test('a dead session at the lifetime limit gets the refusal, never the hand-over', async () => {
		const token = createSession(OWNER, 'zzjobstream', false);
		const job = heldJob('test_dead_at_lifetime');
		await Bun.sleep(10);
		const stream = getJobEvents(rqo(job.id), principal(OWNER), {
			sessionToken: token,
			lifetimeMs: 40,
		}).stream as ReadableStream<Uint8Array>;
		destroySession(token);
		const last = (await drain(stream)).at(-1);
		job.release();
		expect(last).toMatchObject({ is_running: false, error: { code: 'auth.not_logged' } });
		expect(last).not.toHaveProperty('reconnect');
	});

	test('RDA-591: a reader that is behind holds one frame, then gets the state of now', async () => {
		const job = heldJob('test_slow_reader');
		const stream = getJobEvents(rqo(job.id), principal(OWNER)).stream;
		const reader = (stream as ReadableStream<Uint8Array>).getReader();
		const next = async () => {
			const { value, done } = await reader.read();
			return done ? null : JSON.parse(new TextDecoder().decode(value).slice('data:\n'.length));
		};
		await Bun.sleep(5);
		for (let step = 2; step <= 50; step++) job.publish({ step });
		expect((await next()).is_running).toBe(true); // the one that was waiting
		expect((await next()).data).toEqual({ step: 50 }); // not the 48 between, nor a wait for the keepalive
		job.publish({ step: 51 });
		job.release();
		await Bun.sleep(20);
		// the last frame is never skipped, whatever is still unread
		const rest: (Record<string, unknown> | null)[] = [];
		do rest.push(await next());
		while (rest.at(-1) !== null);
		expect(rest.at(-2)).toMatchObject({ is_running: false, data: { report: 'done' } });
		expect(rest.length).toBeLessThanOrEqual(3);
	});

	test('a client that went away ends its stream without another frame', async () => {
		const abort = new AbortController();
		const job = heldJob('test_client_gone');
		await Bun.sleep(10);
		const stream = getJobEvents(rqo(job.id), principal(OWNER), { clientSignal: abort.signal })
			.stream as ReadableStream<Uint8Array>;
		abort.abort();
		job.publish({ step: 2 });
		const frames = await drain(stream);
		job.release();
		expect(frames.map((frame) => frame.data)).toEqual([{ step: 1 }]);
	});
});
