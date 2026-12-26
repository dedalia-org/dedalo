/**
 * Per-read record loader — dedups and batches the relation-cell target reads.
 *
 * The list-cell subdatum expansion (relation_core expandPortal /
 * emitDataframeItem) resolves each locator to its target record. Bare
 * readMatrixRecord there is the classic N+1: one awaited round-trip per
 * locator per row, recursing through nested portals — and targets repeat
 * heavily across a page (a measured numisdata4 page: 141 locators, 54
 * distinct targets). This loader collapses that to one read per DISTINCT
 * record per read, and lets the caller pre-seed a whole page's targets with
 * readMatrixRecordBatch (one ANY() query per section — pool-friendly: a batch
 * takes ONE pool slot where Promise.all fan-out would take N).
 *
 * Lifetime: the cache lives in EmissionContext.scratch under a module-local
 * symbol (the S2-29 per-read memory protocol — see component_data.ts), so it
 * is born and dies with the read. NEVER module-scoped: no cross-request
 * bleed, no invalidation wiring, no module_state_tripwire entry. Within one
 * read this also upgrades consistency — every cell referencing a record sees
 * the same snapshot. Mirrors the export run's recordCache
 * (diffusion/resolve/resolver.ts loadExportRecordFromTable), which proved the
 * pattern byte-identical.
 */

import { SELF_SENTINEL } from '../concepts/ddo.ts';
import type { GoverningDdo } from '../concepts/governing_ddo.ts';
import type { MatrixRecord } from '../db/matrix.ts';
import { memoizedReadMatrixRecord, seedRecordMemo } from '../db/record_memo.ts';
import { resolveDataTipo } from '../ontology/alias.ts';
import { findRecordTable } from '../ontology/resolver.ts';
import type { EmissionContext } from '../resolve/component_data.ts';
import { hydrateRecordsIfAffordable } from './record_hydration.ts';

/**
 * Bound on cached records per read (same posture as the export's limit). It
 * holds at EVERY insert — a prefetch batch is read and seeded in chunks of at
 * most this many ids (RCX-273), so one batch can never carry the cache past it.
 */
export const RECORD_CACHE_LIMIT = 8000;

/**
 * Bound on the locators ONE read's page prefetch collects (RCX-273). Beyond it
 * the targets lazy-load through the same cache, so it shapes the batch width,
 * never the output. Read through {@link prefetchLocatorBudget} (a gate lowers it).
 */
export const PREFETCH_LOCATOR_BUDGET = RECORD_CACHE_LIMIT;

/** Per relation key: a pathological many-locator cell prefetches its first 30 only. */
const PREFETCH_PER_KEY = 30;

/** The page prefetch's locator bound (a function so a gate can lower it). */
export function prefetchLocatorBudget(): number {
	return PREFETCH_LOCATOR_BUDGET;
}

type PrefetchLocator = { section_tipo?: unknown; section_id?: unknown };

const RECORD_LOADER = Symbol('record_loader.cache');

/** Cache values: the record, or null for a definitive miss (never re-query). */
type RecordCache = Map<string, MatrixRecord | null>;

function cacheOf(emission: EmissionContext): RecordCache {
	let cache = emission.scratch.get(RECORD_LOADER) as RecordCache | undefined;
	if (cache === undefined) {
		cache = new Map();
		emission.scratch.set(RECORD_LOADER, cache);
	}
	return cache;
}

/**
 * Read one record through the per-read cache. Drop-in for the matrix read at
 * the relation-emission call sites: same signature after `emission`, same
 * null-for-missing contract. The caller resolves the table FIRST (and
 * early-returns on null table) exactly as before — the loader must never
 * resolve what the bare read couldn't (the relation_list.ts loadRecord parity
 * keystone).
 */
export async function loadRecordCached(
	emission: EmissionContext,
	tableName: string,
	sectionTipo: string,
	sectionId: number,
): Promise<MatrixRecord | null> {
	const cache = cacheOf(emission);
	const key = `${sectionTipo}/${sectionId}`;
	const hit = cache.get(key);
	if (hit !== undefined) return hit;
	// The MISS goes through the read-scoped memo, not straight to the DB: this
	// cache is per-EMISSION and the memo is per-READ, so a row another emission
	// (or a widget) already fetched inside the same read is answered without a
	// second round-trip — one row, one read, across both caches.
	const record = await memoizedReadMatrixRecord(tableName, sectionTipo, sectionId);
	if (cache.size >= RECORD_CACHE_LIMIT) cache.clear();
	cache.set(key, record); // null too: a miss must not re-query
	return record;
}

/**
 * Bulk-seed the cache with a set of locator targets — one readMatrixRecordBatch
 * per section tipo instead of one round-trip per locator. Requested ids that
 * come back absent are seeded as null so the lazy path never re-queries them.
 * Locators with a non-numeric section_id or an unresolvable table are skipped
 * (the lazy path keeps its exact bare-read behavior for them).
 */
