/**
 * THE REVOCATION'S ACTIVITY ROW (security/revocation.ts auditRevocation, 2026-12-10).
 *
 * A revocation that TOOK something (sessions, recovery codes) or FAILED (RCZ-278: driven
 * by a store that throws, with nothing taken) writes one
 * dd42 'LOG OUT' row: WHO = the account that lost its access, `by` = the acting
 * principal read at revoke time, counts only. Nothing taken → no row; a caller that
 * writes its own row (`callerAudits`, the root CLI) → no row.
 *
 * Sessions only (the sqlite store), no user record: the account id is a number the
 * gate picks; the activity rows it causes are swept.
 */

import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { sql } from '../../src/core/db/postgres.ts';
import { registerAccountRunCanceller } from '../../src/core/diffusion_bridge/account_runs.ts';
import {
	JOB_LANES,
	type JobRecord,
	MediaJobManager,
	mediaJobs,
} from '../../src/core/media/jobs.ts';
import { runWithRequestContext } from '../../src/core/security/request_context.ts';
import {
	reactToRecordComponentWrite,
	revokeAccountAccess,
} from '../../src/core/security/revocation.ts';
import { runWithoutAccountRevocation } from '../../src/core/security/revocation_scope.ts';
import * as sessionMedia from '../../src/core/security/session_media.ts';
import { createSession, getSession } from '../../src/core/security/session_store.ts';
import { registerAccountWorkStopper } from '../../src/core/tools/account_work.ts';
import {
	deleteJobsForTests,
	enqueueDiffusionJob,
	getJobById,
	isCancelRequested,
} from '../../src/diffusion/jobs/queue.ts';
import { DIFFUSION_JOBS_TABLE } from '../../src/diffusion/jobs/schema.ts';
import { registerAccountRunStop } from '../../src/write_process_boot.ts';
import {
	activityMark,
	activityRowsSince,
	sweepSeenActivityRows,
} from '../helpers/activity_rows.ts';
import { DB_READY } from '../helpers/db_ready.ts';
import { ensureDiffusionScratchTables } from '../helpers/diffusion_scratch_tables.ts';
import { registerSessionCleanup } from '../helpers/session_cleanup.ts';

registerSessionCleanup();

const LOG_OUT = 2;
const ACCOUNT = 900_000_000 + (process.pid % 100_000);
const ADMIN = ACCOUNT + 1;

beforeAll(async () => {
	if (DB_READY) await ensureDiffusionScratchTables();
});

afterAll(async () => {
	await sweepSeenActivityRows();
});

