/**
 * Runtime parsers — parser_text family.
 * Oracle: diffusion/api/v1/lib/parsers/parser_text.ts (behavior parity).
 *
 * default_join / text_format / map_value / v5_html — the text shaping layer.
 * Note the oracle contract preserved throughout: parsers that format rows emit
 * items whose value is string[] (one wrapped string per zip-row); the FINAL
 * collapse to a single string is a downstream plan step (the old engine's
 * auto-completion merge), not the parser's job.
 */

import { phpStripTags } from '../resolve/php_strip_tags.ts';
import { fieldOutputCharges } from './field_output_charge.ts';
import { stringifyValue } from './item_bridge.ts';
import { langViewsOf } from './lang_views.ts';
import { merge, replace } from './parser_helper.ts';
import { phpTrim } from './php_string.ts';
import { recordRowsOf, sharedLeafRecord, sharedReadPath } from './record_rows.ts';
import { recordSlotKey } from './record_slot.ts';
import type { ItemParserFn, ParserItem } from './types.ts';

// ---------------------------------------------------------------------------
// default_join — alias of merge(merge:'string')
// ---------------------------------------------------------------------------

/** Collapses all items into a single scalar string per lang (via merge). */
export const defaultJoin: ItemParserFn = (items, options, ctx) => {
	return merge(items, { ...options, merge: 'string' }, ctx);
};

// ---------------------------------------------------------------------------
// text_format — the ${placeholder} pattern processor
// ---------------------------------------------------------------------------

/**
 * Applies a pattern template ("${a}, ${b} / ${c}") to items keyed by their
 * source id. Three phases (oracle parser_text.ts:64-321):
 *
 * 1. LANG VIEWS — each language gets its own formatting pass over what it shows
 *    of every handle of every linked record: its own value, else the neutral, the
 *    main-language or any one (lang_views.ts). A neutral handle fills its
 *    placeholder in every translated row (RDA-889).
 * 2. ROWS — within a lang group, one row per linked record the values were READ from; values with
 *    no known relation pair by position and a single one repeats (record_rows.ts).
 * 3. PATTERN REPLACEMENT — each row runs through replace(), which cleans
 *    up separators around empty values.
 *
 * group_by_section_id:true additionally sub-groups by originating section so
 * each related record formats as a coherent unit; sections are joined with
 * records_separator (one output item per lang). Without a pattern the parser
 * falls back to default_join.
 *
 * BOUNDED BY WEIGHT (RDA-403, parser_map::custom's rule): a single value is repeated
 * in every row, so each formatted row is charged against the field's output ceiling as it is built
 * — in both modes, across every section of one LANGUAGE: a language is its own cell (RDA-613).
 */
