/**
 * THE SECURITY CACHE — one generation-guarded primitive for every cache whose
 * value is an AUTHORIZATION input (RC deep audit RCX-046 / RCX-047 / RCX-048).
 *
 * THE RACE IT CLOSES. Every such cache was read-then-store: SELECT the grant,
 * await, `cache.set(...)`. The only invalidation is the save-event clear, and
 * it runs AFTER the revoking COMMIT (deferPostTransaction). A read whose SELECT
 * ran before that COMMIT and whose store ran after the clear put the
 * pre-revocation grant back into the freshly cleared map — and three of those
 * caches had no TTL, so the revoked profile table / dd478 allow-list / tool
 * grant held until some unrelated write or a restart.
 *
 * THE RULE, BY CONSTRUCTION: a SecurityCache has no `set`. A value enters only
 * through {@link SecurityCache.read}, which captures the SECURITY GENERATION
 * before the loader's first await and stores the answer only when
 *   - no security cache was cleared meanwhile (every clear — the save-event
 *     listener, a named clearer, a per-key delete — bumps the generation), and
 *   - the load did not run inside an open transaction (it may have seen its own
 *     uncommitted rows; the ontology hub's S1-14 rule).
 * A refused store still SERVES the answer it read (it was true when read); it
 * just is not remembered past this request. One generation for every security
 * cache: a clear is rare (a users/profiles/tools write) and the cost of a
 * coarse refusal is one extra query.
 *
 * TTL BACKSTOP: every entry expires after PERMISSIONS_CACHE_TTL_SECONDS (0 =
 * invalidation-only, now safe because the generation closes the refill race).
 *
 * THE LIST IS THE REGISTRY: {@link listSecurityCaches} returns every cache built
 * here, so the interleave gate (test/unit/security_cache_generation_native)
 * drives EVERY security cache, not a hand list.
 */

import { readNumber } from '../../config/readers.ts';
import { isInTransaction } from '../db/postgres.ts';
import { createDataCache } from '../ontology/cache_factory.ts';

let securityGeneration = 0;

/** The current security generation (compared for equality only). */
export function currentSecurityGeneration(): number {
	return securityGeneration;
}

/** Advance the generation: every in-flight security read started before now will not be stored. */
export function bumpSecurityGeneration(): void {
	securityGeneration++;
}

interface Entry<V> {
	value: V;
	expiresAt: number;
}

export interface SecurityCache<K, V> {
	/** The cache's name (the gate names a failing cache by it). */
	readonly name: string;
	/** The sections whose record write invalidates it. */
	readonly invalidatedBy: readonly string[];
	/** A live entry, or undefined. */
	peek(key: K): V | undefined;
	/** A live entry, else `load()` — stored only under the generation rule above. */
	read(key: K, load: () => Promise<V>): Promise<V>;
	/** Drop one key (bumps the generation). */
	delete(key: K): void;
	/** Drop everything (bumps the generation). */
	clear(): void;
	/** Live entry count (gates). */
	readonly size: number;
}

const registry: SecurityCache<unknown, unknown>[] = [];

/** Every security cache built in this process (the gate's derived list). */
export function listSecurityCaches(): readonly SecurityCache<unknown, unknown>[] {
	return registry;
}

function ttlMs(): number {
	return readNumber('PERMISSIONS_CACHE_TTL_SECONDS') * 1000;
}

/**
 * Build a security cache, invalidated on every persistent write/delete of any
 * section in `invalidatedBy` (the save-event channel, after COMMIT).
 */
export function createSecurityCache<K, V>(
	name: string,
	invalidatedBy: readonly string[],
): SecurityCache<K, V> {
	const entries = createDataCache<K, Entry<V>>((cache, sectionTipo) => {
		if (!invalidatedBy.includes(sectionTipo)) return;
		bumpSecurityGeneration();
		cache.clear();
	}, bumpSecurityGeneration);
	const peek = (key: K): V | undefined => {
		const entry = entries.get(key);
		if (entry === undefined) return undefined;
		const ttl = ttlMs();
		if (ttl > 0 && Date.now() >= entry.expiresAt) {
			entries.delete(key);
			return undefined;
		}
		return entry.value;
	};
	const cache: SecurityCache<K, V> = {
		name,
		invalidatedBy,
		peek,
		async read(key, load) {
			const hit = peek(key);
			if (hit !== undefined) return hit;
			const generation = securityGeneration;
			const value = await load();
			if (generation === securityGeneration && !isInTransaction()) {
				entries.set(key, { value, expiresAt: Date.now() + ttlMs() });
			}
			return value;
		},
		delete(key) {
			bumpSecurityGeneration();
			entries.delete(key);
		},
		clear() {
			bumpSecurityGeneration();
			entries.clear();
		},
		get size() {
			return entries.size;
		},
	};
	registry.push(cache as SecurityCache<unknown, unknown>);
	return cache;
}
