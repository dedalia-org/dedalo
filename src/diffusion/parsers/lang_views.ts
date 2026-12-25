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
 * not compose: they pick by language group, and get_first's results keep rule 4.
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

function keyedItemsOf(items: readonly ParserItem[]): KeyedItem[] {
	const heldBySlot = new Map<string, Set<string>>();
	return items.map((item) => {
		const lang = langKeyOf(item);
		const slot = slotKeyOf(item);
		const held = heldBySlot.get(slot) ?? new Set<string>();
		heldBySlot.set(slot, held.add(lang));
		return { item, lang, held };
	});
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
	const { leafRecord: _read, ...rest } = item;
	const { id, tipo, section_id, section_tipo, leafRecord } = first;
	return {
		...rest,
		id,
		tipo,
		section_id,
		section_tipo,
		...(leafRecord === undefined ? {} : { leafRecord }),
	};
}
