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

	test('C: an entry heavier than the budget is kept, alone, and yields to the next', () => {
		const memo = new LocatorRunMemo<string>({ maxEntries: 100, maxLocators: 10 });
		memo.set('small', list(2));
		memo.set('hub', list(25));
		expect(memo.size).toBe(1);
		expect(memo.get('hub')?.length).toBe(25);
		expect(memo.heldLocators).toBe(25);
		memo.set('next', list(1));
		expect(memo.get('hub')).toBeUndefined();
		expect(memo.heldLocators).toBe(1);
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
