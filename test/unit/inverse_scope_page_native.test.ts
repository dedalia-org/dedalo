/**
 * RCY-149 / RCY-151 — the record-scope boundary of an INVERSE expansion
 * (relation_core.ts scopedPortalPage; RCX-274 class, WC-2026-12-13-inverse-scope-page).
 *
 *   - RCY-151 (weight): without a view order the boundary is asked of the
 *     EMITTED PAGE only — a host with hundreds of children costs one scope
 *     probe of `limit` locators, never ceil(children/200) statements.
 *   - RCY-149 (oracle): under a client view order the WITHHELD records are
 *     never handed to the ranker (their content never decides a position):
 *     the admitted are ranked, the withheld follow in STORED order.
 *
 * Pure: the boundary and the ranker are injected and recorded — the outcome
 * measured is WHAT each was asked. The end-to-end marking (entries kept,
 * cells withheld) is gated in scope_records_native (children) and
 * relation_index_context_native (index, RCY-033).
 */
import { describe, expect, test } from 'bun:test';
import {
	existenceRecordKey,
	type RecordWithholding,
	scopedPortalPage,
	type ValidViewOrder,
} from '../../src/core/relations/relation_core.ts';

const SECTION = 'test3';
const locatorsOf = (ids: number[]) =>
	ids.map((id) => ({ type: 'dd48', section_tipo: SECTION, section_id: String(id) }));

/** A boundary withholding `out`, recording every set of locators it is asked about. */
function recordingWithhold(out: number[]): { withhold: RecordWithholding; asked: string[][] } {
	const asked: string[][] = [];
	const withheld = new Set(out.map((id) => existenceRecordKey(SECTION, String(id))));
	return {
		asked,
		withhold: async (locators) => {
			const keys = locators.map((l) => existenceRecordKey(String(l.section_tipo), l.section_id));
			asked.push(keys);
			return new Set(keys.filter((key) => withheld.has(key)));
		},
	};
}

const idsOf = (page: Record<string, unknown>[]) => page.map((l) => Number(l.section_id));

describe('RCY-151: only the emitted page is scoped (no view order)', () => {
	test('300 children, a page of 10 → the boundary is asked about those 10 only', async () => {
		const all = locatorsOf(Array.from({ length: 300 }, (_, i) => i + 1));
		const { withhold, asked } = recordingWithhold([12, 250]);
		const { page, withheld } = await scopedPortalPage(all, null, 10, 10, withhold);
		expect(idsOf(page)).toEqual([11, 12, 13, 14, 15, 16, 17, 18, 19, 20]);
		expect(asked.length).toBe(1);
		expect(asked[0]?.length).toBe(10);
		// the withheld record ON the page is reported; the one off it is never asked
		expect([...withheld]).toEqual([existenceRecordKey(SECTION, '12')]);
	});
});

describe('RCY-149: a view order never ranks a withheld record', () => {
	const viewOrder: ValidViewOrder = { tipo: 'test52', direction: 'ASC' };

	test('admitted ranked, withheld appended in stored order', async () => {
		const all = locatorsOf([1, 2, 3, 4, 5]);
		const { withhold } = recordingWithhold([2, 4]);
		const ranked: number[][] = [];
		// the ranker reverses: a withheld record would move if it were ranked
		const rank = async (locators: Record<string, unknown>[]) => {
			ranked.push(idsOf(locators));
			return [...locators].reverse();
		};
		const { page, withheld } = await scopedPortalPage(all, viewOrder, 0, 10, withhold, rank);
		expect(ranked).toEqual([[1, 3, 5]]);
		expect(idsOf(page)).toEqual([5, 3, 1, 2, 4]);
		expect(withheld.size).toBe(2);
		// paginated_key stays the STORED index (a later persisted reorder addresses it)
		expect(page.map((l) => l.paginated_key)).toEqual([4, 2, 0, 1, 3]);
	});

	test('nothing withheld → the whole list is ranked as before', async () => {
		const all = locatorsOf([1, 2, 3]);
		const { withhold } = recordingWithhold([]);
		const rank = async (locators: Record<string, unknown>[]) => [...locators].reverse();
		const { page } = await scopedPortalPage(all, viewOrder, 0, 10, withhold, rank);
		expect(idsOf(page)).toEqual([3, 2, 1]);
	});

	test('no boundary (admin / internal read) → ranked whole, nothing withheld', async () => {
		const all = locatorsOf([1, 2, 3]);
		const rank = async (locators: Record<string, unknown>[]) => [...locators].reverse();
		const { page, withheld } = await scopedPortalPage(all, viewOrder, 0, 2, undefined, rank);
		expect(idsOf(page)).toEqual([3, 2]);
		expect(withheld.size).toBe(0);
	});
});
