/**
 * THE EXTERNAL ROW MEMORY (RCX-076, RC deep audit 2026-11-29) — what the row cache
 * (cache.ts) keeps between reads, BOUNDED.
 *
 * It was a bare never-expiring Map: every distinct remote id any reader resolved (a
 * locator need not even be stored — a client-picked one is resolved by the echo door)
 * became a permanent entry, misses included, until the next ontology write. So any
 * reader could grow the process without bound with fresh ids.
 *
 * Three bounds now:
 *  - a BYTE BUDGET (`DEDALO_EXTERNAL_ROW_CACHE_BYTES`), least-recently-used first out:
 *    a read moves its entry to the young end (Map order IS the recency order);
 *  - a SEPARATE, smaller budget for MISSES (`not_found`, one eighth): a burst of
 *    unknown ids evicts other misses, never a real row;
 *  - a HARD AGE: an entry older than {@link ROW_HARD_TTL_FACTOR} × the soft TTL, at
 *    least a day (a miss: one soft TTL, at least a minute) is dropped at its next read,
 *    used or not — the soft TTL only ever triggered a background refresh.
 * An entry costs its key and its row as JSON (UTF-16, ×2) plus {@link ROW_ENTRY_OVERHEAD};
 * one larger than its class's whole budget is served and not kept.
 *
 * LIFECYCLE: both maps come from the cache factory, so an ontology write clears them;
 * the running totals are re-derived when a map is found empty (the clear is total).
 *
 * Gate: test/unit/external_row_memory_native.test.ts.
 */

import { createOntologyCache } from '../core/ontology/cache_factory.ts';
import { externalSettings } from './settings.ts';

/** An entry older than this many soft TTLs is dropped at its next read… */
export const ROW_HARD_TTL_FACTOR = 12;
/**
 * …but never sooner than this: the soft TTL may be 0 ("always refresh behind the
 * read"), and the last good row is the outage fallback the subsystem promises
 * (external.ts SOFT_TTL doc) — a day of outage still shows it.
 */
export const ROW_HARD_TTL_FLOOR_MS = 24 * 60 * 60 * 1000;
/** A miss is dropped after one soft TTL, but never sooner than this. */
export const MISS_HARD_TTL_FLOOR_MS = 60 * 1000;
/** What an entry costs beyond its key and row: the Map slot and the record. */
export const ROW_ENTRY_OVERHEAD = 256;
/** The share of the budget misses may hold (1 / this). */
export const ROW_MISS_BUDGET_DIVISOR = 8;

/** What the row cache keeps: a row (or a miss) and when it was stored. */
export interface RememberedRow {
	readonly status: 'ok' | 'not_found';
	readonly storedAt: number;
}

interface Slot<V> {
	readonly value: V;
	readonly cost: number;
}

interface RowClass<V> {
	readonly slots: Map<string, Slot<V>>;
	/** The bytes the slots cost (re-derived when the map is found empty: the clear is total). */
	bytes: number;
}

/** One memory: the rows and the misses, each its own LRU and budget. */
export interface RowMemory<V extends RememberedRow> {
	read(key: string, now: number, softTtlMs: number): V | undefined;
	keep(key: string, value: V): void;
	stats(): { rows: number; misses: number; rowBytes: number; missBytes: number };
}

/** A memory over two factory maps (exported for the gate; cache.ts holds the one instance). */
export function createRowMemory<V extends RememberedRow>(
	budget: () => number = () => externalSettings().rowCacheBytes,
): RowMemory<V> {
	const rows: RowClass<V> = { slots: createOntologyCache<string, Slot<V>>(), bytes: 0 };
	const misses: RowClass<V> = { slots: createOntologyCache<string, Slot<V>>(), bytes: 0 };
	const classOf = (value: V): RowClass<V> => (value.status === 'ok' ? rows : misses);
	const budgetOf = (rowClass: RowClass<V>): number =>
		rowClass === rows
			? budget() - Math.floor(budget() / ROW_MISS_BUDGET_DIVISOR)
			: Math.floor(budget() / ROW_MISS_BUDGET_DIVISOR);
	return {
		read: (key, now, softTtlMs) =>
			readSlot(rows, key, now, softTtlMs) ?? readSlot(misses, key, now, softTtlMs),
		keep: (key, value) => {
			forget(rows, key);
			forget(misses, key);
			admit(classOf(value), key, value, budgetOf(classOf(value)));
		},
		stats: () => ({
			rows: rows.slots.size,
			misses: misses.slots.size,
			rowBytes: settled(rows).bytes,
			missBytes: settled(misses).bytes,
		}),
	};
}

/** The class with its total re-derived after a factory clear. */
function settled<V>(rowClass: RowClass<V>): RowClass<V> {
	if (rowClass.slots.size === 0) rowClass.bytes = 0;
	return rowClass;
}

/** The entry under `key`, moved to the young end; dropped (undefined) past its hard age. */
function readSlot<V extends RememberedRow>(
	rowClass: RowClass<V>,
	key: string,
	now: number,
	softTtlMs: number,
): V | undefined {
	const slot = rowClass.slots.get(key);
	if (slot === undefined) return undefined;
	forget(rowClass, key);
	const hardTtl =
		slot.value.status === 'ok'
			? Math.max(ROW_HARD_TTL_FACTOR * softTtlMs, ROW_HARD_TTL_FLOOR_MS)
			: Math.max(softTtlMs, MISS_HARD_TTL_FLOOR_MS);
	if (now - slot.value.storedAt >= hardTtl) return undefined;
	rowClass.slots.set(key, slot);
	rowClass.bytes += slot.cost;
	return slot.value;
}

function forget<V>(rowClass: RowClass<V>, key: string): void {
	const slot = settled(rowClass).slots.get(key);
	if (slot === undefined) return;
	rowClass.slots.delete(key);
	rowClass.bytes -= slot.cost;
}

/** Keep `value` at the young end, evicting the oldest until the class fits its budget. */
function admit<V>(rowClass: RowClass<V>, key: string, value: V, budget: number): void {
	const cost = ROW_ENTRY_OVERHEAD + 2 * (key.length + JSON.stringify(value).length);
	if (cost > budget) return;
	settled(rowClass);
	for (const oldest of rowClass.slots.keys()) {
		if (rowClass.bytes + cost <= budget) break;
		forget(rowClass, oldest);
	}
	rowClass.slots.set(key, { value, cost });
	rowClass.bytes += cost;
}
