/**
 * THE ITEM-ID LAW OF THE SAVE DOOR (RCX-155, RCX-306, RCX-309;
 * WC-2026-11-30-item-id-law).
 *
 * A component item's `id` is the address every later edit, remove and paired
 * dataframe frame (`id_key`) uses. The engine mints it from the per-record,
 * per-component counter (`meta.<tipo>[0].count`, matrix_write.ts
 * allocateComponentItemId), which only ever rises. Two holes let that address
 * break:
 *
 *   1. A CLIENT id was stored as sent — any number, any size. 2147483647 raised
 *      the counter to int4 max and every later id-less insert on that component
 *      of that record failed with Postgres 22003, permanently.
 *   2. A save could leave two items holding one id: an insert naming a stored
 *      id, an update re-addressing an item onto another's id, a set_data
 *      repeating an id. A `remove` of that id then dropped both, and frames
 *      paired to both.
 *
 * THE LAW:
 *   A. (pre-transaction, `clientItemIdRefusal`) an id the caller sends is
 *      absent, null, '' — the engine mints one — or a positive integer (a
 *      PHP-era numeric string is read as its number) no larger than
 *      ITEM_ID_MAX. ITEM_ID_MAX keeps ITEM_ID_HEADROOM allocations between the
 *      largest id a caller may name and the int4 ceiling, so a counter a caller
 *      raised can still mint for the life of the record.
 *   B. (under the row lock, `introducedDuplicateIds`) the value a save writes
 *      holds no (lang, id) pair twice that the stored value did not already
 *      hold twice. Translations share an id across languages by design, so the
 *      pair is keyed on the item's lang. A pre-existing duplicate (legacy data)
 *      is not this save's doing and does not block a curator repairing it.
 *      On an ITEM-LANE key (translatable media, item_lanes.ts) the key is the
 *      id ALONE: its items are not translations, an id names one item across
 *      every language.
 *
 *   C. (under the row lock, before the first allocation, `namedItemsOf`) the
 *      ids the SAME save names are absorbed into the counter together with the
 *      stored ones, so an id-less item of the save can never be minted an id a
 *      later change of that save names (P3-29: absorbing only the stored value
 *      before, and the written value after, left that window open).
 *
 * Refusals are `request.invalid_data` with the component named. Pure.
 */

import { INT4_MAX } from '../../concepts/section_id.ts';
import type { ChangedDataItem } from './save_component.ts';

/** Allocations kept between ITEM_ID_MAX and the int4 ceiling of the counter. */
export const ITEM_ID_HEADROOM = 2 ** 24;
/** The largest item id a caller may name. */
export const ITEM_ID_MAX = INT4_MAX - ITEM_ID_HEADROOM;

/** An id the engine must mint: absent, null or the client's empty ''. */
function isUnnamed(id: unknown): boolean {
	return id === undefined || id === null || id === '';
}

/** A PHP-era numeric string read as its number; anything else as given. */
function numericId(id: unknown): unknown {
	return typeof id === 'string' && /^\d+$/.test(id) ? Number(id) : id;
}

function isIntegerInRange(value: number): boolean {
	return value >= 1 && value <= ITEM_ID_MAX;
}

/** Why `id` is no item id a caller may name, or null when it is one. */
export function itemIdRefusalOf(id: unknown): string | null {
	if (isUnnamed(id)) return null;
	const numeric = numericId(id);
	if (typeof numeric !== 'number' || !Number.isInteger(numeric)) {
		return `item id ${JSON.stringify(id)} is not an integer`;
	}
	return isIntegerInRange(numeric) ? null : `item id ${numeric} is outside 1..${ITEM_ID_MAX}`;
}

function idOfItem(item: unknown): unknown {
	return item !== null && typeof item === 'object' && !Array.isArray(item)
		? (item as { id?: unknown }).id
		: undefined;
}

/** The items a change carries (insert/update: one; set_data: the array). */
function itemsOfChange(change: ChangedDataItem): unknown[] {
	if (change.action === 'set_data') return Array.isArray(change.value) ? change.value : [];
	if (change.action === 'insert' || change.action === 'update') return [change.value];
	return [];
}

/**
 * LAW C — the items `changedData` WRITES that name an id (insert/update: the
 * value; set_data: each item), for the counter to absorb before the save mints
 * anything. Only written values: an update's or a remove's target (`change.id`)
 * addresses a stored item, which the stored absorb already covers. The ids are
 * law-A-checked by then (clientItemIdRefusal runs pre-transaction).
 */
export function namedItemsOf(changedData: readonly ChangedDataItem[]): unknown[] {
	return changedData.flatMap((change) =>
		itemsOfChange(change).filter((item) => !isUnnamed(idOfItem(item))),
	);
}

/**
 * LAW A — the first client id in `changedData`'s VALUES that is no id a caller
 * may name, as a sentence; null when every id is acceptable. Only ids that are
 * WRITTEN are judged: an update's or a remove's target (`change.id`) is an
 * address — a stored item it names nothing new, one it does not name fails as
 * it always did.
 */
export function clientItemIdRefusal(changedData: readonly ChangedDataItem[]): string | null {
	for (const change of changedData) {
		for (const item of itemsOfChange(change)) {
			const why = itemIdRefusalOf(idOfItem(item));
			if (why !== null) return `${change.action}: ${why}`;
		}
	}
	return null;
}

/**
 * The (lang, id) key of an item, or null for an item that names no id — the id
 * alone (lang '') when `idAlone`: an ITEM-LANE key (a translatable media key,
 * item_lanes.ts), whose items are not translations and never share an id.
 */
function pairKey(item: unknown, idAlone: boolean): string | null {
	const id = idOfItem(item);
	if (isUnnamed(id)) return null;
	const numeric = numericId(id);
	const lang = idAlone ? '' : (item as { lang?: unknown }).lang;
	return `${typeof lang === 'string' ? lang : ''}\u0000${String(numeric)}`;
}

function duplicatedPairs(items: readonly unknown[], idAlone: boolean): Map<string, number> {
	const counts = new Map<string, number>();
	for (const item of items) {
		const key = pairKey(item, idAlone);
		if (key !== null) counts.set(key, (counts.get(key) ?? 0) + 1);
	}
	return counts;
}

/**
 * LAW B — the (lang, id) pairs `written` holds more often than `stored` did
 * (as `lang:id`), empty when the save introduced no duplicate.
 */
export function introducedDuplicateIds(
	stored: readonly unknown[],
	written: readonly unknown[],
	idAlone = false,
): string[] {
	const before = duplicatedPairs(stored, idAlone);
	const introduced: string[] = [];
	for (const [key, count] of duplicatedPairs(written, idAlone)) {
		if (count > 1 && count > (before.get(key) ?? 0)) {
			const [lang, id] = key.split('\u0000') as [string, string];
			introduced.push(lang === '' ? id : `${lang}:${id}`);
		}
	}
	return introduced;
}
