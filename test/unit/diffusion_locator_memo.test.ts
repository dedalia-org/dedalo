/**
 * RCD-35 — the publication run's computed-locator caches (relation_list /
 * relation_index / relation_children hops in src/diffusion/resolve/resolver.ts)
 * were plain Maps of `limit: false` locator arrays, never evicted for the whole
 * run: a 100k-record hub publication grew them without bound. They are now
 * LocatorRunMemo instances (RunContext types them so; a plain Map does not
 * type-check against the class's private members), bounded in entries AND in
 * total locators held, LRU eviction.
 *
 * Pure gate (no DB): the memo is the whole mechanism. Red before: the module
 * did not exist; driving the same scale case through a plain Map (the old
 * posture) holds 100000 entries / 500000 locators (case F).
 */

import { describe, expect, test } from 'bun:test';
import {
	LOCATOR_MEMO_MAX_ENTRIES,
	LOCATOR_MEMO_MAX_LOCATORS,
	LocatorRunMemo,
} from '../../src/diffusion/resolve/locator_memo.ts';

const list = (n: number, tag = 'x'): string[] => Array.from({ length: n }, (_, i) => `${tag}${i}`);

describe('LocatorRunMemo (RCD-35)', () => {
	test('A: entry bound holds, oldest evicted first', () => {
		const memo = new LocatorRunMemo<string>({ maxEntries: 3, maxLocators: 1000 });
		for (let i = 0; i < 10; i++) memo.set(`k${i}`, list(1));
		expect(memo.size).toBe(3);
		expect(memo.get('k6')).toBeUndefined();
		expect(memo.get('k7')).toBeDefined();
		expect(memo.get('k9')).toBeDefined();
		expect(memo.heldLocators).toBe(3);
	});

	test('B: locator bound holds across entries; exact fill keeps both', () => {
		const memo = new LocatorRunMemo<string>({ maxEntries: 100, maxLocators: 10 });
		memo.set('a', list(5));
		memo.set('b', list(5));
		expect(memo.size).toBe(2);
		expect(memo.heldLocators).toBe(10);
		memo.set('c', list(4));
		expect(memo.get('a')).toBeUndefined();
		expect(memo.get('b')).toBeDefined();
		expect(memo.heldLocators).toBe(9);
		for (let i = 0; i < 50; i++) {
			memo.set(`n${i}`, list(3));
			expect(memo.heldLocators).toBeLessThanOrEqual(10);
		}
	});

	test('C: an entry heavier than the budget is kept, and survives the next insert', () => {
		const memo = new LocatorRunMemo<string>({ maxEntries: 100, maxLocators: 10 });
		memo.set('small', list(2));
		memo.set('hub', list(25));
		// 'small' was the youngest when the hub arrived: it stays too.
		expect(memo.size).toBe(2);
		expect(memo.heldLocators).toBe(27);
		expect(memo.get('hub')?.length).toBe(25);
		// The record-local second hop evicts the oldest ('small'), never the youngest (the hub).
		memo.set('next', list(1));
		expect(memo.get('small')).toBeUndefined();
		expect(memo.size).toBe(2);
		expect(memo.heldLocators).toBe(26);
		// A third key (next record) evicts the hub: now the oldest, not the youngest.
		memo.set('third', list(1));
		expect(memo.get('hub')).toBeUndefined();
		expect(memo.heldLocators).toBe(2);
	});

	test('H (RCD-35 review): alternating raw/dedup hops on a hub record stay hits', () => {
		// Default bounds, a hub above the whole 200k budget: raw hop (hub list),
		// dato_full hop (small dedup list), then the record's further columns
		// repeat both. Before: the dedup insert evicted the hub -> every raw repeat
		// re-ran the full limit:false inverse query.
		const memo = new LocatorRunMemo<string>();
		const hub = list(LOCATOR_MEMO_MAX_LOCATORS + 50_000, 'h');
		const dedup = list(3, 'd');
		memo.set('test3_1|raw', hub);
		memo.set('test3_1|dedup', dedup);
		for (let column = 0; column < 5; column++) {
			expect(memo.get('test3_1|raw')).toBe(hub);
			expect(memo.get('test3_1|dedup')).toBe(dedup);
		}
		// Mid-size entries (100k-200k) survive a following entry that overflows the rest.
		const mid = new LocatorRunMemo<string>();
		const a = list(150_000, 'a');
		mid.set('test3_2|raw', a);
		mid.set('test3_2|dedup', list(100_000, 'b'));
		expect(mid.size).toBe(2);
		// Leaving the record: the next record's hop evicts the oldest; held returns under the budget.
		mid.set('test3_3|raw', list(10, 'c'));
		expect(mid.get('test3_2|raw')).toBeUndefined();
		expect(mid.heldLocators).toBeLessThanOrEqual(LOCATOR_MEMO_MAX_LOCATORS);
		// The bound: never more than the youngest + the incoming above the budget.
		const bound = new LocatorRunMemo<string>({ maxEntries: 100, maxLocators: 10 });
		let youngest = 0;
		let overBudgetSeen = 0;
		for (let i = 0; i < 40; i++) {
			const incoming = (i * 7) % 23;
			bound.set(`k${i}`, list(incoming));
			expect(bound.heldLocators).toBeLessThanOrEqual(Math.max(10, youngest + incoming));
			if (bound.heldLocators > 10) {
				overBudgetSeen++;
				expect(bound.size).toBeLessThanOrEqual(2);
			}
			youngest = incoming;
		}
		expect(overBudgetSeen).toBeGreaterThan(0);
	});

	test('I: the entry bound has no youngest exemption (maxEntries 1 holds one)', () => {
		const memo = new LocatorRunMemo<string>({ maxEntries: 1, maxLocators: 1 });
		memo.set('a', list(5));
		memo.set('b', list(5));
		expect(memo.size).toBe(1);
		expect(memo.get('b')).toBeDefined();
		expect(memo.heldLocators).toBe(5);
	});

	test('D: a hit refreshes the key (LRU, not FIFO)', () => {
		const memo = new LocatorRunMemo<string>({ maxEntries: 3, maxLocators: 1000 });
		memo.set('hot', list(1));
		memo.set('b', list(1));
		memo.set('c', list(1));
		expect(memo.get('hot')).toBeDefined();
		memo.set('d', list(1));
		expect(memo.get('hot')).toBeDefined();
		expect(memo.get('b')).toBeUndefined();
	});

	test('E: re-setting a key replaces its weight (no double count, no self-eviction loss)', () => {
		const memo = new LocatorRunMemo<string>({ maxEntries: 2, maxLocators: 10 });
		memo.set('a', list(6));
		memo.set('b', list(4));
		memo.set('b', list(4, 'y'));
		expect(memo.size).toBe(2);
		expect(memo.heldLocators).toBe(10);
		expect(memo.get('a')).toBeDefined();
		expect(memo.get('b')?.[0]).toBe('y0');
	});

	test('F: hub-scale run with default bounds stays bounded', () => {
		const memo = new LocatorRunMemo<string>();
		const one = list(5);
		for (let i = 0; i < 100_000; i++) memo.set(`test3_${i}|dd96|all`, one);
		expect(memo.size).toBeLessThanOrEqual(LOCATOR_MEMO_MAX_ENTRIES);
		expect(memo.heldLocators).toBeLessThanOrEqual(LOCATOR_MEMO_MAX_LOCATORS);
		expect(memo.heldLocators).toBe(memo.size * 5);
		// Non-vacuity: the most recent keys are hits, the earliest are gone.
		expect(memo.get('test3_99999|dd96|all')).toBe(one);
		expect(memo.get('test3_0|dd96|all')).toBeUndefined();
	});

	test('G: a hit returns the stored list itself', () => {
		const memo = new LocatorRunMemo<{ section_tipo: string; section_id: string }>();
		const value = [{ section_tipo: 'test3', section_id: '1' }];
		memo.set('k', value);
		expect(memo.get('k')).toBe(value);
		expect(memo.get('absent')).toBeUndefined();
		const empty: { section_tipo: string; section_id: string }[] = [];
		memo.set('e', empty);
		expect(memo.get('e')).toBe(empty);
	});
});
