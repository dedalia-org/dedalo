/**
 * get_coins_by_period ON A POLY-HIERARCHY LATTICE (RC deep audit RCZ-011).
 *
 * The period flatten's cycle guard is PATH-scoped by design (a term under two
 * branches is a real period twice), so a legal diamond lattice
 * A0→{B1,C1}→A1→{B2,C2}→… flattens to one row per PATH: 2^k rows for k
 * diamonds — synchronous, with an O(n) thesaurus scan per row and one label
 * statement per row. Now: rows looked up by address key (one map read), every
 * emitted row charged before it is pushed, the flatten REFUSED
 * `relation.subtree_too_large` past COINS_BY_PERIOD_MAX_ROWS
 * (= CHILDREN_RECURSIVE_MAX_NODES), labels one statement per section.
 *
 * Legs (pure — no DB):
 *  1. 30 diamonds through the PRODUCTION bound refuse fast (the old walk ran
 *     2^30 paths and never returned).
 *  2. Under the bound the flatten is EXACTLY the old one (verbatim reference
 *     below: rows, order, parent stamps) on generated lattices with duplicate
 *     rows, cycles and mixed id types.
 *  3. Every emitted row is weighed: spent == rows emitted; one unit short is
 *     refused `request.budget_exceeded`.
 *  4. The address key IS the locator law: addressKey(a) === addressKey(b)
 *     exactly when sameAddress(a, b), over a corpus of tricky ids and tipos;
 *     routeCoinsToPeriods (indexed) equals the old find-based routing.
 *  5. The bound is the children engine's.
 *
 * Mutants (each red, then reverted): emitHierarchyRow's bound removed → 1
 * red (16 diamonds served); charge removed → 3 red; looseIdKey without trim → 4 red;
 * firstByAddress keeping the LAST row of a key → 2 and 4 red.
 */

import { expect, test } from 'bun:test';
import { RequestBudget, runWithRequestBudget } from '../../src/core/api/request_budget.ts';
import {
	addressKey,
	type ChildrenIndex,
	COINS_BY_PERIOD_MAX_ROWS,
	childrenKey,
	expandHierarchyChildren,
	type HierarchyEntry,
	newHierarchyWalk,
	routeCoinsToPeriods,
	sameAddress,
	type ThesaurusRow,
} from '../../src/core/components/component_info/widgets/numisdata/get_coins_by_period.ts';
import { CHILDREN_RECURSIVE_MAX_NODES } from '../../src/core/relations/children.ts';

type Address = { section_tipo?: unknown; section_id?: unknown };

/** A lattice of `diamonds` diamonds: A0→{B1,C1}→A1→{B2,C2}→…→A_k. */
function lattice(diamonds: number): { rows: ThesaurusRow[]; index: ChildrenIndex; root: Address } {
	const rows: ThesaurusRow[] = [];
	const index = new Map<string, Address[]>();
	let id = 1;
	const node = (): ThesaurusRow => {
		const row: ThesaurusRow = { section_id: id++, section_tipo: 'zzlat1', relation: null };
		rows.push(row);
		return row;
	};
	const link = (parent: ThesaurusRow, children: ThesaurusRow[]) => {
		index.set(
			childrenKey(parent),
			children.map((child) => ({ section_tipo: child.section_tipo, section_id: child.section_id })),
		);
	};
	let top = node();
	const root = { section_tipo: top.section_tipo, section_id: top.section_id };
	for (let i = 0; i < diamonds; i++) {
		const left = node();
		const right = node();
		const bottom = node();
		link(top, [left, right]);
		link(left, [bottom]);
		link(right, [bottom]);
		top = bottom;
	}
	return { rows, index, root };
}

/** The pre-RCZ-011 flatten, VERBATIM (find per row, path-scoped guard, no bound). */
function referenceExpand(
	tsRows: ThesaurusRow[],
	locator: Address,
	parent: Address | null,
	out: ThesaurusRow[],
	childrenIndex: ChildrenIndex,
	seen: Set<string> = new Set<string>(),
): void {
	const row = tsRows.find((el) => sameAddress(el, locator));
	if (row === undefined) return;
	const key = childrenKey(row);
	if (seen.has(key)) return;
	row.parent = parent;
	out.push(row);
	seen.add(key);
	for (const child of childrenIndex.get(key) ?? []) {
		referenceExpand(tsRows, child, locator, out, childrenIndex, seen);
	}
	seen.delete(key);
}

