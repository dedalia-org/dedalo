/**
 * save_event — post-write fan-out for section records (PHP
 * section_record::save_event, class.section_record.php:281).
 *
 * After ANY persistent write to a matrix record, caches that depend on that
 * record's content must be invalidated. PHP switches on the section tipo; the
 * TS twins of those caches are:
 *
 *   dd1324 (tools registry) / dd996 (install config) / dd234 (profiles)
 *     → tools/cache.ts invalidateAllToolCaches()
 *   ontology35 (Ontology section)
 *     → ontology/cache_invalidation.ts clearOntologyDerivedCaches()
 *   dd1244 (request-config presets)
 *     → relations/request_config/presets.ts activePresetsCache, dropped BY
 *       CONSTRUCTION via the section-data listener below (createDataCache) —
 *       PHP request_config_presets::clean_cache. No explicit case needed.
 *
 * tools/cache.ts is a leaf (its owners register their resets), so it is imported
 * statically; so is the ontology hub, a leaf over the db primitives.
 *
 * RAG SEAM (header re-dated 2026-07-07, S2-45 — the old "TS RAG subsystem is
 * unported / events are dropped" claim was false): PHP save() / delete()
 * enqueue best-effort RAG index/delete jobs (gated on DEDALO_RAG_ENABLED).
 * The TS RAG subsystem IS ported (src/ai/rag/) and registers its enqueue
 * handler here at boot (ai/rag/bootstrap.ts); with RAG disabled or before
 * boot registration, events are dropped by design. Hook failures NEVER fail
 * the write (PHP try/catch posture).
 *
 * SECTION-DATA LISTENERS (S1-11): caches derived from RECORD DATA (datalist
 * option lists, authorized projects, hierarchy target sections, …) register a
 * listener here at module load — preferably BY CONSTRUCTION via
 * ontology/cache_factory.ts createDataCache (WS-B); fireSaveEvent fans the
 * section tipo out to all of them on every persistent write AND record delete,
 * and each listener drops whatever entries derive from that section. Listeners
 * must be synchronous and cheap (cache eviction only). Inside a transaction the fan-out is deferred to
 * COMMIT/ROLLBACK (the S1-14 posture — clearing mid-tx invites repopulation
 * with about-to-be-stale or uncommitted state), and queued ONCE per section per
 * transaction (RCY-236): every invalidation is idempotent and runs after the
 * transaction settles, so a bulk transaction holds one closure per section,
 * not one per row.
 *
 * OTHER PROCESSES (RDA-1445): the same event is announced on the cache channel
 * (db/cache_channel.ts) when it runs here, and a foreign one is replayed by
 * replaySectionData below — the same invalidations, never announced again.
 */

import {
	announceCacheChange,
	deferPostTransaction,
	getTransactionMemo,
	isInTransaction,
	settleCacheNotices,
	withSavepointIfInTransaction,
} from '../db/postgres.ts';
import { reportDegraded } from '../errors/swallow.ts';
import {
	boundedMemoSet,
	clearOntologyDerivedCaches,
	currentOntologyGeneration,
	mayMemoizeAt,
	replayOntologyClear,
} from '../ontology/cache_invalidation.ts';
import { forgetCacheOrigin, recordCacheOrigin } from '../ontology/cache_origins.ts';
import { invalidateAllToolCaches } from '../tools/cache.ts';
import {
	PROFILE_SECTION_TIPO,
	TOOLS_CONFIG_SECTION_TIPO,
	TOOLS_REGISTER_SECTION_TIPO,
} from '../tools/ontology_map.ts';

/** The Ontology section (PHP DEDALO_ONTOLOGY_SECTION_TIPO, dd_tipos.php:128). */
const ONTOLOGY_SECTION_TIPO = 'ontology35';

/** The sections the tools caches read. */
const TOOL_CACHE_SECTIONS: ReadonlySet<string> = new Set([
	TOOLS_REGISTER_SECTION_TIPO,
	TOOLS_CONFIG_SECTION_TIPO,
	PROFILE_SECTION_TIPO,
]);

/** A RAG lifecycle event for one record (PHP rag_queue enqueue_index/enqueue_delete). */
export interface RagRecordEvent {
	kind: 'index' | 'delete';
	sectionTipo: string;
	sectionId: number;
}

