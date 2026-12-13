/**
 * GATE — EVERY RECORD-DATA CACHE IS BOUNDED BY CONSTRUCTION (RCY-152).
 *
 * The class: a createDataCache cache keyed by what requests name (an lg1 id a
 * temporal select_lang pick chose, an SQO count key, a user id) is evicted only
 * by a write to its source section, so an unbounded Map grew the one engine
 * process's heap by one entry per distinct invented key. The memo doors were
 * capped by RCY-223 (boundedMemoSet); a bare `.set` on a factory cache was not.
 * ontology/cache_factory.ts createDataCache now constructs a BoundedDataCache:
 *
 *   A. THE FACTORY: MAX_MEMOIZED_ENTRIES + 1 distinct keys through a BARE `.set`
 *      → never past the cap, the oldest dropped, the newest kept; re-setting a
 *      present key at the cap evicts nothing.
 *   B. THE INSTANCE (select_lang langCodeCache, the finding's site): more than
 *      the cap of invented lg1 ids through getLangCodeBySectionId (each a null
 *      answer, memoized) → the cache never passes the cap.
 *
 * MUTANT (red here, recorded in the commit): BoundedDataCache.set without the
 * eviction (plain super.set) → A red.
 */

import { describe, expect, test } from 'bun:test';
import { createDataCache } from '../../src/core/ontology/cache_factory.ts';
import { MAX_MEMOIZED_ENTRIES } from '../../src/core/ontology/cache_invalidation.ts';
import {
	clearSelectLangCache,
	getLangCodeBySectionId,
	langCodeCacheSize,
} from '../../src/core/relations/select_lang.ts';

describe('A. the factory bounds every data cache, whatever writes it', () => {
	test('MAX + 1 distinct keys through a bare .set → never past the cap', () => {
		const cache = createDataCache<string, number>(() => {});
		for (let index = 0; index <= MAX_MEMOIZED_ENTRIES; index++) cache.set(`k${index}`, index);
		expect(cache.size).toBeLessThanOrEqual(MAX_MEMOIZED_ENTRIES);
		expect(cache.has(`k${MAX_MEMOIZED_ENTRIES}`)).toBe(true);
		expect(cache.has('k0')).toBe(false);
	});

	test('re-setting a present key at the cap evicts nothing', () => {
		const cache = createDataCache<string, number>(() => {});
		for (let index = 0; index < MAX_MEMOIZED_ENTRIES; index++) cache.set(`k${index}`, index);
		expect(cache.size).toBe(MAX_MEMOIZED_ENTRIES);
		cache.set('k0', -1);
		expect(cache.size).toBe(MAX_MEMOIZED_ENTRIES);
		expect(cache.get('k0')).toBe(-1);
	});
});

describe('B. select_lang langCodeCache (client-picked lg1 ids)', () => {
	test('more than the cap of invented lg1 ids → the cache never passes the cap', async () => {
		clearSelectLangCache();
		const base = 1_000_000_000;
		for (let offset = 0; offset < MAX_MEMOIZED_ENTRIES + 50; offset++) {
			expect(await getLangCodeBySectionId(base + offset)).toBeNull();
		}
		expect(langCodeCacheSize()).toBeGreaterThan(0); // the probe sees memoization at all
		expect(langCodeCacheSize()).toBeLessThanOrEqual(MAX_MEMOIZED_ENTRIES);
		clearSelectLangCache();
	}, 120000);
});