/** A deterministic generator (mulberry32). */
function random(seed: number): () => number {
	let state = seed >>> 0;
	return () => {
		state = (state + 0x6d2b79f5) >>> 0;
		let t = state;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

const ID_FORMS = (n: number, next: () => number): unknown => {
	const roll = next();
	if (roll < 0.5) return n;
	if (roll < 0.75) return String(n);
	if (roll < 0.85) return ` ${n}`;
	return `0${n}`;
};

/** A random DAG-with-cycles thesaurus: duplicate rows, mixed id forms in locators. */
function randomTree(seed: number): {
	rows: ThesaurusRow[];
	index: ChildrenIndex;
	roots: Address[];
} {
	const next = random(seed);
	const rows: ThesaurusRow[] = [];
	for (let n = 1; n <= 25; n++) {
		rows.push({ section_id: n, section_tipo: next() < 0.8 ? 'zzlat1' : 'zzlat2', relation: null });
		if (next() < 0.1) rows.push({ section_id: String(n), section_tipo: 'zzlat1', relation: null });
	}
	const index = new Map<string, Address[]>();
	for (const row of rows) {
		const children: Address[] = [];
		const count = Math.floor(next() * 3);
		for (let c = 0; c < count; c++) {
			const target = rows[Math.floor(next() * rows.length)] as ThesaurusRow;
			children.push({
				section_tipo: target.section_tipo,
				section_id: ID_FORMS(Number(target.section_id), next),
			});
		}
		if (!index.has(childrenKey(row))) index.set(childrenKey(row), children);
	}
	const roots = [0, 1, 2].map(() => {
		const target = rows[Math.floor(next() * rows.length)] as ThesaurusRow;
		return {
			section_tipo: target.section_tipo,
			section_id: ID_FORMS(Number(target.section_id), next),
		};
	});
	return { rows, index, roots };
}

/** The refusal code of flattening `diamonds` from the lattice top, or 'served'. */
function flattenOutcome(diamonds: number): string {
	const { rows, index, root } = lattice(diamonds);
	try {
		expandHierarchyChildren(rows, root, null, [], index);
		return 'served';
	} catch (error) {
		return (error as { code?: string }).code ?? 'thrown';
	}
}

test('1. a lattice past the bound is refused relation.subtree_too_large by the production bound, fast', () => {
	// 16 diamonds = 2^18 - 3 = 262,141 paths: just past the bound (an unbounded walk serves it)
	expect(flattenOutcome(15)).toBe('served'); // 131,069 paths: under the bound
	expect(flattenOutcome(16)).toBe('relation.subtree_too_large');
	// 30 diamonds: the audit's case (the old walk never returned)
	const started = performance.now();
	expect(flattenOutcome(30)).toBe('relation.subtree_too_large');
	expect(performance.now() - started).toBeLessThan(3000);
});

test('2. under the bound the flatten is exactly the old one (rows, order, parent stamps)', () => {
	let total = 0;
	const cases = [lattice(6), ...Array.from({ length: 80 }, (_, i) => randomTree(i + 1))];
	for (const [n, situation] of cases.entries()) {
		const roots = 'roots' in situation ? situation.roots : [situation.root];
		const clone = () => situation.rows.map((row) => ({ ...row }));
		const oldRows = clone();
		const newRows = clone();
		const expected: ThesaurusRow[] = [];
		const actual: ThesaurusRow[] = [];
		for (const root of roots) referenceExpand(oldRows, root, null, expected, situation.index);
		const walk = newHierarchyWalk(newRows);
		for (const root of roots) {
			expandHierarchyChildren(newRows, root, null, actual, situation.index, new Set(), walk);
		}
		// same row objects (by position in the row list), same order, same final parent stamps
		expect(actual.map((row) => newRows.indexOf(row))).toEqual(
			expected.map((row) => oldRows.indexOf(row)),
		);
		expect(newRows.map((row) => row.parent ?? null)).toEqual(
			oldRows.map((row) => row.parent ?? null),
		);
		expect(walk.emitted).toBe(actual.length);
		total += actual.length;
		if (n === 0) expect(actual.length).toBe(2 ** (6 + 2) - 3); // one row per PATH: g(k) = 3 + 2g(k-1), g(0) = 1
	}
	expect(total).toBeGreaterThan(400);
});

test('3. every emitted row is weighed before it is pushed', () => {
	const { rows, index, root } = lattice(5);
	const out: ThesaurusRow[] = [];
	const budget = new RequestBudget(1_000_000);
	runWithRequestBudget(budget, () => expandHierarchyChildren(rows, root, null, out, index));
	expect(out.length).toBeGreaterThan(50);
	expect(budget.spent).toBe(out.length);

	const short = new RequestBudget(out.length - 1);
	let code: string | undefined;
	try {
		runWithRequestBudget(short, () => expandHierarchyChildren(rows, root, null, [], index));
	} catch (error) {
		code = (error as { code?: string }).code;
	}
	expect(code).toBe('request.budget_exceeded');
});

const IDS: unknown[] = [
	5,
	'5',
	' 5',
	'05',
	'5.0',
	5.5,
	'',
	' ',
	null,
	undefined,
	'abc',
	0,
	-0,
	'0',
	'0x10',
	16,
	'1e3',
	1000,
	Number.NaN,
	'NaN',
	Number.POSITIVE_INFINITY,
	'Infinity',
	true,
	'true',
];
const TIPOS: unknown[] = ['zzlat1', 'zzlat2', 5, '5', null];

/** Every address shape: each tipo × each id, plus a key absent on either side. */
function addresses(): Address[] {
	const out: Address[] = [];
	for (const tipo of TIPOS) for (const id of IDS) out.push({ section_tipo: tipo, section_id: id });
	for (const id of IDS) out.push({ section_id: id });
	for (const tipo of TIPOS) out.push({ section_tipo: tipo });
	out.push({});
	return out;
}

test('4. the address key IS the locator law; indexed routing equals find-based routing', () => {
	const all = addresses();
	let equal = 0;
	for (const a of all) {
		for (const b of all) {
			const law = sameAddress(a, b);
			expect([a, b, addressKey(a) === addressKey(b)]).toEqual([a, b, law]);
			if (law) equal++;
		}
	}
	expect(equal).toBeGreaterThan(all.length); // the corpus really has loose matches

	// routing: duplicate terms (first wins), mixed id forms, use_parent walks
	for (let seed = 1; seed <= 60; seed++) {
		const next = random(seed);
		const terms: HierarchyEntry[] = [];
		for (let n = 1; n <= 30; n++) {
			const parentId = n > 1 && next() < 0.8 ? Math.ceil(next() * (n - 1)) : null;
			terms.push({
				section_id: next() < 0.2 ? String(n) : n,
				section_tipo: 'zzlat1',
				parent:
					parentId === null
						? null
						: { section_tipo: 'zzlat1', section_id: ID_FORMS(parentId, next) },
				label: null,
				count: null,
				model_section_id: Math.floor(next() * 3),
			});
			if (next() < 0.15) terms.push({ ...(terms[terms.length - 1] as HierarchyEntry) });
		}
		const coins = Array.from({ length: 40 }, (_, i) => ({
			section_id: i,
			relation: {
				zzperiod: Array.from({ length: Math.floor(next() * 3) }, () => ({
					section_tipo: 'zzlat1',
					section_id: ID_FORMS(1 + Math.floor(next() * 34), next),
				})),
			},
		}));
		for (const useParent of [false, true]) {
			const indexed = terms.map((term) => ({ ...term }));
			const reference = terms.map((term) => ({ ...term }));
			const got = routeCoinsToPeriods(indexed, coins, 'zzperiod', 'zzdup', useParent, 1);
			const want = referenceRoute(reference, coins, 'zzperiod', useParent, 1);
			expect([got, indexed.map((term) => term.count)]).toEqual([
				want,
				reference.map((term) => term.count),
			]);
		}
	}
});

test('5. the flatten bound is the children engine node bound', () => {
	expect(COINS_BY_PERIOD_MAX_ROWS).toBe(CHILDREN_RECURSIVE_MAX_NODES);
});

/** The pre-RCZ-011 routing (find per locator, find per ancestor step), verbatim in effect. */
function referenceRoute(
	arHierarchies: HierarchyEntry[],
	coinRows: { relation: Record<string, unknown[]> }[],
	periodTipo: string,
	useParent: boolean,
	targetModelSectionId: number,
): number | null {
	let empty: number | null = null;
	const parentWithModel = (term: HierarchyEntry, seen: Set<string>): HierarchyEntry | null => {
		if (Number(term.model_section_id) === targetModelSectionId) return term;
		const key = `${String(term.section_tipo)}/${String(term.section_id)}`;
		if (seen.has(key)) return null;
		seen.add(key);
		const parent = term.parent;
		if (parent === null || parent === undefined) return null;
		const parentTerm = arHierarchies.find((el) => sameAddress(el, parent));
		return parentTerm === undefined ? null : parentWithModel(parentTerm, seen);
	};
	for (const row of coinRows) {
		const periods = (row.relation[periodTipo] ?? []) as Address[];
		if (periods.length === 0) {
			empty = (empty ?? 0) + 1;
			continue;
		}
		for (const period of periods) {
			const term = arHierarchies.find((el) => sameAddress(el, period));
			if (term === undefined) {
				empty = (empty ?? 0) + 1;
				continue;
			}
			const target = useParent ? parentWithModel(term, new Set()) : term;
			if (target === null) empty = (empty ?? 0) + 1;
			else target.count = (target.count ?? 0) + 1;
		}
	}
	return empty;
}
