/**
 * ONE QUOTED TEXT, PREPARED ONCE PER GRID (RC deep audit RCZ-022).
 *
 * get_indexation_grid quotes one transcription once per index locator (a page
 * of up to 1000 rows), and every row rebuilt the mark index, rescanned every
 * index mark of the whole text and asked OptimizeTC two O(text) questions — a
 * 4 MiB transcription cost seconds to a minute of synchronous CPU per page,
 * uncharged. Now the text is prepared once per grid build (indexation_grid.ts
 * prepareGridText / gridTextOf, optimize_tc.ts prepareTcText), charged by its
 * length, and a row is lookups + binary searches.
 *
 * Legs (pure — no DB). They measure the helpers; that one GRID prepares its text
 * once is measured through the real door in indexation_grid_av_native (RDA-1663):
 *  1. EQUIVALENCE: over generated transcriptions (duplicate ids, opens with no
 *     close, closes on another line, TC marks inside and around fragments,
 *     astral characters, a mark text repeated) every tag's fragment through the
 *     prepared catalog equals the scan's, and every OptimizeTC answer of the
 *     prepared text equals the pre-RCZ-022 implementation's
 *     (test/helpers/optimize_tc_reference.ts, verbatim).
 *  2. WEIGHT: 1000 rows over one text prepare it ONCE: the budget sees the
 *     text's length once plus one unit per row, and every row shares the
 *     prepared object.
 *  4. COLUMN ORDER (RCZ-018): the linear relation-cell column order
 *     (GridColumnOrder) equals PHP's scan-and-splice order (copied verbatim
 *     below as the reference) over generated columns — duplicates, groups,
 *     grouped and ungrouped columns interleaved.
 *  3. TIME: 1000 rows of fragment + both TC answers over one prepared 1 MiB
 *     astral text finish far under the per-row rebuild (bounded, generous).
 *
 * Mutants (each red, then reverted): gridTextOf without its memo → 2 red;
 * lastMarkBefore keeping a mark that crosses the cut → 1 red;
 * catalogTaggedSpan accepting a close that starts before its open ends → 1 red;
 * GridColumnOrder inserting at the group's FIRST column → 4 red.
 */

import { expect, test } from 'bun:test';
import { RequestBudget, runWithRequestBudget } from '../../src/core/api/request_budget.ts';
import { optimizeTcIn, optimizeTcOut } from '../../src/core/resolve/optimize_tc.ts';
import {
	__test,
	fragmentFromTag,
	GRID_QUOTE_ROW_UNITS,
	GRID_TEXT_CHARS_PER_UNIT,
	GridColumnOrder,
	type GridTextMemo,
	gridTextOf,
	prepareGridText,
} from '../../src/core/section/indexation_grid.ts';
import { referenceOptimizeTcIn, referenceOptimizeTcOut } from '../helpers/optimize_tc_reference.ts';

const { quotedFragment } = __test;

/** A deterministic generator (mulberry32) — the corpus is the same on every run. */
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

const WORDS = ['lorem', 'ipsum', 'dolor', '𐌰𐌱', 'sit', 'amet', '𠮷', 'é', 'mar'];

function tc(next: () => number): string {
	const two = () => String(Math.floor(next() * 60)).padStart(2, '0');
	return `[TC_${two()}:${two()}:${two()}.${String(Math.floor(next() * 1000)).padStart(3, '0')}_TC]`;
}

/** A transcription with index marks of ids 1..ids, some duplicated, TC marks between. */
function transcription(seed: number, pieces: number, ids: number): string {
	const next = random(seed);
	const parts: string[] = [];
	for (let i = 0; i < pieces; i++) {
		const roll = next();
		const id = 1 + Math.floor(next() * ids);
		if (roll < 0.12) parts.push(`[index-n-${id}-label ${id}-data::data]`);
		else if (roll < 0.24) parts.push(`[/index-n-${id}-label ${id}-data::data]`);
		else if (roll < 0.34) parts.push(tc(next));
		else if (roll < 0.38) parts.push('\n');
		else parts.push(`${WORDS[Math.floor(next() * WORDS.length)]} `);
	}
	return parts.join('');
}

