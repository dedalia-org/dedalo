/**
 * Job-status surface gate (audit DEC-22a / S2-15 + S2-16).
 *
 * Drives BOTH status wires END-TO-END through dispatchToolRequest (all the
 * real gates: tool-name shape, dd1324 active + authorized, action resolution):
 *  - tool_upload.get_job_status serves the media JobStatusFrame for a scratch
 *    job submitted to the process-wide MediaJobManager;
 *  - the RESERVED framework action get_background_job_status serves a scratch
 *    background job's terminal record, scoped to the addressed tool and the
 *    requesting user (global admins exempt).
 *
 * Hermetic: DEDALO_MEDIA_PROCESSES_DIR points at a temp dir (set BEFORE the
 * module graph loads) so pfile mirrors never litter ../private/processes.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';

const scratchDir = mkdtempSync(join(tmpdir(), 'dedalo_job_status_'));
process.env.DEDALO_MEDIA_PROCESSES_DIR = markProcessesDir(scratchDir);

// Import AFTER the env override so the mediaJobs singleton persists to scratch.
const { JOB_ID_PATTERN, jobFilePath, mediaJobs } = await import('../../src/core/media/jobs.ts');
const { dispatchToolRequest } = await import('../../src/core/tools/dispatch.ts');
const { scheduleBackground, resetBackgroundJobs } = await import(
	'../../src/core/tools/background.ts'
);
const {
	backgroundJobStatusResponse,
	backgroundJobsResponse,
	BACKGROUND_JOB_STATUS_ACTION,
	BACKGROUND_JOBS_ACTION,
} = await import('../../src/core/tools/job_status.ts');

import { ok } from '../../src/core/errors/convert.ts';
import { isDedaloError } from '../../src/core/errors/index.ts';
import type { Principal } from '../../src/core/security/permissions.ts';
import type { LoadedTool } from '../../src/core/tools/loader.ts';
import type { ToolServerModule } from '../../src/core/tools/module.ts';
import { markProcessesDir } from '../helpers/test_media_root.ts';

const SUPERUSER: Principal = { userId: -1, isGlobalAdmin: true, isDeveloper: true };

/**
 * The DedaloError a call threw, or null when it returned. P1 error sweep: both
 * status wires REFUSE BY THROWING a registered code (the dispatch chokepoint
 * converts it), so the assertions below are on the CODE, not on an `errors[]`
 * token.
 */
async function refusalOf(run: () => unknown): Promise<{ code: string } | null> {
	try {
		await run();
		return null;
	} catch (error) {
		return isDedaloError(error) ? { code: error.code } : null;
	}
}

beforeAll(() => {
	resetBackgroundJobs();
});
afterAll(() => {
	resetBackgroundJobs();
	// assigning undefined coerces to the STRING "undefined"
	delete process.env.DEDALO_MEDIA_PROCESSES_DIR;
	rmSync(scratchDir, { recursive: true, force: true });
	rmSync(outsideDir, { recursive: true, force: true });
});

