/**
 * RCY-012 (C4, Wave A hand-off) — a save's change batch is bounded by its WEIGHT.
 *
 * The class: a loop over a request's changed_data whose per-change step rebuilds
 * or scans the whole item array (applyUpdate's slice clone, an insert's append
 * copy, the relation insert door's dedup scan): Σ items, quadratic in the batch,
 * synchronous. The door charges one unit per change (dd_core_api
 * chargeChangedData); the loop now charges the array every change AFTER the first
 * rewrites (save_component.ts chargeChangeWeight), so the super-linear part is
 * bounded by the request budget. And the echo's chip merge (resolve_echo.ts
 * mergeRelationChips) is linear: a key Set, not a scan per insert.
 *
 * Legs:
 *   W1 a batch of id-less updates whose Σ items exceeds the budget is refused
 *      (request.budget_exceeded), nothing written (inside the transaction);
 *   W2 the same batch under a budget that covers it is applied (control);
 *   W3 ONE change over a large stored array charges nothing beyond the door
 *      (the server-built bulk shape: one update over 3000 items, a 10-unit budget);
 *   M1 mergeRelationChips scales linearly (N vs 4N) and answers exactly what
 *      the per-insert isLocatorInArray rule did (dedup, removes, clear).
 *
 * Mutants (each red): charge removed (W1); charge on the first change too (W3);
 * the per-insert scan restored (M1).
 *
 * Situation: test3 / test52 (component_input_text, translatable — the
 * lang-sliced class the audit measured); the record is minted and swept.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { config } from '../../src/config/config.ts';
import { RequestBudget, runWithRequestBudget } from '../../src/core/api/request_budget.ts';
import { isLocatorInArray } from '../../src/core/concepts/locator.ts';
import { sql } from '../../src/core/db/postgres.ts';
import { isDedaloError } from '../../src/core/errors/dedalo_error.ts';
import { createSectionRecord } from '../../src/core/section/record/create_record.ts';
import { mergeRelationChips } from '../../src/core/section/record/resolve_echo.ts';
import {
	type ChangedDataItem,
	saveComponentData,
} from '../../src/core/section/record/save_component.ts';
import { assertLinear } from '../helpers/linear_timing.ts';
import { cleanScratchRecord } from '../helpers/test_data.ts';

const SECTION = 'test3';
const TEXT = 'test52';
const USER_ID = -1;

let recordId = 0;

beforeAll(async () => {
	recordId = await createSectionRecord(SECTION, USER_ID);
});

afterAll(async () => {
	await cleanScratchRecord(SECTION, recordId);
});

const updates = (n: number): ChangedDataItem[] =>
	Array.from({ length: n }, (_, index) => ({
		action: 'update',
		value: { value: `v${index}` },
	})) as ChangedDataItem[];

function save(changedData: ChangedDataItem[]) {
	return saveComponentData({
		componentTipo: TEXT,
		sectionTipo: SECTION,
		sectionId: recordId,
		lang: config.lang.dataLangDefault,
		changedData,
		userId: USER_ID,
	});
}

async function storedCount(): Promise<number> {
	const rows = (await sql.unsafe(
		`SELECT jsonb_array_length(COALESCE("string"->$3, '[]'::jsonb)) AS n FROM matrix_test WHERE section_tipo = $1 AND section_id = $2`,
		[SECTION, recordId, TEXT],
	)) as { n: number }[];
	return Number(rows[0]?.n ?? 0);
}

async function clearText(): Promise<void> {
	const cleared = await save([{ action: 'clear', value: null } as ChangedDataItem]);
	expect(cleared.ok, cleared.message).toBe(true);
}

describe('RCY-012: a save batch is bounded by its weight', () => {
	test('W1 a batch whose Σ items exceeds the budget is refused, nothing written', async () => {
		await clearText();
		// 200 id-less updates append: Σ items = 0 + 1 + … + 199 = 19 900 > 5 000.
		let code = 'none';
		try {
			await runWithRequestBudget(new RequestBudget(5_000), () => save(updates(200)));
		} catch (error) {
			code = isDedaloError(error) ? error.code : String(error);
		}
		expect(code).toBe('request.budget_exceeded');
		expect(await storedCount()).toBe(0);
	}, 60_000);

	test('W2 the same batch under a budget that covers it is applied (control)', async () => {
		await clearText();
		const saved = await runWithRequestBudget(new RequestBudget(50_000), () => save(updates(200)));
		expect(saved.ok, saved.message).toBe(true);
		expect(await storedCount()).toBe(200);
	}, 60_000);

	test('W3 ONE change over a large stored array charges nothing beyond the door', async () => {
		await clearText();
		const lang = config.lang.dataLangDefault;
		const items = Array.from({ length: 3_000 }, (_, index) => ({ lang, value: `s${index}` }));
		const stored = await save([{ action: 'set_data', value: items } as ChangedDataItem]);
		expect(stored.ok, stored.message).toBe(true);
		// The server-built bulk shape: one change, over a 3000-item array, a 10-unit budget.
		const saved = await runWithRequestBudget(new RequestBudget(10), () => save(updates(1)));
		expect(saved.ok, saved.message).toBe(true);
		expect(await storedCount()).toBe(3_001);
	}, 60_000);
});

describe('RCY-012: the echo chip merge is linear', () => {
	const chip = (n: number, prefix = '') => ({
		id: n + 1,
		type: 'dd151',
		section_tipo: 'test3',
		section_id: `${prefix}${n}`,
	});

	/** The per-insert isLocatorInArray rule the Set replaced — the expected answer. */
	function oldMerge(current: Record<string, unknown>[], changes: ChangedDataItem[]) {
		const removed = new Set(
			changes.filter((c) => c.action === 'remove' && c.id != null).map((c) => String(c.id)),
		);
		const base = changes.some((c) => c.action === 'clear') ? [] : current;
		const merged = base.filter((c) => !removed.has(String(c.id)));
		for (const change of changes) {
			if (change.action !== 'insert' || change.value == null) continue;
			const locator = change.value as Record<string, unknown>;
			if (!isLocatorInArray(locator as never, merged as never[], ['section_tipo', 'section_id'])) {
				merged.push(locator);
			}
		}
		return merged;
	}

	test('M1 same answer as the per-insert rule, and N vs 4N scales linearly', () => {
		const current = Array.from({ length: 50 }, (_, n) => chip(n));
		const changes = [
			{ action: 'remove', id: 3 },
			{ action: 'insert', value: chip(7) }, // already present → dropped
			{ action: 'insert', value: chip(2) }, // removed above → re-added
			{ action: 'insert', value: chip(900) },
			{ action: 'insert', value: chip(900) }, // duplicate insert → once
			{ action: 'insert', value: { ...chip(5), section_id: 5 } }, // 5 vs '5' → same key
		] as ChangedDataItem[];
		expect(mergeRelationChips(current, changes, false)).toEqual(oldMerge(current, changes));
		const cleared = [{ action: 'clear' }, ...changes] as ChangedDataItem[];
		expect(mergeRelationChips(current, cleared, false)).toEqual(oldMerge(current, cleared));

		assertLinear(
			'mergeRelationChips',
			(n) => ({
				current: Array.from({ length: n }, (_, i) => chip(i)),
				changes: Array.from({ length: n }, (_, i) => ({
					action: 'insert',
					value: chip(i, 'x'),
				})) as ChangedDataItem[],
			}),
			({ current: chips, changes: delta }) => mergeRelationChips(chips, delta, false),
			256,
			1 << 16,
		);
	});
});
