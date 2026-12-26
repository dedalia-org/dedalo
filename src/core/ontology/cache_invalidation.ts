/**
 * Ontology cache-invalidation hub.
 *
 * The runtime ontology (dd_ontology) is read through many module-level caches,
 * all keyed by CONTENT identity (tipo/lang/scope) — safe in a persistent
 * process until the ontology itself is MUTATED. After any dd_ontology write
 * every one of them can hold a stale row, so all must be dropped.
 *
 * This module is the single chokepoint that does that: each cache-owning
 * module registers its clear function here at load time via
 * `registerOntologyCacheClearer`, and the dd_ontology write layer calls
 * `clearOntologyDerivedCaches` after every write. A module whose cache is
 * empty (never imported) simply never registers — harmless, because an
 * unloaded cache has nothing to invalidate.
 *
 * FACTORY (WS-B): new caches are CREATED via ./cache_factory.ts
 * createOntologyCache, which performs this registration by construction (the
 * audit proved "modules remember to register" nonviable — S1-09). The named
 * clearers below remain each module's public invalidation API and the anchor
 * the completion gate introspects; the factory registration is the structural
 * guarantee underneath. module_state_tripwire fails CI on module-level Map/Set
 * caches declared outside the factory.
 *
 * Registrants (the true list — keep in sync when adding a cache):
 *   ontology/resolver.ts        node / matrix-table / component-filter caches
 *   ontology/labels.ts          per-lang label cache
 *   ontology/section_map.ts     section_map properties cache
 *   ontology/section_id_component.ts  component_section_id lookup cache
 *   db/dd_ontology.ts           active-TLD set
 *   ts_object/term_resolver.ts  term + main-lang caches
 *   resolve/structure_context.ts    structure-context cores
 *   resolve/environment.ts      per-lang UI label dictionaries
 *   resolve/dd_info.ts          thesaurus section_map (parent/term) cache
 *   resolve/relation_index.ts   related_list child-tipos cache
 *   resolve/relation_list.ts    fields_separator cache
 *   resolve/security_access_datalist.ts  children/relations/properties/real-tipo maps
 *   relations/children.ts       section-component-by-model cache
 *   relations/datalist.ts       datalist option lists (also data-derived, S1-11)
 *   relations/filter_projects.ts     authorized-projects cache (also data-derived)
 *   relations/request_config/explicit.ts   hierarchy-sections cache (also data-derived)
 *   section/list_definitions/section_list.ts  cell-map / dataframe-children / own-map
 *   section/record/observer_subscriptions.ts  subscription registry index + seed-race build tokens
 *   area/tree.ts                children-tipo cache
 *   search/search_related.ts    relation-capable table list
 *   diffusion/plan/cache.ts     plan revision bump
 *   diffusion_bridge/diffusion_map.ts    diffusion map + targets caches (S1-10)
 *
 * Import discipline: to stay free of import cycles this module imports ONLY
 * the db transaction primitives (db/postgres.ts, itself a leaf over config/) —
 * never a cache-owning module; registration always points INTO the hub.
 *
 * TRANSACTIONS (S1-14 hardening): a clear fired inside an open transaction is
 * DEFERRED to the transaction's settle point (withTransaction's finally) —
 * clearing mid-tx would let concurrent requests repopulate entries that the
 * pending COMMIT is about to invalidate, and would invite in-tx reads to seed
 * shared caches with uncommitted rows. A transaction that CREATES nodes
 * (hierarchy provisioning) still sees them: inside a transaction the resolver
 * asks the database again about a tipo it remembers as unknown (getNode).
 *
 * PHP counterpart: the scatter of `*::clear()` calls plus
 * `diffusion_utils::delete_section_map_cache_file()` and the session
 * `active_elements` reset that every ontology write triggers. (The session
 * active_elements has no TS twin — the tree-area boot payload is uncached — so
 * it is intentionally not represented here.)
 */

import { SCALAR_BOUNDS } from '../concepts/scalar_bounds.ts';
import {
	announceCacheChange,
	deferPostTransaction,
	isInTransaction,
	settleCacheNotices,
} from '../db/postgres.ts';
import { forgetCacheOrigin, recordCacheOrigin } from './cache_origins.ts';

type CacheClearer = () => void;

const registeredClearers = new Set<CacheClearer>();

/**
 * Register a cache's clear function with the hub. Idempotent (Set-backed); call
 * once at module load. The clearer must be synchronous and cheap.
 */
export function registerOntologyCacheClearer(clearer: CacheClearer): void {
	recordCacheOrigin('ontology', clearer);
	registeredClearers.add(clearer);
}

/** Remove a registered clearer (test probes only — production never unregisters). */
export function unregisterOntologyCacheClearer(clearer: CacheClearer): void {
	registeredClearers.delete(clearer);
	forgetCacheOrigin(clearer);
}

/**
 * Introspection for the registration gates: is this EXACT clear function
 * registered? Modules must therefore register their exported named clearer
 * (not an inline lambda) so the gate can hold them to it.
 */
