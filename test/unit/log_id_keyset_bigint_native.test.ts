/**
 * E9 / RCZ-096 — THE LOG-ID KEYSET CURSORS ARE BIGINT.
 *
 * 0019 widens `matrix_activity.id`, `matrix_activity_diffusion.id` and
 * `matrix_time_machine.id` to bigint so ids past 2^31-1 can exist. Every keyset
 * walk over those logs carries the last id of a page into the next statement;
 * bound back as `::int` it refuses (22003) exactly when ids pass int4 — the
 * case the widening exists for. The class (every `$n::int` carrying a
 * WIDEN_ID_TARGETS id), census 2026-12-16: the matrix_activity retention prune
 * (matrix_write.ts pruneMatrixEventRowsStep), the dd1758 settled-ledger prune
 * (diffusion_delete.ts pruneSettledLedgerStep) and the user-activity aggregation
 * (user_stats.ts aggregateActivity). The TM readers already bind bigint[].
 *
 * Each leg PLANTS rows above 2^31 in 1901 (no real row is that old), walks one
 * row per page — so the second page's cursor is a bigint id — and asserts the
 * walk sees every planted row. Red under `::int` at any one site (mutant).
 * Marked suite DB only; planted rows swept in afterAll.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { aggregateActivity } from '../../src/core/area_maintenance/user_stats.ts';
import { pruneMatrixEventRowsByAge } from '../../src/core/db/matrix_write.ts';
import { sql } from '../../src/core/db/postgres.ts';
import {
	activityTable,
	pruneSettledLedgerRows,
} from '../../src/core/diffusion_bridge/diffusion_delete.ts';
import { assertTestDatabase } from '../../src/core/test_data/test_database_marker.ts';
import { ensureDiffusionScratchTables } from '../helpers/diffusion_scratch_tables.ts';

/** Past int4 — the ids the widening exists for. */
const BASE_ID = 3_000_000_000;
const PLANTED = 3;
/** Synthetic actor — never a real user (distinct from the other user_stats gates). */
const UID = 424272;
const STAMP = '1901-01-01 00:00:00';

function plantedIds(offset: number): number[] {
	return Array.from({ length: PLANTED }, (_, index) => BASE_ID + offset + index);
}

async function plantActivity(): Promise<void> {
	for (const id of plantedIds(0)) {
		await sql.unsafe(
			`INSERT INTO matrix_activity (id, section_tipo, relation, timestamp)
			 VALUES ($1, 'dd542', $2::text::jsonb, $3::timestamp)`,
			[
				id,
				JSON.stringify({
					dd543: [
						{
							id: 1,
							type: 'dd151',
							section_id: String(UID),
							section_tipo: 'dd128',
							from_component_tipo: 'dd543',
						},
					],
				}),
				STAMP,
			],
		);
	}
}

async function plantLedger(): Promise<void> {
	for (const [index, id] of plantedIds(100).entries()) {
		await sql.unsafe(
			`INSERT INTO "${activityTable()}" (id, section_id, section_tipo, timestamp, relation)
			 VALUES ($1, $2, 'zzlogid', $3::timestamp, '{}'::jsonb)`,
			[id, 900_000 + index, STAMP],
		);
	}
}

async function sweep(): Promise<void> {
	await sql.unsafe('DELETE FROM matrix_activity WHERE id = ANY($1::bigint[])', [plantedIds(0)]);
	await sql.unsafe(`DELETE FROM "${activityTable()}" WHERE id = ANY($1::bigint[])`, [
		plantedIds(100),
	]);
}

beforeAll(async () => {
	await assertTestDatabase('log_id_keyset_bigint_native');
	// the ledger rows go to the SCRATCH activity table (refused if the preload seam is asleep)
	await ensureDiffusionScratchTables();
	await sweep();
	await plantActivity();
	await plantLedger();
});

afterAll(async () => {
	await sweep();
});

describe('RCZ-096: a keyset page cursor past int4', () => {
	test('the matrix_activity retention prune walks past an id above 2^31', async () => {
		const outcome = await pruneMatrixEventRowsByAge('matrix_activity', '1901-01-02T00:00:00Z', {
			apply: false,
			batchRows: 1,
		});
		expect(outcome.candidates).toBeGreaterThanOrEqual(PLANTED);
	});

	test('the dd1758 settled-ledger prune walks past an id above 2^31', async () => {
		const outcome = await pruneSettledLedgerRows({
			apply: false,
			batchRows: 1,
			windowDays: 0.5,
			now: new Date('1901-01-02T00:00:00Z'),
		});
		expect(outcome.candidates).toBeGreaterThanOrEqual(PLANTED);
	});

	test('the user-activity aggregation pages past an id above 2^31', async () => {
		const { rows } = await aggregateActivity(UID, null, '1901-01-02', 1);
		expect(rows).toBe(PLANTED);
	});
});
