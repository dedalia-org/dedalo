/**
 * ONE WALK PER EQUIVALENCE CLASS, LINEAR FRAMES (RC deep audit RCY-031).
 *
 * The dd621 references of a list read were walked in full for EVERY row: the
 * per-emission memo cached only the graph IO, so N rows over one class of C
 * nodes cost O(N·C) walk work on the request thread (1000 rows × a 2,000-node
 * chain ≈ minutes of microtasks with no I/O yield). And a stored CHAIN was
 * quadratic inside one walk: every frame re-entered (one async call each)
 * every reference it had accumulated.
 *
 * Legs (all hermetic — the RelatedGraphIO seam; the graph IS the corpus):
 *  A. N rows over one class of C: the raw (un-memoised) IO is asked O(N + C)
 *     times — one class walk plus each later row's own two lookups.
 *  B. derived pages are RIGHT: on a mixed graph (stored + inverse links,
 *     two-way links, a dataframe entry, a root-only stored target) every
 *     member's {page set, total} equals its own fresh walk; the first member's
 *     page is byte-identical (order included).
 *  C. a 1,999-link stored chain enters exactly one frame per node.
 *  D. ORDER-FREE (review fold): a root stored target reached first through a
 *     sibling target's subtree is still never returned — derived = alone for
 *     both stored orders.
 *  E. CROSS-SECTION (review fold): a class spanning sections (one-way inverse
 *     hops) is never reused — every row equals its own walk.
 *  F. CROSS-SECTION REACH (RCZ-021): N rows each linking one-way into a ring of
 *     C in another section ask the raw IO O(N + C) times (the reach memo splices
 *     an expanded node's reach), and every row's total equals its own walk.
 *  H. HELD MEMORY (RDA-016): the members both memos hold stay O(N + C) for N one-way
 *     rows (alone, in linked pairs, through a gateway) over a ring of C.
 *  G. a cross-section class that IS strongly connected is remembered under
 *     every member (the root's strongly connected component, not "same section").
 *
 * Mutants (each red, then reverted):
 *  - closurePage ignores the class memo (no `classes.get`) → A red.
 *  - memberPage skips only the root (rootOnlyStoredKeys dropped) → B red.
 *  - rootOnlyStoredKeys does not subtract inverse hits → B red.
 *  - expandNode's c=a loop re-enters the frame's whole output slice (the old
 *    shape) → C red.
 *  - root stored targets not pre-marked (the order-dependent walk) → D red.
 *  - root class = every walked member (no strong-component test) → E red.
 *  - root class = the root alone → G red.
 *  - spliceKnownReach never splices → F red.
 *  - every class kept (earnsItsKeep always true) → H red.
 */

import { expect, test } from 'bun:test';
import { RequestBudget, runWithRequestBudget } from '../../src/core/api/request_budget.ts';
import {
	closurePage,
	getReferencesRecursive,
	newRelatedReachMemo,
	RELATED_MULTIDIRECTIONAL,
	RELATED_REACH_NODES_PER_UNIT,
	RELATED_REFERENCES_PAGE,
	type RelatedClassMemo,
	type RelatedGraphIO,
	type RelatedReference,
	type StoredRelationLink,
	walkRelatedClosure,
} from '../../src/core/relations/related.ts';

// TLD OWNED BY THIS FILE ALONE (scratch_tld_uniqueness_tripwire) — nothing is
// written; the tipos only name the synthetic graph.
const SECTION = 'zzcls1';
const COMPONENT = 'zzcls2';
const LANG = 'lg-nolan';

function node(id: number): RelatedReference {
	return { section_tipo: SECTION, section_id: id, from_component_tipo: COMPONENT };
}

