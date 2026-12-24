/**
 * Permanent regression gate for Dédalo v7.0.0 Security Audit Wave 1:
 *   - SEC7-001 / SEC7-004 / SEC7-010: retractions (removeOrLedgerDebt) MUST run
 *     strictly before writeRows / writeGraphs in runPublicationJob, AND
 *     replayTargetLedgers must report replay failure back to the runner.
 *   - SEC7-051: requeueTerminalJob re-verifies that the OWNER of a
 *     skip_publication_state_check job is active and a global admin, and
 *     diffusion_server_control that the CALLER is one. The runner's own re-check
 *     (section grant, active, global admin) is driven in
 *     diffusion_runner_native.test.ts, "SEC7-051".
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
	diffusionControlGetValue,
	widget as diffusionControlWidget,
} from '../../src/core/area_maintenance/widgets/diffusion_server_control.ts';
import { sql } from '../../src/core/db/postgres.ts';
import { DedaloError } from '../../src/core/errors/index.ts';
import { runWithRequestContext } from '../../src/core/security/request_context.ts';
import {
	deleteJobsForTests,
	enqueueDiffusionJob,
	failedJobResult,
	finishJob,
	getJobById,
	requeueTerminalJob,
} from '../../src/diffusion/jobs/queue.ts';
import { pauseScheduler, resumeScheduler } from '../../src/diffusion/jobs/scheduler.ts';
import { DIFFUSION_JOBS_TABLE } from '../../src/diffusion/jobs/schema.ts';
import { replayTargetLedgers } from '../../src/diffusion/runner.ts';
import {
	ACL_ADMIN_USER_ID,
	ACL_NON_ADMIN_USER_ID,
	installAclIdentityFixture,
	removeAclIdentityFixture,
} from '../helpers/acl_identity_fixture.ts';
import { DB_READY } from '../helpers/db_ready.ts';
import { ensureDiffusionScratchTables } from '../helpers/diffusion_scratch_tables.ts';
import { refusalOf } from '../helpers/refusal.ts';

const REPO_ROOT = join(import.meta.dir, '../..');

describe('SEC7 Wave 1 — diffusion publishing & retraction integrity', () => {
	beforeAll(async () => {
		if (DB_READY) {
			await ensureDiffusionScratchTables();
			pauseScheduler(); // a requeue kicks it: no runner may take the row under judgement
			await installAclIdentityFixture();
		}
	});

	test('SEC7-001/004/010: removeOrLedgerDebt executes strictly before writeRows and writeGraphs', () => {
		const src = readFileSync(join(REPO_ROOT, 'src/diffusion/runner.ts'), 'utf8');
		const removeIdx = src.indexOf('await removeOrLedgerDebt(session, batch.section, unpublishIds');
		const writeRowsIdx = src.indexOf('session.writeRows(batch.section, rows)');
		const writeGraphsIdx = src.indexOf('session.writeGraphs(batch.section, documents)');
		expect(removeIdx).toBeGreaterThan(0);
		expect(writeRowsIdx).toBeGreaterThan(removeIdx);
		expect(writeGraphsIdx).toBeGreaterThan(removeIdx);

		// Disjointness filter ensures unpublishIds are stripped from rows and documents.
		expect(src).toContain('const unpublishSet = new Set(unpublishIds.map(String));');
		expect(src).toContain('!unpublishSet.has(String(row.sectionId))');
		expect(src).toContain('!unpublishSet.has(String(document.sectionId))');
	});

	test('SEC7-001: replayTargetLedgers surfaces non-acquired fence and thrown replay errors', async () => {
		const ledger = {
			kind: 'removal' as const,
			sectionTipo: 'zzdifa',
			elementTipo: 'zzdifae',
			userId: -1,
			confirmed: [],
			pending: [1],
		};
		const busy = await replayTargetLedgers(
			[ledger],
			async () => ({ acquired: false }),
			async () => new Set(),
		);
		expect(busy.replayed).toBe(false);
		if (!busy.replayed) expect(busy.error).toContain('NOT replayed');

		const failed = await replayTargetLedgers(
			[ledger],
			async () => {
				throw new Error('pg down');
			},
			async () => new Set(),
		);
		expect(failed.replayed).toBe(false);
		if (!failed.replayed) expect(failed.error).toContain('replay failed');

		const empty = await replayTargetLedgers(
			[],
			async () => ({ acquired: false }),
			async () => new Set(),
		);
		expect(empty.replayed).toBe(true);
	});

	describe.if(DB_READY)('SEC7-051: the maintenance requeue of a bypass job', () => {
		const contextOf = (userId: number, isGlobalAdmin: boolean) => ({
			principal: { userId, isGlobalAdmin, isDeveloper: false },
			session: null,
			requestId: `sec7-w1-${userId}`,
			clientIp: '127.0.0.1',
		});
		const ADMIN = contextOf(ACL_ADMIN_USER_ID, true);
		const EDITOR = contextOf(ACL_NON_ADMIN_USER_ID, false);
		const jobIds: string[] = [];

		afterAll(async () => {
			await deleteJobsForTests(jobIds);
			await removeAclIdentityFixture();
			resumeScheduler();
		});

		/** A FAILED job of `ownerUserId` that carries the bypass flag. */
		async function failedBypassJob(ownerUserId: number): Promise<string> {
			const { job } = await enqueueDiffusionJob({
				ownerUserId,
				clientProcessId: `process_diffusion_${ownerUserId}_zzsdwel_zzsdws`,
				spec: {
					diffusion_element_tipo: 'zzsdwel',
					section_tipo: 'zzsdws',
					type: 'sql',
					sqo: { section_tipo: ['zzsdws'], limit: 10, offset: 0 },
					estimated_total: 1,
					options: { skip_publication_state_check: true },
				},
			});
			jobIds.push(job.job_id);
			const claimed = (await sql.unsafe(
				`UPDATE "${DIFFUSION_JOBS_TABLE}"
				 SET state = 'running', started_at = now(), heartbeat_at = now(), attempt = attempt + 1
				 WHERE job_id = $1 RETURNING attempt`,
				[job.job_id],
			)) as { attempt: number }[];
			await finishJob(
				{ job_id: job.job_id, attempt: claimed[0]?.attempt as number },
				'failed',
				failedJobResult(new DedaloError('diffusion.run_failed'), 'sec7-w1-test'),
			);
			return job.job_id;
		}
		const stateOf = async (jobId: string) => (await getJobById(jobId))?.state;
		const requeueAs = (context: typeof ADMIN, jobId: string) => {
			const action = diffusionControlWidget.apiActions?.requeue_job;
			if (action === undefined) throw new Error('missing requeue_job action');
			return runWithRequestContext(context, () => action({ job_id: jobId }, context.principal));
		};

		test('get_value says whether the caller is a global admin', async () => {
			for (const [context, isAdmin] of [
				[ADMIN, true],
				[EDITOR, false],
			] as const) {
				const view = await runWithRequestContext(context, () => diffusionControlGetValue());
				expect((view.data as { is_admin?: boolean }).is_admin).toBe(isAdmin);
			}
		});

		// The owner is a LIVE admin, so only the caller's guard can refuse (RDA-928).
		test('a non-admin caller may not requeue a live admin’s job; a global admin may', async () => {
			const jobId = await failedBypassJob(ACL_ADMIN_USER_ID);
			const refusal = await refusalOf(requeueAs(EDITOR, jobId));
			expect(refusal.code).toBe('perm.denied');
			expect(refusal.message).toContain('Only a global admin may requeue');
			expect(await stateOf(jobId)).toBe('failed');
			await requeueAs(ADMIN, jobId);
			expect(await stateOf(jobId)).toBe('queued');
			await deleteJobsForTests([jobId]); // the element+section place is free for the next leg
		});

		// The owner exists and is active: only the owner's admin test can refuse.
		test('nobody requeues the job of an owner who is no longer global admin, or no longer exists', async () => {
			for (const [owner, reason] of [
				[ACL_NON_ADMIN_USER_ID, 'no longer global admin'],
				[999_999_942, 'is deleted'],
			] as const) {
				const jobId = await failedBypassJob(owner);
				for (const attempt of [() => requeueAs(ADMIN, jobId), () => requeueTerminalJob(jobId)]) {
					const refusal = await refusalOf(attempt());
					expect(refusal.code).toBe('perm.denied');
					expect(refusal.message).toContain(reason);
				}
				expect(await stateOf(jobId)).toBe('failed');
			}
		});
	});
});
