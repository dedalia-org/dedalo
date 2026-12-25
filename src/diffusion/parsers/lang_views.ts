/**
 * lang_views — THE law of language views and record identity, for every step that composes one
 * cell from several values (WC-2026-12-24-diffusion-composed-cells):
 *
 *  1. SOURCE. A slot is one source of one record: the linked record (record_slot's pair), the record
 *     the value was READ from when that lies below the first hop (`leafRecord`), the ddo handle and
 *     the component. The first pair GROUPS a cell's rows; only the whole slot answers a language.
 *     Two authors of one publication are two slots: neither fills the other's gap (RDF-19).
 *  2. LADDER. In each language a slot gives the values of the first rung it holds — exact language,
 *     then language-neutral, then the main language, then the first language the field holds: the
 *     ladder of the row projection (project/lang_ladder.ts). Slots fall back one by one (RDA-889).
 *     An EMPTY neutral value beside a translation is no value: it holds no rung (RDF-51).
 *  3. EVERY LANGUAGE. The views are the languages the values hold PLUS the neutral view, what a
 *     language nobody holds shows. The projection gives such a row the neutral result; without one it
 *     took another language's: a name with only a Greek version was Greek in every row (RDF-18). It
 *     is left out when the projection reaches the same values anyway.
 *  4. RESULT. What a composing step emits belongs to every record it came from, so all its languages
 *     carry ONE identity (`asOneSource`): stamped per language, a later step would read them as
 *     several sources and fill one from the other.
 *
 * Callers: merge (both modes), text_format, parser_map::custom, parser_iri::flat, and in
 * resolve/transform.ts the default completion and the fan-out. get_first / get_tail SELECT, they do
 * not compose: they pick by language group. What get_first picks from ONE source has that source's one
 * record; picks of several sources stay several for a later composing step (`asPicks`, RDF-51), and
 * are one value per language for a cell that ends with them (`asCellValues`).
 */

import { recordSlotKey } from './record_slot.ts';
import type { ParserItem } from './types.ts';

/** One published language (null = neutral: any language no value holds) and the items it shows. */
export interface LangView {
	lang: string | null;
	items: ParserItem[];
}

const NEUTRAL = '';

interface KeyedItem {
	item: ParserItem;
	lang: string;
	/** The languages the item's slot holds. */
	held: ReadonlySet<string>;
}

function langKeyOf(item: ParserItem): string {
	return !item.lang || item.lang === 'lg-nolan' ? NEUTRAL : item.lang;
}

/** The whole slot of rule 1. NUL separates: it cannot occur in a tipo, a handle or an id. */
export function slotKeyOf(item: ParserItem): string {
	const { leafRecord, id, tipo } = item;
	return [recordSlotKey(item), leafRecord ?? '', id ?? '', tipo ?? ''].join('\u0000');
}

const isEmptyNeutral = (item: ParserItem): boolean =>
	langKeyOf(item) === NEUTRAL && (item.value ?? '') === '';

function keyedItemsOf(items: readonly ParserItem[]): KeyedItem[] {
	const heldBySlot = new Map<string, Set<string>>();
	const keyed = items.map((item) => {
		const slot = slotKeyOf(item);
		const held = heldBySlot.get(slot) ?? new Set<string>();
		heldBySlot.set(slot, isEmptyNeutral(item) ? held : held.add(langKeyOf(item)));
		return { item, lang: langKeyOf(item), held };
	});
	// a slot of empty neutral values only shows them: it keeps its place
	for (const held of heldBySlot.values()) if (held.size === 0) held.add(NEUTRAL);
	return keyed;
}

/** What one language shows: `ladder` is its rungs in order, and each slot stops at the first it holds. */
function shownBy(keyed: readonly KeyedItem[], ladder: readonly string[]): ParserItem[] {
	return keyed
		.filter(({ lang, held }) => lang === ladder.find((rung) => held.has(rung)))
		.map(({ item }) => item);
}

function sameItems(a: readonly ParserItem[], b: readonly ParserItem[]): boolean {
	return a.length === b.length && a.every((item, index) => item === b[index]);
}

/** One view per language the values hold, in first-seen order, then the neutral one (rule 3). */
export function langViewsOf(items: readonly ParserItem[], mainLang: string | null): LangView[] {
	const keyed = keyedItemsOf(items);
	const langs = [...new Set(keyed.map(({ lang }) => lang))].filter((lang) => lang !== NEUTRAL);
	const fallback = [NEUTRAL, ...(mainLang === null ? [] : [mainLang]), ...langs];
	const views: LangView[] = langs.map((lang) => ({
		lang,
		items: shownBy(keyed, [lang, ...fallback]),
	}));
	const neutral = shownBy(keyed, fallback);
	// the view the projection gives a language nobody holds, when there is no neutral one
	const reached = views.find(({ lang }) => lang === mainLang) ?? views[0];
	if (reached !== undefined && sameItems(reached.items, neutral)) return views;
	return [...views, { lang: null, items: neutral }];
}

/** `item` with the identity of `first`, the first value the step received (rule 4). */
export function asOneSource(first: ParserItem, item: ParserItem): ParserItem {
	const { leafRecord: _read, readPath: _path, picked: _picked, ...rest } = item;
	const { id, tipo, section_id, section_tipo, leafRecord, readPath } = first;
	return {
		...rest,
		id,
		tipo,
		section_id,
		section_tipo,
		...(leafRecord === undefined ? {} : { leafRecord }),
		...(readPath === undefined ? {} : { readPath }),
	};
}

/**
 * What get_first picked, one value per language group. Values of ONE handle are one source (rule 4).
 * Of several, each handle and component is a source with one record for all its languages: named after
 * the first of all, a translated name stood in the place of the neutral code beside it (RDF-51).
 */
export function asPicks(picks: readonly ParserItem[]): ParserItem[] {
	const [first] = picks;
	if (first === undefined) return [];
	const oneHandle = first.id !== null && picks.every(({ id }) => id === first.id);
	if (oneHandle) return picks.map((item) => asOneSource(first, item));
	const firstOf = new Map<string, ParserItem>();
	return picks.map((item) => {
		const source = `${item.id ?? ''}\u0000${item.tipo ?? ''}`;
		const opened = firstOf.get(source) ?? item;
		firstOf.set(source, opened);
		return { ...asOneSource(opened, item), picked: true as const };
	});
}

/** The items of a finished cell: picked values are ONE source there, each language's own shown alone. */
export function asCellValues(items: readonly ParserItem[]): readonly ParserItem[] {
	const [first] = items;
	if (first === undefined || !items.every(({ picked }) => picked === true)) return items;
	return items.map((item) => asOneSource(first, item));
}