/** A graph from STORED adjacency; inverse = who stores me (the live semantics). */
function graphOf(stored: Map<number, StoredRelationLink[]>): {
	io: RelatedGraphIO;
	calls: () => number;
} {
	const inverse = new Map<number, RelatedReference[]>();
	for (const [from, links] of stored) {
		for (const link of links) {
			if (link.type !== undefined) continue;
			const to = Number(link.section_id);
			const list = inverse.get(to) ?? [];
			list.push(node(from));
			inverse.set(to, list);
		}
	}
	let count = 0;
	return {
		io: {
			getInverse: async (_t, _s, id) => {
				count++;
				return inverse.get(Number(id)) ?? [];
			},
			readStored: async (_t, _s, id) => {
				count++;
				return stored.get(Number(id)) ?? [];
			},
		},
		calls: () => count,
	};
}

function link(id: number, type?: string): StoredRelationLink {
	return {
		section_tipo: SECTION,
		section_id: id,
		from_component_tipo: COMPONENT,
		...(type === undefined ? {} : { type }),
	};
}

const keyOf = (r: RelatedReference) => `${r.section_tipo}_${r.section_id}`;

test('A. N rows over one class of C ask the raw IO O(N + C) times, not O(N·C)', async () => {
	const C = 2_000;
	const N = 300;
	// A star: every spoke stores the hub (node 0).
	const stored = new Map<number, StoredRelationLink[]>();
	for (let i = 1; i <= C; i++) stored.set(i, [link(0)]);
	const { io, calls } = graphOf(stored);
	const classes: RelatedClassMemo = new Map();
	let totals = 0;
	for (let row = 1; row <= N; row++) {
		const { page, total } = await closurePage(COMPONENT, node(row), LANG, io, classes);
		expect(page.length).toBe(RELATED_REFERENCES_PAGE);
		totals += total;
	}
	// The hub is each spoke's root-only stored target (walked, never returned):
	// a spoke's total is C + 1 nodes − itself − the hub.
	expect(totals).toBe(N * (C - 1));
	// One walk (2 calls per node) + 2 calls per later row.
	expect(calls()).toBeLessThanOrEqual(2 * (C + 1) + 2 * N);
});

test('B. a derived member page equals that member walking alone (first member: byte-identical)', async () => {
	// Mixed class of 40 nodes: a stored ring 1→2→…→20→1, two-way links,
	// inverse-only spokes 21..40 storing a ring node, a dataframe entry
	// (never a node) and the two-way links 5 ↔ 30 and 6 ↔ 7.
	const stored = new Map<number, StoredRelationLink[]>();
	for (let i = 1; i <= 20; i++) stored.set(i, [link((i % 20) + 1)]);
	for (let i = 21; i <= 40; i++) stored.set(i, [link(((i * 7) % 20) + 1)]);
	stored.get(5)?.push(link(30), link(99, 'dd490'));
	stored.get(7)?.push(link(6)); // a two-way link: 6 → 7 and 7 → 6
	stored.get(30)?.push(link(5)); // 5 ↔ 30
	const { io } = graphOf(stored);
	const classes: RelatedClassMemo = new Map();
	const members = Array.from({ length: 40 }, (_, i) => i + 1);
	let derivedRows = 0;
	for (const [index, id] of members.entries()) {
		const derived = await closurePage(COMPONENT, node(id), LANG, io, classes);
		const alone = await getReferencesRecursive(
			COMPONENT,
			node(id),
			RELATED_MULTIDIRECTIONAL,
			false,
			LANG,
			new Set(),
			io,
		);
		if (index === 0) expect(derived.page).toEqual(alone);
		else derivedRows++;
		expect(derived.total).toBe(alone.length);
		expect(new Set(derived.page.map(keyOf))).toEqual(new Set(alone.map(keyOf)));
	}
	expect(derivedRows).toBe(39);
	// The memo really held one class for all 40 members.
	expect(new Set(classes.values()).size).toBe(1);
});