describe.if(DB_READY)('revocation → Activity LOG OUT row', () => {
	test('sessions taken → one row naming the account, the actor, the counts, the host', async () => {
		createSession(ACCOUNT, 'zzrevoke', false);
		createSession(ACCOUNT, 'zzrevoke', false);
		const mark = await activityMark();
		const outcome = runWithRequestContext(
			{
				principal: { userId: ADMIN, isGlobalAdmin: true, isDeveloper: false },
				session: null,
				requestId: 'revocation_activity',
				clientIp: '198.51.100.4',
			},
			() => revokeAccountAccess(ACCOUNT, 'gate: account deactivated'),
		);
		expect(outcome.sessions).toBe(2);
		await outcome.activity;
		const rows = await activityRowsSince(mark, LOG_OUT, ACCOUNT);
		expect(rows).toHaveLength(1);
		expect(rows[0]?.where).toBe('dd229');
		expect(rows[0]?.host).toBe('198.51.100.4');
		expect(rows[0]?.data).toMatchObject({
			cause: 'revocation',
			reason: 'gate: account deactivated',
			user_id: ACCOUNT,
			by: ADMIN,
			sessions_ended: 2,
			resets_dropped: 0,
			jobs_stopped: 0,
			acting_session_kept: false,
			failed: false,
		});
	});

	// RCZ-278: the FAILED arm alone schedules the row — nothing taken (sessions 0, resets 0),
	// the store throwing at the first take. The account's access may still be live, and
	// this row is the only durable trace an operator gets.
	test('a FAILED revocation (nothing taken) → one row, failed: true, the FAILED message', async () => {
		const mark = await activityMark();
		const quiet = spyOn(console, 'error').mockImplementation(() => undefined);
		const broken = spyOn(sessionMedia, 'endUserSessionsDetail').mockImplementation(() => {
			throw new Error('SQLITE_FULL: database or disk is full (gate)');
		});
		let outcome: ReturnType<typeof revokeAccountAccess>;
		let calls = 0;
		try {
			outcome = runWithRequestContext(
				{
					principal: { userId: ADMIN, isGlobalAdmin: true, isDeveloper: false },
					session: null,
					requestId: 'revocation_activity_failed',
					clientIp: '198.51.100.5',
				},
				() => revokeAccountAccess(ACCOUNT, 'gate: store failed'),
			);
			calls = broken.mock.calls.length;
		} finally {
			broken.mockRestore();
			quiet.mockRestore();
		}
		expect(calls).toBe(1);
		expect(outcome).toMatchObject({ failed: true, sessions: 0, resets: 0 });
		await outcome.activity;
		const rows = await activityRowsSince(mark, LOG_OUT, ACCOUNT);
		expect(rows).toHaveLength(1);
		expect(rows[0]?.where).toBe('dd229');
		expect(rows[0]?.host).toBe('198.51.100.5');
		expect(rows[0]?.data).toMatchObject({
			msg: 'Access revocation FAILED',
			cause: 'revocation',
			reason: 'gate: store failed',
			user_id: ACCOUNT,
			by: ADMIN,
			sessions_ended: 0,
			resets_dropped: 0,
			failed: true,
		});
	});

	test('nothing taken → no row; callerAudits → no row', async () => {
		const mark = await activityMark();
		const idle = revokeAccountAccess(ACCOUNT, 'gate: nothing open');
		expect(idle.sessions).toBe(0);
		await idle.activity; // it settles, having written nothing

		createSession(ACCOUNT, 'zzrevoke', false);
		const own = revokeAccountAccess(ACCOUNT, 'gate: caller audits', { callerAudits: true });
		expect(own.sessions).toBe(1);
		expect(own.activity).toBeUndefined();
		expect(await activityRowsSince(mark, LOG_OUT, ACCOUNT)).toEqual([]);
	});
});

/**
 * RDA-915 (owner ruling 2026-12-24): a revocation stops EVERY queued or running background
 * job of the account, through the job's own cancel; nobody else's. One leg per store a job
 * can live in: the job manager (every lane of it), the publication queue, and a job run by
 * ANOTHER process that shares the processes dir.
 */
