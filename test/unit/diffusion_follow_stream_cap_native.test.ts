/**
 * RCZ-187 (owner ruling 2026-12-18) — a diffusion follow stream has a hard lifetime, and one
 * user holds at most FOLLOW_STREAMS_PER_USER of them at once.
 *
 *  - THE LIFETIME. The job progress stream (`diffuse` / `get_process_status`) followed a job
 *    for its whole run — hours — with no deadline: a peer gone without cancel() kept its poll
 *    loop alive. It now has the queue stream's hard lifetime (one constant), ending with the
 *    last state seen, still running, `reconnect: true`; the slot and the close counter follow.
 *  - THE CAP. Each open stream is a poll loop on the shared pool: past the cap a new one is
 *    refused `diffusion.too_many_streams` {limit} before anything runs — for `diffuse`, before
 *    the job is queued (no job running with no stream) — and a closed stream gives its slot back.
 *
 * NOT HERMETIC (the action legs): resolves the synthetic ACL fixture's principals and reads /
 * writes the suite database's diffusion jobs table (rows of this file's own fake element).
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { getCounters } from '../../src/core/api/counter_store.ts';
import { sql } from '../../src/core/db/postgres.ts';
import { type Principal, resolvePrincipal } from '../../src/core/security/permissions.ts';
import {
	buildJobFollowStream,
	diffuseAction,
	followQueueAction,
	getProcessStatusAction,
} from '../../src/diffusion/api/actions.ts';
import {
	admitFollowStream,
	FOLLOW_STREAMS_PER_USER,
	openFollowStreams,
} from '../../src/diffusion/api/follow_stream_slots.ts';
import { type DiffusionJobRow, getJobByClientProcessId } from '../../src/diffusion/jobs/queue.ts';
import { pauseScheduler, resumeScheduler } from '../../src/diffusion/jobs/scheduler.ts';
import { DIFFUSION_JOBS_TABLE } from '../../src/diffusion/jobs/schema.ts';
import {
	ACL_ADMIN_USER_ID,
	ACL_GRANTED_SECTION,
	ACL_NON_ADMIN_USER_ID,
	installAclIdentityFixture,
	removeAclIdentityFixture,
} from '../helpers/acl_identity_fixture.ts';
import { DB_READY } from '../helpers/db_ready.ts';
import { ensureDiffusionScratchTables } from '../helpers/diffusion_scratch_tables.ts';
import { refusalOf } from '../helpers/refusal.ts';

/** This file's OWN fake element — never a compilable plan, never queued (refused first). */
const ELEMENT = 'zzdiffcap1';

