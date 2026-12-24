/**
 * ITEM VALUE IDENTITY — when a caller's component item "is" a stored one.
 *
 * The save door stamps every stored item with an `id` (a per-component
 * counter). A value that arrives from outside the engine — a CSV cell wrapped
 * as `[{value:'x'}]`, a propagated value once the propagate tool dropped the ids
 * of the record it was composed on — names no id, so comparing it with
 * its stored twin byte for byte always differs, and replacing the stored item
 * with it mints a FRESH id. Two consumers need the id-blind answer:
 *   - the propagate tool's pre-check (tool_propagate_component_data), so a
 *     repeated `replace` recognises the value it already wrote;
 *   - the save door's `set_data` replace (save_component.ts), which carries the
 *     stored id over to an id-less item equal to the stored item at the same
 *     position — so re-importing an unchanged CSV persists a byte-equal region,
 *     the undo log's no-op law writes nothing (WC-2026-09-27-bulk-revert-undo-log
 *     §2), and a dataframe frame paired to that item's id (id_key) stays paired.
 * One rule, one module: the two cannot drift into two notions of "the same".
 */

import { canonicalJson } from './canonical_json.ts';
import { addTimeToDateItem } from './dd_date_time.ts';
import { isJsonObject } from './guards.ts';

type ItemObject = Record<string, unknown>;

function isItemObject(value: unknown): value is ItemObject {
	return isJsonObject(value);
}

/** Whether an item names no id — the same test as the save door's id safety net. */
export function namesNoItemId(item: ItemObject): boolean {
	return item.id === undefined || item.id === null || item.id === '';
}

/**
 * An item AS THE SAVE DOOR PERSISTS IT, minus its id: a copy whose DERIVED
 * keys are recomputed from the value. Today that is component_date's `time`
 * (start/end/period/root — dd_date_time.ts addTimeToDateItem, the same
 * override the save runs), which a stored date carries and an incoming one
 * (a CSV cell, a propagated value) does not; a shape with no date container is
 * returned as-is. Comparing persisted forms, not raw ones, is what makes an
 * unchanged date "the same" — else every re-import re-mints its id.
 */
function persistedValue(item: ItemObject): ItemObject {
	const { id: _id, ...rest } = item;
	const copy = structuredClone(rest);
	addTimeToDateItem(copy);
	return copy;
}

/** An item as a key: its persisted value, id aside (`idBlind`), or the item verbatim. */
function valueKey(item: unknown, idBlind: boolean): string {
	return idBlind
		? `value:${canonicalJson(persistedValue(item as ItemObject))}`
		: `item:${canonicalJson(item)}`;
}

function isIdLessObject(item: unknown): boolean {
	return isItemObject(item) && namesNoItemId(item);
}

/**
 * Whether the STORED item carries the value of the CANDIDATE item. Structural
 * (key order never matters — jsonb reorders keys), compared as persisted
 * (derived keys recomputed on both sides, see persistedValue), and blind to
 * the stored item's `id` when the candidate names none.
 */
export function sameItemValue(stored: unknown, candidate: unknown): boolean {
	const idBlind = isItemObject(stored) && isIdLessObject(candidate);
	return valueKey(stored, idBlind) === valueKey(candidate, idBlind);
}

/**
 * THE SAME RULE AS KEYS, for a loop that asks it of two LISTS: `sameItemValue(
 * stored, candidate)` exactly when `storedValueKeys(stored)` includes
 * `candidateValueKey(candidate)`. One serialization per item and a Set lookup —
 * `list.some(sameItemValue)` per element is O(n²) synchronous work on the one
 * event loop (RDA-862).
 */
export function candidateValueKey(candidate: unknown): string {
	return valueKey(candidate, isIdLessObject(candidate));
}

/** The keys a STORED item answers to: itself, and its value for an id-less candidate. */
export function storedValueKeys(stored: unknown): string[] {
	const verbatim = valueKey(stored, false);
	return isItemObject(stored) ? [verbatim, valueKey(stored, true)] : [verbatim];
}

/**
 * `incoming` with each id-less item that equals (id aside) the stored item at
 * the SAME position given that stored item's id — a copy, never the caller's
 * objects mutated. Position, not search: a replace that reorders is a change,
 * and a value repeated in the component must not steal its sibling's id. An id
 * another incoming item already names is never adopted twice.
 */
export function adoptStoredItemIds(
	incoming: readonly unknown[],
	storedRegion: readonly unknown[],
): unknown[] {
	const named = new Set(
		incoming.filter(isItemObject).flatMap((item) => (namesNoItemId(item) ? [] : [item.id])),
	);
	return incoming.map((item, index) => {
		const stored = storedRegion[index];
		if (!isAdoptable(item, stored, named)) return item;
		named.add(stored.id);
		return { ...(item as ItemObject), id: stored.id };
	});
}

/** Whether id-less `item` may take `stored`'s id (see adoptStoredItemIds). */
function isAdoptable(
	item: unknown,
	stored: unknown,
	named: ReadonlySet<unknown>,
): stored is ItemObject {
	if (!isItemObject(item) || !isItemObject(stored)) return false;
	if (!namesNoItemId(item) || namesNoItemId(stored)) return false;
	return !named.has(stored.id) && sameItemValue(stored, item);
}