export const textFormat: ItemParserFn = (items, options, ctx) => {
	if (!items || items.length === 0) return null;

	const pattern = options.pattern as string | undefined;
	if (!pattern) {
		return defaultJoin(items, options, ctx);
	}

	const groupBySectionId = options.group_by_section_id === true;
	const fieldsSep = (options.fields_separator as string) ?? ', ';
	const recordsSep = (options.records_separator as string) ?? ' | ';
	const charges = fieldOutputCharges(
		'parser_text::text_format',
		'a placeholder with one value is repeated once per value of another',
		ctx.fieldOutputMaxBytes,
	);

	const placeholderNames = placeholderNamesOf(pattern);
	/** The separator the grouped text puts before its next row: none before the first of all. */
	const separatorBytesBefore = (rowsInRecord: number, recordsDone: number): number => {
		if (rowsInRecord > 0) return Buffer.byteLength(fieldsSep, 'utf8');
		return recordsDone > 0 ? Buffer.byteLength(recordsSep, 'utf8') : 0;
	};

	// one identity for every language's rows (lang_views.ts, rule 4)
	const firstItem = items[0] as ParserItem;
	const leafStamp = sharedLeafRecord(items);
	const allResults: ParserItem[] = [];

	// Phase 1: one pass per published language
	for (const { lang, items: langItems } of langViewsOf(items, ctx.mainLang ?? null)) {
		const charge = charges(lang);
		if (groupBySectionId) {
			// Sub-group by linked record (section_tipo+section_id, record_slot.ts)
			// preserving insertion order, format each
			// section independently, then join sections with records_separator.
			const sectionGroups = new Map<string, ParserItem[]>();
			const sectionOrder: string[] = [];
			for (const item of langItems) {
				const skey = recordSlotKey(item);
				if (!sectionGroups.has(skey)) {
					sectionGroups.set(skey, []);
					sectionOrder.push(skey);
				}
				(sectionGroups.get(skey) as ParserItem[]).push(item);
			}

			const sectionStrings: string[] = [];
			for (const skey of sectionOrder) {
				const slotItems = sectionGroups.get(skey) as ParserItem[];
				const sectionParts: string[] = [];
				for (const { text } of formattedRows(pattern, placeholderNames, slotItems)) {
					charge(text, separatorBytesBefore(sectionParts.length, sectionStrings.length));
					sectionParts.push(text);
				}
				if (sectionParts.length > 0) {
					sectionStrings.push(sectionParts.join(fieldsSep));
				}
			}

			if (sectionStrings.length > 0) {
				allResults.push({
					id: null,
					value: [sectionStrings.join(recordsSep)],
					tipo: firstItem.tipo,
					lang,
					section_id: firstItem.section_id,
					section_tipo: firstItem.section_tipo,
					...leafStamp,
					...sharedReadPath(items),
				});
			}
		} else {
			// Standard mode: the rows of the whole lang group; one output item per row.
			for (const { text, ...readFrom } of formattedRows(pattern, placeholderNames, langItems)) {
				charge(text);
				allResults.push({
					id: null,
					value: [text],
					tipo: firstItem.tipo,
					lang,
					section_id: firstItem.section_id,
					section_tipo: firstItem.section_tipo,
					...leafStamp,
					...readFrom,
				});
			}
		}
	}

	return allResults.length > 0 ? allResults : null;
};

/** Unique placeholder names, in order of appearance in the pattern. */
function placeholderNamesOf(pattern: string): string[] {
	const names = [...pattern.matchAll(/\$\{([a-zA-Z0-9_]+)\}/g)].map((match) => match[1] as string);
	return [...new Set(names)];
}

/** One text of an item, null where a list value holds none. */
interface TextCell {
	text: string | null;
	item: ParserItem;
}

/** An item's texts: one per element of a list value. */
function textCellsOf(item: ParserItem): TextCell[] {
	const values: unknown[] = Array.isArray(item.value) ? item.value : [item.value];
	return values.map((entry) => ({
		text: entry === null || entry === undefined ? null : stringifyValue(entry),
		item,
	}));
}

/** The pattern filled once: its text, and the record all the row's values were read through. */
interface FormattedRow extends Pick<ParserItem, 'readPath'> {
	text: string;
}

/** The pattern filled once per row of the items (record_rows.ts); a row that comes out empty is none. */
function* formattedRows(
	pattern: string,
	names: readonly string[],
	items: readonly ParserItem[],
): Generator<FormattedRow> {
	for (const row of recordRowsOf(items, textCellsOf)) {
		const text = replace(
			pattern,
			names.map((name) => row.get(name)?.text),
		);
		if (text) yield { text, ...sharedReadPath([...row.values()].map(({ item }) => item)) };
	}
}

// ---------------------------------------------------------------------------
// map_value — dictionary substitution
// ---------------------------------------------------------------------------

/**
 * Maps each item's value through an options dictionary, shape
 * map: [{ [id]: { [rawValue]: mappedValue } }] — an id-scoped mapping wins,
 * otherwise the first mapping containing the raw value applies; unmapped
 * values pass through unchanged. Without a usable map → default_join.
 */
