/**
 * Durable diffusion job queue — lifecycle gates (DIFFUSION_PLAN D4.1).
 *
 * THE GUARANTEES under test, against the REAL Postgres:
 * - enqueue is target-unique: a second diffuse on the same element+section
 *   ATTACHES to the active run instead of double-publishing;
 * - claim is exclusive (FOR UPDATE SKIP LOCKED) and increments the attempt;
 * - progress/checkpoint/finish mutate the row the SSE layer projects;
 * - cancel is owner-scoped and finalizes queued jobs immediately;
 * - the sweeper re-queues stale running jobs while the attempt budget lasts,
 *   then fails them — the crash-recovery path the durable queue exists for.
 *
 * Every row this suite creates is deleted in afterAll (scratch hygiene). The
 * fake element/section tipos can never collide with real diffusion targets.
 */

import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { sql } from '../../src/core/db/postgres.ts';
import { DedaloError } from '../../src/core/errors/index.ts';
import type { DiffusionJobRow, JobLease } from '../../src/diffusion/jobs/queue.ts';
import {
	checkpointJob,
	claimNextQueuedJob,
	countQueuedJobs,
	deleteJobsForTests,
	enqueueDiffusionJob,
	failedJobResult,
	finishJob,
	getJobByClientProcessId,
	getJobById,
	heartbeatJob,
	isCancelRequested,
	listJobsForCaller,
	purgeTerminalJobs,
	requestCancel,
	requeueTerminalJob,
	sweepStaleJobs,
	updateJobProgress,
} from '../../src/diffusion/jobs/queue.ts';
import * as runLedger from '../../src/diffusion/jobs/run_ledger.ts';
import { appendRunLedger, clearRunLedger } from '../../src/diffusion/jobs/run_ledger.ts';
import { checkpointErrorLines } from '../../src/diffusion/jobs/run_report.ts';
import {
	DIFFUSION_JOB_LEDGER_TABLE,
	DIFFUSION_JOBS_TABLE,
} from '../../src/diffusion/jobs/schema.ts';
import { ensureDiffusionScratchTables } from '../helpers/diffusion_scratch_tables.ts';

/**
 * Claim THIS row and return its LEASE (job_id + the attempt the claim stamped).
 * `claimNextQueuedJob` takes the OLDEST queued row, which in a shared suite
 * database need not be the one a test just enqueued; the mutators are
 * lease-fenced (PUB-13), so a test that wants to write to its own row claims it
 * by id. Same transition as the real claim, on one named row.
 */
async function claimThisJob(jobId: string): Promise<JobLease> {
	const rows = (await sql.unsafe(
		`UPDATE "${DIFFUSION_JOBS_TABLE}"
		 SET state = 'running', started_at = COALESCE(started_at, now()),
		     heartbeat_at = now(), attempt = attempt + 1
		 WHERE job_id = $1 RETURNING attempt`,
		[jobId],
	)) as { attempt: number }[];
	const attempt = rows[0]?.attempt;
	if (attempt === undefined) throw new Error(`claimThisJob: no row ${jobId}`);
	return { job_id: jobId, attempt };
}

/** A checkpoint whose committed batches reported one line of the run and one of its writer. */
const REPORTED = {
	v: 2,
	batch_seq: 1,
	errors: ['zz run line'],
	writer: { errors: ['zz writer line'] },
};
const OWNER_A = 424201;
const OWNER_B = 424202;
const createdJobIds: string[] = [];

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

/** Purge every row this suite's FAKE element tipos ever created — reruns after
 * a crashed attempt must start clean (the fake tipos collide with nothing). */
async function purgeSuiteRows(): Promise<void> {
	// By element AND by label: a row with a corrupted spec (jsonb string) would
	// escape the element predicate but never the label one.
	await sql.unsafe(
		`DELETE FROM "${DIFFUSION_JOBS_TABLE}"
		 WHERE spec->>'diffusion_element_tipo' LIKE 'jobtest%'
		    OR client_process_id LIKE 'process_diffusion_424201_%'
		    OR client_process_id LIKE 'process_diffusion_424202_%'`,
	);
}

beforeAll(async () => {
	await ensureDiffusionScratchTables(); // purgeSuiteRows is raw SQL on the jobs table
	await purgeSuiteRows();
});
afterAll(async () => {
	await deleteJobsForTests(createdJobIds);
	await purgeSuiteRows();
});

