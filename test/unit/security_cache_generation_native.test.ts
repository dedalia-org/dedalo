/**
 * NO SECURITY CACHE REFILLS A REVOKED GRANT (RC deep audit RCX-046 / 047 / 048).
 *
 * Every authorization cache was read-then-store; the invalidation runs after
 * the revoking COMMIT. A read whose SELECT predated the COMMIT and whose store
 * landed after the clear put the pre-revocation value back — profile tables,
 * the dd478 allow-list, the tool grants and the active-tool registry, three of
 * them with no TTL at all.
 *
 * THE MATRIX IS DERIVED: it iterates `listSecurityCaches()` — every cache
 * built through security/security_cache.ts — after importing the modules that
 * own them, and floors on the caches named by the audit so an emptied registry
 * cannot pass. For each cache and each section that invalidates it, a read is
 * held between its load and its store while the REAL save-event channel fires
 * for that section (fireSaveEvent, the post-COMMIT clear); the held value must
 * not be memoized. The same for a named clear. A control read with no
 * interleave IS memoized (the cache still caches), and the TTL backstop
 * expires an entry.
 *
 * A SecurityCache has no `set`: a value enters only through `read`, so every
 * store in production is the guarded one by construction.
 */

import { afterEach, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Glob } from 'bun';
import { seedProcessEnv, unsetProcessEnv } from '../../src/config/env.ts';
import { isInTransaction, withTransaction } from '../../src/core/db/postgres.ts';
import { createDataCache as plantAliasedCache } from '../../src/core/ontology/cache_factory.ts';
import { type CacheOrigin, listCacheOrigins } from '../../src/core/ontology/cache_origins.ts';
import { fireSaveEvent } from '../../src/core/section_record/save_event.ts';
import '../../src/core/security/filter_records.ts';
import '../../src/core/security/permissions.ts';
import { listSecurityCaches, type SecurityCache } from '../../src/core/security/security_cache.ts';
import '../../src/core/tools/registry.ts';
import { plantWrappedCache } from '../helpers/cache_wrapper_plant.ts';

/** A key no production read uses: a user id no record holds, or the registry key. */
function scratchKeyOf(cache: SecurityCache<unknown, unknown>): unknown {
	return ['registered_tools', 'active_tool_rows'].includes(cache.name) ? 'all' : -987_654_321;
}

/** A load held open until `release()` — the window between SELECT and store. */
function heldLoad<V>(value: V): { load: () => Promise<V>; release: () => void } {
	let release!: () => void;
	const gate = new Promise<void>((resolve) => {
		release = resolve;
	});
	return {
		load: async () => {
			await gate;
			return value;
		},
		release,
	};
}

const caches = () => listSecurityCaches();

afterEach(() => {
	for (const cache of caches()) cache.clear();
	unsetProcessEnv(['PERMISSIONS_CACHE_TTL_SECONDS']);
});

describe('the derived census', () => {
	test('every audited security cache is a guarded SecurityCache', () => {
		const names = caches().map((cache) => cache.name);
		for (const name of [
			'principal',
			'user_projects',
			'permissions_table',
			'filter_records',
			'profile_tool_grants',
			'registered_tools',
			'active_tool_rows',
		]) {
			expect(names).toContain(name);
		}
		for (const cache of caches())
			expect([cache.name, cache.invalidatedBy.length > 0]).toEqual([cache.name, true]);
	});
});

describe('a read straddling the revoking COMMIT is never memoized', () => {
	test('the save-event clear of every invalidating section, for every cache', async () => {
		for (const cache of caches()) {
			for (const section of cache.invalidatedBy) {
				cache.clear();
				const key = scratchKeyOf(cache);
				const held = heldLoad(`stale:${cache.name}:${section}`);
				const pending = cache.read(key, held.load);
				// the revoking write COMMITs; its post-commit clear runs now
				await fireSaveEvent(section);
				held.release();
				// served to the request that read it…
				expect(await pending).toBe(`stale:${cache.name}:${section}`);
				// …never remembered for the next one
				expect([cache.name, section, cache.peek(key)]).toEqual([cache.name, section, undefined]);
			}
		}
	});

	test('a named clear (the explicit invalidation path) — every cache', async () => {
		for (const cache of caches()) {
			const key = scratchKeyOf(cache);
			const held = heldLoad('stale');
			const pending = cache.read(key, held.load);
			cache.clear();
			held.release();
			await pending;
			expect([cache.name, cache.peek(key)]).toEqual([cache.name, undefined]);
		}
	});

	test('a per-key delete — every cache', async () => {
		for (const cache of caches()) {
			const key = scratchKeyOf(cache);
			const held = heldLoad('stale');
			const pending = cache.read(key, held.load);
			cache.delete(key);
			held.release();
			await pending;
			expect([cache.name, cache.peek(key)]).toEqual([cache.name, undefined]);
		}
	});

	test('control: with no interleave the answer IS memoized', async () => {
		for (const cache of caches()) {
			const key = scratchKeyOf(cache);
			await cache.read(key, async () => 'fresh');
			expect([cache.name, cache.peek(key)]).toEqual([cache.name, 'fresh']);
		}
	});
});

describe('a load run inside an open transaction is never memoized (S1-14 rule)', () => {
	test('every cache: served inside the transaction, absent afterwards', async () => {
		for (const cache of caches()) {
			cache.clear();
			const key = scratchKeyOf(cache);
			let sawTransaction = false;
			const served = await withTransaction(async () =>
				cache.read(key, async () => {
					sawTransaction = isInTransaction();
					return `in-tx:${cache.name}`;
				}),
			);
			expect([cache.name, sawTransaction]).toEqual([cache.name, true]); // the leg is not vacuous
			expect(served).toBe(`in-tx:${cache.name}`);
			expect([cache.name, cache.peek(key)]).toEqual([cache.name, undefined]);
			// control: the identical read outside a transaction IS memoized
			await cache.read(key, async () => `out:${cache.name}`);
			expect([cache.name, cache.peek(key)]).toEqual([cache.name, `out:${cache.name}`]);
		}
	});
});

