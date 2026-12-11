/**
 * RCX-201 — map_parent_to_norder loads each parent's ordered children ONCE per
 * run. It loaded them again for every sibling (getChildren sibling-orders in
 * process, one record read per child under a thesaurus order): publishing a
 * parent's n children cost n² reads. Measured as WORK: the number of child-list
 * loads for a whole sibling set, with the positions still right.
 */
import { describe, expect, test } from 'bun:test';
import type { MatrixRecord } from '../../src/core/db/matrix.ts';
import { LocatorRunMemo } from '../../src/diffusion/resolve/locator_memo.ts';
import {
	mapParentToNorder,
	type SiblingOrderReads,
} from '../../src/diffusion/resolve/sibling_order.ts';

const record = (sectionId: number): MatrixRecord => ({
	id: sectionId,
	section_id: sectionId,
	section_tipo: 'test3',
	columns: {},
	rawText: {},
});

/** A parent test3/1 whose children are test3/2..n+1 in REVERSE id order. */
function reads(n: number): SiblingOrderReads & { childLoads: number } {
	const state = {
		childLoads: 0,
		parentsOf: async (sectionId: number | string) =>
			Number(sectionId) === 1 ? [] : [{ section_tipo: 'test3', section_id: 1 }],
		childrenOf: async () => {
			state.childLoads++;
			return Array.from({ length: n }, (_, i) => ({
				section_tipo: 'test3',
				section_id: n + 1 - i,
			}));
		},
	};
	return state;
}

describe('map_parent_to_norder: one child-list load per parent per run (RCX-201)', () => {
	test('n siblings → 1 load, every position right', async () => {
		const n = 60;
		const engine = reads(n);
		const memo = new LocatorRunMemo<string>();
		const positions: number[] = [];
		for (let id = 2; id <= n + 1; id++) {
			positions.push(await mapParentToNorder(record(id), memo, engine));
		}
		expect(engine.childLoads).toBe(1);
		// children are reverse-ordered: id k sits at position n+1-k
		expect(positions).toEqual(Array.from({ length: n }, (_, i) => n - 1 - i));
	});

	test('no parent → 0, no child load; a record absent from the list → 0', async () => {
		const engine = reads(3);
		const memo = new LocatorRunMemo<string>();
		expect(await mapParentToNorder(record(1), memo, engine)).toBe(0);
		expect(engine.childLoads).toBe(0);
		expect(await mapParentToNorder(record(99), memo, engine)).toBe(0);
		expect(engine.childLoads).toBe(1);
	});

	test('the memo is weight-bounded: an evicted parent is reloaded, still right', async () => {
		const engine = reads(10);
		const memo = new LocatorRunMemo<string>({ maxEntries: 1 });
		expect(await mapParentToNorder(record(5), memo, engine)).toBe(6);
		memo.set('test9|1', ['x']); // another parent takes the single slot
		expect(await mapParentToNorder(record(5), memo, engine)).toBe(6);
		expect(engine.childLoads).toBe(2);
	});
});
