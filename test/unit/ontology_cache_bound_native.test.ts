/**
 * GATE — ONTOLOGY MEMO CACHES ARE BOUNDED, AND A CLIENT-INVENTED KEY IS NEVER
 * MEMOIZED (RCY-223, the RCX-162 class).
 *
 *   A. THE DOOR (cache_invalidation.ts memoizeAtGeneration — every guarded
 *      ontology memo, memoizeOntologyRead included): past MAX_MEMOIZED_ENTRIES
 *      distinct keys the cache never grows beyond the cap; the oldest tenth goes,
 *      the newest stays; re-setting a present key evicts nothing.
 *   A1. a key longer than MAX_MEMO_KEY_CHARS is computed, never kept.
 *   A2. the same bound on the record-data / two-channel memo doors
 *      (section_record/save_event.ts) — the same class on createDataCache memos.
 *   B. THE INSTANCE (virtual_sections.ts, keyed by the client's
 *      source.section_tipo through the search grant): N invented section tipos
 *      through searchGrantMembers leave the cache size unchanged; a real section
 *      tipo IS memoized (the control — the probe can see memoization at all).
 */

import { describe, expect, test } from 'bun:test';
import { createDataCache } from '../../src/core/ontology/cache_factory.ts';
import {
	clearOntologyDerivedCaches,
	currentOntologyGeneration,
	MAX_MEMO_KEY_CHARS,
	MAX_MEMOIZED_ENTRIES,
	memoizeAtGeneration,
} from '../../src/core/ontology/cache_invalidation.ts';
import { virtualSectionsCacheSize } from '../../src/core/ontology/virtual_sections.ts';
import {
	currentDerivedGenerations,
	currentSectionDataGeneration,
	memoizeDataReadAt,
	memoizeDerivedReadAt,
} from '../../src/core/section_record/save_event.ts';
import type { Principal } from '../../src/core/security/permissions.ts';
import { searchGrantMembers } from '../../src/core/security/search_element_grant.ts';

const VIEWER: Principal = { userId: 938201, isGlobalAdmin: false, isDeveloper: false };

describe('A. the memo door caps every cache it writes', () => {
	test('MAX + 1 distinct keys → never past the cap; oldest dropped, newest kept', async () => {
		const cache = new Map<string, number>();
		const generation = currentOntologyGeneration();
		for (let index = 0; index <= MAX_MEMOIZED_ENTRIES; index++) {
			await memoizeAtGeneration(cache, `k${index}`, index, generation, null);
		}
		expect(cache.size).toBeLessThanOrEqual(MAX_MEMOIZED_ENTRIES);
		expect(cache.size).toBeGreaterThan(MAX_MEMOIZED_ENTRIES / 2); // a tenth, not a wipe
		expect(cache.has(`k${MAX_MEMOIZED_ENTRIES}`)).toBe(true);
		expect(cache.has('k0')).toBe(false);
	});

	test('re-setting a present key at the cap evicts nothing', async () => {
		const cache = new Map<string, number>();
		const generation = currentOntologyGeneration();
		for (let index = 0; index < MAX_MEMOIZED_ENTRIES; index++) {
			await memoizeAtGeneration(cache, `k${index}`, index, generation, null);
		}
		await memoizeAtGeneration(cache, 'k5', -5, generation, null);
		expect(cache.size).toBe(MAX_MEMOIZED_ENTRIES);
		expect(cache.get('k5')).toBe(-5);
	});
});

describe('A1. a key no identifier would be is never kept (RCZ-070, class K2: the weight, not the count)', () => {
	const LONGEST = 'k'.repeat(MAX_MEMO_KEY_CHARS);

	test('the memo door and the bounded data cache skip a longer key; the longest allowed is kept', async () => {
		const memo = new Map<string, number>();
		const generation = currentOntologyGeneration();
		await memoizeAtGeneration(memo, LONGEST, 1, generation, null);
		await memoizeAtGeneration(memo, `${LONGEST}k`, 2, generation, null);
		expect([...memo.values()]).toEqual([1]);

		const data = createDataCache<string, number>(() => {});
		data.set(LONGEST, 1);
		data.set(`${LONGEST}k`, 2);
		expect(data.get(LONGEST)).toBe(1);
		expect(data.get(`${LONGEST}k`)).toBeUndefined();
		data.clear();
	});
});

describe('A2. the record-data and two-channel memo doors share the bound', () => {
	test('memoizeDataReadAt / memoizeDerivedReadAt never grow a cache past the cap', () => {
		const data = new Map<string, number>();
		const derived = new Map<string, number>();
		const dataGeneration = currentSectionDataGeneration();
		const generations = currentDerivedGenerations();
		for (let index = 0; index <= MAX_MEMOIZED_ENTRIES; index++) {
			memoizeDataReadAt(data, `k${index}`, index, dataGeneration);
			memoizeDerivedReadAt(derived, `k${index}`, index, generations);
		}
		for (const cache of [data, derived]) {
			expect(cache.size).toBeLessThanOrEqual(MAX_MEMOIZED_ENTRIES);
			expect(cache.has(`k${MAX_MEMOIZED_ENTRIES}`)).toBe(true);
		}
	});
});

describe('B. the virtual-sections cache memoizes only real tipos (client-keyed)', () => {
	test('invented section tipos are served, never memoized; a real one is', async () => {
		await clearOntologyDerivedCaches();
		const before = virtualSectionsCacheSize();
		for (let index = 0; index < 25; index++) {
			expect(await searchGrantMembers(VIEWER, `zzvsnosuch${index}`)).toEqual([
				`zzvsnosuch${index}`,
			]);
		}
		expect(virtualSectionsCacheSize()).toBe(before);
		// CONTROL — the real thesaurus section (hierarchy20) is memoized.
		await searchGrantMembers(VIEWER, 'hierarchy20');
		expect(virtualSectionsCacheSize()).toBe(before + 1);
	});
});
