/**
 * THE DATALIST MEMO IS GATED ON ITS OWN SECTIONS (RC deep audit RCZ-089).
 *
 * Every record-derived memo was gated on ONE process-wide section-data
 * generation: a record write ANYWHERE during an option-list build kept the
 * list out of the cache, so a list read under a running import (or any other
 * user saving) rebuilt the whole option datalist for every row. Now the
 * datalist asks save_event.ts mayMemoizeSectionsAt over its TARGET sections —
 * exactly the sections whose notification evicts the entry — plus its own
 * whole-cache clear epoch (a pairing change rides a registry section's write);
 * and a read emission builds one list once (memoizedForOwner on the emission).
 *
 * Legs:
 *  1. the door: an unrelated section's notification leaves
 *     mayMemoizeSectionsAt true (the global door says no); a target's makes it
 *     false; an open transaction makes it false.
 *  2. a build while an UNRELATED section is written over and over is memoized.
 *  3. CONTROL (proves the writes land inside the build window): the same build
 *     while the TARGET section is written is NOT memoized.
 *  4. a build spanning a whole-cache clear is NOT memoized.
 *  5. one build per emission: inside a transaction (the global memo refuses)
 *     three asks with one emission owner share ONE list; without the owner each
 *     ask builds its own.
 *  6. DEEP PATHS: a list labelled by a relation model (test91, a select whose
 *     label reads dd64 records) cannot name its dependencies — an unrelated
 *     write during its build keeps it out of the memo, and a write to ANY
 *     section evicts it once memoized (a narrowing that ignored the deep path
 *     would serve stale labels).
 *  7. FILTER HOPS (review-diff 2026-12-17): a list over test183 whose
 *     fixed_filter hops test183.test185 → test38.test164 depends on test38's
 *     records too — a test38 write during the build keeps it out of the memo, and one after
 *     evicts it; an unrelated write still keeps it.
 *  Legs 2, 3 and 7 floor at TWO write rounds inside the build (one round can
 *  land before the build's generation snapshot).
 *
 * Mutants (each red, then reverted): rememberDatalist asking the global
 * mayMemoizeDerivedAt → 2 red; the section mark not set on notify → 1 and 3
 * red; the clear-epoch check removed → 4 red; the emission memo bypassed → 5
 * red; datalistDependencies answering the target sections always → 6 red;
 * the filter's path sections left out of the dependencies → 7 red.
 */

import { describe, expect, test } from 'bun:test';
import { RequestBudget, runWithRequestBudget } from '../../src/core/api/request_budget.ts';
import { withTransaction } from '../../src/core/db/postgres.ts';
import {
	clearDatalistCache,
	type DatalistItem,
	getDatalist as getComponentDatalist,
} from '../../src/core/relations/datalist.ts';
import {
	currentDerivedGenerations,
	fireSaveEvent,
	mayMemoizeDerivedAt,
	mayMemoizeSectionsAt,
} from '../../src/core/section_record/save_event.ts';

const SECTION = 'test3'; // the option target (matrix_test)
const UNRELATED = 'zzdlgen9'; // a section no option list reads (never a table: a notification only)
const LANG = 'lg-eng';
const OWNER = { section_tipo: SECTION, section_id: null };

const getDatalist = (...args: Parameters<typeof getComponentDatalist>) =>
	getComponentDatalist(...args) as Promise<DatalistItem[]>;

/** A synthetic select over test3, labelled by test52 (component_input_text). */
const PROPERTIES = {
	source: {
		request_config: [
			{
				sqo: { section_tipo: [{ source: 'section', value: [SECTION] }] },
				show: { ddo_map: [{ tipo: 'test52', parent: SECTION, section_tipo: SECTION }] },
			},
		],
	},
};

/** The same select labelled by test91 (component_select → dd64): a deep label path. */
const DEEP_PROPERTIES = {
	source: {
		request_config: [
			{
				sqo: { section_tipo: [{ source: 'section', value: [SECTION] }] },
				show: { ddo_map: [{ tipo: 'test91', parent: SECTION, section_tipo: SECTION }] },
			},
		],
	},
};

/** The select over test183 whose option filter hops (portal test185) into test38 (leg 7). */
const HOP_HOST = 'test183';
const HOP_SECTION = 'test38';
const HOP_PROPERTIES = {
	source: {
		request_config: [
			{
				sqo: {
					section_tipo: [{ source: 'section', value: [HOP_HOST] }],
					fixed_filter: [
						{
							source: 'fixed_dato',
							operator: '$and',
							value: [
								{
									q: 'zzdlgen-hop',
									path: [
										{ section_tipo: HOP_HOST, component_tipo: 'test185' },
										{ section_tipo: HOP_SECTION, component_tipo: 'test164' },
									],
								},
							],
						},
					],
				},
				show: { ddo_map: [{ tipo: 'test187', parent: HOP_HOST, section_tipo: HOP_HOST }] },
			},
		],
	},
};