describe('media job status through the tool dispatch (DEC-22a)', () => {
	test('serves the frame of a completed scratch job, end-to-end', async () => {
		const record = mediaJobs.submit('test_probe', async () => ({ built: ['a.mp4'] }), {
			lane: 'media',
		});
		// Let the trivial worker finish.
		await new Promise((resolve) => setTimeout(resolve, 20));

		const response = await dispatchToolRequest(
			SUPERUSER,
			-1,
			{ model: 'tool_upload', action: 'get_job_status' },
			{ job_id: record.id },
		);
		// Envelope v2: `data` is the served-a-frame flag and the frame fields ride
		// as extension keys (the client's status machinery reads them by name).
		expect(response.ok).toBe(true);
		expect(response.is_running).toBe(false);
		expect(response.data).toEqual({ built: ['a.mp4'] });
		expect(response.errors).toEqual([]);
		// the frame's file NAME only, never a server path (RCY-212, WC-2026-12-11-media-job-instance-owner-ids)
		expect(String(response.pfile)).not.toContain('/');
		expect(existsSync(join(scratchDir, String(response.pfile)))).toBe(true);
		expect(typeof response.total_time).toBe('number');
	});

	test('a running job reports is_running true', async () => {
		let release: () => void = () => {};
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const record = mediaJobs.submit(
			'test_probe',
			async () => {
				await gate;
				return null;
			},
			{ lane: 'media' },
		);
		await new Promise((resolve) => setTimeout(resolve, 10));
		const response = await dispatchToolRequest(
			SUPERUSER,
			-1,
			{ model: 'tool_upload', action: 'get_job_status' },
			{ job_id: record.id },
		);
		expect(response.ok).toBe(true);
		expect(response.is_running).toBe(true);
		release();
		await new Promise((resolve) => setTimeout(resolve, 10));
	});

	test('unknown job id and missing job_id fail loud (no silent ok)', async () => {
		const unknown = await refusalOf(() =>
			dispatchToolRequest(
				SUPERUSER,
				-1,
				{ model: 'tool_upload', action: 'get_job_status' },
				{ job_id: 'no_such_job_1' },
			),
		);
		expect(unknown?.code).toBe('tool.job_not_found');

		const missing = await refusalOf(() =>
			dispatchToolRequest(SUPERUSER, -1, { model: 'tool_upload', action: 'get_job_status' }, {}),
		);
		expect(missing?.code).toBe('request.invalid');
	});
});

/**
 * RCD-15: the job id is CALLER INPUT that becomes a filesystem path
 * (`<processes dir>/<id>.json`). A `../` id must never reach outside the
 * processes dir — not to read (existence oracle, disclosure of another JSON's
 * `data`/`errors`) and not to WRITE (the lazy reconcile rewrites a stale
 * live-shaped record to 'interrupted'). The planted file is a SIBLING of the
 * scratch processes dir, live-shaped under a dead owner pid, so the unfixed
 * door both disclosed its payload and rewrote it.
 */
const outsideDir = `${scratchDir}_outside`;
const PLANTED = {
	id: 'planted',
	kind: 'test_probe',
	status: 'running',
	owner_pid: 999999901,
	data: { secret: 'RCD15_SENTINEL' },
	errors: [],
	createdAt: 0,
	updatedAt: 0,
};
const plantedBytes = JSON.stringify(PLANTED);
const traversalId = `../${basename(outsideDir)}/planted`;

describe('get_job_status refuses path-shaped job ids (RCD-15)', () => {
	beforeAll(() => {
		mkdirSync(outsideDir, { recursive: true });
		writeFileSync(join(outsideDir, 'planted.json'), plantedBytes);
	});

	test('a ../ id answers tool.job_not_found and the outside file is untouched', async () => {
		const refusal = await refusalOf(() =>
			dispatchToolRequest(
				SUPERUSER,
				-1,
				{ model: 'tool_upload', action: 'get_job_status' },
				{ job_id: traversalId },
			),
		);
		expect(refusal?.code).toBe('tool.job_not_found');
		expect(readFileSync(join(outsideDir, 'planted.json'), 'utf-8')).toBe(plantedBytes);
	});

	test('the registry chokepoint answers null for every path-shaped id (all callers)', () => {
		for (const id of [traversalId, `${outsideDir}/planted`, '..', '.hidden', 'a/b', 'a\\b', '']) {
			expect(mediaJobs.status(id)).toBeNull();
			expect(mediaJobs.frame(id)).toBeNull();
			expect(mediaJobs.ownerOf(id)).toBeUndefined();
		}
		expect(readFileSync(join(outsideDir, 'planted.json'), 'utf-8')).toBe(plantedBytes);
	});

	test('jobFilePath refuses a path-shaped id instead of joining it', () => {
		expect(() => jobFilePath(traversalId)).toThrow();
		expect(() => jobFilePath('a/b')).toThrow();
		// A minted-shaped id still lands INSIDE the processes dir.
		expect(jobFilePath('test_probe_1_2')).toBe(join(scratchDir, 'test_probe_1_2.json'));
		expect(JOB_ID_PATTERN.test('test_probe_1_2')).toBe(true);
	});

	test('a kind that would mint a path-shaped id is refused at submit', () => {
		// Refused AT THE MINT (the kind law), not later by the pfile door: nothing
		// is registered, no mirror is attempted.
		expect(() => mediaJobs.submit('../escape', async () => null, { lane: 'media' })).toThrow(
			/job kind '\.\.\/escape'/,
		);
	});
});

