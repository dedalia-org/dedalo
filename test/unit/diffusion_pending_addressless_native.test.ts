/**
 * P3-6 — a dd1758 unpublish_pending row that names NO record is TERMINAL, never retried
 * forever (CODE_HEALTH report P3-6; diffusion_delete.ts retryPendingDiffusion).
 *
 * Before the fix the retry loop counted such a row `remaining` and `continue`d WITHOUT
 * stamping it: it kept `last_attempt` NULL, so the window's `ORDER BY last_attempt NULLS
 * FIRST` put it at the head of EVERY pass — N addressless rows starved a window of N.
 *
 * SITUATION. A per-file scratch activity table (the DIFFUSION_ACTIVITY_TABLE seam, dropped
 * after); one unpublish_pending row whose dd1763 locator is removed (a torn row), one healthy
 * pending row under a scratch section no ontology defines.
 *
 * ASSERTED: one retry pass with a window of ONE takes the addressless row (it sorts first),
 * stamps it terminal with ADDRESSLESS_ROW_REASON, and the next pass's window reaches the
 * healthy row; the retry badge no longer counts it, while the owed-debt count still reports it.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { sql } from '../../src/core/db/postgres.ts';
import {
	countOwedUnpublishes,
	countPendingDiffusion,
	DIFFUSION_ACTION,
	__test as diffusionDeleteTest,
	ensureDiffusionActivityTable,
	logDiffusionActivity,
	RETRY_STAMP_KEY,
	retryPendingDiffusion,
} from '../../src/core/diffusion_bridge/diffusion_delete.ts';
import { DB_READY } from '../helpers/db_ready.ts';

const LEDGER = 'dedalo_ts_test_addressless_pending';
const SECTION = 'zzaddrless1';
const ELEMENT = 'zzaddrless9';
const PRELOAD_TABLE = process.env.DIFFUSION_ACTIVITY_TABLE;

const rows = { addressless: 0, healthy: 0 };

async function stampOf(rowId: number): Promise<Record<string, unknown> | null> {
	const found = (await sql.unsafe(
		`SELECT misc->'${RETRY_STAMP_KEY}' AS stamp FROM "${LEDGER}" WHERE section_id = $1`,
		[rowId],
	)) as { stamp: Record<string, unknown> | null }[];
	return found[0]?.stamp ?? null;
}

describe.if(DB_READY)('P3-6: an addressless pending row is terminal', () => {
	beforeAll(async () => {
		process.env.DIFFUSION_ACTIVITY_TABLE = LEDGER;
		await ensureDiffusionActivityTable();
		await sql.unsafe(`DELETE FROM "${LEDGER}" WHERE section_tipo = 'dd1758'`);
		const log = (sectionId: number) =>
			logDiffusionActivity({
				sectionTipo: SECTION,
				sectionId,
				elementTipo: ELEMENT,
				action: DIFFUSION_ACTION.unpublishPending,
			});
		rows.addressless = await log(1);
		rows.healthy = await log(2);
		await sql.unsafe(
			`UPDATE "${LEDGER}" SET relation = relation - 'dd1763' WHERE section_id = $1`,
			[rows.addressless],
		);
		// The floor: both rows are retryable before the pass.
		expect(await countPendingDiffusion()).toBe(2);
	}, 60_000);

	afterAll(async () => {
		await sql.unsafe(`DROP TABLE IF EXISTS "${LEDGER}"`);
		await sql.unsafe(`DROP SEQUENCE IF EXISTS "${LEDGER}_section_id_seq"`);
		if (PRELOAD_TABLE === undefined) delete process.env.DIFFUSION_ACTIVITY_TABLE;
		else process.env.DIFFUSION_ACTIVITY_TABLE = PRELOAD_TABLE;
	}, 60_000);

	test('the pass stamps it terminal, and it leaves the retry window', async () => {
		const first = await retryPendingDiffusion(1);
		expect(first).toEqual({ total: 1, retried: 0, remaining: 1 });
		const stamp = await stampOf(rows.addressless);
		expect(stamp?.terminal).toBe(diffusionDeleteTest.ADDRESSLESS_ROW_REASON);
		expect(stamp?.attempts).toBe(1);
		// The badge drops it; the debt count keeps reporting it.
		expect(await countPendingDiffusion()).toBe(1);
		expect(await countOwedUnpublishes()).toBe(2);
		// The next window of one is the healthy row, not the torn one again.
		await retryPendingDiffusion(1);
		expect((await stampOf(rows.addressless))?.attempts).toBe(1);
		expect(await stampOf(rows.healthy)).not.toBeNull();
	}, 60_000);
});
