/**
 * Runtime parsers — parser_helper family.
 * Oracle: diffusion/api/v1/lib/parsers/parser_helper.ts (behavior parity).
 *
 * get_first / get_tail / count / merge are genuine runtime value transforms.
 * This module also hosts the shared ${placeholder} pattern replacer used by
 * parser_text::text_format (oracle port of PHP class.pattern_replacer.php).
 */

import { isRegexWhitespace, trimEndRegexWhitespace } from '../../config/linear_text.ts';
import { phpStripTags } from '../resolve/php_strip_tags.ts';
import { asOneSource, asPicks, type LangView, langViewsOf } from './lang_views.ts';
import { phpTrim } from './php_string.ts';
import { sharedReadPath } from './record_rows.ts';
import { recordSlotKey } from './record_slot.ts';
import type { ItemParserFn, ParserContext, ParserItem } from './types.ts';

// ---------------------------------------------------------------------------
// get_first — first item per language
// ---------------------------------------------------------------------------

/**
 * Keeps only the FIRST item of each language group (nolan is its own group).
 * Array values collapse to their first element; a diffusion_data_object
 * wrapper ({errors,tipo,value,id}) is unwrapped to its scalar .value so
 * int/string output formats the value, not "[object Object]".
 */
export const getFirst: ItemParserFn = (items) => {
	if (!items || items.length === 0) return null;

	const langSeen = new Set<string>();
	const result: ParserItem[] = [];

	for (const item of items) {
		const lang = item.lang ?? '__nolan__';
		if (langSeen.has(lang)) continue;
		langSeen.add(lang);

		const val = item.value;
		let finalVal: unknown = Array.isArray(val) && val.length > 0 ? val[0] : val;
		// Unwrap the dd-object shape only (guarded, oracle parser_helper.ts:37-40)
		if (
			finalVal &&
			typeof finalVal === 'object' &&
			!Array.isArray(finalVal) &&
			'value' in finalVal &&
			('errors' in finalVal || 'id' in finalVal || 'tipo' in finalVal)
		) {
			finalVal = (finalVal as { value: unknown }).value;
		}

		result.push({ ...item, value: finalVal });
	}

	return result.length > 0 ? asPicks(result) : null;
};

// ---------------------------------------------------------------------------
// get_tail — everything but the first item, per language
// ---------------------------------------------------------------------------

/** Complement of get_first: drops the first item of each language group. */
export const getTail: ItemParserFn = (items) => {
	if (!items || items.length === 0) return null;

	const langSeen = new Set<string>();
	const result: ParserItem[] = [];

	for (const item of items) {
		const lang = item.lang ?? '__nolan__';
		if (!langSeen.has(lang)) {
			langSeen.add(lang);
			continue;
		}
		result.push(item);
	}

	return result.length > 0 ? result : null;
};

// ---------------------------------------------------------------------------
// count — total number of data elements
// ---------------------------------------------------------------------------

/**
 * Counts value elements across all items: array values count their length
 * (a resolved relation chain counts one per link), non-empty scalars count 1,
 * and a bare locator item (null value but section provenance) still counts 1 —
 * v6 count_data_elements counts locators (oracle parser_helper.ts:100-104).
 */
export const count: ItemParserFn = (items) => {
	if (!items || items.length === 0) return null;

	const firstItem = items[0] as ParserItem;
	let countVal = 0;
	for (const item of items) {
		const value = item.value;
		if (Array.isArray(value)) {
			countVal += value.length;
		} else if (value !== null && value !== undefined && value !== '') {
			countVal += 1;
		} else if (item.section_id != null) {
			countVal += 1;
		}
	}

	return [{ ...firstItem, ...sharedReadPath(items), value: countVal }];
};

// ---------------------------------------------------------------------------
// merge — the workhorse collapse/join parser
// ---------------------------------------------------------------------------

/** Column descriptor injected by the plan (oracle: by diffusion_processor). */
interface MergeColumn {
	tipo: string;
	model: string;
}

