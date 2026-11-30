/**
 * tool_update_cache over a MULTI-SECTION sqo: a row whose section does not
 * store the selected component is a skipped, REPORTED row — never the end of
 * the run (W5 review #7, after WC-2026-11-30-write-door-membership).
 *
 * The write door's step 4b refuses a component the row's section does not
 * store with `request.invalid_data`. authorizeRowComponent matched only
 * `perm.*` and the exact `request.invalid`, so the first row of the OTHER
 * section threw out of the sweep: rows already re-saved stayed written, later
 * rows were never processed. Every batch door now classifies through
 * write_door.ts isRecordDoorRefusal.
 *
 * OUTCOME, one sweep as the superuser (total grant: membership is the only
 * verdict) over [OWNER#1, OTHER#1, OWNER#2], component zzucf2:
 *   - the run completes (ok), processing all three rows;
 *   - OTHER#1 is in errors[] as `zzucf10/zzucf2#1: refused by the write door
 *     (request.invalid_data) — nothing written`, refused === 1, and its row
 *     still has no zzucf2 key;
 *   - control: with OWNER rows only, refused === 0.
 *
 * Situation: scratch TLD zzucf (situation.ts), the dd800 runs swept after.
 * Red with the per-row classifier reverted to the exact-code match.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { sql } from '../../src/core/db/postgres.ts';
import { getMatrixTableFromTipo } from '../../src/core/ontology/resolver.ts';
import { resolvePrincipal } from '../../src/core/security/permissions.ts';
import {
	dropSituation,
	ensureSituation,
	residueOf,
	situation,
} from '../../src/core/test_data/situations/situation.ts';
import { getLoadedTool } from '../../src/core/tools/loader.ts';
import { countRecordActivityRows, sweepRecordActivityRows } from '../helpers/activity_rows.ts';
import { mustGet } from '../helpers/assert.ts';
import { DB_READY } from '../helpers/db_ready.ts';

const OWNER = 'zzucf1';
const TEXT = 'zzucf2';
const OTHER = 'zzucf10';
const USER_ID = -1;

const term = (text: string) => ({ 'lg-spa': text, 'lg-eng': text });
const text = (value: string) => [{ id: 1, lang: 'lg-nolan', value }];

const s = situation({
	tld: 'zzucf',
	name: 'update_cache foreign row',
	nodes: [
		{
			tipo: OWNER,
			parent: 'test1',
			model: 'section',
			term: term('Owner'),
			relations: [{ tipo: 'test24' }],
		},
		{
			tipo: TEXT,
			parent: OWNER,
			model: 'component_input_text',
			order_number: 1,
			term: term('Text'),
		},
		{
			tipo: OTHER,
			parent: 'test1',
			model: 'section',
			term: term('Other'),
			relations: [{ tipo: 'test24' }],
		},
		{
			tipo: 'zzucf11',
			parent: OTHER,
			model: 'component_input_text',
			order_number: 1,
			term: term('Other text'),
		},
	],
	records: [
		{ section_tipo: OWNER, section_id: 1, columns: { string: { [TEXT]: text('one') } } },
		{ section_tipo: OWNER, section_id: 2, columns: { string: { [TEXT]: text('two') } } },
		{ section_tipo: OTHER, section_id: 1, columns: { string: { zzucf11: text('x') } } },
	],
});

interface SweepResult {
	bulk_process_id: number;
	errors: string[];
	refused: number;
	records: number;
	processed: number;
}

const bulkIds: number[] = [];

async function runSweep(rows: readonly { section: string; id: number }[]): Promise<SweepResult> {
	const loaded = await getLoadedTool('tool_update_cache');
	const handler = mustGet(loaded?.module.apiActions.update_cache, 'update_cache').handler;
	const response = await handler({
		principal: await resolvePrincipal(USER_ID),
		userId: USER_ID,
		background: false,
		options: {
			section_tipo: OWNER,
			components_selection: [{ tipo: TEXT }],
			sqo: {
				section_tipo: [...new Set(rows.map((row) => row.section))],
				filter_by_locators: rows.map((row) => ({
					section_tipo: row.section,
					section_id: String(row.id),
				})),
			},
		},
	});
	expect(response.ok, JSON.stringify(response)).toBe(true);
	const data = response.data as SweepResult;
	bulkIds.push(Number(data.bulk_process_id));
	return data;
}

async function otherRowKeys(): Promise<string[]> {
	const rows = (await sql.unsafe(
		`SELECT string FROM matrix_test WHERE section_tipo = $1 AND section_id = 1`,
		[OTHER],
	)) as { string: Record<string, unknown> | null }[];
	return Object.keys(rows[0]?.string ?? {}).sort();
}

describe.if(DB_READY)('tool_update_cache — a foreign row is skipped and reported', () => {
	beforeAll(async () => {
		await dropSituation(s);
		await ensureSituation(s);
	}, 60000);

	afterAll(async () => {
		const bulkTable = mustGet(await getMatrixTableFromTipo('dd800'), 'dd800 table');
		for (const id of bulkIds) {
			await sql.unsafe(
				`DELETE FROM "${bulkTable}" WHERE section_tipo = 'dd800' AND section_id = $1`,
				[id],
			);
			await sql.unsafe(
				`DELETE FROM matrix_time_machine WHERE section_tipo = 'dd800' AND section_id = $1`,
				[id],
			);
		}
		// each run's dd800 logged a NEW activity row (W5 review 3 #8); floored
		expect(await sweepRecordActivityRows('dd800', bulkIds)).toBeGreaterThanOrEqual(bulkIds.length);
		expect(await countRecordActivityRows('dd800', bulkIds)).toBe(0);
		expect(await dropSituation(s)).toBe(0);
		expect(await residueOf(s)).toBe(0);
	});

	test('the run completes; the OTHER row is one reported refusal, nothing written to it', async () => {
		const result = await runSweep([
			{ section: OWNER, id: 1 },
			{ section: OTHER, id: 1 },
			{ section: OWNER, id: 2 },
		]);
		expect(result.records).toBe(3);
		// PROCESSED, not matched (W5 review 3 #6): a loop that stopped at the
		// refused row still matched 3
		expect(result.processed).toBe(3);
		expect(result.refused).toBe(1);
		expect(result.errors).toContain(
			`${OTHER}/${TEXT}#1: refused by the write door (request.invalid_data) — nothing written`,
		);
		expect(await otherRowKeys()).toEqual(['zzucf11']);
	});

	test('control: owner rows only — no refusal', async () => {
		const result = await runSweep([
			{ section: OWNER, id: 1 },
			{ section: OWNER, id: 2 },
		]);
		expect(result.records).toBe(2);
		expect(result.processed).toBe(2);
		expect(result.refused).toBe(0);
	});
});