export const mapValue: ItemParserFn = (items, options, ctx) => {
	if (!items || items.length === 0) return null;

	const mapOptions = options.map as Record<string, Record<string, string>>[] | undefined;
	if (!mapOptions || !Array.isArray(mapOptions)) {
		return defaultJoin(items, options, ctx);
	}

	const result: ParserItem[] = [];

	for (const item of items) {
		const originalVal = stringifyValue(item.value);
		let mappedVal: string | null = null;

		for (const m of mapOptions) {
			// id-scoped mapping first (map key matches item.id)
			const idMapping = item.id !== null && item.id !== undefined ? m[String(item.id)] : undefined;
			if (idMapping && idMapping[originalVal] !== undefined) {
				mappedVal = idMapping[originalVal] as string;
				break;
			}
			// generic fallback: first mapping that knows the raw value
			for (const mapKey in m) {
				const mapping = m[mapKey];
				if (mapping && mapping[originalVal] !== undefined) {
					mappedVal = mapping[originalVal] as string;
					break;
				}
			}
			if (mappedVal !== null) break;
		}

		result.push({ ...item, value: mappedVal !== null ? mappedVal : originalVal });
	}

	return result.length > 0 ? result : null;
};

// ---------------------------------------------------------------------------
// v5_html — legacy <br> normalization for CKEditor/TinyMCE HTML
// ---------------------------------------------------------------------------

/**
 * Opt-in v5 normalization of already-entity-decoded editor HTML: empty
 * paragraphs removed, <p>…</p> converted to <br> flow, boundary <br> and
 * &nbsp; trimmed. Fans out over ALL items preserving each item's lang (a
 * multi-lang column must not collapse to the first language's value) and
 * keeps item.id so it can be chained before an id-referencing parser.
 */
export const v5Html: ItemParserFn = (items) => {
	if (!items || items.length === 0) return null;

	const out: ParserItem[] = [];
	for (const item of items) {
		const raw = item.value;
		if (raw === null || raw === undefined) continue;

		const value = cleanV5Html(String(raw));
		if (!value) continue;

		out.push({
			id: item.id ?? null,
			value,
			tipo: item.tipo,
			lang: item.lang,
			section_id: item.section_id,
			section_tipo: item.section_tipo,
			...sourceStampsOf(item),
		});
	}

	return out.length > 0 ? out : null;
};

// ---------------------------------------------------------------------------
// strip_html — the text of a value without its markup
// ---------------------------------------------------------------------------

/**
 * PHP strip_tags over every value, `keep` = the tag names that stay (v6's portal value
 * keeps `img`). Entities are left as stored; a value that ends up '' is dropped, one
 * that is only spaces is not, unless `trim: true` (WC-2026-12-24-diffusion-plain-text-values).
 */
export const stripHtml: ItemParserFn = (items, options) => {
	const keep = new Set((options.keep as string[] | undefined) ?? []);
	const out = items.flatMap((item) => {
		if (typeof item.value !== 'string') return [item];
		const stripped = phpStripTags(item.value, keep);
		const value = options.trim === true ? phpTrim(stripped) : stripped;
		return value === '' ? [] : [{ ...item, value }];
	});
	return out.length > 0 ? out : null;
};

/** What a value rewritten in place still says of its source (lang_views.ts). */
function sourceStampsOf({ leafRecord, readPath, picked }: ParserItem): Partial<ParserItem> {
	return {
		...(leafRecord === undefined ? {} : { leafRecord }),
		...(readPath === undefined ? {} : { readPath }),
		...(picked === undefined ? {} : { picked }),
	};
}

/** The 8-step v5 HTML normalization (oracle parser_text.ts:460-494). */
function cleanV5Html(input: string): string {
	let value = input;

	if (!value || phpTrim(value) === '') return '';

	// Remove empty paragraphs
	if (value === '<p></p>' || value === '<p> </p>') {
		value = '';
	}

	// <p> / <p style="…"> → <br>, strip </p>
	value = value.replace(/<p( style="[^"]*")?>/gi, '<br>');
	value = value.replace(/<\/p>/gi, '');

	// Remove one leading and one trailing <br /> / <br>
	if (value.startsWith('<br />')) value = value.slice('<br />'.length);
	else if (value.startsWith('<br>')) value = value.slice('<br>'.length);
	if (value.endsWith('<br />')) value = value.slice(0, -'<br />'.length);
	else if (value.endsWith('<br>')) value = value.slice(0, -'<br>'.length);

	// Trim boundary &nbsp; and whitespace
	return phpTrim(value.replace(/^&nbsp;|&nbsp;$/g, ''));
}
