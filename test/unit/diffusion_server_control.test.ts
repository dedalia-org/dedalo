/**
 * Unit gate: the diffusion_server_control maintenance widget, re-homed onto the
 * NATIVE diffusion engine (no separate daemon). get_value now surfaces the
 * in-process advisory, the durable job queue (admin scope), the scheduler
 * status and an engine-native config summary; the action surface is
 * cancel / requeue / purge / set_scheduler / retry_pending_deletions. The old
 * socket-daemon lifecycle (start/stop/restart) is GONE and now denies loudly —
 * the lifecycle controls live on set_scheduler instead and act on DISPATCH
 * (pause / resume / drain_resume), which is the only thing there is left to
 * control now that diffusion runs in-process.
 *
 * Positive queue paths run against the REAL Postgres (this suite already needs
 * a DB for the pending-count query); every row it creates is deleted in
 * afterAll and the shared scheduler pause flag is always reset.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { dispatchWidgetRequest } from '../../src/core/area_maintenance/widgets/registry.ts';
import { DedaloError } from '../../src/core/errors/dedalo_error.ts';
import { type Principal, resolvePrincipal } from '../../src/core/security/permissions.ts';
import { runWithRequestContext } from '../../src/core/security/request_context.ts';
import type { DiffusionJobRow } from '../../src/diffusion/jobs/queue.ts';
import {
	countRunningJobs,
	deleteJobsForTests,
	enqueueDiffusionJob,
	getJobById,
} from '../../src/diffusion/jobs/queue.ts';
import {
	isSchedulerDraining,
	isSchedulerPaused,
	resumeScheduler,
} from '../../src/diffusion/jobs/scheduler.ts';

const ADMIN: Principal = { userId: -1, isGlobalAdmin: true, isDeveloper: true } as Principal;
const OWNER = 424301;
const createdJobIds: string[] = [];

/** A widget call as the dispatch makes it: inside the caller's own request scope. */
function call(action: string, options: Record<string, unknown> = {}, principal: Principal = ADMIN) {
	const scope = { principal, session: null, requestId: 'zzdsc', clientIp: '' };
	return runWithRequestContext(scope, () =>
		dispatchWidgetRequest(principal, { model: 'diffusion_server_control', action }, options),
	);
}

/** The DedaloError a widget call rejected with (fails when nothing typed was thrown). */
async function refusal(
	action: string,
	options: Record<string, unknown> = {},
): Promise<DedaloError> {
	try {
		await call(action, options);
	} catch (error) {
		expect(error).toBeInstanceOf(DedaloError);
		return error as DedaloError;
	}
	throw new Error(`expected ${action} to refuse, it answered`);
}

function spec(element: string, section: string): DiffusionJobRow['spec'] {
	return {
		diffusion_element_tipo: element,
		section_tipo: section,
		type: 'sql',
		sqo: { section_tipo: [section], limit: 10, offset: 0 },
		estimated_total: 5,
		options: {},
	};
}

beforeAll(() => resumeScheduler());
afterAll(async () => {
	resumeScheduler(); // never leak a paused scheduler to sibling suites
	await deleteJobsForTests(createdJobIds);
});