describe.if(DB_READY)('revocation → the background jobs of the account stop (RDA-915)', () => {
	const runs: string[] = [];

	afterAll(async () => {
		registerAccountRunCanceller(null);
		registerAccountWorkStopper(null);
		await deleteJobsForTests(runs);
	});

	/** A job of `userId` that works until it is told to stop. */
	function longJob(
		manager: MediaJobManager,
		userId: number,
		lane: (typeof JOB_LANES)[number] = 'maintenance',
	): JobRecord {
		return manager.submit(
			`zzrevoke_${lane}`,
			({ signal }) =>
				new Promise<void>((resolve) => {
					if (signal.aborted) resolve();
					signal.addEventListener('abort', () => resolve(), { once: true });
				}),
			{ lane, userId },
		);
	}

	async function ended(record: JobRecord): Promise<string> {
		for (let i = 0; i < 100 && ['queued', 'running'].includes(record.status); i += 1) {
			await Bun.sleep(10);
		}
		return record.status;
	}

	async function publicationRun(userId: number, section: string): Promise<string> {
		const { job } = await enqueueDiffusionJob({
			ownerUserId: userId,
			clientProcessId: `process_diffusion_${userId}_zzrevoke_${section}`,
			spec: {
				diffusion_element_tipo: `zzrevoke${process.pid}`,
				section_tipo: section,
				type: 'sql',
				sqo: { section_tipo: [section], limit: 10, offset: 0 },
				estimated_total: 1,
				options: {},
			},
		});
		runs.push(job.job_id);
		return job.job_id;
	}

	test('the job manager: every lane, queued and running; another account keeps its own; the row counts them', async () => {
		const manager = JOB_LANES.map((lane) => longJob(mediaJobs, ACCOUNT, lane));
		const queued = longJob(mediaJobs, ACCOUNT);
		const other = longJob(mediaJobs, ADMIN);
		const mark = await activityMark();
		try {
			const outcome = revokeAccountAccess(ACCOUNT, 'gate: jobs');
			expect(await outcome.jobs).toBe(JOB_LANES.length + 1);
			for (const record of [...manager, queued]) expect(await ended(record)).toBe('stopped');
			expect(['queued', 'running']).toContain(other.status);
			// Jobs alone are something taken: the row is written with no session and no code.
			await outcome.activity;
			const rows = await activityRowsSince(mark, LOG_OUT, ACCOUNT);
			expect(rows).toHaveLength(1);
			expect(rows[0]?.data).toMatchObject({
				sessions_ended: 0,
				jobs_stopped: JOB_LANES.length + 1,
				failed: false,
			});
		} finally {
			mediaJobs.stop(other.id);
			await ended(other);
		}
	});

	test('a user changing their OWN password: the acting session stays, their jobs stop', async () => {
		const token = createSession(ACCOUNT, 'zzrevoke', false);
		const session = getSession(token);
		const job = longJob(mediaJobs, ACCOUNT);
		await runWithRequestContext(
			{
				principal: { userId: ACCOUNT, isGlobalAdmin: false, isDeveloper: false },
				session,
				requestId: 'revocation_own_jobs',
				clientIp: '198.51.100.6',
			},
			() => reactToRecordComponentWrite('dd128', ACCOUNT, ['dd133'], 'gate'),
		);
		expect(await ended(job)).toBe('stopped');
		expect(getSession(token)).not.toBeNull();
	});

	test('a write that is no revocation stops nothing (another field; the login cost upgrade)', async () => {
		const job = longJob(mediaJobs, ACCOUNT);
		try {
			await reactToRecordComponentWrite('dd128', ACCOUNT, ['dd1725'], 'gate');
			await runWithoutAccountRevocation('gate: suppressed', () =>
				reactToRecordComponentWrite('dd128', ACCOUNT, ['dd133'], 'gate'),
			);
			await Bun.sleep(30);
			expect(job.status).toBe('running');
		} finally {
			mediaJobs.stop(job.id);
			await ended(job);
		}
	});

	test('the publication queue: a queued run is cancelled, a running one is told to stop', async () => {
		registerAccountRunStop();
		const queued = await publicationRun(ACCOUNT, 'zzrevokea1');
		const running = await publicationRun(ACCOUNT, 'zzrevokeb1');
		const other = await publicationRun(ADMIN, 'zzrevokec1');
		await sql.unsafe(
			`UPDATE "${DIFFUSION_JOBS_TABLE}" SET state = 'running', heartbeat_at = now() WHERE job_id = $1`,
			[running],
		);
		expect(await revokeAccountAccess(ACCOUNT, 'gate: publications').jobs).toBe(2);
		expect((await getJobById(queued))?.state).toBe('cancelled');
		expect(await isCancelRequested(running)).toBe(true);
		expect((await getJobById(other))?.state).toBe('queued');
	});

	test('a job of ANOTHER process sharing the processes dir stops at its next beat; one started later does not', async () => {
		const elsewhere = new MediaJobManager({ pfileBeatMs: 0 });
		const before = longJob(elsewhere, ACCOUNT);
		await revokeAccountAccess(ACCOUNT, 'gate: other process').jobs;
		expect(before.status).toBe('running');
		await Bun.sleep(5);
		const after = longJob(elsewhere, ACCOUNT);
		elsewhere.beatPfilesNow();
		expect(await ended(before)).toBe('stopped');
		expect(['queued', 'running']).toContain(after.status);
		elsewhere.stop(after.id);
		await ended(after);
	});

	test('a family that fails is said (failed: true) and does not spare the others', async () => {
		registerAccountRunCanceller(async () => {
			throw new Error('zz queue unreachable (gate)');
		});
		const job = longJob(mediaJobs, ACCOUNT);
		const outcome = revokeAccountAccess(ACCOUNT, 'gate: family failed', { callerAudits: true });
		expect(await outcome.jobs).toBe(1);
		expect(outcome.failed).toBe(true);
		expect(await ended(job)).toBe('stopped');
	});
});
