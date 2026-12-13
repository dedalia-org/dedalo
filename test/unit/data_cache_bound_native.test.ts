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
 *   B. A REAL BARE WRITER (security/security_cache.ts — its `read` memoizes with
 *      a plain `entries.set`, no memo door): more than the cap of invented keys
 *      → never past the cap. (select_lang langCodeCache, the finding's site,
 *      writes through memoizeDataReadAt, capped since RCY-223 — it was the
 *      instance; the bare writers were the class.)
 *
 * MUTANT (red here, recorded in the commit): BoundedDataCache.set without the
 * eviction (plain super.set) → A and B red.
 */

import { describe, expect, test } from 'bun:test';
import { createDataCache } from '../../src/core/ontology/cache_factory.ts';
import { MAX_MEMOIZED_ENTRIES } from '../../src/core/ontology/cache_invalidation.ts';
import { createSecurityCache } from '../../src/core/security/security_cache.ts';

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

describe('B. a security cache (a bare-.set writer) over invented keys', () => {
	test('more than the cap of distinct keys read → the cache never passes the cap', async () => {
		const cache = createSecurityCache<number, number>('rcy152_probe', ['zzrcy152']);
		for (let key = 0; key < MAX_MEMOIZED_ENTRIES + 50; key++) {
			expect(await cache.read(key, async () => key)).toBe(key);
		}
		expect(cache.size).toBeGreaterThan(0); // the probe sees memoization at all
		expect(cache.size).toBeLessThanOrEqual(MAX_MEMOIZED_ENTRIES);
		cache.clear();
	}, 120000);
});
