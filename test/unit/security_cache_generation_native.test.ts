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
import { fireSaveEvent } from '../../src/core/section_record/save_event.ts';
import '../../src/core/security/filter_records.ts';
import '../../src/core/security/permissions.ts';
import { listSecurityCaches, type SecurityCache } from '../../src/core/security/security_cache.ts';
import '../../src/core/tools/registry.ts';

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
 * THE CENSUS (W4 review #4): every cache built over the save-event channel in the
 * authorization modules is a SecurityCache, or a NAMED exemption with its reason.
 * A raw createDataCache / createOntologyCache added there reddens here, so the
 * RCX-046/047/048 refill race cannot return through a cache the registry never saw.
 */
const REPO_ROOT = join(import.meta.dir, '..', '..');
const CENSUS_SCOPE = ['src/core/security/**/*.ts', 'src/core/tools/registry.ts'];
const CACHE_FACTORY = /\b(createDataCache|createOntologyCache|createSecurityCache)\s*[<(]/g;
const NAMED_SITE =
	/\bconst\s+(\w+)\s*(?::[^=]+)?=\s*(createDataCache|createOntologyCache|createSecurityCache)\s*[<(]/g;
const RAW_CACHE_EXEMPTIONS: Readonly<Record<string, string>> = {
	'src/core/security/security_cache.ts:entries':
		'the SecurityCache primitive itself: its one raw map is what read() guards (generation + transaction rule).',
	'src/core/security/permissions.ts:tmNoteFactsCache':
		"a PROMISE cache: the entry is stored before the load's first await, so a save-event clear mid-read evicts it (no refill after the clear); a read inside an open transaction is served and not stored (tmNoteFacts). Bounded by TM_NOTE_FACTS_MAX_ENTRIES (tm_note_facts_cache_bound_native).",
};

interface CacheSite {
	file: string;
	name: string | null;
	factory: string;
}

function cacheSites(file: string, source: string): CacheSite[] {
	const code = source
		.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, '')
		// A declaration is not a call site.
		.replace(/\bfunction\s+\w+/g, '');
	const named = [...code.matchAll(NAMED_SITE)].map((m) => ({
		file,
		name: m[1] as string,
		factory: m[2] as string,
	}));
	const total = [...code.matchAll(CACHE_FACTORY)].length;
	const unnamed = Array.from({ length: total - named.length }, () => ({
		file,
		name: null,
		factory: 'unnamed call',
	}));
	return [...named, ...unnamed];
}

function censusSites(): CacheSite[] {
	const sites: CacheSite[] = [];
	for (const pattern of CENSUS_SCOPE) {
		for (const file of new Glob(pattern).scanSync({ cwd: REPO_ROOT })) {
			sites.push(...cacheSites(file, readFileSync(join(REPO_ROOT, file), 'utf8')));
		}
	}
	return sites;
}

function offenders(sites: readonly CacheSite[]): string[] {
	return sites
		.filter((site) => site.factory !== 'createSecurityCache')
		.map((site) => `${site.file}:${site.name ?? '<unnamed>'}`)
		.filter((key) => RAW_CACHE_EXEMPTIONS[key] === undefined);
}

describe('the security-cache census', () => {
	test('every cache site in the authorization modules is a SecurityCache or a named exemption', () => {
		const sites = censusSites();
		// FLOOR: the walk found the migrated caches (the census read something).
		expect(
			sites.filter((site) => site.factory === 'createSecurityCache').length,
		).toBeGreaterThanOrEqual(7);
		expect(offenders(sites)).toEqual([]);
	});

	test('no stale exemption: every exempted site still exists as a raw cache', () => {
		const raw = new Set(
			censusSites()
				.filter((site) => site.factory !== 'createSecurityCache')
				.map((site) => `${site.file}:${site.name}`),
		);
		expect(Object.keys(RAW_CACHE_EXEMPTIONS).filter((key) => !raw.has(key))).toEqual([]);
	});

	test('positive control: a planted raw cache (named or not) reddens', () => {
		const planted = cacheSites(
			'src/core/security/zz_planted.ts',
			'const grantCache = createDataCache<number, number>(() => {});\nexport default createOntologyCache(() => {});',
		);
		expect(offenders(planted)).toEqual([
			'src/core/security/zz_planted.ts:grantCache',
			'src/core/security/zz_planted.ts:<unnamed>',
		]);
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
