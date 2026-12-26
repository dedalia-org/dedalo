/**
 * Diffusion queue ops-hardening gate (audit S3-63/S3-64, WS-E item 9).
 *
 * THE GUARANTEES under test, against the REAL Postgres (scratch hygiene: fake
 * tipos, every row deleted in afterAll — the diffusion_jobs.test.ts pattern):
 * - claim-with-budget: claimNextQueuedJob(host, max) returns null once the
 *   RUNNING count has reached max, even with queued work waiting (the old
 *   read-count-then-claim two-step is gone);
 * - crash-atomic sweep: ONE sweepStaleJobs call takes a stale running job all
 *   the way to 'queued' (budget left) or 'failed' (budget spent) — never
 *   parking it in 'interrupted', the black-hole state S3-63 diagnosed;
 * - the ACTIVE JOB CAP (RDA-466): queued + running jobs are capped per user and
 *   in total, under real concurrency; a refusal leaves no row; an attach, the
 *   sweeper's re-queue and a running job's own writes are never refused.
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { sql, withTransaction } from '../../src/core/db/postgres.ts';
import { ERROR_REGISTRY } from '../../src/core/errors/registry.ts';
import type { DiffusionJobRow } from '../../src/diffusion/jobs/queue.ts';
import {
	claimNextQueuedJob,
	deleteJobsForTests,
	enqueueDiffusionJob,
	getJobById,
	requeueTerminalJob,
	sweepStaleJobs,
} from '../../src/diffusion/jobs/queue.ts';
import { DIFFUSION_JOBS_TABLE } from '../../src/diffusion/jobs/schema.ts';
import { ensureDiffusionScratchTables } from '../helpers/diffusion_scratch_tables.ts';
import { refusalOf } from '../helpers/refusal.ts';

const OWNER = 424401;
const createdJobIds: string[] = [];

function spec(element: string, section: string): DiffusionJobRow['spec'] {
	return {
		diffusion_element_tipo: element,
		section_tipo: section,
		type: 'sql',
		sqo: { section_tipo: [section], limit: 10, offset: 0 },
		estimated_total: 1,
		options: {},
	};
}

async function enqueue(element: string, section: string): Promise<string> {
	const { job } = await enqueueDiffusionJob({
		ownerUserId: OWNER,
		clientProcessId: `process_diffusion_${OWNER}_${element}_${section}`,
		spec: spec(element, section),
	});
	createdJobIds.push(job.job_id);
	return job.job_id;
}

// Each claim test's FIRST statement is a raw count on the jobs table: build it
// here, never rely on an earlier file's queue call having created it (42P01
// right after `test:db:setup` otherwise).
beforeAll(async () => {
	await ensureDiffusionScratchTables();
});

afterAll(async () => {
	await deleteJobsForTests(createdJobIds);
});

/** Un-claim a job another gate of THIS run left queued (see the shared-table note). */
async function restoreForeignClaim(jobId: string): Promise<void> {
	await sql.unsafe(
		`UPDATE "${DIFFUSION_JOBS_TABLE}"
		 SET state = 'queued', runner = '{}'::jsonb, heartbeat_at = NULL,
		     attempt = GREATEST(attempt - 1, 0)
		 WHERE job_id = $1 AND state = 'running'`,
		[jobId],
	);
}

/** Claim until one of OUR jobs comes back (restoring any foreign job we caught —
 * the DEC-18 seam isolates the queue from the live system, but the per-run
 * scratch table is still SHARED by every diffusion gate of the process). */
async function claimMine(budget: number | undefined): Promise<string | null> {
	for (let i = 0; i < 10; i++) {
		const claimed = await claimNextQueuedJob('ops-test-host', budget);
		if (claimed === null) return null;
		if (createdJobIds.includes(claimed.job_id)) return claimed.job_id;
		await restoreForeignClaim(claimed.job_id);
	}
	return null;
}