/**
 * Two oracle modes, selected by the presence of options.columns:
 *
 * STANDALONE (no columns): collapse a flat item list into one item per lang
 * whose value is the list of item values. merge:"unique" dedupes (v6
 * "merged_unique"); implode:true joins into ONE string by records_separator
 * (v6 "merged_unique_implode").
 *
 * COLUMN-AWARE (columns present): build section_id × column-tipo × lang slots
 * and emit one item per lang, shaped by options.merge:
 *   undefined → flat array of non-empty slot values
 *   'string'  → columns joined by fields_separator, sections by records_separator
 *   'nested'  → one sub-array of column values per section
 *   'flat'    → one joined string per section
 *   'pipe'    → JSON.stringify(col_values) per section, joined by records_separator
 *   'unique'  → deduplicated flat list (implode:true joins it)
 *
 * SEVERAL VALUES OF ONE COMPONENT (a mint with two names) share one slot:
 *   values_separator → what joins them (default: records_separator, which made
 *                      two names look like two records)
 *   split_values     → the text to split the slot by, so each name is its own
 *                      element of the output list; a 'string'/'flat' column
 *                      re-joins them with values_separator
 * (WC-2026-12-24-diffusion-merge-values).
 *
 * `mark_untranslated: true` wraps a text taken from another language in <mark>;
 * `groups_separator` merges each group of a `"level": "group"` ddo on its own and joins
 * the groups (WC-2026-12-24-diffusion-hop-levels, -diffusion-calculated-references).
 *
 * The language ladder is lang_views.ts's (oracle parser_helper.ts:245-262, there per slot):
 *   exact lang → nolan → main_lang → any available → "" (slot kept empty).
 */
export const merge: ItemParserFn = (items, options, ctx) => {
	if (!items || items.length === 0) return null;
	const groupsSep = options.groups_separator;
	return typeof groupsSep === 'string'
		? mergeGroups(items, groupsSep, options, ctx)
		: mergeRecords(items, options, ctx);
};

/**
 * One merge per published group (a ddo with `"level": "group"`), the texts joined by
 * `groups_separator`; an empty group leaves no slot. A language only some groups hold
 * takes the others through the usual fallback.
 */
function mergeGroups(
	items: ParserItem[],
	separator: string,
	options: Record<string, unknown>,
	ctx: ParserContext,
): ParserItem[] | null {
	const byGroup = new Map<number, ParserItem[]>();
	for (const item of items) {
		const key = item.chainGroup ?? -1;
		const group = byGroup.get(key);
		if (group === undefined) byGroup.set(key, [item]);
		else group.push(item);
	}
	const mainLang = mainLangOf(options, ctx);
	const merged = [...byGroup.keys()]
		.sort((a, b) => a - b)
		.map((key) => mergeRecords(byGroup.get(key) as ParserItem[], options, ctx) ?? []);
	const textIn = (lang: string | null): string =>
		merged
			.flatMap((group) => {
				const own =
					group.find((item) => item.lang === lang) ??
					group.find((item) => item.lang === null) ??
					group.find((item) => item.lang === mainLang) ??
					group[0];
				return own === undefined || own.value === '' ? [] : [String(own.value)];
			})
			.join(separator);
	const held = [...new Set(merged.flat().map((item) => item.lang))];
	const translated = held.filter((lang) => lang !== null);
	const rows = translated.map((lang) => ({ lang: lang as string | null, value: textIn(lang) }));
	// The neutral row, unless the projection reaches the same text without it (lang_views.ts, rule 3).
	const neutral = held.includes(null) ? textIn(null) : '';
	const reached = rows.find(({ lang }) => lang === mainLang) ?? rows[0];
	if (neutral !== '' && neutral !== reached?.value) rows.push({ lang: null, value: neutral });
	const out = rows
		.filter(({ value }) => value !== '')
		.map(({ lang, value }) => ({ ...mergedFrom(items, items), lang, value }));
	return out.length > 0 ? out : null;
}

/** The old engine injected main_lang into the options; here it travels in ctx. */
function mainLangOf(options: Record<string, unknown>, ctx: ParserContext): string | null {
	return (options.main_lang as string | undefined) ?? ctx.mainLang ?? null;
}