/** Build `tipo`'s list while `during` runs over and over; was it memoized? */
async function buildWhile(
	tipo: string,
	during: () => Promise<void> | void,
	properties: unknown = PROPERTIES,
) {
	clearDatalistCache();
	let done = false;
	let rounds = 0;
	const pending = getDatalist(tipo, properties, OWNER, LANG).finally(() => {
		done = true;
	});
	while (!done) {
		await during();
		rounds++;
		await Bun.sleep(0);
	}
	const first = await pending;
	const second = await getDatalist(tipo, properties, OWNER, LANG);
	return { memoized: second === first, rounds };
}

describe('RCZ-089: the datalist memo is gated on its own sections', () => {
	test('1. the door: unrelated write keeps the memo, target write and tx refuse it', async () => {
		const generations = currentDerivedGenerations();
		await fireSaveEvent(UNRELATED);
		expect(mayMemoizeDerivedAt(generations)).toBe(false); // the old, global door
		expect(mayMemoizeSectionsAt(generations, [SECTION])).toBe(true);
		await fireSaveEvent(SECTION);
		expect(mayMemoizeSectionsAt(generations, [SECTION])).toBe(false);
		const fresh = currentDerivedGenerations();
		const inTx = await withTransaction(async () => mayMemoizeSectionsAt(fresh, [SECTION]));
		expect(inTx).toBe(false);
	});

	test('2. a build while an UNRELATED section is written is memoized', async () => {
		const { memoized, rounds } = await buildWhile('zzdlgen1', () => fireSaveEvent(UNRELATED));
		expect(rounds).toBeGreaterThan(1); // FLOOR: writes landed inside the build
		expect(memoized).toBe(true);
	});

	test('3. CONTROL: a build while the TARGET section is written is not memoized', async () => {
		const { memoized, rounds } = await buildWhile('zzdlgen2', () => fireSaveEvent(SECTION));
		expect(rounds).toBeGreaterThan(1); // FLOOR: writes landed inside the build
		expect(memoized).toBe(false);
	});

	test('4. a build spanning a whole-cache clear is not memoized', async () => {
		const { memoized } = await buildWhile('zzdlgen3', () => clearDatalistCache());
		expect(memoized).toBe(false);
	});

	test('5. one build per emission, even where the global memo refuses', async () => {
		clearDatalistCache();
		const emission = {};
		const lists = await runWithRequestBudget(new RequestBudget(1_000_000), () =>
			withTransaction(async () => {
				const shared: DatalistItem[][] = [];
				for (let row = 0; row < 3; row++) {
					shared.push(
						(await getComponentDatalist(
							'zzdlgen4',
							PROPERTIES,
							OWNER,
							LANG,
							emission,
						)) as DatalistItem[],
					);
				}
				const own = [
					await getDatalist('zzdlgen4', PROPERTIES, OWNER, LANG),
					await getDatalist('zzdlgen4', PROPERTIES, OWNER, LANG),
				];
				return { shared, own };
			}),
		);
		expect(lists.shared[1]).toBe(lists.shared[0]);
		expect(lists.shared[2]).toBe(lists.shared[0]);
		// control: without the owner, inside the tx, every ask builds its own list
		expect(lists.own[1]).not.toBe(lists.own[0]);
	});

	test('6. DEEP PATHS: undeclared dependencies gate on every write and evict on every write', async () => {
		const during = await buildWhile('zzdlgen5', () => fireSaveEvent(UNRELATED), DEEP_PROPERTIES);
		expect(during.rounds).toBeGreaterThan(0);
		expect(during.memoized).toBe(false);
		// quiet build → memoized; then an unrelated write evicts it
		clearDatalistCache();
		const first = await getDatalist('zzdlgen5', DEEP_PROPERTIES, OWNER, LANG);
		expect(await getDatalist('zzdlgen5', DEEP_PROPERTIES, OWNER, LANG)).toBe(first); // FLOOR: it memoizes
		await fireSaveEvent(UNRELATED);
		expect(await getDatalist('zzdlgen5', DEEP_PROPERTIES, OWNER, LANG)).not.toBe(first);
		// CONTROL: the record-local label survives the same unrelated write
		const local = await getDatalist('zzdlgen6', PROPERTIES, OWNER, LANG);
		await fireSaveEvent(UNRELATED);
		expect(await getDatalist('zzdlgen6', PROPERTIES, OWNER, LANG)).toBe(local);
	});

	test('7. FILTER HOPS: the hop section gates the memo and evicts it', async () => {
		const during = await buildWhile('zzdlgen7', () => fireSaveEvent(HOP_SECTION), HOP_PROPERTIES);
		expect(during.rounds).toBeGreaterThan(1); // FLOOR: writes landed inside the build
		expect(during.memoized).toBe(false);
		clearDatalistCache();
		const first = await getDatalist('zzdlgen7', HOP_PROPERTIES, OWNER, LANG);
		expect(await getDatalist('zzdlgen7', HOP_PROPERTIES, OWNER, LANG)).toBe(first); // FLOOR: it memoizes
		await fireSaveEvent(UNRELATED);
		expect(await getDatalist('zzdlgen7', HOP_PROPERTIES, OWNER, LANG)).toBe(first); // still narrowed
		await fireSaveEvent(HOP_SECTION);
		expect(await getDatalist('zzdlgen7', HOP_PROPERTIES, OWNER, LANG)).not.toBe(first);
	});
});