/** Fabricate a loaded tool whose name matches a REAL active dd1324 tool. */
function makeLoaded(name: string, result: unknown): LoadedTool {
	const module: ToolServerModule = {
		name,
		apiActions: {
			long_job: {
				permission: null,
				gatedInHandler: 'test fixture — the job-status wire is under test, not any gate',
				handler: async () => ok(result, { requestId: 'tool-job-status-test' }),
			},
		},
		backgroundRunnable: ['long_job'],
		// Every backgroundRunnable action declares its lane (PERF-11).
		backgroundLanes: { long_job: 'maintenance' as const },
	};
	return { module, dir: '/x', rootIndex: 0 };
}

describe('background tool-job status through the tool dispatch (S2-16)', () => {
	test('a finished background job is pollable end-to-end on its own tool', async () => {
		const loaded = makeLoaded('tool_time_machine', { imported: 42 });
		const spec = loaded.module.apiActions.long_job;
		if (spec === undefined) throw new Error('spec missing');
		const started = scheduleBackground(loaded, 'long_job', spec, {}, SUPERUSER, -1);
		expect(started.ok).toBe(true);
		expect(started.data).toBe(true); // the started flag lives in `data`
		const jobId = started.background_job_id as string;
		await new Promise((resolve) => setTimeout(resolve, 20));

		const response = await dispatchToolRequest(
			SUPERUSER,
			-1,
			{ model: 'tool_time_machine', action: BACKGROUND_JOB_STATUS_ACTION },
			{ background_job_id: jobId },
		);
		expect(response.ok).toBe(true);
		const job = response.job as Record<string, unknown>;
		expect(job.status).toBe('done');
		expect(job.tool).toBe('tool_time_machine');
		expect((job.response as Record<string, unknown>).data).toEqual({ imported: 42 });
	});

	test('a job is NOT visible through a different tool name (scope, no oracle)', async () => {
		const loaded = makeLoaded('tool_time_machine', true);
		const spec = loaded.module.apiActions.long_job;
		if (spec === undefined) throw new Error('spec missing');
		const started = scheduleBackground(loaded, 'long_job', spec, {}, SUPERUSER, -1);
		const jobId = started.background_job_id as string;
		await new Promise((resolve) => setTimeout(resolve, 20));

		// Same admin caller, DIFFERENT (also active) tool: same job_not_found as a
		// truly absent id — the wire is not an existence oracle across tools.
		const crossTool = await refusalOf(() =>
			dispatchToolRequest(
				SUPERUSER,
				-1,
				{ model: 'tool_export', action: BACKGROUND_JOB_STATUS_ACTION },
				{ background_job_id: jobId },
			),
		);
		expect(crossTool?.code).toBe('tool.job_not_found');
	});

	test("ownership scoping: a non-admin cannot read another user's job", async () => {
		const loaded = makeLoaded('tool_time_machine', true);
		const spec = loaded.module.apiActions.long_job;
		if (spec === undefined) throw new Error('spec missing');
		const started = scheduleBackground(loaded, 'long_job', spec, {}, SUPERUSER, 7);
		const jobId = started.background_job_id as string;
		await new Promise((resolve) => setTimeout(resolve, 20));

		const stranger: Principal = { userId: 8, isGlobalAdmin: false, isDeveloper: false };
		const denied = await refusalOf(() =>
			backgroundJobStatusResponse('tool_time_machine', stranger, 8, {
				background_job_id: jobId,
			}),
		);
		expect(denied?.code).toBe('tool.job_not_found');

		// The owner reads it fine; a global admin reads any user's job.
		const owner: Principal = { userId: 7, isGlobalAdmin: false, isDeveloper: false };
		expect(
			backgroundJobStatusResponse('tool_time_machine', owner, 7, { background_job_id: jobId }).ok,
		).toBe(true);
		expect(
			backgroundJobStatusResponse('tool_time_machine', SUPERUSER, -1, {
				background_job_id: jobId,
			}).ok,
		).toBe(true);
	});

	test('missing background_job_id is request.invalid, unknown id tool.job_not_found', async () => {
		const missing = await refusalOf(() =>
			dispatchToolRequest(
				SUPERUSER,
				-1,
				{ model: 'tool_time_machine', action: BACKGROUND_JOB_STATUS_ACTION },
				{},
			),
		);
		expect(missing?.code).toBe('request.invalid');

		const unknown = await refusalOf(() =>
			dispatchToolRequest(
				SUPERUSER,
				-1,
				{ model: 'tool_time_machine', action: BACKGROUND_JOB_STATUS_ACTION },
				{ background_job_id: crypto.randomUUID() },
			),
		);
		expect(unknown?.code).toBe('tool.job_not_found');
	});
});

