/**
 * CACHE FACTORY — auto-registering constructors for module-level caches
 * (WS-B item 1, per DEC-11 option (a) and DEC-13 rule 1).
 *
 * The audit demonstrated that "modules remember to register with the hub" is
 * a nonviable convention (S1-09: ≥16 of ~20 caches unregistered). This factory
 * makes the failure mode structurally impossible: a cache created here is
 * invalidation-wired BY CONSTRUCTION — the module cannot forget, because the
 * registration happens inside the constructor before the Map is ever handed
 * out.
 *
 * Two lifecycle axes (a cache may need both — compose them):
 *
 *   createOntologyCache()  content derived from dd_ontology. The hub
 *                          (cache_invalidation.ts) clears it after EVERY
 *                          dd_ontology write (deferred to COMMIT inside a
 *                          transaction, S1-14).
 *   createDataCache(fn)    content derived from matrix RECORD DATA. The
 *                          save/delete event channel (save_event.ts, S1-11)
 *                          calls `fn(cache, sectionTipo)` after every
 *                          persistent write/delete; the callback decides what
 *                          to evict (full clear, key prefix, tipo filter, …).
 *
 * A cache that is BOTH (e.g. datalist option lists: shape from the ontology,
 * values from target-section records) is created through createOntologyCache
 * and additionally wires its own registerSectionDataListener over the returned
 * Map — see relations/datalist.ts.
 *
 * NAMED CLEARERS STAY: modules keep exporting and hub-registering their named
 * `clearXxxCache` functions. That is deliberate redundancy, not an accident —
 * the named clearer is the module's public invalidation API and the anchor the
 * completion gate (ontology_cache_hub_completion.test.ts) introspects; the
 * factory registration is the structural guarantee underneath it. Clearing an
 * already-cleared Map twice is free.
 *
 * ENFORCEMENT: module_state_tripwire.test.ts fails CI on any NEW module-level
 * mutable `new Map()`/`new Set()` declared outside this factory. Justified
 * non-factory state (frozen dispatch tables, ops registries, the two event
 * channels themselves) lives in that test's named allowlist, each entry with a
 * lifecycle justification (who clears it, and when — DEC-12 refinement).
 *
 * HOME: this file lives in ontology/ (not db/) because the invalidation hub it
 * registers into is ontology/cache_invalidation.ts and most factory clients
 * are ontology-derived; it imports ONLY the two event channels, so it stays a
 * near-leaf module any cache owner can import without cycles.
 *
 * SEVERAL PROCESSES, ONE DATABASE. The engine is the one writer, but not always one
 * process: a stand-alone MCP server, a repo script (scripts/*.ts) and a diffusion
 * runner each hold their own copy of every cache here. Every invalidation of the two
 * channels above is also announced to the other processes (db/cache_channel.ts,
 * Postgres LISTEN/NOTIFY), which replay it through the same channels
 * (section_record/cache_relay.ts, RDA-1445): a peer is stale for the milliseconds a
 * notice takes. A (re)connected listener clears everything, because what it missed
 * is lost. Nothing announces an out-of-band DB write (manual psql): restart. (The coexistence-era DEC-20 restart rule and the tools-registry TTL
 * are deleted; rewrite/COEXISTENCE.md history.)
 */

import { registerSectionDataListener } from '../section_record/save_event.ts';
import {
	boundedMemoSet,
	MAX_MEMOIZED_ENTRIES,
	memoKeyFits,
	registerOntologyCacheClearer,
	registerOntologyCacheSizer,
} from './cache_invalidation.ts';

/**
 * A module-level cache whose content derives from dd_ontology. Registered with
 * the invalidation hub at construction: every dd_ontology write clears it.
 */
export function createOntologyCache<K, V>(): Map<K, V> {
	const cache = new Map<K, V>();
	registerOntologyCacheClearer(() => cache.clear());
	registerOntologyCacheSizer(() => cache.size);
	return cache;
}

/**
 * A Map that never holds more than MAX_MEMOIZED_ENTRIES keys: a NEW key at the
 * cap drops the oldest tenth first (THE eviction rule, cache_invalidation.ts
 * boundedMemoSet — one rule, not two), and a key past the memo key bound is
 * never stored (memoKeyFits). A memo may always be evicted: a miss only re-reads.
 */
class BoundedDataCache<K, V> extends Map<K, V> {
	override set(key: K, value: V): this {
		if (!memoKeyFits(key)) return this;
		if (this.size < MAX_MEMOIZED_ENTRIES || this.has(key)) return super.set(key, value);
		// evicts the oldest tenth, then re-enters here under the cap
		boundedMemoSet(this, key, value);
		return this;
	}
}

/**
 * A module-level cache whose content derives from matrix record data.
 * Registered with the save/delete event channel at construction: after every
 * persistent record write or delete, `onSectionData` runs with the cache and
 * the written section tipo and evicts whatever derives from that section.
 * Listeners must be synchronous and cheap (eviction only, never rebuilds).
 *
 * BOUNDED BY CONSTRUCTION (RCY-152, the RCY-223 class on the data axis): a
 * record-data cache is keyed by what requests name — an lg1 id a temporal
 * select_lang pick chose, an SQO's count key, a user id — and only a write to
 * the source section evicts it, so an unbounded Map grew the one process's heap
 * by one entry per distinct invented key. The memo doors (memoizeDataReadAt /
 * memoizeDerivedReadAt) already cap what they write; a bare `.set` did not
 * (bare_count, sql_assembler, security_cache, permissions, …). Every cache this
 * constructs is a {@link BoundedDataCache}, whatever writes it. Every
 * createDataCache registrant is a memo (a miss only re-reads); correctness state
 * that must never be evicted does not belong here. createOntologyCache is NOT
 * bounded this way: it hosts such state (observer subscriptions, dedup sets),
 * and its memos are capped at the memo doors.
 *
 * The WHOLE cache is dropped when notices of other processes may have been missed
 * (save_event.ts clearSectionDataCaches); `onReset` is for an owner that keeps a
 * generation of its own beside the Map (security_cache.ts).
 */
export function createDataCache<K, V>(
	onSectionData: (cache: Map<K, V>, sectionTipo: string) => void,
	onReset?: () => void,
): Map<K, V> {
	const cache: Map<K, V> = new BoundedDataCache<K, V>();
	registerSectionDataListener(
		(sectionTipo) => onSectionData(cache, sectionTipo),
		() => {
			cache.clear();
			onReset?.();
		},
	);
	return cache;
}