type RagRecordHook = (event: RagRecordEvent) => Promise<void>;

let ragRecordHook: RagRecordHook | null = null;

/** Register the RAG enqueue handler (ai/rag/bootstrap.ts calls this at boot). */
export function registerRagRecordHook(hook: RagRecordHook | null): void {
	ragRecordHook = hook;
}

/** The registered RAG handler — a gate that swaps in its own restores this one after. */
export function registeredRagRecordHook(): RagRecordHook | null {
	return ragRecordHook;
}

/**
 * Fire the RAG seam for a record write/delete. Best-effort: a hook failure is
 * logged and swallowed — it must never fail the triggering write (PHP posture).
 */
export async function fireRagRecordEvent(event: RagRecordEvent): Promise<void> {
	const hook = ragRecordHook;
	if (hook === null) return;
	try {
		// Under a savepoint (RCX-310): the hook's swallowed SQL failure (a missing
		// queue table) would otherwise leave the save's transaction aborted (25P02).
		await withSavepointIfInTransaction(() => hook(event));
	} catch (error) {
		console.error(
			`save_event: RAG ${event.kind} hook failed for ${event.sectionTipo}/${event.sectionId}:`,
			error,
		);
	}
}

type SectionDataListener = (sectionTipo: string) => void;

/** Each listener with the whole clear of its cache, if it gave one ({@link clearSectionDataCaches}). */
const sectionDataListeners = new Map<SectionDataListener, (() => void) | null>();

/**
 * Register a data-derived cache's eviction listener (see module header).
 * Idempotent (Set-backed); call once at module load. `reset` drops the WHOLE cache
 * (createDataCache passes it): after missed notices of other processes nobody knows
 * which sections to evict. A cache the ontology hub also clears needs none.
 * Gate: test/unit/cache_channel_native.test.ts.
 */
export function registerSectionDataListener(
	listener: SectionDataListener,
	reset?: () => void,
): void {
	recordCacheOrigin('section_data', listener);
	sectionDataListeners.set(listener, reset ?? null);
}

/** Remove a listener — for a gate that registers one for its own run only. */
export function unregisterSectionDataListener(listener: SectionDataListener): void {
	sectionDataListeners.delete(listener);
	forgetCacheOrigin(listener);
}

/**
 * THE SECTION-DATA GENERATION (RCX-271, WC-2026-12-06-data-cache-generation):
 * bumped by every section-data notification, BEFORE its listeners clear. The
 * twin of cache_invalidation.ts ontologyGeneration for the caches cleared by a
 * RECORD write (a hierarchy1 / ontology35 registry record, a dd1244 preset): a
 * build-then-set read captures it before its first await and memoizes only if
 * no data clear ran meanwhile — else a read that overlapped the write re-seeds
 * the pre-write answer until the NEXT write to that section. Not request state:
 * an invalidation counter. THE RULE IS THE CHANNEL'S: every
 * registerSectionDataListener / createDataCache registrant memoizes through
 * memoizeDataReadAt / memoizeDerivedReadAt (or the may… predicates on the
 * assignment line of a single-slot cache) or sits in the pinned exemption list
 * with its reason — derived census: test/unit/data_cache_generation_native.test.ts
 * (a TRIPWIRES.md row).
 */
let sectionDataGeneration = 0;

/** The current section-data generation (capture BEFORE the read's first await). */
export function currentSectionDataGeneration(): number {
	return sectionDataGeneration;
}

/**
 * May an answer read under section-data `generation` be memoized now? No when a
 * data clear ran meanwhile, nor inside an open transaction (the read may see
 * uncommitted rows that a rollback takes back).
 */
export function mayMemoizeDataReadAt(generation: number): boolean {
	return !isInTransaction() && generation === sectionDataGeneration;
}

/**
 * Memoize `value` read under section-data `generation` (captured BEFORE the
 * read's first await) unless mayMemoizeDataReadAt says no — the answer is still
 * served by the caller. THE memoize door of a record-derived cache: every
 * registerSectionDataListener / createDataCache registrant memoizes through it
 * (or memoizeDerivedReadAt), or sits in the pinned exemption list of
 * test/unit/data_cache_generation_native.test.ts with its reason.
 */