/**
 * get_background_jobs — the LIST wire. It exists so a reloading client can find
 * the run whose id it no longer has, WITHOUT keeping a copy of that id itself:
 * the server runs the job and its registry already records tool, action and owner.
 * (The tool used to park the id in IndexedDB — per-browser, stale after a server
 * restart, and a runtime throw if the store/key pair was wrong.)
 */
describe('background job LIST through the tool dispatch', () => {
	test('a reloading client finds its running job with no id in hand', async () => {
		const loaded = makeLoaded('tool_time_machine', { imported: 1 });
		const spec = loaded.module.apiActions.long_job;
		if (spec === undefined) throw new Error('spec missing');
		resetBackgroundJobs(); // the registry is process-wide; isolate this case
		const started = scheduleBackground(loaded, 'long_job', spec, {}, SUPERUSER, -1);
		await new Promise((resolve) => setTimeout(resolve, 20));

		const response = await dispatchToolRequest(
			SUPERUSER,
			-1,
			{ model: 'tool_time_machine', action: BACKGROUND_JOBS_ACTION },
			{ action: 'long_job' },
		);
		const jobs = response.data as Record<string, unknown>[];
		expect(jobs).toHaveLength(1);
		// Exactly what the client needs to re-attach: the id it lost.
		expect(jobs[0]?.id).toBe(started.job_id as string);
		expect(jobs[0]?.tool).toBe('tool_time_machine');
		expect(jobs[0]?.action).toBe('long_job');
		// A list is a directory, not a bulk export of every report.
		expect(jobs[0]?.response).toBeUndefined();
	});

	test("a user never sees another user's jobs; a global admin sees them", () => {
		const loaded = makeLoaded('tool_time_machine', true);
		const spec = loaded.module.apiActions.long_job;
		if (spec === undefined) throw new Error('spec missing');
		resetBackgroundJobs();
		scheduleBackground(loaded, 'long_job', spec, {}, SUPERUSER, 7);

		const stranger: Principal = { userId: 8, isGlobalAdmin: false, isDeveloper: false };
		expect(backgroundJobsResponse('tool_time_machine', stranger, 8, {}).data).toEqual([]);

		const owner: Principal = { userId: 7, isGlobalAdmin: false, isDeveloper: false };
		expect(
			(backgroundJobsResponse('tool_time_machine', owner, 7, {}).data as unknown[]).length,
		).toBe(1);
		expect(
			(backgroundJobsResponse('tool_time_machine', SUPERUSER, -1, {}).data as unknown[]).length,
		).toBe(1);
	});

	test('jobs are scoped to their own tool, and narrowed by action', () => {
		const loaded = makeLoaded('tool_time_machine', true);
		const spec = loaded.module.apiActions.long_job;
		if (spec === undefined) throw new Error('spec missing');
		const owner: Principal = { userId: 7, isGlobalAdmin: false, isDeveloper: false };
		resetBackgroundJobs();
		scheduleBackground(loaded, 'long_job', spec, {}, owner, 7);

		// A different tool never sees it.
		expect(backgroundJobsResponse('tool_export', owner, 7, {}).data).toEqual([]);
		// A different action of the same tool never sees it.
		expect(
			backgroundJobsResponse('tool_time_machine', owner, 7, { action: 'other_job' }).data,
		).toEqual([]);
	});
});