/** Every member's derived {set, total} against its own walk (rows in `order`). */
async function expectDerivedEqualsAlone(
	io: RelatedGraphIO,
	order: RelatedReference[],
): Promise<void> {
	const classes: RelatedClassMemo = new Map();
	for (const root of order) {
		const derived = await closurePage(COMPONENT, root, LANG, io, classes);
		const alone = await getReferencesRecursive(
			COMPONENT,
			root,
			RELATED_MULTIDIRECTIONAL,
			false,
			LANG,
			new Set(),
			io,
		);
		expect({
			root: keyOf(root),
			set: new Set(derived.page.map(keyOf)),
			total: derived.total,
		}).toEqual({
			root: keyOf(root),
			set: new Set(alone.map(keyOf)),
			total: alone.length,
		});
	}
}

test('D. a root stored target reached FIRST through a sibling target is still never returned (order-free)', async () => {
	// 1 stores [2, 3] and 3 stores 2: walking 1, node 2's inverse hop meets 3
	// before 1's stored loop does. Rows 2 then 1, and both stored orders.
	for (const rootLinks of [
		[link(2), link(3)],
		[link(3), link(2)],
	]) {
		const stored = new Map<number, StoredRelationLink[]>([
			[1, rootLinks],
			[3, [link(2)]],
		]);
		await expectDerivedEqualsAlone(graphOf(stored).io, [node(2), node(1), node(3)]);
	}
});

test('E. a class that spans sections is never reused (the inverse hop is section-bound)', async () => {
	// zzA/1 → zzB/9 → zzA/3; the inverse hop finds holders in the node's own
	// section only, so zzA/3 alone reaches nothing.
	const at = (section: string, id: number): RelatedReference => ({
		section_tipo: section,
		section_id: id,
		from_component_tipo: COMPONENT,
	});
	const edges: [RelatedReference, RelatedReference][] = [
		[at('zzclsa', 1), at('zzclsb', 9)],
		[at('zzclsb', 9), at('zzclsa', 3)],
	];
	const io: RelatedGraphIO = {
		getInverse: async (_t, section, id) =>
			edges
				.filter(([from, to]) => keyOf(to) === `${section}_${id}` && from.section_tipo === section)
				.map(([from]) => from),
		readStored: async (_t, section, id) =>
			edges.filter(([from]) => keyOf(from) === `${section}_${id}`).map(([, to]) => ({ ...to })),
	};
	await expectDerivedEqualsAlone(io, [at('zzclsa', 1), at('zzclsa', 3)]);
});

test('C. a 1,999-link stored chain enters exactly one frame per node', async () => {
	const LENGTH = 1_999;
	const stored = new Map<number, StoredRelationLink[]>();
	for (let i = 0; i < LENGTH; i++) stored.set(i, [link(i + 1)]);
	const { io } = graphOf(stored);
	const walk = await walkRelatedClosure(COMPONENT, node(0), RELATED_MULTIDIRECTIONAL, LANG, io);
	expect(walk.members.length).toBe(LENGTH + 1);
	expect(walk.references.length).toBe(LENGTH - 1); // root and its own stored target excluded
	expect(walk.frames).toBe(LENGTH + 1);
});

/** A graph over ANY sections: inverse = same-section holders (the live, section-bound hop). */
function crossSectionGraph(edges: [RelatedReference, RelatedReference][]): {
	io: RelatedGraphIO;
	calls: () => number;
} {
	const storedOf = new Map<string, StoredRelationLink[]>();
	const inverseOf = new Map<string, RelatedReference[]>();
	for (const [from, to] of edges) {
		storedOf.set(keyOf(from), [...(storedOf.get(keyOf(from)) ?? []), { ...to }]);
		if (from.section_tipo !== to.section_tipo) continue;
		inverseOf.set(keyOf(to), [...(inverseOf.get(keyOf(to)) ?? []), from]);
	}
	let count = 0;
	return {
		io: {
			getInverse: async (_t, section, id) => {
				count++;
				return inverseOf.get(`${section}_${id}`) ?? [];
			},
			readStored: async (_t, section, id) => {
				count++;
				return storedOf.get(`${section}_${id}`) ?? [];
			},
		},
		calls: () => count,
	};
}