/**
 * THE CENSUS (W4 review #4; review 2 #4): every cache built in the authorization
 * modules is a SecurityCache, or a NAMED exemption with its reason — derived at
 * RUNTIME. Each invalidation-channel registration records the source modules on
 * its stack (core/ontology/cache_origins.ts), so an aliased import, a wrapper in
 * another module or a direct channel registration is attributed to the module
 * that built it. Every in-scope module is LOADED here first. The source regex
 * survives only as a floor (the migrated SecurityCache sites exist at all).
 */
const REPO_ROOT = join(import.meta.dir, '..', '..');
const CENSUS_SCOPE = ['src/core/security/**/*.ts', 'src/core/tools/registry.ts'];
const SECURITY_CACHE_MODULE = 'src/core/security/security_cache.ts';
/** In-scope module → how many raw (non-SecurityCache) caches it may build, and why. */
const RAW_CACHE_EXEMPTIONS: Readonly<Record<string, { count: number; reason: string }>> = {
	'src/core/security/permissions.ts': {
		count: 1,
		reason:
			"tmNoteFactsCache — a PROMISE cache: the entry is stored before the load's first await, so a save-event clear mid-read evicts it (no refill after the clear); a read inside an open transaction is served and not stored (tmNoteFacts). Bounded by TM_NOTE_FACTS_MAX_ENTRIES (tm_note_facts_cache_bound_native).",
	},
};

function scopeFiles(): string[] {
	const files: string[] = [];
	for (const pattern of CENSUS_SCOPE) {
		for (const file of new Glob(pattern).scanSync({ cwd: REPO_ROOT })) files.push(file);
	}
	return files.sort();
}

/**
 * The raw caches per building module: an origin whose stack reaches an in-scope
 * module and was NOT built by the SecurityCache primitive, attributed to the
 * OUTERMOST in-scope module on its stack (the one whose load built it).
 */
function rawCachesByModule(
	origins: readonly CacheOrigin[],
	inScope: (module: string) => boolean,
): Record<string, number> {
	const counts: Record<string, number> = {};
	for (const origin of origins) {
		if (origin.modules.includes(SECURITY_CACHE_MODULE)) continue;
		const builders = origin.modules.filter(inScope);
		const builder = builders.at(-1);
		if (builder === undefined) continue;
		counts[builder] = (counts[builder] ?? 0) + 1;
	}
	return counts;
}

function offenders(counts: Record<string, number>): string[] {
	return Object.entries(counts)
		.filter(([module, count]) => count !== (RAW_CACHE_EXEMPTIONS[module]?.count ?? 0))
		.map(([module, count]) => `${module}: ${count} raw cache(s)`);
}

describe('the security-cache census (runtime, by building module)', () => {
	test('every in-scope module loaded; every raw cache is a named exemption, exactly', async () => {
		const files = scopeFiles();
		expect(files.length).toBeGreaterThan(20); // FLOOR: the scope was walked
		for (const file of files) await import(join(REPO_ROOT, file));
		const inScope = (module: string) => files.includes(module);
		const origins = listCacheOrigins();
		// FLOOR: the registry saw the migrated SecurityCaches being built.
		expect(
			origins.filter((origin) => origin.modules.includes(SECURITY_CACHE_MODULE)).length,
		).toBeGreaterThanOrEqual(7);
		const counts = rawCachesByModule(origins, inScope);
		expect(offenders(counts)).toEqual([]);
		// no stale exemption: each exempted module still builds its raw cache(s)
		expect(
			Object.keys(RAW_CACHE_EXEMPTIONS).filter((module) => counts[module] === undefined),
		).toEqual([]);
	});

	test('source floor: the SecurityCache call sites exist (≥7)', () => {
		let sites = 0;
		for (const file of scopeFiles()) {
			const code = readFileSync(join(REPO_ROOT, file), 'utf8');
			sites += [...code.matchAll(/\bcreateSecurityCache\s*</g)].length;
		}
		expect(sites).toBeGreaterThanOrEqual(7);
	});

	test('controls: an ALIASED factory and a WRAPPER in another module are both attributed here', () => {
		const before = listCacheOrigins().length;
		plantAliasedCache<number, number>(() => {}); // `createDataCache as plantAliasedCache`
		plantWrappedCache(); // test/helpers/cache_wrapper_plant.ts → the factory
		const planted = listCacheOrigins().slice(before);
		expect(planted).toHaveLength(2);
		const self = 'test/unit/security_cache_generation_native.test.ts';
		const counts = rawCachesByModule(planted, (module) => module === self);
		expect(counts).toEqual({ [self]: 2 });
		expect(offenders(counts)).toEqual([`${self}: 2 raw cache(s)`]);
		// the wrapper's own module is on the stack too, yet the builder is its CALLER
		expect(planted[1]?.modules).toContain('test/helpers/cache_wrapper_plant.ts');
	});
});

describe('the TTL backstop', () => {
	test('an entry expires after PERMISSIONS_CACHE_TTL_SECONDS', async () => {
		seedProcessEnv({ PERMISSIONS_CACHE_TTL_SECONDS: '1' });
		const cache = caches()[0] as SecurityCache<unknown, unknown>;
		const key = scratchKeyOf(cache);
		await cache.read(key, async () => 'fresh');
		expect(cache.peek(key)).toBe('fresh');
		await Bun.sleep(1_050);
		expect(cache.peek(key)).toBe(undefined);
	});
});
