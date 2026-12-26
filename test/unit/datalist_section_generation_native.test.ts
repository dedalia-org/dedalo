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
 *  8. HOP CANDIDATES (review-diff 2026-12-17, second pass): the hop's join reads
 *     whatever section its locators name — every configured target of the hop
 *     portal in the step's table, not only the step's declared section. A
 *     portal (zzdlgen11) targeting zzdlgen12 AND zzdlgen14 (same table), the
 *     path declaring zzdlgen12: a zzdlgen14 write gates and evicts the list.
 *  9. UNNAMED HOP (pass 2 #11): leg 7's path with its hop step's section_tipo
 *     removed is REFUSED by the search (no list, so none stale); the
 *     dependency set's null for it (the global gate) is a belt, not reachable.
 *  10. COMPUTED STEP (pass 2 #6): a filter on H's relation_index matches
 *     pointers OTHER sections hold — no path step names them — so the list
 *     falls to the global gate: an unrelated write keeps it out and evicts it.
 *  11. LATER HOPS (pass 3 #7): H.HP → A.AP2 → C.CN, AP2 targeting C and D
 *     (one table): EVERY hop's candidates join the set, not only the first's —
 *     a D write gates and evicts the list.
 *  12. CHAINED SOURCES (pass 5): each hop resolves its candidates FROM the
 *     previous hop's (`sources` chaining — load-bearing for a source-relative
 *     config such as a `section_model` twin, which a static config cannot
 *     show): the second hop is asked with the first hop's answer as its
 *     sources, observed on hop_scope.hopCandidateSections itself.
 *  Legs 2, 3 and 7 floor at TWO write rounds inside the build (one round can
 *  land before the build's generation snapshot).
 *
 * Mutants (each red, then reverted): rememberDatalist asking the global
 * mayMemoizeDerivedAt → 2 red; the section mark not set on notify → 1 and 3
 * red; the clear-epoch check removed → 4 red; the emission memo bypassed → 5
 * red; datalistDependencies answering the target sections always → 6 red;
 * the filter's path sections left out of the dependencies → 7 red; the hop's
 * candidate sections left out (declared section only) → 8 red; the computed-step
 * check removed → 10 red; only the first hop expanded → 11 red; the sources not
 * chained (the search's sections on every hop) → 12 red.
 */

import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { RequestBudget, runWithRequestBudget } from '../../src/core/api/request_budget.ts';
import { withTransaction } from '../../src/core/db/postgres.ts';
import {
	clearDatalistCache,
	type DatalistItem,
	getDatalist as getComponentDatalist,
} from '../../src/core/relations/datalist.ts';
import * as hopScope from '../../src/core/search/hop_scope.ts';
import {
	currentDerivedGenerations,
	fireSaveEvent,
	mayMemoizeDerivedAt,
	mayMemoizeSectionsAt,
} from '../../src/core/section_record/save_event.ts';
import {
	dropSituation,
	ensureSituation,
	situation,
} from '../../src/core/test_data/situations/situation.ts';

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

/** Leg 8: host H's portal HP targets A and B (one table); the path declares A only. */
const H = 'zzdlgen10';
const HP = 'zzdlgen11';
const A = 'zzdlgen12';
const AN = 'zzdlgen13';
const B = 'zzdlgen14';
/** Leg 10: a component_relation_index on H (pointers held by OTHER sections' records). */
const HX = 'zzdlgen15';
/** Leg 11: A's portal AP2 targets C and D (one table); a two-hop path declares C only. */
const AP2 = 'zzdlgen16';
const C = 'zzdlgen17';
const CN = 'zzdlgen18';
const D = 'zzdlgen19';
const SECTION_NODE = { model: 'section', parent: 'test1', relations: [{ tipo: 'test24' }] };
const CANDIDATES = situation({
	name: 'datalist hop candidates',
	tld: 'zzdlgen',
	nodes: [
		{ tipo: H, ...SECTION_NODE },
		{
			tipo: HP,
			parent: H,
			model: 'component_portal',
			properties: {
				source: {
					request_config: [{ sqo: { section_tipo: [{ value: [A, B], source: 'section' }] } }],
				},
			},
		},
		{ tipo: A, ...SECTION_NODE },
		{ tipo: AN, parent: A, model: 'component_input_text' },
		{ tipo: B, ...SECTION_NODE },
		{
			tipo: AP2,
			parent: A,
			model: 'component_portal',
			properties: {
				source: {
					request_config: [{ sqo: { section_tipo: [{ value: [C, D], source: 'section' }] } }],
				},
			},
		},
		{ tipo: C, ...SECTION_NODE },
		{ tipo: CN, parent: C, model: 'component_input_text' },
		{ tipo: D, ...SECTION_NODE },
		{
			tipo: HX,
			parent: H,
			model: 'component_relation_index',
			properties: { config_relation: { relation_type: 'dd151' } },
		},
	],
	records: [
		{
			section_tipo: H,
			section_id: 1,
			columns: {
				relation: {
					[HP]: [{ id: 1, type: 'dd151', section_tipo: A, section_id: 1, from_component_tipo: HP }],
				},
			},
		},
		{
			section_tipo: A,
			section_id: 1,
			columns: { string: { [AN]: [{ id: 1, lang: 'lg-nolan', value: 'a' }] } },
		},
	],
});
const CANDIDATE_PROPERTIES = {
	source: {
		request_config: [
			{
				sqo: {
					section_tipo: [{ source: 'section', value: [H] }],
					fixed_filter: [
						{
							source: 'fixed_dato',
							operator: '$and',
							value: [
								{
									q: 'a',
									path: [
										{ section_tipo: H, component_tipo: HP },
										{ section_tipo: A, component_tipo: AN },
									],
								},
							],
						},
					],
				},
				show: { ddo_map: [{ tipo: 'dd199', parent: H, section_tipo: H }] },
			},
		],
	},
};

beforeAll(async () => {
	await ensureSituation(CANDIDATES);
}, 60_000);

afterAll(async () => {
	expect(await dropSituation(CANDIDATES)).toBe(0);
}, 60_000);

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

	test('8. HOP CANDIDATES: a same-table target the path does not declare gates and evicts', async () => {
		const during = await buildWhile('zzdlgen8', () => fireSaveEvent(B), CANDIDATE_PROPERTIES);
		expect(during.rounds).toBeGreaterThan(1); // FLOOR: writes landed inside the build
		expect(during.memoized).toBe(false);
		clearDatalistCache();
		const first = await getDatalist('zzdlgen8', CANDIDATE_PROPERTIES, OWNER, LANG);
		expect(await getDatalist('zzdlgen8', CANDIDATE_PROPERTIES, OWNER, LANG)).toBe(first); // FLOOR: it memoizes
		await fireSaveEvent(UNRELATED);
		expect(await getDatalist('zzdlgen8', CANDIDATE_PROPERTIES, OWNER, LANG)).toBe(first);
		await fireSaveEvent(B);
		expect(await getDatalist('zzdlgen8', CANDIDATE_PROPERTIES, OWNER, LANG)).not.toBe(first);
	});

	test('9. UNNAMED HOP: a filter step naming no section is refused, never memoized', async () => {
		const unnamed = structuredClone(HOP_PROPERTIES);
		const leaf = unnamed.source.request_config[0]?.sqo.fixed_filter[0]?.value[0] as {
			path: { section_tipo?: string; component_tipo: string }[];
		};
		expect(leaf.path[1]?.section_tipo).toBe(HOP_SECTION); // FLOOR: the step we unname
		leaf.path = [leaf.path[0] as (typeof leaf.path)[0], { component_tipo: 'test164' }];
		clearDatalistCache();
		// the search refuses a hop it cannot place — loudly, no list (so none is stale);
		// datalistDependencies' null for such a step is the belt behind it
		const refusal = {
			code: 'search.invalid_sqo',
			message: expect.stringMatching(/multi-hop path step/),
		};
		await expect(getDatalist('zzdlgen9a', unnamed, OWNER, LANG)).rejects.toMatchObject(refusal);
		await expect(getDatalist('zzdlgen9a', unnamed, OWNER, LANG)).rejects.toMatchObject(refusal);
	});

	test('10. COMPUTED STEP: a relation_index filter step falls to the global gate', async () => {
		const computed = structuredClone(CANDIDATE_PROPERTIES);
		const leaf = computed.source.request_config[0]?.sqo.fixed_filter[0]?.value[0] as {
			q: unknown;
			q_operator?: string;
			path: { section_tipo: string; component_tipo: string }[];
		};
		leaf.path = [{ section_tipo: H, component_tipo: HX }];
		// an index answers existence only: a value is refused (leaf_law.ts)
		leaf.q = null;
		leaf.q_operator = '*';
		const during = await buildWhile('zzdlgen10a', () => fireSaveEvent(UNRELATED), computed);
		expect(during.rounds).toBeGreaterThan(1); // FLOOR: writes landed inside the build
		expect(during.memoized).toBe(false);
		clearDatalistCache();
		const first = await getDatalist('zzdlgen10a', computed, OWNER, LANG);
		expect(await getDatalist('zzdlgen10a', computed, OWNER, LANG)).toBe(first); // FLOOR: it memoizes
		await fireSaveEvent(UNRELATED);
		expect(await getDatalist('zzdlgen10a', computed, OWNER, LANG)).not.toBe(first);
	});

	test('11. LATER HOPS: every hop’s candidate sections are dependencies', async () => {
		const chained = chainedProperties();
		const during = await buildWhile('zzdlgen11a', () => fireSaveEvent(D), chained);
		expect(during.rounds).toBeGreaterThan(1); // FLOOR: writes landed inside the build
		expect(during.memoized).toBe(false);
		clearDatalistCache();
		const first = await getDatalist('zzdlgen11a', chained, OWNER, LANG);
		expect(await getDatalist('zzdlgen11a', chained, OWNER, LANG)).toBe(first); // FLOOR: it memoizes
		await fireSaveEvent(UNRELATED);
		expect(await getDatalist('zzdlgen11a', chained, OWNER, LANG)).toBe(first);
		await fireSaveEvent(D);
		expect(await getDatalist('zzdlgen11a', chained, OWNER, LANG)).not.toBe(first);
	});

	test('12. CHAINED SOURCES: a hop is resolved from the previous hop’s candidates', async () => {
		const calls: { sources: readonly string[]; answer: string[] }[] = [];
		const real = hopScope.hopCandidateSections;
		const spy = spyOn(hopScope, 'hopCandidateSections').mockImplementation(async (step) => {
			const answer = await real(step);
			calls.push({ sources: [...step.sourceSections], answer });
			return answer;
		});
		try {
			clearDatalistCache();
			await getDatalist('zzdlgen12a', chainedProperties(), OWNER, LANG);
		} finally {
			spy.mockRestore();
		}
		expect(calls.length).toBe(2); // FLOOR: both hops were resolved
		expect(calls[0]?.sources).toEqual([H]); // the first hop: the search's sections
		expect(calls[0]?.answer.sort()).toEqual([A, B].sort());
		expect([...(calls[1]?.sources ?? [])].sort()).toEqual([A, B].sort()); // chained
	});
});

/** Leg 11/12's two-hop path: H.HP → A.AP2 → C.CN. */
function chainedProperties(): typeof CANDIDATE_PROPERTIES {
	const chained = structuredClone(CANDIDATE_PROPERTIES);
	const leaf = chained.source.request_config[0]?.sqo.fixed_filter[0]?.value[0] as {
		path: { section_tipo: string; component_tipo: string }[];
	};
	leaf.path = [
		{ section_tipo: H, component_tipo: HP },
		{ section_tipo: A, component_tipo: AP2 },
		{ section_tipo: C, component_tipo: CN },
	];
	return chained;
}