/**
 * The language views to render. With `mark_untranslated` a row in a fallback language differs from
 * the row it falls back to, so every published language gets its own.
 */
function mergeViewsOf(
	items: readonly ParserItem[],
	mainLang: string | null,
	markedLangs: readonly string[],
): LangView[] {
	const views = langViewsOf(items, mainLang);
	if (views.every(({ lang }) => lang === null)) return views;
	const fallback =
		views.find(({ lang }) => lang === null) ??
		views.find(({ lang }) => lang === mainLang) ??
		(views[0] as LangView);
	const missing = markedLangs.filter((lang) => !views.some((view) => view.lang === lang));
	return [...views, ...missing.map((lang) => ({ lang, items: fallback.items }))];
}

function mergeRecords(
	items: ParserItem[],
	options: Record<string, unknown>,
	ctx: ParserContext,
): ParserItem[] | null {
	const mainLang = mainLangOf(options, ctx);

	const columns = options.columns as MergeColumn[] | undefined;
	if (!columns || columns.length === 0) {
		return mergeStandalone(items, options, mainLang);
	}

	const fieldsSep = (options.fields_separator as string) ?? ', ';
	const recordsSep = (options.records_separator as string) ?? ' | ';
	const valuesSep = (options.values_separator as string | undefined) ?? recordsSep;
	const emptyColumns = (options.empty_columns as boolean) ?? true;
	const marksUntranslated = options.mark_untranslated === true;
	const splitText = textSplitterOf(options, valuesSep);

	const records = [...new Set(items.map((item) => recordSlotKey(item)))];
	// One output item per language view: each source of each record has answered with its own rung.
	const rendered = mergeViewsOf(items, mainLang, marksUntranslated ? ctx.langs : []);
	const views = rendered.map(({ lang, items: shown }) => {
		const slots = columnSlotsOf(shown, columns[0] as MergeColumn);
		const isLent = (item: ParserItem): boolean =>
			marksUntranslated && lang !== null && !isNeutral(item) && item.lang !== lang;
		// Ordered col values per record, '' for missing/empty slots
		const rows = records.map((record) =>
			columns
				.map((column) =>
					columnTexts(
						column,
						slots.get(columnSlotKey(record, column.tipo)) ?? [],
						valuesSep,
						splitText,
						isLent,
					),
				)
				.filter((texts) => emptyColumns || texts.length > 1 || texts[0] !== '')
				.flat(),
		);
		return { lang, shown, rows };
	});
	const result: ParserItem[] = [];
	for (const { lang, shown, rows } of withoutEmptyNeutral(views)) {
		const value = styledRows(rows, options, fieldsSep, recordsSep);
		result.push({ ...mergedFrom(items, shown), lang, value });
	}
	return result;
}

/**
 * A neutral result whose columns came out EMPTY (a stored value of tags only) beside others is no
 * value: published, it would stand in the place of the main language's in every row that has none of
 * its own. A value stored empty never gets here (lang_views.ts, rule 2).
 */
function withoutEmptyNeutral<View extends { lang: string | null; rows: string[][] }>(
	views: View[],
): View[] {
	if (views.length === 1) return views;
	return views.filter(({ lang, rows }) => lang !== null || rows.flat().some((text) => text !== ''));
}

/** NUL separates: it cannot occur in a tipo. */
const columnSlotKey = (record: string, tipo: string): string => `${record}\u0000\u0000${tipo}`;

const isNeutral = ({ lang }: ParserItem): boolean => !lang || lang === 'lg-nolan';

/** The values of every record × component slot. */
function columnSlotsOf(
	shown: readonly ParserItem[],
	firstColumn: MergeColumn,
): Map<string, ParserItem[]> {
	const slots = new Map<string, ParserItem[]>();
	for (const item of shown) {
		if (item.value === null || item.value === undefined) continue;
		// An `empty_value` placeholder carries its hop's tipo, which is no column.
		const tipo = item.placeholder === true ? firstColumn.tipo : (item.tipo ?? '__unknown__');
		// (section_tipo, section_id): a multi-target portal links rsc197#3 AND
		// rsc106#3 — two records, two slots (record_slot.ts).
		const key = columnSlotKey(recordSlotKey(item), tipo);
		const slot = slots.get(key) ?? [];
		slot.push(item);
		slots.set(key, slot);
	}
	return slots;
}