describe('diffusion_server_control widget (native engine)', () => {
	test('get_value: native advisory + scheduler status + jobs + config', async () => {
		const body = await call('get_value');
		const result = body.data as {
			engine: { state: string; checks: { engine: string; formats: string[] } };
			scheduler: {
				running: number;
				max_runners: number;
				queued: number;
				stale_after_seconds: number;
				paused: boolean;
			};
			jobs: unknown[];
			pending: number;
			config: { native: boolean; formats: string[]; langs: string[] };
			is_admin: boolean;
		};
		expect(result.engine.state).toBe('ok');
		expect(result.engine.checks.engine).toBe('native');
		expect(result.engine.checks.formats).toContain('sql');
		expect(typeof result.scheduler.max_runners).toBe('number');
		expect(result.scheduler.stale_after_seconds).toBe(20);
		expect(typeof result.scheduler.running).toBe('number');
		expect(typeof result.scheduler.queued).toBe('number');
		expect(result.scheduler.paused).toBe(false);
		expect(Array.isArray(result.jobs)).toBe(true);
		expect(result.config.formats).toContain('sql');
		expect(Array.isArray(result.config.langs)).toBe(true);
		expect(typeof result.config.native).toBe('boolean');
		expect(typeof result.pending).toBe('number');
		expect(result.is_admin).toBe(true);
	});

	test("get_value: is_admin is the CALLER's fact — false for a developer with maintenance access (SEC7-051)", async () => {
		const { installMaintenancePersonas, removeMaintenancePersonas, MAINTENANCE_PERSONAS } =
			await import('../helpers/maintenance_persona_fixture.ts');
		try {
			await installMaintenancePersonas();
			const open = await Promise.all(
				MAINTENANCE_PERSONAS.filter((p) => p.open).map((p) => resolvePrincipal(p.userId)),
			);
			const developer = open.find((p) => !p.isGlobalAdmin);
			const admin = open.find((p) => p.isGlobalAdmin);
			for (const [caller, isAdmin] of [
				[developer, false],
				[admin, true],
			] as const) {
				expect(caller).toBeDefined();
				const body = await call('get_value', {}, caller as Principal);
				expect((body.data as { is_admin: boolean }).is_admin).toBe(isAdmin);
			}
		} finally {
			await removeMaintenancePersonas();
		}
	});

	test('get_value: each job row carries the exact shape the client renders', async () => {
		// The widget's job rows ARE a wire contract — the progress bar, the state
		// badge, the attempt cell and the per-row action buttons each read a named
		// field, and a rename here renders as a blank cell rather than an error.
		// Asserting only Array.isArray (as this suite did) would let any of them
		// disappear silently. Pinned against a real enqueued job, not a fixture.
		const job = await enqueueDiffusionJob({
			ownerUserId: OWNER,
			clientProcessId: `process_diffusion_${OWNER}_dscshape_dscsec1`,
			spec: spec('dscshape', 'dscsec1'),
		});
		createdJobIds.push(job.job.job_id);

		const body = await call('get_value');
		const jobs = (body.data as { jobs: Record<string, unknown>[] }).jobs;
		const row = jobs.find((candidate) => candidate.job_id === job.job.job_id);
		expect(row, 'the freshly enqueued job is missing from get_value').toBeDefined();

		expect(Object.keys(row as Record<string, unknown>).sort()).toEqual([
			'attempt',
			'cancel_requested',
			'counter',
			'created_at',
			'element_tipo',
			'errors',
			'finished_at',
			'job_id',
			'linked_counter',
			'max_attempts',
			'msg',
			'owner_name',
			'owner_user_id',
			'phase',
			'process_id',
			'section_tipo',
			'started_at',
			'state',
			'total',
			'total_time',
			'type',
		]);
		// the fields the progress cell reads, with the types it assumes
		expect(typeof (row as { counter: unknown }).counter).toBe('number');
		expect(typeof (row as { total: unknown }).total).toBe('number');
		expect((row as { state: unknown }).state).toBe('queued');
		// not finished → no total time (the cell prints nothing rather than 0)
		expect((row as { total_time: unknown }).total_time).toBeNull();
		// process_id is the CLIENT label, never the job uuid (the row keys off
		// job_id, but every human-facing string is the label)
		expect((row as { process_id: unknown }).process_id).toBe(job.job.client_process_id);
		expect((row as { process_id: unknown }).process_id).not.toBe(job.job.job_id);
		// the user who fired it: the id always; the name is a string or null
		expect((row as { owner_user_id: unknown }).owner_user_id).toBe(OWNER);
		const ownerName = (row as { owner_name: unknown }).owner_name;
		expect(ownerName === null || typeof ownerName === 'string').toBe(true);
	});

	test('removed lifecycle methods deny loudly (no daemon to control)', async () => {
		for (const action of ['start_server', 'stop_server', 'restart_server']) {
			const error = await refusal(action);
			expect(error.code).toBe('tool.method_not_allowed');
			expect(error.details?.method).toBe(action);
		}
	});

	test('unregistered method still denies loudly', async () => {
		const error = await refusal('drop_the_server');
		expect(error.code).toBe('tool.method_not_allowed');
		expect(error.details?.method).toBe('drop_the_server');
	});

	test('cancel_process: validation + queue-backed positive path', async () => {
		expect((await refusal('cancel_process', {})).code).toBe('diffusion.invalid_job_id');

		const missing = await refusal('cancel_process', {
			job_id: '00000000-0000-0000-0000-000000000000',
		});
		expect(missing.code).toBe('resource.not_found');

		const job = await enqueueDiffusionJob({
			ownerUserId: OWNER,
			clientProcessId: `process_diffusion_${OWNER}_dsc1_dscsec1`,
			spec: spec('dsc1', 'dscsec1'),
		});
		createdJobIds.push(job.job.job_id);
		// RDA-467: another owner's run under the SAME label is not this row
		const other = await enqueueDiffusionJob({
			ownerUserId: OWNER + 1,
			clientProcessId: job.job.client_process_id,
			spec: spec('dsc1', 'dscsec2'),
		});
		createdJobIds.push(other.job.job_id);
		const cancelled = await call('cancel_process', { job_id: job.job.job_id });
		expect(cancelled.data).toBe(true);
		expect(String(cancelled.msg)).toContain('cancelled');
		expect((await getJobById(job.job.job_id))?.state).toBe('cancelled');
		expect((await getJobById(other.job.job_id))?.state).toBe('queued');
		await call('cancel_process', { job_id: other.job.job_id });
	});

	test('requeue_job: validation + revive a terminal job', async () => {
		expect((await refusal('requeue_job', {})).code).toBe('diffusion.invalid_job_id');

		const notFound = await refusal('requeue_job', {
			job_id: '00000000-0000-0000-0000-000000000000',
		});
		expect(notFound.code).toBe('diffusion.not_requeueable');

		const job = await enqueueDiffusionJob({
			ownerUserId: OWNER,
			clientProcessId: `process_diffusion_${OWNER}_dsc2_dscsec1`,
			spec: spec('dsc2', 'dscsec1'),
		});
		createdJobIds.push(job.job.job_id);
		// cancel it (queued → cancelled = terminal), then requeue.
		await call('cancel_process', { job_id: job.job.job_id });
		const requeued = await call('requeue_job', { job_id: job.job.job_id });
		expect(requeued.data).toBe(true);
		expect(String(requeued.msg)).toContain('requeued');
	});

	test('purge_jobs returns a count envelope', async () => {
		const body = await call('purge_jobs', { older_than_hours: 24 });
		expect(body.data).toBe(true);
		expect(String(body.msg)).toContain('Purged');
	});

	test('set_scheduler: validation + pause/resume flips the shared flag', async () => {
		expect((await refusal('set_scheduler', { action: 'bogus' })).code).toBe(
			'diffusion.invalid_action',
		);

		const paused = await call('set_scheduler', { action: 'pause' });
		expect(paused.data).toBe(true);
		expect(isSchedulerPaused()).toBe(true);

		const resumed = await call('set_scheduler', { action: 'resume' });
		expect(resumed.data).toBe(true);
		expect(isSchedulerPaused()).toBe(false);
	});

	// The quiesce ("restart", honestly named). With an EMPTY running set it
	// completes on the first poll, so this asserts the whole round trip without
	// leaving a paused scheduler or a background wait behind.
	test('set_scheduler drain_resume: returns at once and drains an idle queue', async () => {
		// BUILD the premise instead of assuming it. requeue_job (above) kicks
		// schedulerTick, which CLAIMS the jobs this file enqueued and spawns real
		// runners; with a non-empty running set drainAndResume polls at
		// DRAIN_POLL_MS = 1000 and the 50 ms probe below reads `draining` as true
		// for a reason that has nothing to do with the round trip under test.
		// Remove the claimable set FIRST (an in-flight tick can otherwise re-claim
		// between the probe and the call), then wait — bounded, and loud if it
		// never empties. Never a longer sleep.
		await deleteJobsForTests(createdJobIds);
		const idle_deadline = Date.now() + 20000;
		while ((await countRunningJobs()) > 0 && Date.now() < idle_deadline) await Bun.sleep(100);
		expect(await countRunningJobs()).toBe(0);

		// Paused first: on an empty running set only a drain that really ran lifts it (RDA-1689).
		expect((await call('set_scheduler', { action: 'pause' })).data).toBe(true);
		expect(isSchedulerPaused()).toBe(true);

		const body = await call('set_scheduler', { action: 'drain_resume' });
		expect(body.data).toBe(true);
		expect(body.errors).toBeUndefined();
		expect(String(body.msg)).toContain('Draining');

		// Started, not awaited — the request must not carry the wait (it is bounded
		// by DRAIN_TIMEOUT_MS, minutes beyond any request budget).
		await Bun.sleep(50);
		expect(isSchedulerDraining()).toBe(false);
		expect(isSchedulerPaused()).toBe(false); // drained, then resumed itself
	});

	test('get_value reports the drain state alongside paused', async () => {
		const body = await call('get_value');
		const scheduler = (body.data as { scheduler: Record<string, unknown> }).scheduler;
		// Both flags must be present: the client renders ONE dispatch pill from
		// them, and a missing `draining` would silently read as "not draining".
		expect(typeof scheduler.paused).toBe('boolean');
		expect(typeof scheduler.draining).toBe('boolean');
	});

	test('retry_pending_deletions count_only reports the dd1758 pending rows', async () => {
		const body = await call('retry_pending_deletions', { count_only: true });
		const result = body.data as { pending: number };
		expect(typeof result.pending).toBe('number');
		expect(String(body.msg)).toContain(`${result.pending} pending deletion(s)`);
	});
});
