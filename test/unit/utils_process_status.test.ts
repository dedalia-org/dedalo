/**
 * dd_utils_api:get_process_status gate (audit S2-15/DEC-22a + S2-35; WS-E
 * item 8) — the background-process SSE wire the copied client's
 * update_process_status speaks (common.js → data_manager.request_stream).
 *
 * THE GUARANTEES under test (hermetic: DEDALO_MEDIA_PROCESSES_DIR points at a
 * temp dir — the live ../private/processes tree is never touched):
 * - missing pid/pfile → ONE terminal SSE frame (PHP msg parity), stream closes;
 * - a path-traversal pfile is refused with a terminal frame (the stream can
 *   only ever read job records inside the processes dir);
 * - an unknown pfile → terminal not-found frame, is_running:false;
 * - a LIVE job streams running frames and ends with a terminal frame when the
 *   worker finishes — the make_backup/AV poll loop's happy path;
 * - an OWNED job (a tool's background run, whose frames carry that user's data)
 *   streams only to its owner or a global admin — the ids are guessable;
 * - a dead session or a client that left ends the stream (RDA-121);
 * - frames use the old-engine SSE framing ("data:\n{json}" … "\n\n") that
 *   data_manager.read_stream parses.
 */

import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Principal } from '../../src/core/security/permissions.ts';

const scratchDir = mkdtempSync(join(tmpdir(), 'dedalo_pstatus_'));
const previousProcessesDir = process.env.DEDALO_MEDIA_PROCESSES_DIR;
process.env.DEDALO_MEDIA_PROCESSES_DIR = markProcessesDir(scratchDir);

// Import AFTER the env override so every processesDir() call lands in scratch.
const { getUtilsProcessStatus } = await import('../../src/core/api/process_status.ts');
const { mediaJobs } = await import('../../src/core/media/jobs.ts');
const { createSession, destroySession } = await import('../../src/core/security/session_store.ts');

import type { Rqo } from '../../src/core/concepts/rqo.ts';
import { markProcessesDir } from '../helpers/test_media_root.ts';

afterAll(() => {
	if (previousProcessesDir === undefined) {
		Reflect.deleteProperty(process.env, 'DEDALO_MEDIA_PROCESSES_DIR');
	} else {
		process.env.DEDALO_MEDIA_PROCESSES_DIR = previousProcessesDir;
	}
	rmSync(scratchDir, { recursive: true, force: true });
});

/** The polling caller. Unowned jobs stream to anyone authenticated (AV/backup). */
const OWNER: Principal = { userId: 42, isGlobalAdmin: false, isDeveloper: false };
const OTHER_USER: Principal = { userId: 43, isGlobalAdmin: false, isDeveloper: false };
const ADMIN: Principal = { userId: 44, isGlobalAdmin: true, isDeveloper: false };

function rqoFor(options: Record<string, unknown>, updateRate = 250): Rqo {
	return {
		dd_api: 'dd_utils_api',
		action: 'get_process_status',
		update_rate: updateRate,
		options,
	} as unknown as Rqo;
}

/** Drain the SSE stream fully and parse every "data:\n{json}" frame. */
async function drainFrames(stream: ReadableStream<Uint8Array>): Promise<Record<string, unknown>[]> {
	const text = await new Response(stream).text();
	return text
		.split('data:\n')
		.map((part) => part.trim())
		.filter((part) => part !== '')
		.map((part) => JSON.parse(part) as Record<string, unknown>);
}