describe('claim-with-budget (S3-64)', () => {
	test('claims stop at the budget even with queued work waiting', async () => {
		// The scratch table is SHARED by every gate of the run, so the budget is
		// expressed relative to the ambient running count.
		const ambientRows = (await sql.unsafe(
			`SELECT count(*)::int AS n FROM "${DIFFUSION_JOBS_TABLE}" WHERE state = 'running'`,
		)) as { n: number }[];
		const budget = (ambientRows[0]?.n ?? 0) + 2;

		const a = await enqueue('opsbudget1', 'opsbudgetsec1');
		const b = await enqueue('opsbudget2', 'opsbudgetsec2');
		const c = await enqueue('opsbudget3', 'opsbudgetsec3');

		const first = await claimMine(budget);
		const second = await claimMine(budget);
		expect(first).not.toBeNull();
		expect(second).not.toBeNull();
		// Budget spent: the next claim must refuse although a job is queued.
		const third = await claimNextQueuedJob('ops-test-host', budget);
		expect(third).toBeNull();

		// Budget-less claim (the pre-existing signature) still claims.
		const unbounded = await claimMine(undefined);
		expect(unbounded).not.toBeNull();
		// Park all three out of 'running' so they never distort the live budget
		// (deleteJobsForTests removes them at the end regardless).
		for (const id of [a, b, c]) {
			await sql.unsafe(
				`UPDATE "${DIFFUSION_JOBS_TABLE}" SET state = 'cancelled', finished_at = now() WHERE job_id = $1`,
				[id],
			);
		}
	});
});

describe('claim-with-budget under CONCURRENCY (READ COMMITTED race)', () => {
	test('N simultaneous claims with room for exactly ONE admit at most one', async () => {
		// The hazard: claimNextQueuedJob's budget check is an uncorrelated
		// count(running) subquery — under READ COMMITTED two concurrent claim
		// statements can BOTH snapshot count<max and (SKIP LOCKED handing them
		// different queued rows) BOTH admit, overshooting the budget. Repeat the
		// round several times: the race is timing-dependent, one over-admission
		// anywhere fails the gate.
		for (let round = 0; round < 8; round++) {
			const ambientRows = (await sql.unsafe(
				`SELECT count(*)::int AS n FROM "${DIFFUSION_JOBS_TABLE}" WHERE state = 'running'`,
			)) as { n: number }[];
			const budget = (ambientRows[0]?.n ?? 0) + 1; // room for exactly ONE more

			const a = await enqueue(`opsrace${round}a`, `opsracesec${round}a`);
			const b = await enqueue(`opsrace${round}b`, `opsracesec${round}b`);

			const claims = await Promise.all([
				claimNextQueuedJob('ops-race-host-1', budget),
				claimNextQueuedJob('ops-race-host-2', budget),
			]);
			const succeeded = claims.filter((claim) => claim !== null);
			// Hygiene FIRST (a failed expect must not leave running claims behind):
			// ours → cancel; a foreign scratch job caught by SKIP LOCKED → restore.
			for (const claim of succeeded) {
				if (createdJobIds.includes(claim.job_id)) {
					await sql.unsafe(
						`UPDATE "${DIFFUSION_JOBS_TABLE}" SET state = 'cancelled', finished_at = now() WHERE job_id = $1`,
						[claim.job_id],
					);
				} else {
					await restoreForeignClaim(claim.job_id);
				}
			}
			for (const id of [a, b]) {
				await sql.unsafe(
					`UPDATE "${DIFFUSION_JOBS_TABLE}" SET state = 'cancelled', finished_at = now() WHERE job_id = $1 AND state = 'queued'`,
					[id],
				);
			}
			expect(succeeded.length).toBeLessThanOrEqual(1);
		}
	}, 60_000);
});

describe('crash-atomic sweep (S3-63)', () => {
	test('one sweep call: budget left → queued; budget spent → failed; never interrupted', async () => {
		const requeueable = await enqueue('opssweep1', 'opssweepsec1');
		const doomed = await enqueue('opssweep2', 'opssweepsec2');
		await sql.unsafe(
			`UPDATE "${DIFFUSION_JOBS_TABLE}"
			 SET state = 'running', attempt = 1, max_attempts = 3,
			     heartbeat_at = now() - interval '1 hour'
			 WHERE job_id = $1`,
			[requeueable],
		);
		await sql.unsafe(
			`UPDATE "${DIFFUSION_JOBS_TABLE}"
			 SET state = 'running', attempt = 3, max_attempts = 3,
			     heartbeat_at = now() - interval '1 hour'
			 WHERE job_id = $1`,
			[doomed],
		);

		const swept = await sweepStaleJobs(20);
		expect(swept.requeued).toContain(requeueable);
		expect(swept.failed).toContain(doomed);

		const requeuedRow = await getJobById(requeueable);
		expect(requeuedRow?.state).toBe('queued');
		expect(requeuedRow?.runner).toEqual({});

		const failedRow = await getJobById(doomed);
		expect(failedRow?.state).toBe('failed');
		expect(failedRow?.finished_at).not.toBeNull();
		expect(String(failedRow?.result?.msg)).toContain('Interrupted after 3 attempts');
		expect(String(failedRow?.totals?.msg)).toContain('Interrupted after 3 attempts');

		// The black-hole state never appears (crash-atomicity is structural: one
		// UPDATE statement — but at minimum the OBSERVABLE contract holds).
		for (const id of [requeueable, doomed]) {
			expect((await getJobById(id))?.state).not.toBe('interrupted');
		}
		// Park the requeued job so the live scheduler never claims a fake tipo.
		await sql.unsafe(
			`UPDATE "${DIFFUSION_JOBS_TABLE}" SET state = 'cancelled', finished_at = now() WHERE job_id = $1`,
			[requeueable],
		);
	});
});

