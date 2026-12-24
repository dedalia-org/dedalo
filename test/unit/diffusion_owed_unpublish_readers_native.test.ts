/**
 * RCX-055 follow-up (W7 review #4/#10/#14/#15/#19) — every reader of dd1758 debt
 * asks ONE predicate (diffusion_delete.ts owedUnpublishClause): a pending row
 * stamped `superseded` (its record was restored and publishes again) owes
 * nothing, a `terminal` row still owes (reported, never retried).
 *
 * SITUATION. A per-file scratch activity table (the DIFFUSION_ACTIVITY_TABLE
 * seam, dropped after) and one scratch section tipo `zzowd1` that no ontology
 * defines (no diffusion target, so the public-tier scan reads only its debt):
 *   zzowd1/1  unpublish_pending                       → OWED, retryable
 *   zzowd1/2  published, then unpublish_pending + superseded → owes NOTHING
 *   zzowd1/3  unpublish_pending + terminal            → OWED, not retryable
 * Every row is aged past a 1-day window for the prune leg.
 *
 * ASSERTED, one leg per reader:
 *   Q  the retry queue's badge (countPendingDiffusion) counts 1 (row 1 only);
 *   W  the server-control widget counts 2 (rows 1 and 3 — owed, terminal kept);
 *   T  the public-tier scan's debt: pending 1, terminal 1 (row 2 not debt);
 *   H  the inspector's state: record 2 reads 'published' (the superseded row is
 *      not its latest word), record 1 'pending';
 *   P  the prune removes the aged superseded row and keeps both owed rows.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { countPendingDiffusion as widgetCount } from '../../src/core/area_maintenance/widgets/diffusion_server_control.ts';
import { sql } from '../../src/core/db/postgres.ts';
import {
	countPendingDiffusion,
	DIFFUSION_ACTION,
	ensureDiffusionActivityTable,
	logDiffusionActivity,
	pruneSettledLedgerRows,
	RETRY_STAMP_KEY,
} from '../../src/core/diffusion_bridge/diffusion_delete.ts';
import { readPublicationHistory } from '../../src/core/diffusion_bridge/publication_history.ts';
import { scanPublicTier } from '../../src/diffusion/targets/mariadb/public_tier_reconcile.ts';
import { DB_READY } from '../helpers/db_ready.ts';

const LEDGER = 'dedalo_ts_test_owed_readers';
const SECTION = 'zzowd1';
const ELEMENT = 'zzowd9';
const PRELOAD_TABLE = process.env.DIFFUSION_ACTIVITY_TABLE;

/** Row ids by role. */
const rows = { owed: 0, published: 0, superseded: 0, terminal: 0 };

async function stamp(rowId: number, key: 'superseded' | 'terminal'): Promise<void> {
	await sql.unsafe(
		`UPDATE "${LEDGER}" SET misc = jsonb_build_object('${RETRY_STAMP_KEY}',
		   jsonb_build_object('attempts', 1, '${key}', 'planted by the gate'))
		 WHERE section_id = $1`,
		[rowId],
	);
}

async function rowIds(): Promise<number[]> {
	const found = (await sql.unsafe(
		`SELECT section_id FROM "${LEDGER}" WHERE section_tipo = 'dd1758' ORDER BY section_id`,
	)) as { section_id: number }[];
	return found.map((row) => Number(row.section_id));
}

describe.if(DB_READY)('dd1758 debt: one owed predicate, every reader', () => {
	beforeAll(async () => {
		process.env.DIFFUSION_ACTIVITY_TABLE = LEDGER;
		await ensureDiffusionActivityTable();
		await sql.unsafe(`DELETE FROM "${LEDGER}" WHERE section_tipo = 'dd1758'`);
		expect(await rowIds()).toEqual([]);
		const log = (sectionId: number, action: number) =>
			logDiffusionActivity({ sectionTipo: SECTION, sectionId, elementTipo: ELEMENT, action });
		rows.owed = await log(1, DIFFUSION_ACTION.unpublishPending);
		rows.published = await log(2, DIFFUSION_ACTION.published);
		rows.superseded = await log(2, DIFFUSION_ACTION.unpublishPending);
		rows.terminal = await log(3, DIFFUSION_ACTION.unpublishPending);
		// The floor: the four planted rows landed (every leg below reads them).
		expect((await rowIds()).length).toBe(4);
		await stamp(rows.superseded, 'superseded');
		await stamp(rows.terminal, 'terminal');
		await sql.unsafe(`UPDATE "${LEDGER}" SET "timestamp" = now() - interval '30 days'`);
	}, 60_000);

	afterAll(async () => {
		await sql.unsafe(`DROP TABLE IF EXISTS "${LEDGER}"`);
		await sql.unsafe(`DROP SEQUENCE IF EXISTS "${LEDGER}_section_id_seq"`);
		if (PRELOAD_TABLE === undefined) delete process.env.DIFFUSION_ACTIVITY_TABLE;
		else process.env.DIFFUSION_ACTIVITY_TABLE = PRELOAD_TABLE;
	}, 60_000);

	test('Q the retry badge counts the retryable owed row only', async () => {
		expect(await countPendingDiffusion()).toBe(1);
	});

	test('W the server-control widget counts every OWED row (terminal kept, superseded not)', async () => {
		expect(await widgetCount()).toBe(2);
	});

	test('T the public-tier scan reports pending 1 / terminal 1', async () => {
		const scan = await scanPublicTier([SECTION]);
		expect(scan.pending_debt).toBe(1);
		expect(scan.terminal_debt).toBe(1);
	});

	test("H the inspector: a superseded row is not the record's latest word", async () => {
		expect((await readPublicationHistory(SECTION, 2)).state).toBe('published');
		expect((await readPublicationHistory(SECTION, 1)).state).toBe('pending');
		expect((await readPublicationHistory(SECTION, 3)).state).toBe('pending');
	});

	// Last: it deletes.
	test('P the prune removes the aged superseded and published rows, keeps both owed rows', async () => {
		// The ledger's NEWEST 'published' row always stays (RDA-1195): plant a later one, aged too.
		const newest = await logDiffusionActivity({
			sectionTipo: SECTION,
			sectionId: 4,
			elementTipo: ELEMENT,
			action: DIFFUSION_ACTION.published,
		});
		await sql.unsafe(`UPDATE "${LEDGER}" SET "timestamp" = now() - interval '30 days'`);
		const applied = await pruneSettledLedgerRows({ windowDays: 1, apply: true });
		expect(applied.deleted).toBe(2);
		expect(await rowIds()).toEqual([rows.owed, rows.terminal, newest]);
	});
});
