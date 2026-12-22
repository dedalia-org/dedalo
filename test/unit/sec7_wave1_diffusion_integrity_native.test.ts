/**
 * Permanent regression gate for Dédalo v7.0.0 Security Audit Wave 1:
 *   - SEC7-001 / SEC7-004 / SEC7-010: retractions (removeOrLedgerDebt) MUST run
 *     strictly before writeRows / writeGraphs in runPublicationJob, AND
 *     replayTargetLedgers must report replay failure back to the runner.
 *   - SEC7-051: runPublicationJob, requeueTerminalJob, and
 *     diffusion_server_control must re-verify live owner section grant,
 *     active status, and global-admin status for skip_publication_state_check.
 */

import { beforeAll, describe, expect, test } from 'bun:test';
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
	enqueueDiffusionJob,
	failedJobResult,
	finishJob,
	requeueTerminalJob,
} from '../../src/diffusion/jobs/queue.ts';
import { DIFFUSION_JOBS_TABLE } from '../../src/diffusion/jobs/schema.ts';
import { replayTargetLedgers } from '../../src/diffusion/runner.ts';
import { DB_READY } from '../helpers/db_ready.ts';
import { ensureDiffusionScratchTables } from '../helpers/diffusion_scratch_tables.ts';

const REPO_ROOT = join(import.meta.dir, '../..');

describe('SEC7 Wave 1 — diffusion publishing & retraction integrity', () => {
	beforeAll(async () => {
		if (DB_READY) await ensureDiffusionScratchTables();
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

	test.if(DB_READY)(
		'SEC7-051: diffusionControlGetValue reflects isGlobalAdmin, and requeue refuses non-admin & non-admin skip_check owners',
		async () => {
			const adminCtx = {
				principal: { userId: 999_999_941, isGlobalAdmin: true, isDeveloper: false },
				session: null,
				requestId: 'sec7-w1-admin',
				clientIp: '127.0.0.1',
			};
			const nonAdminCtx = {
				principal: { userId: 999_999_942, isGlobalAdmin: false, isDeveloper: false },
				session: null,
				requestId: 'sec7-w1-editor',
				clientIp: '127.0.0.1',
			};

			const adminView = await runWithRequestContext(adminCtx, () => diffusionControlGetValue());
			expect((adminView.data as { is_admin?: boolean }).is_admin).toBe(true);
			const editorView = await runWithRequestContext(nonAdminCtx, () => diffusionControlGetValue());
			expect((editorView.data as { is_admin?: boolean }).is_admin).toBe(false);

			const ownerUserId = 999_999_942;
			const enqueued = await enqueueDiffusionJob({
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
			const jobId = enqueued.job.job_id;
			try {
				const claimed = (await sql.unsafe(
					`UPDATE "${DIFFUSION_JOBS_TABLE}"
					 SET state = 'running', started_at = COALESCE(started_at, now()),
					     heartbeat_at = now(), attempt = attempt + 1
					 WHERE job_id = $1 RETURNING attempt`,
					[jobId],
				)) as { attempt: number }[];
				const attempt = claimed[0]?.attempt;
				if (attempt === undefined) throw new Error(`failed to claim ${jobId}`);
				await finishJob(
					{ job_id: jobId, attempt },
					'failed',
					failedJobResult(new DedaloError('diffusion.run_failed'), 'sec7-w1-test'),
				);

				const requeueAction = diffusionControlWidget.apiActions?.requeue_job;
				if (requeueAction === undefined) throw new Error('missing requeue_job action');
				const widgetErr = await runWithRequestContext(nonAdminCtx, () =>
					requeueAction({ job_id: jobId }, nonAdminCtx.principal),
				).catch((error: unknown) => error);
				expect(widgetErr).toBeInstanceOf(DedaloError);
				expect((widgetErr as DedaloError).code).toBe('perm.denied');

				const queueErr = await requeueTerminalJob(jobId).catch((error: unknown) => error);
				expect(queueErr).toBeInstanceOf(DedaloError);
				expect((queueErr as DedaloError).code).toBe('perm.denied');
			} finally {
				await sql.unsafe(`DELETE FROM "${DIFFUSION_JOBS_TABLE}" WHERE job_id = $1`, [jobId]);
			}
		},
	);
});