describe('the active job cap (RDA-466)', () => {
	const PER_USER = 10; // the shipped defaults: nothing here configures them
	const NO_LIMIT = 100_000;
	let owner = 424_500;
	beforeEach(() => {
		owner += 10; // each test counts its own users only
	});
	afterEach(async () => {
		await sql.unsafe(
			`DELETE FROM "${DIFFUSION_JOBS_TABLE}" WHERE owner_user_id BETWEEN $1 AND $2`,
			[owner, owner + 9],
		);
	});

	const request = (user: number, name: string) => ({
		ownerUserId: user,
		clientProcessId: `process_diffusion_${user}_${name}_opscapsec`,
		spec: spec(name, 'opscapsec'),
	});
	const setState = (jobId: string, state: string) =>
		sql.unsafe(
			`UPDATE "${DIFFUSION_JOBS_TABLE}" SET state = $2, heartbeat_at = now() - interval '1 hour' WHERE job_id = $1`,
			[jobId, state],
		);
	async function rowsOf(user: number): Promise<number> {
		const rows = (await sql.unsafe(
			`SELECT count(*)::int AS n FROM "${DIFFUSION_JOBS_TABLE}" WHERE owner_user_id = $1`,
			[user],
		)) as { n: number }[];
		return rows[0]?.n ?? -1;
	}
	async function activeJobs(): Promise<number> {
		const rows = (await sql.unsafe(
			`SELECT count(*)::int AS n FROM "${DIFFUSION_JOBS_TABLE}" WHERE state IN ('queued','running')`,
		)) as { n: number }[];
		return rows[0]?.n ?? -1;
	}
	/** Codes of the refused calls, `null` for each admitted one. */
	const outcomes = async (calls: Promise<unknown>[]) =>
		(await Promise.allSettled(calls)).map((outcome) =>
			outcome.status === 'fulfilled' ? null : (outcome.reason as { code?: string }).code,
		);
	/** Fill `user` to `count` jobs and answer their ids. */
	async function fill(user: number, count: number): Promise<string[]> {
		const ids: string[] = [];
		for (let i = 0; i < count; i++)
			ids.push((await enqueueDiffusionJob(request(user, `opscapfill${user}x${i}`))).job.job_id);
		return ids;
	}

	test('simultaneous requests of one user with ONE place left: one is queued, the rest leave no row', async () => {
		for (let round = 0; round < 5; round++) {
			const user = owner + round;
			await fill(user, PER_USER - 1);
			const codes = await outcomes(
				Array.from({ length: 6 }, (_, i) =>
					enqueueDiffusionJob(request(user, `opscaprace${user}x${i}`)),
				),
			);
			expect(codes.filter((code) => code === null)).toHaveLength(1);
			expect(new Set(codes.filter((code) => code !== null))).toEqual(
				new Set(['diffusion.too_many_user_jobs']),
			);
			expect(await rowsOf(user)).toBe(PER_USER);
		}
	}, 60_000);

	test('simultaneous requests of DIFFERENT users for the last place in total: one is queued', async () => {
		for (let round = 0; round < 5; round++) {
			const total = (await activeJobs()) + 1;
			const codes = await outcomes(
				Array.from({ length: 6 }, (_, i) =>
					enqueueDiffusionJob(request(owner + i, `opscaptotal${round}x${i}`), {
						perUser: PER_USER,
						total,
					}),
				),
			);
			expect(codes.filter((code) => code === null)).toHaveLength(1);
			expect(new Set(codes.filter((code) => code !== null))).toEqual(
				new Set(['diffusion.too_many_jobs']),
			);
			expect(await activeJobs()).toBe(total);
		}
	}, 60_000);

	test('the refusal names its limit (429); running jobs count, finished ones give their place back; another user is free', async () => {
		const [first] = await fill(owner, PER_USER);
		await setState(first as string, 'running');
		const refusal = await refusalOf(enqueueDiffusionJob(request(owner, 'opscapover')));
		expect([refusal.code, ERROR_REGISTRY[refusal.code].status, refusal.details]).toEqual([
			'diffusion.too_many_user_jobs',
			429,
			{ limit: PER_USER },
		]);
		const total = await activeJobs();
		const full = await refusalOf(
			enqueueDiffusionJob(request(owner + 1, 'opscapover'), { perUser: PER_USER, total }),
		);
		expect([full.code, ERROR_REGISTRY[full.code].status, full.details]).toEqual([
			'diffusion.too_many_jobs',
			429,
			{ limit: total },
		]);
		expect((await enqueueDiffusionJob(request(owner + 1, 'opscapother'))).attached).toBe(false);
		await setState(first as string, 'completed');
		expect((await enqueueDiffusionJob(request(owner, 'opscapover'))).attached).toBe(false);
	});

	test('a full user still ATTACHES to their own run, and a busy target still says it is busy', async () => {
		const [first] = await fill(owner, PER_USER);
		const again = await enqueueDiffusionJob(request(owner, `opscapfill${owner}x0`));
		expect([again.attached, again.job.job_id]).toEqual([true, first as string]);
		await fill(owner + 1, PER_USER);
		const busy = await refusalOf(enqueueDiffusionJob(request(owner + 1, `opscapfill${owner}x0`)));
		expect(busy.code).toBe('diffusion.target_busy');
	});

	test('a request for a target whose runner is mid-batch never holds up the others', async () => {
		const [running] = await fill(owner, 1);
		await setState(running as string, 'running');
		const batch = Promise.withResolvers<void>();
		const written = Promise.withResolvers<void>();
		// the runner's fenced unit: its progress update, not committed yet
		const unit = withTransaction(async () => {
			await sql.unsafe(
				`UPDATE "${DIFFUSION_JOBS_TABLE}" SET totals = totals || '{"counter":1}'::jsonb WHERE job_id = $1`,
				[running],
			);
			written.resolve();
			await batch.promise;
		});
		try {
			await written.promise;
			const codes = await Promise.race([
				outcomes([
					enqueueDiffusionJob(request(owner + 1, `opscapfill${owner}x0`)),
					enqueueDiffusionJob(request(owner + 2, 'opscapfree')),
				]),
				Bun.sleep(5_000).then(() => 'both waited for the batch'),
			]);
			expect(codes).toEqual(['diffusion.target_busy', null]);
		} finally {
			batch.resolve();
			await unit;
		}
	});

	test("the sweeper re-queues a full user's lost run: recovery never asks the cap", async () => {
		const ids = await fill(owner, PER_USER);
		await setState(ids[0] as string, 'running');
		await sql.unsafe(`UPDATE "${DIFFUSION_JOBS_TABLE}" SET attempt = 1 WHERE job_id = $1`, [
			ids[0],
		]);
		expect((await sweepStaleJobs(20)).requeued).toContain(ids[0] as string);
		expect(await rowsOf(owner)).toBe(PER_USER);
	});

	test('an admin requeue takes a place like any new run: refused at either cap with the row unchanged, simultaneous ones never exceed it', async () => {
		const ids = await fill(owner, PER_USER);
		const [lost, other] = ids as [string, string];
		await setState(lost, 'failed');
		await setState(other, 'interrupted');
		await fill(owner + 1, 1);
		await enqueueDiffusionJob(request(owner, 'opscaplate')); // 9 of 10 active: one place
		const codes = await outcomes([
			requeueTerminalJob(lost),
			requeueTerminalJob(other),
			enqueueDiffusionJob(request(owner, 'opscaplate2')),
		]);
		expect(codes.filter((code) => code === null)).toHaveLength(1);
		expect(new Set(codes.filter((code) => code !== null))).toEqual(
			new Set(['diffusion.too_many_user_jobs']),
		);
		// the total cap, on a requeue whose owner has room
		await setState(ids[2] as string, 'failed');
		const before = await getJobById(ids[2] as string);
		const refusal = await refusalOf(
			requeueTerminalJob(ids[2] as string, { perUser: NO_LIMIT, total: await activeJobs() }),
		);
		expect(refusal.code).toBe('diffusion.too_many_jobs');
		expect(await getJobById(ids[2] as string)).toEqual(before);
	});
});
