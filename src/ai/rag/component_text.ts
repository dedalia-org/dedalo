/**
 * RAG text extraction — reads one component's clean, flat text for one record +
 * lang, READ-ONLY over the matrix (spec §8; Brick 2). This is the seam the
 * indexer uses in place of rag2's `@dedalo/components` `resolveGetValue`.
 *
 * ONE ITEM → TEXT RULE, for every reader (`componentItemTexts`: the embed groups,
 * the image context, the role reader). A literal is text by its model's flat
 * family, never by "is `.value` a string" alone: a date and an IRI carry no
 * `.value`, a number's is numeric, and reading only strings left them out of the
 * index with no trace (RDA-548). A locator is not text: its target's is.
 */

import {
	dateItemToValue,
	dateModeOf,
	resolvePeriodLabels,
} from '../../core/components/component_date/date_value.ts';
import { getFlatValueFamily } from '../../core/components/registry.ts';
import { isJsonObject } from '../../core/concepts/guards.ts';
import { readMatrixRecord } from '../../core/db/matrix.ts';
import { getModelByTipo, getNode } from '../../core/ontology/resolver.ts';
import { resolveComponentValue, shownItems } from '../../core/resolve/component_data.ts';
import { decodeHtmlSpecialChars, replaceHtmlTags } from '../../core/resolve/html_text.ts';
import { deleteMarks } from '../../core/resolve/tr_marks.ts';

/** Strip HTML tags + decode the common entities, then collapse whitespace. */
function htmlToPlainText(html: string): string {
	const blocks = html.replace(/<br\s*\/?>/gi, '\n').replace(/<\/(p|div|li|h[1-6]|tr)>/gi, '\n');
	// Tags → ' ' (linear twin of `/<[^>]+>/g`), then ONE entity pass: chained
	// replaces decoded `&amp;lt;` to `<` (CodeQL #7934), and an out-of-range
	// `&#…;` threw a RangeError out of fromCodePoint — it now stays verbatim.
	return decodeHtmlSpecialChars(replaceHtmlTags(blocks, ' ', true), {
		nbsp: ' ',
		numeric: true,
		ignoreCase: true,
	})
		.replace(/[ \t]+/g, ' ')
		.replace(/\n{3,}/g, '\n\n')
		.trim();
}

/** What a text keeps of its Dédalo marks: the chunker reads timecodes and page tags. */
export type MarkUse = 'strip' | 'chunker';

/**
 * A stored rich text as plain text: its inline marks (index, person, geo, note, draw,
 * svg, lang, reference) removed WITH their payloads before the tags are, so neither an
 * indexation nor a drawing enters the vector, the lexical index or a passage (RDA-563).
 */
function richTextToPlain(value: string, marks: MarkUse = 'strip'): string {
	const keep = marks === 'chunker';
	return htmlToPlainText(deleteMarks(value, { keepTimecodes: keep, keepPages: keep }));
}

/** A scalar as text, or null when `value` is not one. */
function scalarText(value: unknown, marks: MarkUse): string | null {
	if (typeof value === 'string') return richTextToPlain(value, marks);
	if (typeof value === 'number' && Number.isFinite(value)) return String(value);
	return null;
}

/** The items that are read by their model's family: neither a scalar, nor a locator. */
function isStructuredItem(item: unknown): item is Record<string, unknown> {
	return isJsonObject(item) && item.section_tipo === undefined;
}

/** One structured item's formatter for its component, or null when the model has no text form. */
async function structuredFormatter(
	componentTipo: string,
): Promise<((item: Record<string, unknown>) => string) | null> {
	const model = await getModelByTipo(componentTipo);
	const family = model === null ? undefined : getFlatValueFamily(model);
	if (family === 'iri') return (item) => (typeof item.iri === 'string' ? item.iri.trim() : '');
	if (family !== 'date') return null;
	const dateMode = dateModeOf((await getNode(componentTipo))?.properties);
	const periodLabels = dateMode === 'period' ? await resolvePeriodLabels() : undefined;
	return (item) => dateItemToValue(item, dateMode, { periodLabels }).trim();
}

/** The keys every stored item carries beside its data. */
const ITEM_FRAME_KEYS: ReadonlySet<string> = new Set(['id', 'lang', 'type']);

/** Whether an item holds anything beyond its frame (an emptied one does not). */
function holdsData(item: Record<string, unknown>): boolean {
	return Object.entries(item).some(
		([key, value]) => !ITEM_FRAME_KEYS.has(key) && value !== null && value !== undefined,
	);
}

/** What a component's items say as text; `unread` = items no text form covers. */
interface ItemTexts {
	texts: string[];
	unread: number;
}

/** The text of each item of one component's resolved value (the rule in the header). */
export async function componentItemTexts(
	componentTipo: string,
	items: readonly unknown[],
	marks: MarkUse = 'strip',
): Promise<ItemTexts> {
	const out: ItemTexts = { texts: [], unread: 0 };
	let formatter: Awaited<ReturnType<typeof structuredFormatter>> | undefined;
	const structuredText = async (item: Record<string, unknown>): Promise<string> => {
		if (formatter === undefined) formatter = await structuredFormatter(componentTipo);
		if (formatter !== null) return formatter(item);
		if (holdsData(item)) out.unread++;
		return '';
	};
	for (const item of items) {
		const scalar = scalarText(isJsonObject(item) ? item.value : item, marks);
		const text = scalar ?? (isStructuredItem(item) ? await structuredText(item) : '');
		if (text !== '') out.texts.push(text);
	}
	return out;
}

/**
 * Read one component's clean text for a record + lang. Reads the matrix record
 * from the given table (identifier-gated by readMatrixRecord), resolves the
 * component value with the language-fallback chain, and flattens to plain text.
 * Returns '' on any miss (absent record/column/value) — the indexer treats ''
 * as "prune this component".
 */
export async function readComponentText(input: {
	matrixTable: string;
	componentTipo: string;
	model: string;
	sectionTipo: string;
	sectionId: number;
	lang: string;
}): Promise<string> {
	const record = await readMatrixRecord(input.matrixTable, input.sectionTipo, input.sectionId);
	if (record === null) return '';
	const resolved = await resolveComponentValue(
		record,
		input.componentTipo,
		input.model,
		input.lang,
	);
	const items = shownItems(resolved);
	if (items === null || items.length === 0) return '';
	return (await componentItemTexts(input.componentTipo, items)).texts.join('\n').trim();
}

/** For the gates only. */
export const __test = { htmlToPlainText };