const at = (section: string, id: number): RelatedReference => ({
	section_tipo: section,
	section_id: id,
	from_component_tipo: COMPONENT,
});

test('F. N rows linking one-way into a CROSS-SECTION class of C: O(N + C) IO, every row exact (RCZ-021)', async () => {
	// Rows zzclsa/1..N each store zzclsb/0; zzclsb is a stored ring of C. A
	// row's class is {row} ∪ the ring; no ring node reaches a row (one-way, the
	// inverse hop is section-bound) — the RCY-031 symmetric-class memo never
	// held it, and every row walked the ring again.
	const C = 2_000;
	const N = 300;
	const edges: [RelatedReference, RelatedReference][] = [];
	for (let i = 0; i < C; i++) edges.push([at('zzclsb', i), at('zzclsb', (i + 1) % C)]);
	for (let row = 1; row <= N; row++) edges.push([at('zzclsa', row), at('zzclsb', 0)]);
	const { io, calls } = crossSectionGraph(edges);
	const classes: RelatedClassMemo = new Map();
	const reach = newRelatedReachMemo();
	const totals: number[] = [];
	for (let row = 1; row <= N; row++) {
		const { total } = await closurePage(COMPONENT, at('zzclsa', row), LANG, io, classes, reach);
		totals.push(total);
	}
	// One ring walk + a fresh two-query frame per row (+ its splice: no IO).
	expect(calls()).toBeLessThanOrEqual(2 * (C + 1) + 2 * N);
	// Exact: each row equals its own walk (sampled — the alone walk is O(C)).
	for (const row of [1, 2, 150, N]) {
		const alone = await getReferencesRecursive(
			COMPONENT,
			at('zzclsa', row),
			RELATED_MULTIDIRECTIONAL,
			false,
			LANG,
			new Set(),
			crossSectionGraph(edges).io,
		);
		expect(totals[row - 1]).toBe(alone.length);
	}
	// A ring node as a later row is DERIVED from the memo, exact too.
	const ringRow = await closurePage(COMPONENT, at('zzclsb', 7), LANG, io, classes, reach);
	expect(ringRow.total).toBe(C - 2); // the ring minus itself minus its own stored next
});

test('H. what the memos HOLD is O(N + C): no private copy of the class per one-way row (RDA-016)', async () => {
	const C = 2_000;
	const N = 300;
	const ring: [RelatedReference, RelatedReference][] = [];
	for (let i = 0; i < C; i++) ring.push([at('zzclsb', i), at('zzclsb', (i + 1) % C)]);
	// one-way rows alone; rows linked in pairs (each pair shares a class of C + 2);
	// one-way rows through ONE gateway node (its class is C + 1, its own alone)
	const shapes: Record<string, [RelatedReference, RelatedReference][]> = {
		alone: Array.from({ length: N }, (_, i) => [at('zzclsa', i + 1), at('zzclsb', 0)]),
		pairs: Array.from({ length: N }, (_, i) => [
			[at('zzclsa', i + 1), at('zzclsb', 0)] as [RelatedReference, RelatedReference],
			[at('zzclsa', i + 1), at('zzclsa', ((i ^ 1) % N) + 1)] as [
				RelatedReference,
				RelatedReference,
			],
		]).flat(),
		gateway: [
			[at('zzclsc', 1), at('zzclsb', 0)],
			...Array.from(
				{ length: N },
				(_, i) => [at('zzclsa', i + 1), at('zzclsc', 1)] as [RelatedReference, RelatedReference],
			),
		],
	};
	for (const [shape, rows] of Object.entries(shapes)) {
		const { io, calls } = crossSectionGraph([...ring, ...rows]);
		const classes: RelatedClassMemo = new Map();
		const reach = newRelatedReachMemo();
		// twice over the page: a repeated row (a second column) must not start keeping
		for (let pass = 0; pass < 2; pass++) {
			for (let row = 1; row <= N; row++) {
				const { total } = await closurePage(COMPONENT, at('zzclsa', row), LANG, io, classes, reach);
				if (row !== 1 && row !== N) continue;
				const alone = await getReferencesRecursive(
					COMPONENT,
					at('zzclsa', row),
					RELATED_MULTIDIRECTIONAL,
					false,
					LANG,
					new Set(),
					crossSectionGraph([...ring, ...rows]).io,
				);
				expect({ shape, row, total }).toEqual({ shape, row, total: alone.length });
			}
		}
		const held = new Set([...classes.values()]);
		for (const graph of reach.graphs.values()) {
			for (const cls of graph.classes.values()) held.add(cls);
			if (graph.latest !== undefined) held.add(graph.latest.cls);
		}
		const members = [...held].reduce((sum, cls) => sum + cls.members.length, 0);
		expect(members, `${shape}: members held`).toBeLessThanOrEqual(4 * (N + C));
		// and the graph is still read once: the derivations ask nothing
		expect(calls(), `${shape}: IO`).toBeLessThanOrEqual(2 * (C + 1 + N) + 4 * N);
	}
}, 30_000);