export async function prefetchRecords(
	emission: EmissionContext,
	locators: readonly { section_tipo?: unknown; section_id?: unknown }[],
): Promise<void> {
	const cache = cacheOf(emission);
	const idsBySection = new Map<string, Set<number>>();
	for (const locator of locators) {
		const sectionTipo = locator.section_tipo;
		if (typeof sectionTipo !== 'string' || sectionTipo === '') continue;
		const sectionId = Number(locator.section_id);
		if (!Number.isInteger(sectionId)) continue;
		if (cache.has(`${sectionTipo}/${sectionId}`)) continue;
		let ids = idsBySection.get(sectionTipo);
		if (ids === undefined) {
			ids = new Set();
			idsBySection.set(sectionTipo, ids);
		}
		ids.add(sectionId);
	}
	for (const [sectionTipo, ids] of idsBySection) {
		// a guess at what the cells show: a section with no table here has nothing to seed
		const table = await findRecordTable(sectionTipo);
		if (table === null) continue;
		const all = [...ids];
		for (let start = 0; start < all.length; start += RECORD_CACHE_LIMIT) {
			await seedChunk(cache, table, sectionTipo, all.slice(start, start + RECORD_CACHE_LIMIT));
		}
	}
}

/**
 * Read and seed ONE chunk (≤ RECORD_CACHE_LIMIT ids): the cache bound holds after the
 * insert. A chunk heavier than the request budget still buys is NOT read: a prefetch
 * is a guess at what the cells will show, so its targets lazy-load — each charged as
 * it is read — and only a target a cell really displays can refuse the read.
 */
async function seedChunk(
	cache: RecordCache,
	table: string,
	sectionTipo: string,
	ids: number[],
): Promise<void> {
	const records = await hydrateRecordsIfAffordable(table, sectionTipo, ids);
	if (records === null) return;
	if (cache.size + ids.length > RECORD_CACHE_LIMIT) cache.clear();
	for (const id of ids) {
		const record = records.get(id) ?? null;
		cache.set(`${sectionTipo}/${id}`, record);
		// Hand the same row to the read-scoped memo, so the component_info
		// widgets (which read rows through it, not through this cache) reuse
		// the batch instead of re-fetching each row one at a time.
		seedRecordMemo(table, sectionTipo, id, record);
	}
}

/** The per-read record cache's size (gates: the bound holds after every insert). */
export function recordLoaderCacheSize(emission: EmissionContext): number {
	return cacheOf(emission).size;
}

/**
 * The page's prefetch locators (RCX-273): ONLY the relation keys of the read's
 * DIRECT columns (parent 'self' / the caller — the emitRow loop's own
 * predicate, so nothing the gated map does not display is fetched), keyed by
 * each column's DATA tipo (resolveDataTipo — an alias column's locators are
 * stored under its target's slot, as emitDdoData reads them), at most
 * PREFETCH_PER_KEY per key and {@link prefetchLocatorBudget} in all. Rows
 * without a hydrated MatrixRecord (the TM source's flat raw) give none.
 */
export async function pagePrefetchLocators(
	rows: readonly { raw?: unknown }[],
	ddoMap: readonly GoverningDdo[],
	callerTipo: string,
): Promise<PrefetchLocator[]> {
	const pages = await directColumnPages(ddoMap, callerTipo);
	const budget = prefetchLocatorBudget();
	const out: PrefetchLocator[] = [];
	for (const row of rows) {
		const relation = (row.raw as { columns?: { relation?: unknown } } | null | undefined)?.columns
			?.relation;
		if (relation === null || typeof relation !== 'object') continue;
		for (const [tipo, page] of pages) {
			if (!collectKey(out, (relation as Record<string, unknown>)[tipo], page, budget)) return out;
		}
	}
	return out;
}

/**
 * The DATA tipos of the map's direct columns (the emitRow predicate; aliases
 * resolved), each with how many locators its cell can show: the column's own page
 * limit when the map declares one, at most PREFETCH_PER_KEY (the widest of the
 * columns sharing a tipo).
 */
async function directColumnPages(
	ddoMap: readonly GoverningDdo[],
	callerTipo: string,
): Promise<Map<string, number>> {
	const pages = new Map<string, number>();
	for (const ddo of ddoMap) {
		const parent = ddo.parent ?? SELF_SENTINEL;
		if (parent !== SELF_SENTINEL && parent !== callerTipo) continue;
		const tipo = await resolveDataTipo(ddo.tipo);
		pages.set(tipo, Math.max(pages.get(tipo) ?? 0, cellPage(ddo.limit)));
	}
	return pages;
}

/** A column's prefetch page: its positive declared limit, never above PREFETCH_PER_KEY. */
function cellPage(limit: unknown): number {
	const declared = Number(limit ?? 0);
	return declared > 0 ? Math.min(declared, PREFETCH_PER_KEY) : PREFETCH_PER_KEY;
}

/** Push one key's first `page` locators; false once the budget is reached. */
function collectKey(out: PrefetchLocator[], value: unknown, page: number, budget: number): boolean {
	if (!Array.isArray(value)) return true;
	for (const locator of value.slice(0, page)) {
		if (out.length >= budget) return false;
		if (locator !== null && typeof locator === 'object') out.push(locator as PrefetchLocator);
	}
	return true;
}