export function memoizeDataReadAt<K, V>(
	cache: Map<K, V>,
	key: K,
	value: V,
	generation: number,
): void {
	if (mayMemoizeDataReadAt(generation)) boundedMemoSet(cache, key, value);
}

/**
 * memoizeDataReadAt for a cache derived from BOTH channels (record data and the
 * ontology): memoized only if neither a record write nor an ontology write
 * overlapped the read (cache_invalidation.ts mayMemoizeAt) and no tx is open.
 */
export function memoizeDerivedReadAt<K, V>(
	cache: Map<K, V>,
	key: K,
	value: V,
	generations: DerivedGenerations,
): void {
	if (mayMemoizeDerivedAt(generations)) boundedMemoSet(cache, key, value);
}

/** Both generations a two-channel read captures BEFORE its first await. */
export interface DerivedGenerations {
	readonly ontology: number;
	readonly data: number;
}

/** Capture both generations (ontology + section data) before a two-channel read. */
export function currentDerivedGenerations(): DerivedGenerations {
	return { ontology: currentOntologyGeneration(), data: sectionDataGeneration };
}

/**
 * PER SECTION: the section-data generation its LAST notification moved the
 * counter to (RC deep audit RCZ-089). The one counter above blocks every
 * record-derived memo whenever ANY record write anywhere lands during a build —
 * a list read under a running import rebuilt its whole option datalist per row.
 * A reader that KNOWS the sections whose notification clears its cache asks
 * {@link mayMemoizeSectionsAt} instead: "was any of MY sections written since my
 * snapshot?" — exact over the whole build window, because a notification after
 * the snapshot leaves its section's mark ABOVE the snapshot's `data`.
 * An invalidation index, not request state; one entry per section ever written
 * (bounded by the ontology's section count).
 */
const sectionLastNotified = new Map<string, number>();

/** The key of a notification of EVERY section ({@link clearSectionDataCaches}). Not a tipo. */
const EVERY_SECTION = '*';

/**
 * May a two-channel answer whose record-data dependencies are EXACTLY
 * `sectionTipos` be memoized now? No inside a transaction, nor when an ontology
 * write or a notification of one of those sections ran since `generations` was
 * captured. Pass every section whose notification evicts the cache entry —
 * nothing narrower (a section left out is a write the memo ignores).
 */
export function mayMemoizeSectionsAt(
	generations: DerivedGenerations,
	sectionTipos: Iterable<string>,
): boolean {
	if (isInTransaction() || !mayMemoizeAt(generations.ontology)) return false;
	for (const sectionTipo of [EVERY_SECTION, ...sectionTipos]) {
		if ((sectionLastNotified.get(sectionTipo) ?? 0) > generations.data) return false;
	}
	return true;
}

/**
 * memoizeDerivedReadAt narrowed to the sections the entry depends on
 * ({@link mayMemoizeSectionsAt}): a write to an UNRELATED section during the
 * build no longer blocks the memo. A guarded writer of the RCX-271 census.
 */
export function memoizeSectionsReadAt<K, V>(
	cache: Map<K, V>,
	key: K,
	value: V,
	generations: DerivedGenerations,
	sectionTipos: Iterable<string>,
): void {
	if (mayMemoizeSectionsAt(generations, sectionTipos)) boundedMemoSet(cache, key, value);
}

/** May a two-channel answer be memoized now (memoizeDerivedReadAt's predicate)? */
export function mayMemoizeDerivedAt(generations: DerivedGenerations): boolean {
	return mayMemoizeAt(generations.ontology) && mayMemoizeDataReadAt(generations.data);
}

function notifySectionDataListeners(sectionTipo: string): void {
	sectionDataGeneration++;
	sectionLastNotified.set(sectionTipo, sectionDataGeneration);
	for (const listener of sectionDataListeners.keys()) {
		try {
			listener(sectionTipo);
		} catch (error) {
			console.error(`save_event: section-data listener failed for ${sectionTipo}:`, error);
		}
	}
}

/** Drop every record-derived cache: notices of other processes may have been missed (cache_relay.ts). */
export function clearSectionDataCaches(): void {
	sectionDataGeneration++;
	sectionLastNotified.set(EVERY_SECTION, sectionDataGeneration);
	for (const reset of sectionDataListeners.values()) {
		try {
			reset?.();
		} catch (error) {
			reportDegraded('save_event', 'section_data_reset_failed', error);
		}
	}
	invalidateAllToolCaches();
}

