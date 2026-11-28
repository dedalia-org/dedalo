/**
 * RCD-51 — the export tabulator's column display order
 * (src/diffusion/export/column_order.ts, used by grid.ts registerColumn).
 *
 * A 'columns' breakdown over a relation_index (limit:false) can mint ~1e5
 * columns; the old registration scanned the whole order linearly and spliced
 * per new column — O(columns²) comparator calls, minutes of main-thread CPU.
 *
 * Two halves:
 *  1. CONTRACT — the list is a drop-in for the old scan: same final order AND
 *     the same predecessor ('after' hint on the col line) on every insert,
 *     ties keeping arrival order. Differential against the naive reference,
 *     on shapes that cross the internal chunk boundaries.
 *  2. BOUND — comparator calls stay O(n log n) on the old worst case
 *     (ascending arrival), and 50k grid-shaped columns register in well
 *     under a second.
 */

import { describe, expect, test } from 'bun:test';
import { createOrderedInsertList } from '../../src/diffusion/export/column_order.ts';

interface Col {
	sortKey: number[];
	seq: number;
}

/** grid.ts compareColumns, verbatim: sortKey lexicographic → shorter → seq. */
function compareColumns(a: Col, b: Col): number {
	const len = Math.min(a.sortKey.length, b.sortKey.length);
	for (let i = 0; i < len; i++) {
		const ka = a.sortKey[i] as number;
		const kb = b.sortKey[i] as number;
		if (ka !== kb) return ka - kb;
	}
	if (a.sortKey.length !== b.sortKey.length) return a.sortKey.length - b.sortKey.length;
	return a.seq - b.seq;
}

/** The pre-RCD-51 algorithm: first position the new item sorts before. */
function naiveInsertAll<T>(items: T[], compare: (a: T, b: T) => number) {
	const order: T[] = [];
	const predecessors: (T | null)[] = [];
	for (const item of items) {
		let pos = order.length;
		for (let i = 0; i < order.length; i++) {
			if (compare(item, order[i] as T) < 0) {
				pos = i;
				break;
			}
		}
		order.splice(pos, 0, item);
		predecessors.push(pos > 0 ? (order[pos - 1] as T) : null);
	}
	return { order, predecessors };
}

function listInsertAll<T>(items: T[], compare: (a: T, b: T) => number) {
	const list = createOrderedInsertList(compare);
	const predecessors = items.map((item) => list.insert(item));
	return { order: list.values(), predecessors, size: list.size };
}

/** Deterministic PRNG (mulberry32) — a red is reproducible. */
function rng(seed: number): () => number {
	let s = seed >>> 0;
	return () => {
		s = (s + 0x6d2b79f5) >>> 0;
		let t = s;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

function gridColumns(n: number, shape: 'random' | 'ascending' | 'descending' | 'ties'): Col[] {
	const rand = rng(n * 31 + shape.length);
	const cols: Col[] = [];
	for (let seq = 0; seq < n; seq++) {
		let sortKey: number[];
		if (shape === 'ascending') sortKey = [0, seq];
		else if (shape === 'descending') sortKey = [0, n - seq];
		else if (shape === 'ties') sortKey = [Math.floor(rand() * 3)];
		else {
			const depth = 1 + Math.floor(rand() * 3);
			sortKey = Array.from({ length: depth }, () => Math.floor(rand() * 40));
		}
		cols.push({ sortKey, seq });
	}
	return cols;
}

describe('RCD-51 export column order — contract (drop-in for the old scan)', () => {
	for (const shape of ['random', 'ascending', 'descending', 'ties'] as const) {
		for (const n of [0, 1, 2, 7, 255, 256, 257, 511, 512, 513, 1500, 4000]) {
			test(`${shape} n=${n}: same order + same predecessor on every insert`, () => {
				const items = gridColumns(n, shape);
				const expected = naiveInsertAll(items, compareColumns);
				const actual = listInsertAll(items, compareColumns);
				expect(actual.size).toBe(n);
				expect(actual.order).toEqual(expected.order);
				expect(actual.predecessors.length).toBe(expected.predecessors.length);
				for (let i = 0; i < n; i++) {
					expect(actual.predecessors[i]).toBe(expected.predecessors[i] ?? null);
				}
			});
		}
	}

	test('ties keep arrival order (a comparator answering 0 inserts AFTER equals)', () => {
		const items = Array.from({ length: 2000 }, (_, seq) => ({ k: seq % 2, seq }));
		const byK = (a: { k: number }, b: { k: number }) => a.k - b.k;
		const { order } = listInsertAll(items, byK);
		const seqs = order.map((item) => item.seq);
		const evens = seqs.slice(0, 1000);
		const odds = seqs.slice(1000);
		expect(evens).toEqual(Array.from({ length: 1000 }, (_, i) => i * 2));
		expect(odds).toEqual(Array.from({ length: 1000 }, (_, i) => i * 2 + 1));
	});

	test('values() is a copy: mutating it does not reorder the list', () => {
		const list = createOrderedInsertList<number>((a, b) => a - b);
		for (const v of [3, 1, 2]) list.insert(v);
		const snapshot = list.values();
		snapshot.reverse();
		expect(list.values()).toEqual([1, 2, 3]);
	});
});

describe('RCD-51 export column order — bound (no O(columns²))', () => {
	test('ascending arrival (old worst case): comparator calls ≤ 40·n', () => {
		const n = 20_000;
		let calls = 0;
		const counting = (a: Col, b: Col) => {
			calls++;
			return compareColumns(a, b);
		};
		listInsertAll(gridColumns(n, 'ascending'), counting);
		// old scan: n²/2 = 2e8; a logarithmic insert needs ~2·log2(n) ≈ 30
		expect(calls).toBeLessThanOrEqual(40 * n);
	});

	test('random arrival: comparator calls ≤ 40·n', () => {
		const n = 20_000;
		let calls = 0;
		const counting = (a: Col, b: Col) => {
			calls++;
			return compareColumns(a, b);
		};
		listInsertAll(gridColumns(n, 'random'), counting);
		expect(calls).toBeLessThanOrEqual(40 * n);
	});

	test('50k grid-shaped columns register in < 1 s', () => {
		const items = gridColumns(50_000, 'ascending');
		const started = performance.now();
		const { size } = listInsertAll(items, compareColumns);
		const elapsed = performance.now() - started;
		expect(size).toBe(50_000);
		expect(elapsed).toBeLessThan(1000);
	}, 10_000);

	test('300k random-arrival columns register in < 1.5 s (no whole-array splice per insert)', () => {
		// Comparator calls alone do not see the splice: a single sorted array
		// with binary search is O(log n) compares but O(n) moves per insert
		// (~4.5 s here); the chunked list moves ≤ CHUNK_MAX (~0.25 s).
		const rand = rng(300_000);
		const items = Array.from({ length: 300_000 }, (_, seq) => ({ k: rand(), seq }));
		const list = createOrderedInsertList<{ k: number; seq: number }>(
			(a, b) => a.k - b.k || a.seq - b.seq,
		);
		const started = performance.now();
		for (const item of items) list.insert(item);
		const elapsed = performance.now() - started;
		expect(list.size).toBe(300_000);
		expect(elapsed).toBeLessThan(1500);
	}, 20_000);
});