describe('diffusion job queue (durable, Postgres-backed)', () => {
	test('enqueue creates a queued job; same target attaches instead of duplicating', async () => {
		const first = await enqueueDiffusionJob({
			ownerUserId: OWNER_A,
			clientProcessId: `process_diffusion_${OWNER_A}_jobtest1_jobsec1`,
			spec: spec('jobtest1', 'jobsec1'),
		});
		createdJobIds.push(first.job.job_id);
		expect(first.attached).toBe(false);
		expect(first.job.state).toBe('queued');
		expect(first.job.totals.msg).toBe('Starting diffusion...');
		expect(first.job.totals.total).toBe(5);

		const second = await enqueueDiffusionJob({
			ownerUserId: OWNER_A,
			clientProcessId: `process_diffusion_${OWNER_A}_jobtest1_jobsec1`,
			spec: spec('jobtest1', 'jobsec1'),
		});
		expect(second.attached).toBe(true);
		expect(second.job.job_id).toBe(first.job.job_id);

		// A DIFFERENT target is not blocked by the active one.
		const other = await enqueueDiffusionJob({
			ownerUserId: OWNER_A,
			clientProcessId: `process_diffusion_${OWNER_A}_jobtest2_jobsec1`,
			spec: spec('jobtest2', 'jobsec1'),
		});
		createdJobIds.push(other.job.job_id);
		expect(other.attached).toBe(false);
	});

	test('attach is SCOPED (DIFF-3): another owner, or another spec, on an active target is refused typed diffusion.target_busy', async () => {
		const active = await enqueueDiffusionJob({
			ownerUserId: OWNER_A,
			clientProcessId: `process_diffusion_${OWNER_A}_jobtest3_jobsec3`,
			spec: spec('jobtest3', 'jobsec3'),
		});
		createdJobIds.push(active.job.job_id);
		expect(active.attached).toBe(false);

		/** The enqueue outcome, or the refusal it threw. */
		async function attempt(owner: number, jobSpec: DiffusionJobRow['spec']) {
			try {
				const result = await enqueueDiffusionJob({
					ownerUserId: owner,
					clientProcessId: `process_diffusion_${owner}_jobtest3_jobsec3`,
					spec: jobSpec,
				});
				if (!result.attached) createdJobIds.push(result.job.job_id);
				return { attached: result.attached, jobId: result.job.job_id, code: null };
			} catch (error) {
				return { attached: false, jobId: null, code: (error as { code?: string }).code ?? null };
			}
		}

		// Another OWNER on the same target: refused, never handed the live run.
		const byB = await attempt(OWNER_B, spec('jobtest3', 'jobsec3'));
		expect(byB.jobId, "owner B was attached to owner A's run").toBeNull();
		expect(byB.code).toBe('diffusion.target_busy');

		// The same owner asking for ANOTHER selection: refused as well.
		const otherSelection = {
			...spec('jobtest3', 'jobsec3'),
			sqo: { section_tipo: ['jobsec3'], limit: 99, offset: 0 },
		};
		const bySpec = await attempt(OWNER_A, otherSelection);
		expect(bySpec.jobId, 'a different selection was attached to the active run').toBeNull();
		expect(bySpec.code).toBe('diffusion.target_busy');

		// CONTROL: the same owner, the same run attaches — the display-only totals
		// (estimated_total, options.total: the client's count, which moves between
		// two clicks) are not part of the run.
		const again = await attempt(OWNER_A, {
			...spec('jobtest3', 'jobsec3'),
			estimated_total: 42,
			options: { total: 42 },
		});
		expect(again.attached).toBe(true);
		expect(again.jobId).toBe(active.job.job_id);
	});

	test('claim transitions queued → running exactly once per job', async () => {
		// Two claims: each must return a DIFFERENT job (the two queued above),
		// a third finds nothing else queued from this suite... other suites may
		// queue jobs, so assert disjointness rather than emptiness.
		const claimedA = await claimNextQueuedJob('test-host');
		const claimedB = await claimNextQueuedJob('test-host');
		expect(claimedA).not.toBeNull();
		expect(claimedB).not.toBeNull();
		expect(claimedA?.job_id).not.toBe(claimedB?.job_id);
		expect(claimedA?.state).toBe('running');
		expect(claimedA?.attempt).toBe(1);
		expect(claimedA?.runner.host).toBe('test-host');
	});

	test('progress + checkpoint + finish shape the row the SSE layer reads', async () => {
		const jobId = createdJobIds[0] ?? '';
		// Claimed by the previous test — read the epoch the claim stamped.
		const claimed = await getJobById(jobId);
		const lease: JobLease = { job_id: jobId, attempt: claimed?.attempt ?? 1 };
		await heartbeatJob(lease);
		await updateJobProgress(lease, {
			counter: 3,
			msg: 'Processing records 3 of 5...',
			current: { section_id: 3, time: 120 },
			total_ms: 999,
		});
		let row = await getJobById(jobId);
		expect(row?.totals.counter).toBe(3);
		expect(row?.totals.msg).toBe('Processing records 3 of 5...');
		expect(row?.totals.current).toEqual({ section_id: 3, time: 120 });
		// The enqueue-time total survives the merge.
		expect(row?.totals.total).toBe(5);

		await updateJobProgress(lease, { counter: 4, error: 'record 4 failed' });
		row = await getJobById(jobId);
		expect(row?.errors).toEqual(['record 4 failed']);

		await finishJob(lease, 'completed', { ok: true, msg: 'OK. Request done', tables: [] });
		row = await getJobById(jobId);
		expect(row?.state).toBe('completed');
		expect(row?.finished_at).not.toBeNull();
		expect(row?.totals.msg).toBe('OK. Request done');
		expect(row?.result).toEqual({ ok: true, msg: 'OK. Request done', tables: [] });
	});

	test('cancel is owner-scoped; a queued job finalizes immediately', async () => {
		const queued = await enqueueDiffusionJob({
			ownerUserId: OWNER_A,
			clientProcessId: `process_diffusion_${OWNER_A}_jobtest3_jobsec1`,
			spec: spec('jobtest3', 'jobsec1'),
		});
		createdJobIds.push(queued.job.job_id);

		// Wrong owner: no match (id knowledge grants nothing).
		const denied = await requestCancel(queued.job.client_process_id, OWNER_B);
		expect(denied.cancelled).toBe(false);

		const cancelled = await requestCancel(queued.job.client_process_id, OWNER_A);
		expect(cancelled.cancelled).toBe(true);
		const row = await getJobById(queued.job.job_id);
		expect(row?.state).toBe('cancelled');
		expect(row?.errors).toContain('Process cancelled by user');
		expect(row?.result?.errors).toEqual([]); // present: there were none

		// A RUNNING job only gets the flag — the runner honors it between batches.
		const running = createdJobIds[1] ?? '';
		const flagBefore = await isCancelRequested(running);
		expect(flagBefore).toBe(false);
		const runningJob = await getJobById(running);
		const cancelRunning = await requestCancel(runningJob?.client_process_id ?? '', OWNER_A);
		expect(cancelRunning.cancelled).toBe(true);
		expect(await isCancelRequested(running)).toBe(true);
		expect((await getJobById(running))?.state).toBe('running');
	});

	test('one cancel by label ends EVERY active run of the label, not the first (SEC7-194)', async () => {
		const label = `process_diffusion_${OWNER_A}_jobtestall_jobsec1`;
		const ids: string[] = [];
		for (const section of ['jobsec1', 'jobsec2', 'jobsec3']) {
			const { job } = await enqueueDiffusionJob({
				ownerUserId: OWNER_A,
				clientProcessId: label,
				spec: spec('jobtestall', section),
			});
			createdJobIds.push(job.job_id);
			ids.push(job.job_id);
		}
		expect(new Set(ids).size).toBe(3); // the situation: three runs, one label
		expect((await requestCancel(label, OWNER_A)).cancelled).toBe(true);
		const rows = await Promise.all(ids.map((id) => getJobById(id)));
		// a queued run nobody finalizes is claimed later, or waits for ever
		expect(rows.map((row) => row?.state)).toEqual(['cancelled', 'cancelled', 'cancelled']);
		expect(rows.map((row) => row?.result?.ok)).toEqual([false, false, false]);
	});

	test('sweeper re-queues a stale running job, then fails it past the attempt budget', async () => {
		const victim = await enqueueDiffusionJob({
			ownerUserId: OWNER_A,
			clientProcessId: `process_diffusion_${OWNER_A}_jobtest4_jobsec1`,
			spec: spec('jobtest4', 'jobsec1'),
		});
		createdJobIds.push(victim.job.job_id);
		// Force it into running with an ancient heartbeat + attempts at the edge.
		await sql.unsafe(
			`UPDATE "${DIFFUSION_JOBS_TABLE}"
			 SET state = 'running', attempt = 2, max_attempts = 3,
			     heartbeat_at = now() - interval '1 hour'
			 WHERE job_id = $1`,
			[victim.job.job_id],
		);
		const sweep1 = await sweepStaleJobs(20);
		expect(sweep1.requeued).toContain(victim.job.job_id);
		expect((await getJobById(victim.job.job_id))?.state).toBe('queued');

		// Past the budget: interrupted → failed.
		await sql.unsafe(
			`UPDATE "${DIFFUSION_JOBS_TABLE}"
			 SET state = 'running', attempt = 3, checkpoint = $2::text::jsonb,
			     heartbeat_at = now() - interval '1 hour'
			 WHERE job_id = $1`,
			[victim.job.job_id, JSON.stringify(REPORTED)],
		);
		const sweep2 = await sweepStaleJobs(20);
		expect(sweep2.failed).toContain(victim.job.job_id);
		const failedRow = await getJobById(victim.job.job_id);
		expect(failedRow?.state).toBe('failed');
		expect(String(failedRow?.result?.msg)).toContain('Interrupted after 3 attempts');
		// The persisted outcome is a converter-made FAILURE RECORD, not a bare msg.
		expect(failedRow?.result?.ok).toBe(false);
		expect(failedRow?.result?.error).toMatchObject({
			code: 'diffusion.runner_lost',
			details: { attempts: 3 },
		});
		// What its committed batches reported is still owed (jobs/run_report.ts).
		expect(failedRow?.result?.errors).toEqual(['zz run line', 'zz writer line']);
	});

	test("a run that checkpoints BETWEEN the sweep's read and its UPDATE is alive: never requeued, never failed", async () => {
		const slow = await enqueueDiffusionJob({
			ownerUserId: OWNER_A,
			clientProcessId: `process_diffusion_${OWNER_A}_jobtest9_jobsec1`,
			spec: spec('jobtest9', 'jobsec1'),
		});
		const jobId = slow.job.job_id;
		createdJobIds.push(jobId);
		await sql.unsafe(
			`UPDATE "${DIFFUSION_JOBS_TABLE}"
			 SET state = 'running', attempt = 3, max_attempts = 3, checkpoint = $2::text::jsonb,
			     heartbeat_at = now() - interval '1 hour'
			 WHERE job_id = $1`,
			[jobId, JSON.stringify(REPORTED)],
		);
		const original = runLedger.staleRunReports;
		let readStale = false; // FLOOR: the sweep's read did find the run stale
		const between = spyOn(runLedger, 'staleRunReports').mockImplementation(async (seconds) => {
			const reports = await original(seconds);
			readStale = jobId in reports;
			await checkpointJob({ job_id: jobId, attempt: 3 }, { ...REPORTED, batch_seq: 2 });
			return reports;
		});
		let swept: Awaited<ReturnType<typeof sweepStaleJobs>>;
		try {
			swept = await sweepStaleJobs(20);
		} finally {
			between.mockRestore();
		}
		expect(readStale).toBe(true);
		expect([...swept.requeued, ...swept.failed, ...swept.refused]).not.toContain(jobId);
		const row = await getJobById(jobId);
		expect(row?.state).toBe('running');
		expect(row?.attempt).toBe(3);
		// control: stale again and silent, the same sweep does fail it
		await sql.unsafe(
			`UPDATE "${DIFFUSION_JOBS_TABLE}" SET heartbeat_at = now() - interval '1 hour' WHERE job_id = $1`,
			[jobId],
		);
		expect((await sweepStaleJobs(20)).failed).toContain(jobId);
	});

	test('checkpointErrorLines: the run and writer lines of a v2 checkpoint, nothing from any other', () => {
		expect(checkpointErrorLines(REPORTED)).toEqual(['zz run line', 'zz writer line']);
		expect(checkpointErrorLines({ v: 2, batch_seq: 0 })).toEqual([]);
		// a pre-ledger checkpoint restarts from zero: its batches are published again
		expect(checkpointErrorLines({ ...REPORTED, v: undefined })).toEqual([]);
		expect(checkpointErrorLines({})).toEqual([]);
		expect(checkpointErrorLines(null)).toEqual([]);
	});

	test('a lost run that had reported nothing keeps no `errors` key: the batch it died in told nobody', async () => {
		const lost = await enqueueDiffusionJob({
			ownerUserId: OWNER_A,
			clientProcessId: `process_diffusion_${OWNER_A}_jobtest7_jobsec1`,
			spec: spec('jobtest7', 'jobsec1'),
		});
		createdJobIds.push(lost.job.job_id);
		await sql.unsafe(
			`UPDATE "${DIFFUSION_JOBS_TABLE}"
			 SET state = 'running', attempt = 3, max_attempts = 3,
			     heartbeat_at = now() - interval '1 hour'
			 WHERE job_id = $1`,
			[lost.job.job_id],
		);
		expect((await sweepStaleJobs(20)).failed).toContain(lost.job.job_id);
		const row = await getJobById(lost.job.job_id);
		expect(row?.state).toBe('failed');
		expect(Object.keys(row?.result ?? {})).not.toContain('errors');
	});

	test('a re-queued run cancelled while it waits tells what its earlier attempt reported', async () => {
		const waiting = await enqueueDiffusionJob({
			ownerUserId: OWNER_A,
			clientProcessId: `process_diffusion_${OWNER_A}_jobtest8_jobsec1`,
			spec: spec('jobtest8', 'jobsec1'),
		});
		createdJobIds.push(waiting.job.job_id);
		await sql.unsafe(
			`UPDATE "${DIFFUSION_JOBS_TABLE}" SET checkpoint = $2::text::jsonb WHERE job_id = $1`,
			[waiting.job.job_id, JSON.stringify(REPORTED)],
		);
		expect((await requestCancel(waiting.job.client_process_id, OWNER_A)).cancelled).toBe(true);
		const row = await getJobById(waiting.job.job_id);
		expect(row?.state).toBe('cancelled');
		expect(row?.result?.errors).toEqual(['zz run line', 'zz writer line']);
	});

	test('lookups are owner-scoped (admin scope = null sees all)', async () => {
		const label = `process_diffusion_${OWNER_A}_jobtest1_jobsec1`;
		expect(await getJobByClientProcessId(label, OWNER_A)).not.toBeNull();
		expect(await getJobByClientProcessId(label, OWNER_B)).toBeNull();
		expect(await getJobByClientProcessId(label, null)).not.toBeNull();

		const mineA = await listJobsForCaller(OWNER_A);
		expect(mineA.some((job) => job.owner_user_id !== OWNER_A)).toBe(false);
		expect(mineA.length).toBeGreaterThanOrEqual(3);
		const forB = await listJobsForCaller(OWNER_B);
		expect(forB.some((job) => job.owner_user_id === OWNER_A)).toBe(false);
	});

	test('countQueuedJobs sees a freshly queued job and not a finished one', async () => {
		const job = await enqueueDiffusionJob({
			ownerUserId: OWNER_A,
			clientProcessId: `process_diffusion_${OWNER_A}_jobtest5_jobsec1`,
			spec: spec('jobtest5', 'jobsec1'),
		});
		createdJobIds.push(job.job.job_id);
		expect(await countQueuedJobs()).toBeGreaterThanOrEqual(1);
		await finishJob(await claimThisJob(job.job.job_id), 'completed', { ok: true, msg: 'done' });
		// The row is no longer queued (other suites may still have queued rows, so
		// assert on THIS job's state rather than a global count).
		expect((await getJobById(job.job.job_id))?.state).toBe('completed');
	});

	test('requeueTerminalJob revives a failed job with a fresh attempt budget', async () => {
		const job = await enqueueDiffusionJob({
			ownerUserId: OWNER_A,
			clientProcessId: `process_diffusion_${OWNER_A}_jobtest6_jobsec1`,
			spec: spec('jobtest6', 'jobsec1'),
		});
		createdJobIds.push(job.job.job_id);
		await finishJob(
			await claimThisJob(job.job.job_id),
			'failed',
			failedJobResult(new DedaloError('diffusion.run_failed'), 'boom'),
		);

		const failed = await getJobById(job.job.job_id);

		const requeued = await requeueTerminalJob(job.job.job_id);
		expect(requeued).not.toBeNull();
		expect(requeued?.state).toBe('queued');
		// The budget is granted FORWARD: `attempt` is the epoch (PUB-13) and is
		// never rewound — rewinding it would re-issue an epoch a slow runner from
		// the previous claim may still hold. max_attempts moves instead.
		expect(requeued?.attempt).toBe(failed?.attempt);
		expect(requeued?.max_attempts).toBe((failed?.attempt ?? 0) + 3);
		expect(requeued?.finished_at).toBeNull();
		expect(requeued?.cancel_requested).toBe(false);
		expect(requeued?.errors).toEqual([]);
		expect(requeued?.totals.msg).toBe('Requeued by admin');
	});

	test('requeueTerminalJob is a no-op on a running job (state guard)', async () => {
		const job = await enqueueDiffusionJob({
			ownerUserId: OWNER_A,
			clientProcessId: `process_diffusion_${OWNER_A}_jobtest7_jobsec1`,
			spec: spec('jobtest7', 'jobsec1'),
		});
		createdJobIds.push(job.job.job_id);
		await sql.unsafe(`UPDATE "${DIFFUSION_JOBS_TABLE}" SET state = 'running' WHERE job_id = $1`, [
			job.job.job_id,
		]);
		expect(await requeueTerminalJob(job.job.job_id)).toBeNull();
		expect((await getJobById(job.job.job_id))?.state).toBe('running');
	});

	test('the run ledger is SELF-FENCED (DIFF-1): a stale lease appends and clears nothing', async () => {
		const enqueued = await enqueueDiffusionJob({
			ownerUserId: OWNER_A,
			clientProcessId: `process_diffusion_${OWNER_A}_jobtest9_jobsec9`,
			spec: spec('jobtest9', 'jobsec9'),
		});
		createdJobIds.push(enqueued.job.job_id);
		const lease = await claimThisJob(enqueued.job.job_id);
		const stale: JobLease = { job_id: lease.job_id, attempt: lease.attempt - 1 };
		const event = { kind: 'used' as const, sectionTipo: 'jobsec9', sectionId: 1 };
		const ledgerRows = async (): Promise<number> => {
			const rows = (await sql.unsafe(
				`SELECT count(*)::int AS n FROM "${DIFFUSION_JOB_LEDGER_TABLE}" WHERE job_id = $1`,
				[lease.job_id],
			)) as { n: number }[];
			return rows[0]?.n ?? 0;
		};

		const refused = await appendRunLedger(stale, 1, [event]).then(
			() => null,
			(error: unknown) => error,
		);
		expect((refused as { code?: string } | null)?.code).toBe('diffusion.lease_revoked');
		expect(await ledgerRows(), 'a stale lease appended to the run ledger').toBe(0);

		await appendRunLedger(lease, 1, [event]);
		expect(await ledgerRows()).toBe(1);
		await clearRunLedger(stale);
		expect(await ledgerRows(), 'a stale lease cleared the run ledger').toBe(1);
		await clearRunLedger(lease);
		expect(await ledgerRows()).toBe(0);
	});

	test('purgeTerminalJobs removes only aged terminal rows', async () => {
		const job = await enqueueDiffusionJob({
			ownerUserId: OWNER_A,
			clientProcessId: `process_diffusion_${OWNER_A}_jobtest8_jobsec1`,
			spec: spec('jobtest8', 'jobsec1'),
		});
		createdJobIds.push(job.job.job_id);
		await finishJob(await claimThisJob(job.job.job_id), 'completed', { ok: true, msg: 'done' });

		// Not yet aged: a 24h purge leaves it.
		await purgeTerminalJobs(24);
		expect(await getJobById(job.job.job_id)).not.toBeNull();

		// Backdate finished_at past the cutoff, then purge.
		await sql.unsafe(
			`UPDATE "${DIFFUSION_JOBS_TABLE}" SET finished_at = now() - interval '48 hours' WHERE job_id = $1`,
			[job.job.job_id],
		);
		const { purged } = await purgeTerminalJobs(24);
		expect(purged).toBeGreaterThanOrEqual(1);
		expect(await getJobById(job.job.job_id)).toBeNull();
	});
});
