/**
 * lang_views — what each published LANGUAGE sees of a field's values: THE rule by which a parser
 * that composes several sources (parser_text::text_format, parser_map::custom, standalone merge)
 * fills one language's row (RDA-888, RDA-889; WC-2026-12-24-diffusion-composed-cells).
 *
 * A SLOT is one source of one linked record: record_slot's pair + the ddo handle + the component.
 * In each language a slot gives the values of the first rung it holds — exact language, then
 * language-neutral, then the main language, then any — the ladder merge()'s column slots and the
 * row projection (project/lang_ladder.ts) use. Without it a neutral code was missing from every
 * translated row, and a parser that ignored the language joined all the translations into one text.
 *
 * Input: source values, or results whose languages share one provenance (merge, get_first): a
 * result stamped with a different record per language would be read as two sources.
 */

import { recordSlotKey } from './record_slot.ts';
import type { ParserItem } from './types.ts';

/** One published language (null = the values carry no language at all) and the items it shows. */
export interface LangView {
	lang: string | null;
	items: ParserItem[];
}

const NEUTRAL = '';

function langKeyOf(item: ParserItem): string {
	return !item.lang || item.lang === 'lg-nolan' ? NEUTRAL : item.lang;
}

/** NUL separates: it cannot occur in a tipo, a handle or an id. */
function slotKeyOf(item: ParserItem): string {
	return `${recordSlotKey(item)}\u0000${item.id ?? ''}\u0000${item.tipo ?? ''}`;
}

/** The rung of the ladder this slot answers `lang` with. */
function rungFor(held: ReadonlySet<string>, lang: string, mainLang: string | null): string {
	if (held.has(lang)) return lang;
	if (held.has(NEUTRAL)) return NEUTRAL;
	if (mainLang !== null && held.has(mainLang)) return mainLang;
	return held.values().next().value ?? NEUTRAL;
}

/** One view per language the values hold, in first-seen order; one neutral view when none does. */
export function langViewsOf(items: readonly ParserItem[], mainLang: string | null): LangView[] {
	const heldBySlot = new Map<string, Set<string>>();
	const langs = new Set<string>();
	const keyed = items.map((item) => {
		const lang = langKeyOf(item);
		const slot = slotKeyOf(item);
		const held = heldBySlot.get(slot) ?? new Set<string>();
		heldBySlot.set(slot, held.add(lang));
		if (lang !== NEUTRAL) langs.add(lang);
		return { item, lang, held };
	});
	if (langs.size === 0) return [{ lang: null, items: [...items] }];
	return [...langs].map((lang) => ({
		lang,
		items: keyed
			.filter((entry) => entry.lang === rungFor(entry.held, lang, mainLang))
			.map((entry) => entry.item),
	}));
}