const marked = (text: string): string => (text === '' ? '' : `<mark>${text}</mark>`);

/**
 * One slot as its column publishes it: its values joined by the values separator, then split into
 * list elements (`splitText`; one text without `split_values`). What another language lends
 * (`isLent`) stands inside <mark>, put AFTER the split so no element holds half a tag — one mark
 * per element when all of the slot is lent.
 */
function columnTexts(
	column: MergeColumn,
	values: readonly ParserItem[],
	valuesSep: string,
	splitText: (text: string) => string[],
	isLent: (item: ParserItem) => boolean,
): string[] {
	const textsOf = (items: readonly ParserItem[]): string[] =>
		splitText(plainColumnText(column, items.map(({ value }) => String(value)).join(valuesSep)));
	if (!values.some(isLent)) return textsOf(values);
	if (values.every(isLent)) return textsOf(values).map(marked);
	return values
		.map((item) => (isLent(item) ? textsOf([item]).map(marked) : textsOf([item])))
		.reduce((before, next) => continued(continued(before, splitText(valuesSep)), next));
}

/** Two split texts written one after the other: the last element of one goes on in the next. */
function continued(before: readonly string[], next: readonly string[]): string[] {
	return [...before.slice(0, -1), `${before.at(-1) ?? ''}${next[0] ?? ''}`, ...next.slice(1)];
}

function plainColumnText({ model }: MergeColumn, text: string): string {
	// strip_tags only. v6's get_locator_value pushes $element_value VERBATIM
	// and uses trim() solely as its emptiness test; the real trim happens on
	// the component READ (see default_value.ts component_input_text).
	if (model !== 'component_input_text' || text === '') return text;
	const stripped = phpStripTags(text);
	// phpTrim, not JS trim: PHP's charlist excludes U+00A0, so a decoded
	// &nbsp; slot is NON-empty to v6 and must survive here too.
	return phpTrim(stripped) === '' ? '' : stripped;
}

/** `split_values`: each value of a slot its own element; a joined column re-joins them. */
function textSplitterOf(
	options: Record<string, unknown>,
	valuesSep: string,
): (text: string) => string[] {
	const splitBy = options.split_values;
	if (typeof splitBy !== 'string' || splitBy === '') return (text) => [text];
	const joinsColumns = options.merge === 'string' || options.merge === 'flat';
	return (text) => {
		const texts = text.split(splitBy);
		return joinsColumns ? [texts.join(valuesSep)] : texts;
	};
}

/** v6 emits pure-integer values as JSON numbers; the round trip coerces "1"→1, never "007" & co. */
function pipeValue(text: string): string | number {
	return text !== '' && String(Number(text)) === text ? Number(text) : text;
}

function implodedIf(implode: boolean, texts: string[], separator: string): string | string[] {
	return implode ? texts.join(separator) : texts;
}

/** The records' column texts in the shape the `merge` style asks for. */
function styledRows(
	rows: string[][],
	options: Record<string, unknown>,
	fieldsSep: string,
	recordsSep: string,
): unknown {
	const filled = (): string[] => rows.flat().filter((text) => text !== '');
	switch (options.merge) {
		case 'nested':
			return rows;
		case 'flat':
			return rows.map((row) => row.join(fieldsSep));
		case 'pipe':
			return rows.map((row) => JSON.stringify(row.map(pipeValue))).join(recordsSep);
		case 'unique':
			return implodedIf(options.implode === true, [...new Set(filled())], recordsSep);
		case 'string':
			// Empty slots produce adjacent separators — preserved intentionally.
			return rows.map((row) => row.join(fieldsSep)).join(recordsSep);
		default:
			// flat array of all non-empty slot values, order preserved, dups allowed
			return filled();
	}
}

