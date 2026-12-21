/**
 * P2-21 — the `diffusion_jobs` retention DRY RUN counts what the purge would delete
 * (src/core/retention/prune.ts; the shared predicate is diffusion/jobs/queue.ts
 * PURGEABLE_TERMINAL_JOBS).
 *
 * Before the fix the dry branch returned `candidates: 0` without querying, so the
 * Maintenance retention report said "nothing to prune" for a table holding thousands of
 * terminal jobs — and the apply then deleted them.
 *
 * SITUATION. The per-run scratch jobs table of the suite (DIFFUSION_JOBS_TABLE, the
 * preload's seam). Four planted jobs, tagged by their client_process_id: two terminal jobs
 * finished 30 days ago (completed, failed), one completed an hour ago, one still queued.
 *
 * ASSERTED: the dry run counts exactly the two aged terminal jobs over whatever the table
 * held before and deletes nothing; the apply then removes those two and keeps the rest.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { sql } from '../../src/core/db/postgres.ts';
import { runRetention } from '../../src/core/retention/registry.ts';
import '../../src/core/retention/prune.ts';
import { DIFFUSION_JOBS_TABLE } from '../../src/diffusion/jobs/schema.ts';
import { DB_READY } from '../helpers/db_ready.ts';
import { ensureDiffusionScratchTables } from '../helpers/diffusion_scratch_tables.ts';

const TAG = 'p2_21_retention_dry';

async function plant(state: string, finishedAgo: string | null, slot: number): Promise<void> {
	await sql.unsafe(
		`INSERT INTO "${DIFFUSION_JOBS_TABLE}" (client_process_id, owner_user_id, spec, state, finished_at)
		 VALUES ($1, -1, $2::text::jsonb, $3, CASE WHEN $4::text IS NULL THEN NULL ELSE now() - $4::interval END)`,
		[
			TAG,
			JSON.stringify({ diffusion_element_tipo: `${TAG}_${slot}`, section_tipo: TAG }),
			state,
			finishedAgo,
		],
	);
}

async function planted(): Promise<string[]> {
	const rows = (await sql.unsafe(
		`SELECT state FROM "${DIFFUSION_JOBS_TABLE}" WHERE client_process_id = $1 ORDER BY state`,
		[TAG],
	)) as { state: string }[];
	return rows.map((row) => row.state);
}

describe.if(DB_READY)('P2-21: the diffusion_jobs retention dry run counts', () => {
	let before = 0;

	beforeAll(async () => {
		await ensureDiffusionScratchTables();
		await sql.unsafe(`DELETE FROM "${DIFFUSION_JOBS_TABLE}" WHERE client_process_id = $1`, [TAG]);
		before = (await runRetention('diffusion_jobs', { apply: false })).candidates;
		await plant('completed', '30 days', 1);
		await plant('failed', '30 days', 2);
		await plant('completed', '1 hour', 3);
		await plant('queued', null, 4);
		// the floor: the four planted rows landed
		expect(await planted()).toEqual(['completed', 'completed', 'failed', 'queued']);
	}, 60_000);

	afterAll(async () => {
		await sql.unsafe(`DELETE FROM "${DIFFUSION_JOBS_TABLE}" WHERE client_process_id = $1`, [TAG]);
	}, 60_000);

	test('dry: the aged terminal jobs are counted, nothing is deleted', async () => {
		const dry = await runRetention('diffusion_jobs', { apply: false });
		expect(dry.candidates).toBe(before + 2);
		expect(dry.deleted).toBe(0);
		expect((await planted()).length).toBe(4);
	});

	test('apply: exactly what the dry run counted leaves', async () => {
		const applied = await runRetention('diffusion_jobs', { apply: true });
		expect(applied.deleted).toBe(before + 2);
		expect(await planted()).toEqual(['completed', 'queued']);
	});
});
