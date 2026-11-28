/**
 * Bounded per-run memo for COMPUTED LOCATOR LISTS (RCD-35) — the publication
 * run's relation_list / relation_index / relation_children hop caches.
 *
 * WHY A WEIGHT BOUND, NOT ONLY AN ENTRY BOUND. Each entry is a `limit: false`
 * inverse set: one hub record cited by 100k owners is ONE entry of 100k
 * locators. An entry-count cap alone (setBoundedRunMemo) would still let 8000
 * such entries live for the whole run. This memo bounds BOTH the number of
 * entries and the total number of locators held, evicting least-recently-used
 * entries first (Map insertion order; a hit refreshes the key).
 *
 * THE YOUNGEST ENTRY NEVER YIELDS TO THE LOCATOR BUDGET (RCD-35 review). The
 * walker resolves one record at a time, and two hops on that record with
 * different granularity (relation_list 'raw' dd_relations vs 'dedup'
 * dato_full) alternate across its columns: per-column repeats of the SAME hop
 * ("every mint/type column of one coin repeats the same related-mode query")
 * are what the memo is for. So an insert evicts oldest-first only while
 * another entry than the youngest (the last stored or hit) remains: a hub list
 * heavier than the whole budget survives the next record-local insert, and
 * alternating hits keep both alive. The bound this buys: locators held stay
 * <= max(maxLocators, youngest + incoming) — at most two lists, both already
 * held in memory by the caller while it publishes them. The ENTRY bound has
 * no such exemption.
 *
 * A pure memo: an evicted entry is recomputed from the same inputs, so
 * eviction costs re-reads, never output. Run-scoped (one instance per
 * RunContext) — never module state.
 */

/** Default entry bound — the resolver's record-cache bound (RECORD_CACHE_LIMIT). */
export const LOCATOR_MEMO_MAX_ENTRIES = 8000;

/** Default total-locator bound across all entries of one memo. */
export const LOCATOR_MEMO_MAX_LOCATORS = 200_000;

export interface LocatorMemoBounds {
	maxEntries: number;
	maxLocators: number;
}

export class LocatorRunMemo<V> {
	private readonly entries = new Map<string, V[]>();
	private held = 0;
	readonly bounds: LocatorMemoBounds;

	constructor(bounds: Partial<LocatorMemoBounds> = {}) {
		this.bounds = {
			maxEntries: Math.max(1, bounds.maxEntries ?? LOCATOR_MEMO_MAX_ENTRIES),
			maxLocators: Math.max(0, bounds.maxLocators ?? LOCATOR_MEMO_MAX_LOCATORS),
		};
	}

	/** Entries currently held. */
	get size(): number {
		return this.entries.size;
	}

	/** Total locators currently held across every entry. */
	get heldLocators(): number {
		return this.held;
	}

	/** A hit moves the key to the young end; `undefined` = absent. */
	get(key: string): V[] | undefined {
		const value = this.entries.get(key);
		if (value === undefined) return undefined;
		this.entries.delete(key);
		this.entries.set(key, value);
		return value;
	}

	/**
	 * Insert (or refresh) `key`, evicting the oldest entries until both bounds
	 * hold — except that the locator budget never evicts the youngest entry.
	 */
	set(key: string, value: V[]): void {
		this.remove(key);
		while (this.mustEvict(value.length)) this.evictOldest();
		this.entries.set(key, value);
		this.held += value.length;
	}

	private mustEvict(incoming: number): boolean {
		if (this.entries.size === 0) return false;
		if (this.entries.size >= this.bounds.maxEntries) return true;
		// size > 1: the oldest is not the youngest (the record-local hop just stored or hit).
		return this.entries.size > 1 && this.held + incoming > this.bounds.maxLocators;
	}

	private remove(key: string): void {
		const previous = this.entries.get(key);
		if (previous === undefined) return;
		this.entries.delete(key);
		this.held -= previous.length;
	}

	private evictOldest(): void {
		const oldest = this.entries.keys().next();
		if (oldest.done !== true) this.remove(oldest.value);
	}
}
