/**
 * RCZ-187 — a diffusion progress stream holds at most ONE database read in flight.
 *
 * Both follow streams (the per-job `diffuse` / `get_process_status` stream and the admin
 * `follow_queue` stream) polled with `setInterval(() => void poll(), pollMs)`: the timer does not
 * wait for an async callback, so a read slower than the poll interval (a busy pool, a slow
 * database) left several reads of ONE stream in flight at once — load that raised the latency
 * that caused it. Gated by WORK, not time: a read that takes many poll intervals is counted while
 * it runs; the most reads one stream ever had in flight must be 1. Plus the per-job stream's
 * opened/closed counters (the leak alarm the queue stream already had) converge on cancel.
 */
import { describe, expect, test } from 'bun:test';
import { getCounters } from '../../src/core/api/counter_store.ts';
import {
	buildJobFollowStream,
	buildQueueFollowStream,
	type QueueSnapshot,
	serialTick,
} from '../../src/diffusion/api/actions.ts';
import type { DiffusionJobRow } from '../../src/diffusion/jobs/queue.ts';

const POLL_MS = 10;
const READ_MS = 120; // a read twelve poll intervals long

/** A read that counts how many of its kind are in flight at once. */
function slowRead<T>(value: () => T) {
	const state = { inFlight: 0, maxInFlight: 0, reads: 0 };
	const read = async (): Promise<T> => {
		state.reads++;
		state.inFlight++;
		state.maxInFlight = Math.max(state.maxInFlight, state.inFlight);
		await Bun.sleep(READ_MS);
		state.inFlight--;
		return value();
	};
	return { state, read };
}

/** Read the stream for `windowMs`, then cancel it (the client closing the tab). */
async function follow(stream: ReadableStream<Uint8Array>, windowMs: number): Promise<void> {
	const reader = stream.getReader();
	const deadline = Date.now() + windowMs;
	while (Date.now() < deadline) {
		const next = await Promise.race([
			reader.read(),
			Bun.sleep(deadline - Date.now()).then(() => null),
		]);
		if (next?.done) break;
	}
	await reader.cancel();
}

const runningJob = (): DiffusionJobRow => ({
	job_id: '00000000-0000-4000-8000-000000000187',
	client_process_id: 'process_diffusion_8_test1_test3',
	owner_user_id: 8,
	kind: 'diffuse',
	spec: {
		diffusion_element_tipo: 'test1',
		section_tipo: 'test3',
		type: 'sql',
		sqo: {},
		estimated_total: 10,
		options: {},
	},
	state: 'running',
	checkpoint: {},
	totals: { counter: 0, total: 10, msg: 'Starting diffusion...' },
	errors: [],
	result: null,
	cancel_requested: false,
	attempt: 1,
	max_attempts: 3,
	runner: {},
	heartbeat_at: null,
	created_at: new Date(1751700000000),
	started_at: new Date(1751700000000),
	finished_at: null,
});

const SCHEDULER: QueueSnapshot['scheduler'] = {
	running: 1,
	queued: 0,
	max_runners: 2,
	paused: false,
	draining: false,
	stale_after_seconds: 20,
};

describe('RCZ-187: one read in flight per stream, however slow the database', () => {
	test('serialTick skips a tick while the previous poll runs, then runs again', async () => {
		const { state, read } = slowRead(() => undefined);
		const tick = serialTick(read, 'test');
		for (let i = 0; i < 5; i++) tick();
		expect(state.reads).toBe(1);
		await Bun.sleep(READ_MS + 30);
		tick();
		expect(state.reads).toBe(2); // floor: the guard releases once the read settles
		expect(state.maxInFlight).toBe(1);
	});

	test('the per-job stream (diffuse: poll + state heartbeat)', async () => {
		const { state, read } = slowRead(runningJob);
		await follow(
			// the heartbeat driven at the poll's period: it ticks ~12 times per read
			buildJobFollowStream(read, 'rcz187', POLL_MS, {
				commentHeartbeat: false,
				heartbeatMs: POLL_MS,
			}),
			READ_MS * 4,
		);
		expect(state.reads).toBeGreaterThanOrEqual(3); // floor: it kept polling across the window
		// the poll loop and the heartbeat each hold ONE read — both ran (floor), neither stacked
		expect(state.maxInFlight).toBe(2);
	});

	test('the per-job stream (get_process_status: poll + comment heartbeat)', async () => {
		const { state, read } = slowRead(runningJob);
		await follow(
			buildJobFollowStream(read, 'rcz187', POLL_MS, { commentHeartbeat: true }),
			READ_MS * 4,
		);
		expect(state.reads).toBeGreaterThanOrEqual(3);
		expect(state.maxInFlight).toBe(1);
	});

	test('the queue stream', async () => {
		const { state, read } = slowRead(() => ({ scheduler: SCHEDULER, jobs: [] }));
		await follow(buildQueueFollowStream(read, { pollMs: POLL_MS, maxMs: 60_000 }), READ_MS * 4);
		expect(state.reads).toBeGreaterThanOrEqual(3);
		expect(state.maxInFlight).toBe(1);
	});
});

describe('RCZ-187: the per-job stream has the queue stream’s leak alarm', () => {
	test('opened and closed move together on a cancel', async () => {
		const before = getCounters();
		const opened = before.diffusion_job_streams_opened ?? 0;
		const closed = before.diffusion_job_streams_closed ?? 0;
		const stream = buildJobFollowStream(async () => runningJob(), 'rcz187', POLL_MS, {
			commentHeartbeat: true,
		});
		expect((getCounters().diffusion_job_streams_opened ?? 0) - opened).toBe(1);
		await follow(stream, 50);
		expect((getCounters().diffusion_job_streams_closed ?? 0) - closed).toBe(1);
	});
});