test('I. a class derived again is charged by its EDGES, not its nodes (RDA-647)', async () => {
	// Rows zzclsa/1..N point one way into a COMPLETE class of C: each row's class is
	// derived again, and walks its C² edges
	const C = 120;
	const N = 6;
	const edges: [RelatedReference, RelatedReference][] = [];
	for (let a = 0; a < C; a++) {
		for (let b = 0; b < C; b++) if (a !== b) edges.push([at('zzclsb', a), at('zzclsb', b)]);
	}
	for (let row = 1; row <= N; row++) edges.push([at('zzclsa', row), at('zzclsb', 0)]);
	const { io } = crossSectionGraph(edges);
	const classes: RelatedClassMemo = new Map();
	const reach = newRelatedReachMemo();
	const budget = new RequestBudget(10_000_000);
	await runWithRequestBudget(budget, async () => {
		for (let row = 1; row <= N; row++) {
			await closurePage(COMPONENT, at('zzclsa', row), LANG, io, classes, reach);
		}
		const before = budget.spent;
		// a row the graph holds already: no query, the derivation alone
		for (let row = 1; row <= N; row++) {
			await closurePage(COMPONENT, at('zzclsa', row), LANG, io, new Map(), reach);
		}
		expect(budget.spent - before).toBeGreaterThanOrEqual(
			(N * (C * (C - 1))) / RELATED_REACH_NODES_PER_UNIT,
		);
	});
});

test('G. a cross-section class that IS strongly connected is remembered for every member (RCZ-021)', async () => {
	// zzclsa/i ↔ zzclsb/i reciprocal stored links, chained zzclsb/i → zzclsb/i-1
	// (two-way: same section): one strongly connected class over two sections.
	const ladder = (size: number) => {
		const edges: [RelatedReference, RelatedReference][] = [];
		for (let i = 0; i < size; i++) {
			edges.push([at('zzclsa', i), at('zzclsb', i)], [at('zzclsb', i), at('zzclsa', i)]);
			if (i > 0) edges.push([at('zzclsb', i), at('zzclsb', i - 1)]);
		}
		return crossSectionGraph(edges);
	};
	const C = 400;
	const { io, calls } = ladder(C);
	const classes: RelatedClassMemo = new Map();
	for (let i = 0; i < C; i++) await closurePage(COMPONENT, at('zzclsa', i), LANG, io, classes);
	// One class walk (2 queries per node) + each later row's own two lookups.
	expect(calls()).toBeLessThanOrEqual(2 * (2 * C) + 2 * C);
	expect(new Set(classes.values()).size).toBe(1);
	// Exact (a class under one page, so the page IS the set).
	await expectDerivedEqualsAlone(ladder(30).io, [
		at('zzclsa', 5),
		at('zzclsb', 9),
		at('zzclsa', 0),
	]);
});