/**
 * The provenance of one language's merged value: one source for all of them (lang_views.ts, rule 4).
 * It is a list, not one stored date: the stamp of the first date (`entryIndex`) does not describe it.
 */
function mergedFrom(items: readonly ParserItem[], shown: readonly ParserItem[]): ParserItem {
	const { entryIndex: _oneDate, placeholder: _hop, ...rest } = shown[0] as ParserItem;
	return { ...asOneSource(items[0] as ParserItem, rest), ...sharedReadPath(items) };
}

/** Standalone merge (oracle parser_helper.ts:154-188): no column context. */
function mergeStandalone(
	items: ParserItem[],
	options: Record<string, unknown>,
	mainLang: string | null,
): ParserItem[] | null {
	const unique = (options.merge as string | undefined) === 'unique';

	const recordsSep = (options.records_separator as string) ?? ' | ';
	const implode = options.implode === true;
	const out: ParserItem[] = [];

	for (const { lang, items: langItems } of langViewsOf(items, mainLang)) {
		const vals = langItems
			.map((item) => item.value)
			.filter((value) => value !== null && value !== undefined && value !== '');
		let vv = vals;
		if (unique) {
			const seen = new Set<string>();
			vv = [];
			for (const v of vals) {
				const k = JSON.stringify(v);
				if (!seen.has(k)) {
					seen.add(k);
					vv.push(v);
				}
			}
		}
		// implode:true → ONE string per lang joined by records_separator (v6
		// "merged_unique_implode"); otherwise the value list stays an array.
		const finalV = implode ? vv.map((v) => String(v)).join(recordsSep) : vv;
		out.push({ ...mergedFrom(items, langItems), lang, value: finalV });
	}

	return out.length > 0 ? out : null;
}

// ---------------------------------------------------------------------------
// Pattern replacer (oracle port of PHP class.pattern_replacer.php)
// ---------------------------------------------------------------------------

/** Sentinel injected for empty values so cleanup can fix surrounding punctuation. */
const EMPTY_MARKER = '\x00EMPTY\x00';

/**
 * Replaces ${a}, ${b}, … placeholders with positional values, then cleans up
 * the punctuation left behind by empty values.
 *
 * @example replace('${a}, ${b}, ${c} /${d}', ['Juan','Perez',null,'2025'])
 *          → 'Juan, Perez /2025'
 */
export function replace(pattern: string, values: (string | null | undefined)[]): string {
	if (!pattern) return '';

	// Collect unique placeholder names in order of appearance (a→0, b→1, …)
	const placeholderNames: string[] = [];
	const regex = /\$\{([a-zA-Z0-9_]+)\}/g;
	let match: RegExpExecArray | null = regex.exec(pattern);
	while (match !== null) {
		const name = match[1] as string;
		if (!placeholderNames.includes(name)) {
			placeholderNames.push(name);
		}
		match = regex.exec(pattern);
	}

	// Phase 1: mark empties; a non-empty value enters as an opaque token, so the
	// cleanup only ever sees the PATTERN's own separators — a value's content
	// (a media path's leading '/', a trailing '-') is never trimmed as one.
	let result = pattern;
	for (let i = 0; i < placeholderNames.length; i++) {
		const name = placeholderNames[i] as string;
		const value = values[i];
		const isEmpty = value === null || value === undefined || value === '';
		// The literal `${name}` (the retired per-name `new RegExp` matched exactly
		// that text; a string pattern needs no escaping — W3 ReDoS lint).
		result = result.replaceAll(`\${${name}}`, isEmpty ? EMPTY_MARKER : valueToken(i));
	}

	// Phase 2: cleanup formatting around removed content, then the values go in
	return cleanupFormatting(result).replace(VALUE_TOKEN_RE, (_, i) => String(values[Number(i)]));
}

/** Private-use delimiters: cannot occur in a pattern, carry the value index. */
const valueToken = (i: number): string => `\uE000${i}\uE001`;
const VALUE_TOKEN_RE = /\uE000(\d+)\uE001/g;

/**
 * Removes empty-value markers together with their adjacent separators
 * (comma, dash, slash, pipe), collapses double spaces and trims stray
 * leading/trailing punctuation.
 */
