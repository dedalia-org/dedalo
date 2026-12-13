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
 *
 * Mutants (each red, then reverted):
 *  - closurePage ignores the class memo (no `classes.get`) → A red.
 *  - memberPage skips only the root (rootOnlyStoredKeys dropped) → B red.
 *  - rootOnlyStoredKeys does not subtract inverse hits → B red.
 *  - expandNode's c=a loop re-enters the frame's whole output slice (the old
 *    shape) → C red.
 */

import { expect, test } from 'bun:test';
import {
	closurePage,
	getReferencesRecursive,
	RELATED_MULTIDIRECTIONAL,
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