export function isOntologyCacheClearerRegistered(clearer: CacheClearer): boolean {
	return registeredClearers.has(clearer);
}

/**
 * The entry count of every factory cache (createOntologyCache registers its size
 * here next to its clearer): the measure of the unknown-tipo gates
 * (ontology_memo_unknown_tipo_bound_native) — what request input may and may not
 * grow. Registration-only, like the clearers. Read-only.
 */
const registeredSizers = new Set<() => number>();

export function registerOntologyCacheSizer(sizer: () => number): void {
	registeredSizers.add(sizer);
}

/** Entries held by every factory ontology cache, summed. */
export function ontologyCacheEntryCount(): number {
	let total = 0;
	for (const sizer of registeredSizers) total += sizer();
	return total;
}

/**
 * Bumped by EVERY fire of the clearers. A cache filled after an await (SELECT,
 * then set) may capture it before the await and skip the set when it moved: a
 * build that read the pre-write row must not re-seed a just-cleared cache with
 * it (stale-after-edit until the next ontology write). Same shape as
 * model_section.ts pairingEpoch; single-threaded, compared for equality only.
 * ADOPTED BY (RCD-45): resolver.ts through its own cacheWrite/cacheSet;
 * structure_context buildCore (TODO-080); EVERY other build-then-set hub
 * registrant through memoizeAtGeneration / memoizeOntologyRead (Map caches) or
 * mayMemoizeAt (single-slot `let` caches). The registrants that take none of
 * them carry their own equivalent guard or read nothing ontology-derived — the
 * exact list, each with its reason, is pinned by the census in
 * test/unit/ontology_derived_cache_generation_guard_native.test.ts (it matches
 * the typed `createOntologyCache<K, V>()` call, and floors on typed-call
 * registrants so a blind pattern is red), which also refuses a bare `.set(` on
 * a factory cache and an unguarded slot assignment. createDataCache caches are
 * not hub registrants (record-write channel): their twin rule is the
 * section-data generation (section_record/save_event.ts), census in
 * test/unit/data_cache_generation_native.test.ts. A cache fed by BOTH channels
 * memoizes through save_event's memoizeDerivedReadAt (it calls mayMemoizeAt).
 * Gates: test/unit/{ontology,resolver,ontology_derived_cache}_generation_guard_native.test.ts.
 */
let ontologyGeneration = 0;

/** The current invalidation generation (see ontologyGeneration). */
export function currentOntologyGeneration(): number {
	return ontologyGeneration;
}

/**
 * What a memo's key is ABOUT: the tipo(s) it names, or null when it names none
 * (a constant key: 'index', 'walk'). THE UNKNOWN-TIPO RULE (the resolver's
 * UNKNOWN_TIPO_MEMO_CAP, extended to this door): an answer about a tipo with no
 * dd_ontology node is served, never memoized — such a tipo is whatever a
 * request named (an import header, an RQO ddo, an SQO path), so it must never
 * take a place in a process-wide memo nor push a REAL entry out of one. Every
 * named tipo must be a node. A key half that is not a tipo (a lang, a mode, a
 * model) must be engine-validated, never free request text: this rule does not
 * cover it. What holds for it by construction is the WEIGHT: a key past
 * MAX_MEMO_KEY_CHARS is never stored (boundedMemoSet). Better still, leave it
 * out of the key and apply it after the hit (labels.ts labelRowCache, RCZ-070).
 */
export type MemoSubject = string | readonly string[] | null;

/** Does `tipo` have a dd_ontology node? Registered by the resolver (it imports this module: no cycle). */
type KnownTipoProbe = (tipo: string) => Promise<boolean>;
let knownTipoProbe: KnownTipoProbe | null = null;

/** The resolver hands its node check here at load (resolver.ts isKnownTipo). */
export function registerKnownTipoProbe(probe: KnownTipoProbe): void {
	knownTipoProbe = probe;
}

/** Whether every tipo `subject` names is a node; no probe registered → only a subject naming no tipo passes. */
async function namesKnownTipos(subject: MemoSubject): Promise<boolean> {
	if (subject === null) return true;
	const probe = knownTipoProbe;
	if (probe === null) return false;
	for (const tipo of typeof subject === 'string' ? [subject] : subject) {
		if (!(await probe(tipo))) return false;
	}
	return true;
}

/**
 * Memoize `value` read under `generation` (captured BEFORE the read's first
 * await) — unless an ontology write cleared the caches meanwhile (the answer
 * may be pre-write: serve it, never memoize it, else it holds until the NEXT
 * write), the read ran inside an open transaction (S1-14: it may see
 * uncommitted rows), or `subject` names a tipo with no node (the unknown-tipo
 * rule, MemoSubject). The guards run FIRST: asking for a node after a mid-read
 * clear would re-seed the node cache pre-write (RCD-45); and AGAIN after the
 * node check's await. For a cache that must skip SOME answers (a refusal that
 * has to recur); otherwise use memoizeOntologyRead.
 */