describe('dd_utils_api:get_process_status (S2-15/DEC-22a)', () => {
	test('missing pid/pfile → one terminal frame, PHP message parity', async () => {
		const outcome = getUtilsProcessStatus(rqoFor({}), OWNER);
		expect(outcome.status).toBe(200);
		expect(outcome.streamHeaders?.['Content-Type']).toBe('text/event-stream');
		const frames = await drainFrames(outcome.stream as ReadableStream<Uint8Array>);
		expect(frames.length).toBe(1);
		expect(frames[0]?.is_running).toBe(false);
		expect(frames[0]?.errors).toContain('Error: pfile and pid are mandatory');
	});

	test('path-traversal pfile is refused (no read outside the processes dir)', async () => {
		for (const evil of ['../../../etc/passwd', 'a/b.json', 'a\\b.json', '..', '.hidden..json']) {
			const outcome = getUtilsProcessStatus(rqoFor({ pid: 1, pfile: evil }), OWNER);
			const frames = await drainFrames(outcome.stream as ReadableStream<Uint8Array>);
			expect(frames.length).toBe(1);
			expect(frames[0]?.is_running).toBe(false);
			expect(frames[0]?.errors).toContain('invalid pfile');
		}
	});

	test('unknown pfile → terminal not-found frame', async () => {
		const outcome = getUtilsProcessStatus(rqoFor({ pid: 1, pfile: 'backup_no_such.json' }), OWNER);
		const frames = await drainFrames(outcome.stream as ReadableStream<Uint8Array>);
		expect(frames.length).toBe(1);
		expect(frames[0]?.is_running).toBe(false);
		expect(frames[0]?.errors).toContain('process file not found');
	});

	test('live job streams running frames then a terminal frame', async () => {
		let release: (() => void) | undefined;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const record = mediaJobs.submit(
			'gate_test',
			async () => {
				await gate;
				return { built: true };
			},
			{ lane: 'media' },
		);
		const outcome = getUtilsProcessStatus(
			rqoFor({ pid: process.pid, pfile: `${record.id}.json` }),
			OWNER,
		);
		const framesPromise = drainFrames(outcome.stream as ReadableStream<Uint8Array>);
		// Let at least one running frame go out, then finish the job.
		await Bun.sleep(300);
		release?.();
		const frames = await framesPromise;
		expect(frames.length).toBeGreaterThanOrEqual(2);
		expect(frames[0]?.is_running).toBe(true);
		const last = frames[frames.length - 1];
		expect(last?.is_running).toBe(false);
		expect((last?.data as { built?: boolean })?.built).toBe(true);
		expect(last?.errors).toEqual([]);
	}, 15000);

	// RDA-121: SEC7-070 was closed on get_job_events alone; this is the wire most tools read.
	describe('the right to the stream is asked before every frame', () => {
		const heldJob = (kind: string) => {
			let release: () => void = () => undefined;
			const held = new Promise<void>((resolve) => {
				release = resolve;
			});
			const record = mediaJobs.submit(
				kind,
				async () => {
					await held;
					return { report: 'owner payload' };
				},
				{ lane: 'media', userId: OWNER.userId },
			);
			return { rqo: rqoFor({ pid: process.pid, pfile: `${record.id}.json` }), release };
		};

		/** The handler registered for the action, as the dispatcher calls it. */
		const open = async (rqo: Rqo, sessionToken: string, clientSignal?: AbortSignal) => {
			const { utilsApiActions } = await import('../../src/core/api/handlers/dd_utils_api.ts');
			const outcome = await utilsApiActions.get_process_status?.(rqo, {
				requestId: 'zzpstatus',
				principal: OWNER,
				sessionToken,
				clientSignal,
			} as never);
			return outcome?.stream as ReadableStream<Uint8Array>;
		};

		test('a session that dies mid-stream: the typed refusal, and nothing of the job', async () => {
			const token = createSession(OWNER.userId, 'zzpstatus', false);
			const job = heldJob('gate_dead_session');
			const stream = await open(job.rqo, token);
			destroySession(token);
			job.release();
			const frames = await drainFrames(stream);
			expect(frames[0]?.is_running).toBe(true);
			expect(frames.at(-1)).toMatchObject({
				is_running: false,
				error: { code: 'auth.not_logged' },
			});
			expect(JSON.stringify(frames)).not.toContain('owner payload');
		});

		test('a live session is served to the end; a client that left gets no further frame', async () => {
			const token = createSession(OWNER.userId, 'zzpstatus', false);
			const served = heldJob('gate_live_session');
			const stream = await open(served.rqo, token);
			served.release();
			expect((await drainFrames(stream)).at(-1)?.data).toEqual({ report: 'owner payload' });

			const abort = new AbortController();
			const left = heldJob('gate_client_left');
			const abandoned = await open(left.rqo, token, abort.signal);
			abort.abort();
			const frames = await drainFrames(abandoned);
			left.release();
			destroySession(token);
			expect(frames.map((frame) => frame.is_running)).toEqual([true]);
		});
	});

	test('RDA-591: ticks a client does not read are not queued; the terminal frame still is', async () => {
		let release: () => void = () => {};
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const record = mediaJobs.submit(
			'slow_reader',
			async () => {
				await gate;
				return { built: true };
			},
			{ lane: 'media' },
		);
		const { stream } = getUtilsProcessStatus(
			rqoFor({ pid: process.pid, pfile: `${record.id}.json` }),
			OWNER,
		);
		await Bun.sleep(1300); // five ticks at the 250 ms floor, nothing read
		release();
		await Bun.sleep(300);
		const frames = await drainFrames(stream as ReadableStream<Uint8Array>);
		expect(frames.map((frame) => frame.is_running)).toEqual([true, false]);
	});

	test('an OWNED job streams to its owner and to an admin, never to another user', async () => {
		// What a tool's background run mints: the frames carry that user's payload
		// (an import report), and the id is derived — so ownership is the boundary.
		const record = mediaJobs.submit(
			'tool_import_dedalo_csv_import_files',
			async () => ({ rows: 7 }),
			{
				lane: 'maintenance',
				userId: OWNER.userId,
			},
		);
		const pfile = `${record.id}.json`;
		// Wait for the job to actually finish — NOT a fixed sleep: the registry has a
		// concurrency cap, so under a full-suite run this job can sit queued behind
		// another suite's jobs, and a timed wait makes the test flaky.
		while (mediaJobs.status(record.id)?.status === 'queued' || record.status === 'running') {
			await Bun.sleep(10);
		}

		for (const principal of [OWNER, ADMIN]) {
			const frames = await drainFrames(
				getUtilsProcessStatus(rqoFor({ pid: process.pid, pfile }), principal)
					.stream as ReadableStream<Uint8Array>,
			);
			const last = frames[frames.length - 1];
			expect((last?.data as { rows?: number })?.rows).toBe(7);
		}

		// The other user gets the same answer as a NON-EXISTENT job — no oracle, and
		// no payload.
		const frames = await drainFrames(
			getUtilsProcessStatus(rqoFor({ pid: process.pid, pfile }), OTHER_USER)
				.stream as ReadableStream<Uint8Array>,
		);
		expect(frames.length).toBe(1);
		expect(frames[0]?.is_running).toBe(false);
		expect(frames[0]?.errors).toContain('process file not found');
		// The payload never reaches them. (Assert on the payload KEY: the not-found
		// frame echoes the pfile name, which embeds the pid — so a bare digit would
		// match by accident.)
		expect(JSON.stringify(frames[0]?.data)).not.toContain('rows');
	}, 15000);
});
