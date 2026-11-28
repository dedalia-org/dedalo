/**
 * THE EXPORT TEXT-CELL CLEANUP — a byte port of PHP
 * export_tabulator::clean_text_value (tools/tool_export/class.export_tabulator
 * .php :1007-1034; WC-2026-11-12-export-text-cell-clean), preceded by ONE
 * deliberate divergence: the text_area TAG MARKS are stripped to plain text
 * (owner C43 2026-11-13, WC-2026-11-13-export-tag-marks-plain-text).
 *
 * The rich-text editor stores paragraphs and escaped entities
 * (`<p>a &amp; b</p><p>c</p>`); an exported cell is read as plain text
 * (CSV/TSV/XLSX/ODS/HTML files, the NDJSON download, the preview). The cleanup:
 *   - strips every text_area tag MARK (`[index-n-58-label]`, `[/index-n-58]`,
 *     `[TC_00:01:02_TC]`, `[person-a-7-JD]`, `[geo-…]`, `[page-…]`, `[note-…]`,
 *     `[lang-…]`, `[draw-…]`, `[svg-…-data:{…}:data]`) — PHP's atom rendered
 *     each one as an `<img>` badge (TR::add_tag_img_on_the_fly), markup a
 *     spreadsheet cell cannot show; the mark is a pointer into the record's
 *     indexation, not text, so plain text is the text WITHOUT it. Only the
 *     grammar's own shapes are stripped (tag_grammar.ts); a bracketed word that
 *     is not a mark (`[1]`, `[sic]`) is text and stays;
 *   - short-circuits when the value holds no `<` and no `&`;
 *   - turns every `</p><p>` into a line break, then strips ONE leading `<p>` and
 *     ONE trailing `</p>` — PCRE `$` without the D flag, so `</p>` just before a
 *     single trailing newline is the "end" too;
 *   - decodes the 11-entity legacy map in ONE pass (PHP strtr: `&amp;lt;` →
 *     `&lt;`, never `<`). Anything outside the map is kept — it is not
 *     html_entity_decode, and not a sanitizer: other markup stays.
 *
 * Its ONE caller is the tabulator (grid.ts), on every non-raw value / grid_value
 * cell: the cleanup runs on the JOINED cell, never per atom (PHP), so a
 * multi-item text keeps its inner `</p>, <p>`. dedalo_raw is never cleaned, and
 * neither is any interactive reader (PHP: the tabulator only).
 * Gate: test/unit/export_clean_text.test.ts (+ tool_export_coverage_native).
 * The entity decode lives in the html_text home (html_text_tripwire).
 */

import { decodeLegacyClientEntities } from '../../core/resolve/html_text.ts';

/** The leading paragraph opener (PCRE `/^<p>/`, no m flag). */
const LEADING_P = /^<p>/;
/** The trailing paragraph closer (PCRE `/<\/p>$/`: `$` also before ONE final \n). */
const TRAILING_P = /<\/p>(?=\n?$)/;

/**
 * EVERY in-text tag mark of the text_area grammar (tag_grammar.ts RE_TC,
 * RE_INDEX … RE_DRAW and the `svg` locator mark of dataMarkerPattern), as ONE
 * global alternation over the FULL in-text form — state letter, numeric id, the
 * optional `-label` (up to 22 chars, no `-`) and the optional `-data:…:data`
 * payload (lazy to the FIRST `:data]`, newlines included: a draw's paper data
 * spans lines). `person` allows an empty id and REQUIRES its label (RE_PERSON);
 * `index` alone has the closing `/` form. Nothing else is a mark: the
 * alternation names the eight types, so `[1]` / `[sic]` / a JSON array never
 * match.
 */
//
// LINEAR BY CONSTRUCTION (RCD-02, 2026-11-28). The grammar above was once ONE
// regex whose lazy `-data:[\s\S]*?:data` payload made every unterminated
// `[index-a-1-data:` opener scan to the end of the text: O(n²), a 1 MB stored
// value froze the event loop for ~20 s per export. The matcher below gives the
// SAME matches (gate: export_clean_text.test.ts differential fuzz against that
// regex, kept there as the oracle) without a payload scan per opener: the HEAD
// (type, state, id) is a bounded sticky regex, the label a bounded scan, and
// the payload end is the first `:data]` at or after the payload start, found
// by binary search over the closers collected in ONE pass.

