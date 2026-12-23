/**
 * ITEM-LANGUAGE LANES AT THE SAVE DOOR — a key sliced by its ITEMS' language
 * whose class is not lang-sliced: a translatable media key (registry.ts
 * isLangSlicedKey ∧ ¬isLangSlicedModel; WC-2026-12-06-translatable-media-lanes).
 *
 * Unlike a translatable literal — whose languages are TRANSLATIONS of one item
 * sharing its id — each media item is its own file set with its own id and its
 * language baked into its file names. So a save in lane L:
 *
 *   - is filed in a REAL language: a doorless lane ('' / lg-nolan) takes the
 *     request's data language (itemLaneSaveLang), never lg-nolan — an lg-nolan
 *     row of such a key is a PRE-LANE whole-key row (tm_record/lane_state.ts
 *     isWholeKeyNolanRow), and a new one would read as that;
 *   - never edits or removes another language's item: an update/insert/set_data
 *     naming an id no lane-L item carries (another language's, or an untagged
 *     one's), or a remove of an id another language's item carries, is
 *     REFUSED, loudly (assertItemLaneTargets) — relabelling it L would point an
 *     L item at the other language's files and duplicate the id. An item id is
 *     unique across ALL languages of the key (item_id_law.ts leg B keys it on
 *     the id alone here), and an id-less keyed update never inherits a sibling
 *     language's id (save_component.ts applyUpdate `itemLane`);
 *   - never drops an UNTAGGED item in a one-language value action
 *     (update/insert/set_data): a lang-less stored item belongs to no lane, so
 *     it is set aside around that change and put back after it
 *     (untaggedScope). `clear` empties the key and `remove` addresses the whole
 *     array, the untagged item included.
 *
 * Every function is a no-op for any other key.
 */

import { isLangSlicedKey, isLangSlicedModel } from '../../components/registry.ts';
import { DedaloError } from '../../errors/dedalo_error.ts';
import { NOLAN } from '../../relations/main_lanes.ts';
import { currentDataLang } from '../../resolve/request_lang.ts';
import { itemsOfChange } from './change_items.ts';

/** Whether the key is sliced by its items' language but not by its class. */
export function isItemLaneKey(model: string, translatable: boolean): boolean {
	return isLangSlicedKey(model, translatable) && !isLangSlicedModel(model);
}

/** The save's lane: a doorless lane of an item-lane key takes the request's data language. */
export function itemLaneSaveLang(model: string, translatable: boolean, lang: string): string {
	if (lang !== '' && lang !== NOLAN) return lang;
	return isItemLaneKey(model, translatable) ? currentDataLang() : lang;
}

/** COMP-02 id comparison: a numeric string is its number. */
function normalizedId(id: unknown): unknown {
	return typeof id === 'string' && /^\d+$/.test(id) ? Number.parseInt(id, 10) : id;
}

/** An id as named: '' / absent = none (the engine mints one). */
function presentId(id: unknown): unknown {
	return id === undefined || id === null || id === '' ? null : normalizedId(id);
}

/** The id an item value carries, or null. */
function idOfValue(value: unknown): unknown {
	return value !== null && typeof value === 'object'
		? presentId((value as { id?: unknown }).id)
		: null;
}

/** An id a change names, and whether the change REMOVES it. */
interface NamedId {
	id: unknown;
	remove: boolean;
}

/**
 * Every id a change names: an update/insert its own `id`, else its value's; a
 * set_data EVERY item id of its value (a set_data writes those ids into lane
 * L); a remove the id it deletes (a remove matches the WHOLE array).
 */
function namedIds(change: { action?: string; id?: unknown; value?: unknown }): NamedId[] {
	if (change.action === 'remove') return [{ id: presentId(change.id), remove: true }];
	const target = change.action === 'set_data' ? null : presentId(change.id);
	return itemsOfChange(change).map((item) => ({ id: target ?? idOfValue(item), remove: false }));
}

/** The language of an item (null: untagged). */
function langOf(item: unknown): string | null {
	const lang = (item as { lang?: unknown }).lang;
	return typeof lang === 'string' && lang !== '' ? lang : null;
}

/**
 * Stored id → the language of EVERY item carrying it (an id may be shared by legacy
 * data). One pass: the check costs incoming + stored, never their product (RDA-639).
 */