test('1. the prepared catalog and TC text answer exactly what the per-row scans answered', () => {
	let fragments = 0;
	let tcAnswers = 0;
	for (let seed = 1; seed <= 60; seed++) {
		const text = transcription(seed, 400, 12);
		const prepared = prepareGridText(text);
		for (let id = 1; id <= 12; id++) {
			const tagId = String(id);
			const scanned = fragmentFromTag(tagId, text);
			expect(quotedFragment(tagId, prepared)).toEqual(scanned);
			if (scanned === null) continue;
			fragments++;
			for (const tag of [scanned.tag_in, scanned.tag_out]) {
				if (tag === null) continue;
				for (const margin of [0, 55, 100]) {
					expect(optimizeTcIn(prepared.tc(), tag, null, margin)).toBe(
						referenceOptimizeTcIn(text, tag, null, margin),
					);
					expect(optimizeTcOut(prepared.tc(), tag, null, margin)).toBe(
						referenceOptimizeTcOut(text, tag, null, margin),
					);
					tcAnswers += 2;
				}
			}
		}
		// the position overloads and an absent needle, the same way
		for (const position of [1, 40, 999, 10_000]) {
			expect(optimizeTcIn(prepared.tc(), null, position, 0)).toBe(
				referenceOptimizeTcIn(text, null, position, 0),
			);
			expect(optimizeTcOut(prepared.tc(), null, position, 100)).toBe(
				referenceOptimizeTcOut(text, null, position, 100),
			);
		}
		expect(optimizeTcIn(prepared.tc(), '[index-n-999-x-data::data]', null, 0)).toBe(
			referenceOptimizeTcIn(text, '[index-n-999-x-data::data]', null, 0),
		);
	}
	// non-vacuity: the corpus really exercises tagged fragments and TC answers
	expect(fragments).toBeGreaterThan(200);
	expect(tcAnswers).toBeGreaterThan(1000);
});

test('2. 1000 rows over one text prepare it once: its length is charged once, a unit per later row', () => {
	const text = transcription(7, 20_000, 40);
	const texts: GridTextMemo = new Map();
	const budget = new RequestBudget(1_000_000);
	const prepared = runWithRequestBudget(budget, () => {
		const all = new Set<unknown>();
		for (let row = 0; row < 1000; row++) all.add(gridTextOf(texts, 'zz/1/tipo/lg-spa', text));
		return all;
	});
	expect(prepared.size).toBe(1);
	expect(budget.spent).toBe(
		1000 * GRID_QUOTE_ROW_UNITS + Math.ceil(text.length / GRID_TEXT_CHARS_PER_UNIT),
	);
});

test('2b. 1000 rows quoting one tag build its fragment once (RDA-028)', () => {
	const span = `<p>${'lorem ipsum '.repeat(1 << 16)}</p>`;
	const text = `[index-n-1-a-data::data]${span}[/index-n-1-a-data::data]`;
	const prepared = prepareGridText(text);
	const fragments = new Set<unknown>();
	for (let row = 0; row < 1000; row++) fragments.add(quotedFragment('1', prepared));
	expect(fragments.size).toBe(1);
	expect(quotedFragment('1', prepared)?.text).toBe(span);
	// an id with no span is remembered as absent, never confused with another tag
	expect(quotedFragment('2', prepared)).toBeNull();
	expect(quotedFragment('2', prepared)).toBeNull();
});

test('3. 1000 rows over one prepared 1 MiB astral text stay far under the per-row rebuild', () => {
	const unit = transcription(11, 2_000, 400);
	const text = unit.repeat(Math.ceil((1 << 20) / unit.length));
	const prepared = prepareGridText(text);
	const started = performance.now();
	for (let row = 0; row < 1000; row++) {
		const found = quotedFragment(String(1 + (row % 400)), prepared);
		if (found?.tag_in) optimizeTcIn(prepared.tc(), found.tag_in, null, 0);
		if (found?.tag_out) optimizeTcOut(prepared.tc(), found.tag_out, null, 100);
	}
	// per-row rebuild measured ~15 ms/row on 1 MiB astral (RCZ-022): ~15 s here
	expect(performance.now() - started).toBeLessThan(1500);
});

/** PHP's ar_columns_obj placement (class.component_relation_index …:626-658), verbatim. */
function referenceColumnOrder(
	columns: Array<[Record<string, unknown>, boolean]>,
): Record<string, unknown>[] {
	const arColumnsObj: Record<string, unknown>[] = [];
	for (const [currentColumnObj, grouped] of columns) {
		if (arColumnsObj.find((entry) => entry.id === currentColumnObj.id) !== undefined) continue;
		if (grouped) {
			let position: number | false = false;
			for (let i = 0; i < arColumnsObj.length; i++) {
				if (arColumnsObj[i]?.group === currentColumnObj.group) position = i;
			}
			if (position !== false && position !== 0)
				arColumnsObj.splice(position + 1, 0, currentColumnObj);
			else if (position === 0) arColumnsObj.splice(1, 0, currentColumnObj);
			else arColumnsObj.push(currentColumnObj);
		} else {
			arColumnsObj.push(currentColumnObj);
		}
	}
	return arColumnsObj;
}

test('4. the linear column order equals the scan-and-splice order', () => {
	let inserted = 0;
	for (let seed = 1; seed <= 200; seed++) {
		const next = random(seed);
		const columns: Array<[Record<string, unknown>, boolean]> = [];
		for (let i = 0; i < 60; i++) {
			const group = `g${Math.floor(next() * 5)}`;
			const id = `${group}|c${Math.floor(next() * 25)}`;
			columns.push([{ id, group }, next() < 0.7]);
		}
		const order = new GridColumnOrder();
		for (const [column, grouped] of columns) order.add(column, grouped);
		const expected = referenceColumnOrder(columns);
		expect(order.toArray()).toEqual(expected);
		inserted += expected.length;
	}
	expect(inserted).toBeGreaterThan(2000);
});