const runningJob = (counter: number): DiffusionJobRow => ({
	job_id: '00000000-0000-4000-8000-000000001870',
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
	totals: { counter, total: 10, msg: 'Publishing' },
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

/** Every SSE frame of `stream` until it closes (bounded), parsed. */
async function frames(stream: ReadableStream<Uint8Array>, boundMs: number) {
	const reader = stream.getReader();
	const decoder = new TextDecoder();
	let text = '';
	const deadline = Date.now() + boundMs;
	while (Date.now() < deadline) {
		const next = await Promise.race([
			reader.read(),
			Bun.sleep(deadline - Date.now()).then(() => null),
		]);
		if (next === null) {
			await reader.cancel();
			throw new Error(`the stream did not close within ${boundMs} ms`);
		}
		if (next.done) break;
		text += decoder.decode(next.value);
	}
	return text
		.split('\n\n')
		.map((chunk) => chunk.trim())
		.filter((chunk) => chunk.startsWith('data:'))
		.map((chunk) => JSON.parse(chunk.slice('data:'.length)) as Record<string, unknown>);
}

describe('the job follow stream has a hard lifetime', () => {
	test('past maxMs a still-running job stream ends with its last state, running, reconnect:true — slot and close counter follow', async () => {
		let counter = 0;
		let closes = 0;
		const before = getCounters();
		const stream = buildJobFollowStream(
			async () => runningJob(++counter),
			'process_diffusion_8_test1_test3',
			10,
			{ commentHeartbeat: true, maxMs: 150, onClose: () => closes++ },
		);
		const seen = await frames(stream, 5_000);
		expect(seen.length).toBeGreaterThan(1);
		const last = seen.at(-1) as Record<string, unknown>;
		expect(last.reconnect).toBe(true);
		expect(last.is_running).toBe(true);
		expect((last.data as { msg: string }).msg).toBe('Publishing'); // the last state seen
		// only the final frame says reconnect
		expect(seen.slice(0, -1).some((frame) => frame.reconnect !== undefined)).toBe(false);
		expect(closes).toBe(1);
		const after = getCounters();
		expect(
			(after.diffusion_job_streams_closed ?? 0) - (before.diffusion_job_streams_closed ?? 0),
		).toBe(1);
		expect(
			(after.diffusion_job_streams_opened ?? 0) - (before.diffusion_job_streams_opened ?? 0),
		).toBe(1);
	});

	test('a stream that ends on its own (terminal job) releases once — the deadline never fires after', async () => {
		let closes = 0;
		const stream = buildJobFollowStream(async () => null, 'process_diffusion_8_test1_test3', 10, {
			commentHeartbeat: true,
			maxMs: 80,
			onClose: () => closes++,
		});
		const seen = await frames(stream, 5_000);
		expect(seen).toHaveLength(1);
		expect(seen[0]?.reconnect).toBeUndefined();
		await Bun.sleep(150);
		expect(closes).toBe(1);
	});
});

describe('the per-user follow-stream cap', () => {
	test(`${FOLLOW_STREAMS_PER_USER} slots are admitted, the next is diffusion.too_many_streams {limit}; release is idempotent`, async () => {
		const user = 987_187;
		const releases = Array.from({ length: FOLLOW_STREAMS_PER_USER }, () => admitFollowStream(user));
		expect(openFollowStreams(user)).toBe(FOLLOW_STREAMS_PER_USER);
		const refusal = await refusalOf(Promise.resolve().then(() => admitFollowStream(user)));
		expect(refusal.code).toBe('diffusion.too_many_streams');
		expect(refusal.details).toEqual({ limit: FOLLOW_STREAMS_PER_USER });
		releases[0]?.();
		releases[0]?.(); // a second call frees nothing more
		expect(openFollowStreams(user)).toBe(FOLLOW_STREAMS_PER_USER - 1);
		releases.push(admitFollowStream(user));
		for (const release of releases) release();
		expect(openFollowStreams(user)).toBe(0);
	});
});

describe.if(DB_READY)('the cap at the three doors', () => {
	let reader: Principal;
	let admin: Principal;
	const label = () => `process_diffusion_${reader.userId}_${ELEMENT}_${ACL_GRANTED_SECTION}`;
	beforeAll(async () => {
		await installAclIdentityFixture();
		await ensureDiffusionScratchTables();
		reader = await resolvePrincipal(ACL_NON_ADMIN_USER_ID);
		admin = await resolvePrincipal(ACL_ADMIN_USER_ID);
	});
	afterAll(async () => {
		await sql.unsafe(
			`DELETE FROM "${DIFFUSION_JOBS_TABLE}" WHERE spec->>'diffusion_element_tipo' = '${ELEMENT}'`,
		);
		await removeAclIdentityFixture();
	});

	/** Hold every slot of `user` while `run` executes, then give them back. */
	async function withCapHeld<T>(user: number, run: () => Promise<T>): Promise<T> {
		const held = Array.from({ length: FOLLOW_STREAMS_PER_USER }, () => admitFollowStream(user));
		try {
			return await run();
		} finally {
			for (const release of held) release();
		}
	}

	test('diffuse past the cap is refused BEFORE the job is queued', async () => {
		const refusal = await withCapHeld(reader.userId, () =>
			refusalOf(
				diffuseAction(
					{
						action: 'diffuse',
						dd_api: 'dd_diffusion_api',
						source: { section_tipo: ACL_GRANTED_SECTION },
						sqo: { section_tipo: [ACL_GRANTED_SECTION], limit: 1 },
						options: {
							type: 'sql',
							diffusion_element_tipo: ELEMENT,
							total: 1,
							process_id: label(),
							stub_run: true,
						},
					} as never,
					reader,
				),
			),
		);
		expect(refusal.code).toBe('diffusion.too_many_streams');
		expect(await getJobByClientProcessId(label(), null)).toBeNull();
		expect(openFollowStreams(reader.userId)).toBe(0);
	});

	test('a diffuse under the cap holds ONE slot for its stream and gives it back when the stream ends', async () => {
		pauseScheduler(); // no runner ever starts: the job stays queued
		try {
			const result = await diffuseAction(
				{
					action: 'diffuse',
					dd_api: 'dd_diffusion_api',
					source: { section_tipo: ACL_GRANTED_SECTION },
					sqo: { section_tipo: [ACL_GRANTED_SECTION], limit: 1 },
					options: {
						type: 'sql',
						diffusion_element_tipo: ELEMENT,
						total: 1,
						process_id: label(),
						stub_run: true,
					},
				} as never,
				reader,
			);
			expect(openFollowStreams(reader.userId)).toBe(1);
			await (result.stream as ReadableStream<Uint8Array>).cancel();
			expect(openFollowStreams(reader.userId)).toBe(0);
		} finally {
			await sql.unsafe(`DELETE FROM "${DIFFUSION_JOBS_TABLE}" WHERE client_process_id = $1`, [
				label(),
			]);
			resumeScheduler();
		}
	});

	test('diffuse whose enqueue FAILS gives its slot back (another owner holds the target: diffusion.target_busy)', async () => {
		// another owner's live run of the same target — the enqueue refuses after the slot was taken
		await sql.unsafe(
			`INSERT INTO "${DIFFUSION_JOBS_TABLE}" (client_process_id, owner_user_id, spec, totals, state)
			 VALUES ($1, $2, $3::jsonb, $4::jsonb, 'running')`,
			[
				`busy_${ELEMENT}`,
				admin.userId,
				{ diffusion_element_tipo: ELEMENT, section_tipo: ACL_GRANTED_SECTION, type: 'sql' },
				{ counter: 0, total: 1, msg: 'held by another owner' },
			],
		);
		try {
			const refusal = await refusalOf(
				diffuseAction(
					{
						action: 'diffuse',
						dd_api: 'dd_diffusion_api',
						source: { section_tipo: ACL_GRANTED_SECTION },
						sqo: { section_tipo: [ACL_GRANTED_SECTION], limit: 1 },
						options: {
							type: 'sql',
							diffusion_element_tipo: ELEMENT,
							total: 1,
							process_id: label(),
							stub_run: true,
						},
					} as never,
					reader,
				),
			);
			expect(refusal.code).toBe('diffusion.target_busy');
			expect(openFollowStreams(reader.userId)).toBe(0);
		} finally {
			await sql.unsafe(`DELETE FROM "${DIFFUSION_JOBS_TABLE}" WHERE client_process_id = $1`, [
				`busy_${ELEMENT}`,
			]);
		}
	});

	test('diffuse of a user at the ACTIVE JOB cap (RDA-466): refused with the limit, nothing queued, the slot is back', async () => {
		await sql.unsafe(
			`INSERT INTO "${DIFFUSION_JOBS_TABLE}" (client_process_id, owner_user_id, spec)
			 SELECT 'full_${ELEMENT}', $1, jsonb_build_object('diffusion_element_tipo', '${ELEMENT}', 'section_tipo', 'zzfull' || n)
			   FROM generate_series(1, 10) AS n`,
			[reader.userId],
		);
		try {
			const refusal = await refusalOf(
				diffuseAction(
					{
						action: 'diffuse',
						dd_api: 'dd_diffusion_api',
						source: { section_tipo: ACL_GRANTED_SECTION },
						sqo: { section_tipo: [ACL_GRANTED_SECTION], limit: 1 },
						options: {
							type: 'sql',
							diffusion_element_tipo: ELEMENT,
							total: 1,
							process_id: label(),
							stub_run: true,
						},
					} as never,
					reader,
				),
			);
			expect(refusal.code).toBe('diffusion.too_many_user_jobs');
			expect(refusal.details).toEqual({ limit: 10 });
			expect(await getJobByClientProcessId(label(), null)).toBeNull();
			expect(openFollowStreams(reader.userId)).toBe(0);
		} finally {
			await sql.unsafe(`DELETE FROM "${DIFFUSION_JOBS_TABLE}" WHERE client_process_id = $1`, [
				`full_${ELEMENT}`,
			]);
		}
	});

	test('get_process_status past the cap is refused; under it the stream holds a slot until it ends', async () => {
		const status = { action: 'get_process_status', process_id: label(), update_rate: 250 } as never;
		const refusal = await withCapHeld(reader.userId, () =>
			refusalOf(getProcessStatusAction(status, reader)),
		);
		expect(refusal.code).toBe('diffusion.too_many_streams');
		// under the cap: no such process → one terminal not-found frame, and the slot is back
		const result = await getProcessStatusAction(status, reader);
		expect(openFollowStreams(reader.userId)).toBe(1);
		const seen = await frames(result.stream as ReadableStream<Uint8Array>, 5_000);
		expect(seen).toHaveLength(1);
		expect(openFollowStreams(reader.userId)).toBe(0);
	});

	test('follow_queue past the cap is refused; a cancelled queue stream gives its slot back', async () => {
		const refusal = await withCapHeld(admin.userId, () =>
			refusalOf(followQueueAction({ action: 'follow_queue' } as never, admin)),
		);
		expect(refusal.code).toBe('diffusion.too_many_streams');
		const result = await followQueueAction({ action: 'follow_queue' } as never, admin);
		expect(openFollowStreams(admin.userId)).toBe(1);
		await (result.stream as ReadableStream<Uint8Array>).cancel();
		expect(openFollowStreams(admin.userId)).toBe(0);
	});
});