/** The bounded mark head: TC whole, or `type-state-id` (person: id may be empty). */
const MARK_HEAD =
	/\[(?:(TC_[0-9]{1,2}:[0-9]{1,2}:[0-9]{1,2}(?:\.[0-9]{1,3})?_TC)|(?:\/?index|geo|page|note|lang|draw|svg)-[a-z]-[0-9]{1,6}|(person)-[a-z]-[0-9]{0,6})/y;
const LABEL_MAX = 22;
const DATA_OPEN = '-data:';
const DATA_CLOSE = ':data]';

/** Every `:data]` start, ascending (the closer cannot overlap itself). */
function closerPositions(text: string): number[] {
	const positions: number[] = [];
	for (
		let at = text.indexOf(DATA_CLOSE);
		at !== -1;
		at = text.indexOf(DATA_CLOSE, at + DATA_CLOSE.length)
	) {
		positions.push(at);
	}
	return positions;
}

/** The first closer start ≥ `from`, or -1 (binary search). */
function firstCloserFrom(closers: number[], from: number): number {
	let low = 0;
	let high = closers.length;
	while (low < high) {
		const middle = (low + high) >> 1;
		if ((closers[middle] as number) < from) low = middle + 1;
		else high = middle;
	}
	return low < closers.length ? (closers[low] as number) : -1;
}

/** End (exclusive) of `-data:…:data]` or `]` at `at`, the regex's order: payload first. */
function tailEnd(text: string, at: number, closers: number[]): number {
	if (text.startsWith(DATA_OPEN, at)) {
		const closer = firstCloserFrom(closers, at + DATA_OPEN.length);
		if (closer !== -1) return closer + DATA_CLOSE.length;
	}
	return text[at] === ']' ? at + 1 : -1;
}

/** End of the greedy label run `-[^-\]]{0,22}` starting at `at` (text[at] === '-'). */
function labelEnd(text: string, at: number): number {
	let end = at + 1;
	const limit = Math.min(text.length, end + LABEL_MAX);
	while (end < limit && text[end] !== '-' && text[end] !== ']') end++;
	return end;
}

/**
 * End (exclusive) of the mark starting at `start`, or -1. Mirrors the regex's
 * backtracking: the label greedy first (a SHORTER label is always followed by
 * a label char, never by `-` or `]`, so it never matches), then — label
 * optional except for person — no label.
 */
function markEnd(text: string, start: number, closers: number[]): number {
	MARK_HEAD.lastIndex = start;
	const head = MARK_HEAD.exec(text);
	if (head === null) return -1;
	const afterHead = MARK_HEAD.lastIndex;
	if (head[1] !== undefined) return text[afterHead] === ']' ? afterHead + 1 : -1;
	if (text[afterHead] === '-') {
		const withLabel = tailEnd(text, labelEnd(text, afterHead), closers);
		if (withLabel !== -1) return withLabel;
	}
	if (head[2] !== undefined) return -1; // person: the label is required
	return tailEnd(text, afterHead, closers);
}

/**
 * The text WITHOUT its tag marks (owner C43 2026-11-13). The mark is removed
 * and nothing else: the surrounding characters are kept as stored (two spaces
 * around a removed mark stay two spaces — the cleanup is not a re-flow).
 * Short-circuits on a text with no `[`. Left-to-right, non-overlapping (the
 * `g`-regex replace semantics).
 */
export function stripTagMarks(value: string): string {
	let open = value.indexOf('[');
	if (open === -1) return value;
	const closers = value.includes(DATA_CLOSE) ? closerPositions(value) : [];
	const parts: string[] = [];
	let kept = 0;
	while (open !== -1) {
		const end = markEnd(value, open, closers);
		if (end === -1) {
			open = value.indexOf('[', open + 1);
			continue;
		}
		parts.push(value.slice(kept, open));
		kept = end;
		open = value.indexOf('[', end);
	}
	parts.push(value.slice(kept));
	return parts.join('');
}

/**
 * PHP export_tabulator::clean_text_value — plain text out of an exported cell,
 * the tag marks stripped first (TS; PHP's atoms carried them as `<img>`).
 */
export function cleanTextValue(value: string): string {
	const text = stripTagMarks(value);
	if (text === '' || (!text.includes('<') && !text.includes('&'))) return text;
	const unwrapped = text.split('</p><p>').join('\n').replace(LEADING_P, '').replace(TRAILING_P, '');
	return decodeLegacyClientEntities(unwrapped);
}