export async function memoizeAtGeneration<K, V>(
	cache: Map<K, V>,
	key: K,
	value: V,
	generation: number,
	subject: MemoSubject,
): Promise<void> {
	if (!mayMemoizeAt(generation)) return;
	if (!(await namesKnownTipos(subject))) return;
	if (mayMemoizeAt(generation)) boundedMemoSet(cache, key, value);
}

/**
 * THE BOUND OF EVERY MEMO WRITTEN THROUGH THIS DOOR (RCY-223, the RCX-162 class).
 * Many ontology caches are keyed by what a CLIENT sends (a section_tipo, a
 * tipo + lang): unbounded, each distinct invented key — up to a request body
 * long — stayed in the heap until the next ontology write. Every memo written
 * through memoizeAtGeneration / memoizeOntologyRead is capped here, by
 * construction: at the cap, the oldest tenth (insertion order) is dropped. The
 * same rule as the resolver's node cache and the structural core
 * (resolve/structure_context.ts memoizeCore). A memo may always be evicted — a
 * miss only re-reads. Gate: test/unit/ontology_cache_bound_native.test.ts.
 */
export const MAX_MEMOIZED_ENTRIES = 10_000;

/**
 * The longest STRING key a memo door stores (RCZ-070): the count above bounds
 * how MANY keys a cache holds, not what each weighs — 10 000 keys of half a
 * megabyte were 5 GB. The engine's own keys are tipos, langs and ids; a longer one
 * carries caller text, so its answer is served and not remembered. The number is
 * the request side's own "any other scalar" bound.
 */
export const MAX_MEMO_KEY_CHARS = SCALAR_BOUNDS.freeText;

/** Whether a memo may be stored under `key` (its weight; see MAX_MEMO_KEY_CHARS). */
export function memoKeyFits(key: unknown): boolean {
	return typeof key !== 'string' || key.length <= MAX_MEMO_KEY_CHARS;
}

/**
 * THE bounded memo write — every memo door calls it (memoizeAtGeneration here; the
 * record-data and two-channel doors in section_record/save_event.ts). Drops the
 * oldest tenth when a NEW key would take the cache past its bound; stores nothing
 * under a key past MAX_MEMO_KEY_CHARS.
 */
export function boundedMemoSet<K, V>(cache: Map<K, V>, key: K, value: V): void {
	if (!memoKeyFits(key)) return;
	if (cache.size >= MAX_MEMOIZED_ENTRIES && !cache.has(key)) {
		let dropped = 0;
		for (const oldest of cache.keys()) {
			cache.delete(oldest);
			if (++dropped >= MAX_MEMOIZED_ENTRIES / 10) break;
		}
	}
	cache.set(key, value);
}

/**
 * May an answer read under `generation` (captured BEFORE the read's first
 * await) be memoized now? No when an ontology write cleared the caches
 * meanwhile, nor inside an open transaction (S1-14) — the memoizeAtGeneration
 * rule, for a single-slot cache (`let x: T | null`) that has no Map to hand it.
 */
export function mayMemoizeAt(generation: number): boolean {
	return !isInTransaction() && generation === ontologyGeneration;
}

/**
 * THE build-then-set door for an ontology cache outside resolver.ts: a hit is
 * served; a miss captures the generation, runs `read`, and memoizes through
 * memoizeAtGeneration (its guards and the unknown-tipo rule over `subject`).
 * `undefined` is never a cached value (a null answer is).
 */
export async function memoizeOntologyRead<K, V>(
	cache: Map<K, V>,
	key: K,
	subject: MemoSubject,
	read: () => Promise<V>,
): Promise<V> {
	const cached = cache.get(key);
	if (cached !== undefined) return cached;
	const generation = ontologyGeneration;
	const value = await read();
	await memoizeAtGeneration(cache, key, value, generation, subject);
	return value;
}

function fireRegisteredClearers(): void {
	ontologyGeneration++;
	for (const clearer of registeredClearers) {
		try {
			clearer();
		} catch (error) {
			// A broken clearer must neither starve the remaining clearers nor
			// fail the triggering ontology write — log loudly and continue.
			console.error('cache_invalidation: registered clearer failed:', error);
		}
	}
}

/**
 * Drop every ontology-derived cache. Call after ANY dd_ontology mutation
 * (upsert/update/delete/tld-purge/restore) so no reader observes a stale node.
 * Over-invalidation is harmless — caches simply repopulate lazily on next read.
 * Inside a transaction the drop is deferred to COMMIT/ROLLBACK (see header).
 */
export async function clearOntologyDerivedCaches(): Promise<void> {
	if (!deferPostTransaction(publishOntologyClear)) publishOntologyClear();
	await settleCacheNotices();
}

/** A local write's clear, here and in the other processes of this database (RDA-1445). */
function publishOntologyClear(): void {
	fireRegisteredClearers();
	announceCacheChange('ontology');
}

/** The clear another process's ontology write asks for (section_record/cache_relay.ts): never announced again. */
export function replayOntologyClear(): void {
	fireRegisteredClearers();
}