function storedLangsById(items: readonly unknown[]): Map<unknown, (string | null)[]> {
	const byId = new Map<unknown, (string | null)[]>();
	for (const item of items) {
		if (item === null || typeof item !== 'object') continue;
		const id = normalizedId((item as { id?: unknown }).id);
		const langs = byId.get(id);
		if (langs === undefined) byId.set(id, [langOf(item)]);
		else langs.push(langOf(item));
	}
	return byId;
}

/**
 * The lane that owns `id` when it is not `lane` (null: lane L may act on it).
 *  - a VALUE action (update/insert/set_data) may address the id when ANY lane-L
 *    item carries it — an id ALREADY shared across languages (pre-fix TS saves,
 *    PHP get_id_from_key) is tolerated as stored, never re-minted here; it is
 *    refused only when no lane-L item carries it (another language's, or none);
 *  - a REMOVE deletes every item carrying the id, so it is refused when ANY
 *    other language's item carries it; an untagged or lg-nolan-tagged item (a
 *    legacy shape: no language lane owns it) stays removable from any lane.
 */
function foreignOwner(
	langs: readonly (string | null)[],
	lane: string,
	remove: boolean,
): string | null {
	if (remove) return langs.find((lang) => lang !== null && lang !== NOLAN && lang !== lane) ?? null;
	if (langs.length === 0 || langs.includes(lane)) return null;
	return langs[0] ?? 'no language';
}

/**
 * Refuse a change that names a stored item of ANOTHER lane (another language,
 * or none) — see the header. A change naming no stored item creates lane L's.
 */
export function assertItemLaneTargets(
	law: { model: string; translatable: boolean; lane: string },
	items: readonly unknown[],
	changes: readonly { action?: string; id?: unknown; value?: unknown }[],
	coordinates: { section_tipo: string; section_id: number; tipo: string },
): void {
	if (!isItemLaneKey(law.model, law.translatable)) return;
	const stored = storedLangsById(items);
	for (const { id, remove } of changes.flatMap(namedIds)) {
		const owner = id === null ? null : foreignOwner(stored.get(id) ?? [], law.lane, remove);
		if (owner === null) continue;
		throw new DedaloError('request.invalid', {
			message: `saveComponentData: item ${String(id)} of ${law.model} belongs to ${owner}, not to the save's language ${law.lane} — a translatable media item is saved in its own language`,
			publicMessage: `item ${String(id)} belongs to ${owner}: save it in that language`,
			coordinates,
		});
	}
}

/** A lang-less object item. */
function isUntagged(item: unknown): boolean {
	if (item === null || typeof item !== 'object') return false;
	const lang = (item as { lang?: unknown }).lang;
	return typeof lang !== 'string' || lang === '';
}

/** The one-language VALUE actions the untagged items are set aside around. */
const LANE_VALUE_ACTIONS: ReadonlySet<string> = new Set(['update', 'insert', 'set_data']);

/**
 * The per-change untagged scope of a save: `begin` puts back what the previous
 * change set aside, then sets the untagged items aside again for a value
 * action (any other action — clear, remove, sort — sees the whole array);
 * `end` puts back what the last change set aside.
 */
export function untaggedScope(
	model: string,
	translatable: boolean,
): { begin(action: string, items: unknown[]): unknown[]; end(items: unknown[]): unknown[] } {
	let aside: readonly unknown[] = [];
	const end = (items: unknown[]): unknown[] => {
		const restored = restoreUntagged(items, aside);
		aside = [];
		return restored;
	};
	return {
		begin(action, items) {
			const whole = end(items);
			if (!LANE_VALUE_ACTIONS.has(action)) return whole;
			const split = setAsideUntagged(model, translatable, whole);
			aside = split.aside;
			return split.items;
		},
		end,
	};
}

/** Split an item-lane key's untagged items off (they belong to no lane). */
export function setAsideUntagged(
	model: string,
	translatable: boolean,
	items: unknown[],
): { items: unknown[]; aside: unknown[] } {
	if (!isItemLaneKey(model, translatable)) return { items, aside: [] };
	return { items: items.filter((item) => !isUntagged(item)), aside: items.filter(isUntagged) };
}

/** Put the set-aside untagged items back, first (their stored position). */
export function restoreUntagged(items: unknown[], aside: readonly unknown[]): unknown[] {
	return aside.length === 0 ? items : [...aside, ...items];
}