/** A local write's section-data fan-out, here and to the other processes. */
function publishSectionData(sectionTipo: string): void {
	notifySectionDataListeners(sectionTipo);
	announceCacheChange({ sectionTipo });
}

/**
 * The invalidations of a write ANOTHER process committed (cache_relay.ts): what
 * queueSaveEvent runs for a local one, inline and not announced again.
 */
export function replaySectionData(sectionTipo: string): void {
	notifySectionDataListeners(sectionTipo);
	if (TOOL_CACHE_SECTIONS.has(sectionTipo)) invalidateAllToolCaches();
	if (sectionTipo === ONTOLOGY_SECTION_TIPO) replayOntologyClear();
}

/** Transaction-memo key of the sections whose save event this transaction already queued. */
const FIRED_SECTIONS = Symbol('save_event.fired_sections');

/**
 * Has this transaction already queued `sectionTipo`'s save event? (Marks it
 * when not.) Outside a transaction: never — the event runs inline every time.
 * The deferred lane replays on COMMIT and on ROLLBACK alike and a savepoint
 * rollback never truncates it, so one queued event per section is exact.
 */
function alreadyFiredInTransaction(sectionTipo: string): boolean {
	const memo = getTransactionMemo();
	if (memo === undefined) return false;
	let fired = memo.get(FIRED_SECTIONS) as Set<string> | undefined;
	if (fired === undefined) {
		fired = new Set();
		memo.set(FIRED_SECTIONS, fired);
	}
	if (fired.has(sectionTipo)) return true;
	fired.add(sectionTipo);
	return false;
}

/**
 * Invalidate the caches that depend on this section's content. Call after
 * every persistent write and after every record delete (the write chokepoint
 * and delete_record do this automatically). Sections without a dependent TS
 * cache or listener are a no-op — including dd1244 (request-config presets,
 * ledgered above) and the Activity log.
 */
export async function fireSaveEvent(sectionTipo: string): Promise<void> {
	// ONCE per section per transaction (RCY-236): the invalidations are
	// idempotent and all run after the transaction settles, so the first write's
	// queue covers every later write of the section — a bulk transaction holds
	// one closure per SECTION, not one per row.
	if (alreadyFiredInTransaction(sectionTipo)) return;
	await queueSaveEvent(sectionTipo);
}

/** {@link fireSaveEvent}'s invalidations, deferred past the ambient transaction (or inline). */
async function queueSaveEvent(sectionTipo: string): Promise<void> {
	// Data-derived caches (S1-11): per-section-tipo fan-out, deferred when
	// inside a transaction (see module header).
	if (!deferPostTransaction(() => publishSectionData(sectionTipo))) {
		publishSectionData(sectionTipo);
	}
	await invalidateSectionSpecials(sectionTipo);
	await settleCacheNotices();
}

/** The caches named by section rather than registered: the tools' and the ontology's. */
async function invalidateSectionSpecials(sectionTipo: string): Promise<void> {
	if (TOOL_CACHE_SECTIONS.has(sectionTipo)) {
		// DEFERRED like the two other branches (P1-8 / DATA-28, 2026-09-03). This
		// call used to be bare, so an edit-form save on dd1324/dd996/dd234 —
		// reached INSIDE the save transaction via persistRecordKeys — dropped the
		// registry/config/paths/loader caches BEFORE its own COMMIT, and a
		// concurrent request repopulated them from pre-commit state; with no TTL
		// since the cutover that is a tool stuck in (or vanished from) every menu
		// until restart. Outside a transaction the clear runs inline.
		if (!deferPostTransaction(invalidateAllToolCaches)) invalidateAllToolCaches();
	}
	if (sectionTipo === ONTOLOGY_SECTION_TIPO) {
		// clearOntologyDerivedCaches self-defers under an ambient transaction
		// (cache_invalidation.ts) — the same lane as the tools branch above.
		await clearOntologyDerivedCaches();
	}
	// Every other section: no cache of its own here — the Activity log has none;
	// dd1244 (request-config presets) IS invalidated, by the section-data listener
	// fan-out (createDataCache).
}