export function cleanupFormatting(text: string): string {
	let result = text;

	// separator+marker / marker+separator pairs, for each separator family
	for (const sep of [',', '-', '/', '|']) {
		result = withoutSeparatorBeforeMarker(result, sep, EMPTY_MARKER);
		result = withoutMarkerBeforeSeparator(result, EMPTY_MARKER, sep);
	}

	// Any remaining markers, then whitespace/punctuation normalization
	result = result.replaceAll(EMPTY_MARKER, '');
	// NO whitespace collapse HERE.
	// CAUTION — this is NOT "the oracle does not collapse": BOTH oracles do
	// (frozen v7 parser_helper cleanup_formatting ends with /\s{2,}/ -> ' ' and
	// trim(); v6 class.pattern_replacer.php :101,108 has '/\s+/' -> ' ' and
	// trim()). The justification is EMPIRICAL: the values that reach this helper
	// on the mht2 corpus are substituted by diffusion_sql itself, and collapsing
	// them here diverged from v6's published bytes — removing it took
	// ref_publications_authors 24 -> 4 cells and typology_name 2 -> 0, with no
	// column regressing. Treat as a measured local deviation, not oracle parity;
	// re-measure before reusing this helper on another path.
	result = result.replace(/^\s*[,\-/|]\s*/, '');
	result = withoutTrailingSeparator(result);

	return result;
}

/** Index of the first non-`\s` character of `text` at or after `from`. */
function skipWhitespace(text: string, from: number): number {
	let index = from;
	while (index < text.length && isRegexWhitespace(text.charAt(index))) index += 1;
	return index;
}

/**
 * `text.replace(/\s*<sep>\s*<marker>/g, '')` for a one-character separator and
 * a literal marker holding neither whitespace nor the separator — linear (W3
 * ReDoS lint, G2 class: the runtime-built pattern retried `\s*` from every
 * whitespace of a long run). A match is a separator followed by whitespace and
 * the marker; it starts where the whitespace run before the separator does
 * (never before the previous match's end).
 */
export function withoutSeparatorBeforeMarker(text: string, sep: string, marker: string): string {
	let out = '';
	let from = 0;
	for (
		let at = text.indexOf(sep, from);
		at !== -1;
		at = text.indexOf(sep, Math.max(at + 1, from))
	) {
		const markerAt = skipWhitespace(text, at + 1);
		if (!text.startsWith(marker, markerAt)) continue;
		let start = at;
		while (start > from && isRegexWhitespace(text.charAt(start - 1))) start -= 1;
		out += text.slice(from, start);
		from = markerAt + marker.length;
	}
	return out + text.slice(from);
}

/**
 * The global replace of `<marker>\s*<sep>\s*` with '', same terms as
 * {@link withoutSeparatorBeforeMarker}: each marker occurrence, left to right,
 * followed by whitespace, the separator and the whitespace after it.
 */
export function withoutMarkerBeforeSeparator(text: string, marker: string, sep: string): string {
	let out = '';
	let from = 0;
	for (
		let at = text.indexOf(marker);
		at !== -1;
		at = text.indexOf(marker, Math.max(at + 1, from))
	) {
		const sepAt = skipWhitespace(text, at + marker.length);
		if (text.charAt(sepAt) !== sep) continue;
		out += text.slice(from, at);
		from = skipWhitespace(text, sepAt + 1);
	}
	return out + text.slice(from);
}

/**
 * `text` without a trailing `\s*[,\-/|]\s*` — the linear form of that `$`-anchored
 * regex, which retried `\s*` at every whitespace of an interior run: O(run²)
 * (W3 ReDoS lint). The separator is the last non-whitespace character; the
 * whitespace on both sides of it goes with it. No separator: `text` unchanged.
 */
export function withoutTrailingSeparator(text: string): string {
	const trimmed = trimEndRegexWhitespace(text);
	if (trimmed.length === 0 || !',-/|'.includes(trimmed.charAt(trimmed.length - 1))) return text;
	return trimEndRegexWhitespace(trimmed.slice(0, -1));
}
