/**
 * THE LINEAR TAG-MARK SCANNER — every server-side reader of the Dédalo
 * transcription marks (`[index-n-1-label-data:…:data]`, `[/index-…]`,
 * `[svg-…]`, `[person-…]`, `[note-…]` …) finds them HERE, never with its own
 * regex (RCD-02b, 2026-11-28).
 *
 * Why not a regex: PHP's grammar (TR::get_mark_pattern) ends every mark in a
 * lazy `-data:(.*?):data` payload. On an UNTERMINATED opener the lazy body
 * scans to the next line terminator (or the end) before giving up, and the
 * `g` iteration then retries at the next `[`: a single long line of openers is
 * O(n²) — 256 KB ≈ 1.4–4 s, a stored 2 MB transcription minutes of a frozen
 * event loop, on the tags widget, the indexation grid, a translation, a
 * subtitle build, a publication or the save-time locator law.
 *
 * The scanner gives the SAME matches as each family's regex (gate:
 * test/unit/tr_mark_scan_native.test.ts — every retired regex, verbatim, is the
 * oracle of a seeded differential fuzz) at O(n log n):
 *  - the HEAD (`[`, `/`, type, state letter, id) is a bounded sticky regex.
 *    The id is greedy and exact: a shorter digit run leaves a digit where the
 *    grammar needs `-` or `]`, so only the maximal run (≤ 6) can match;
 *  - the LABEL (`[^-]{0,22}`) is a bounded scan, its lengths tried in the
 *    regex's backtracking order (≤ 23 candidates);
 *  - the PAYLOAD end is the FIRST `:data]` at or after the payload start —
 *    a binary search over the closers collected ONCE per text — and no `\n`
 *    may come before it (a later closer would cross the same `\n`, so the
 *    first one decides). ONLY `\n` (owner 2026-12-13, "match PHP: only \n
 *    ends"): PHP PCRE's `.` — the grammar's origin, and what a PHP front-end
 *    reading a published text runs — refuses `\n` alone, so `\r`, U+2028 and
 *    U+2029 are payload bytes: every mark such a reader sees as live is a mark
 *    here too, and passes the same doors (the diffusion frontier above all).
 *    The retired JS regexes (`.` also refusing `\r` U+2028 U+2029) are the
 *    oracle with `.` read as `[^\n]`;
 *  - iteration is the `g`-regex one: candidates are the `[` positions, a failed
 *    attempt moves one char on, a match resumes at its end (non-overlapping).
 *
 * A multi-family door (deleteMarks, the babel wrap, the HTML render) keeps ONE
 * PASS PER FAMILY in its historical order: a combined pass would change which
 * of two overlapping marks wins — a behaviour change, not an optimisation.
 *
 * `tag_integrity.ts` is NOT built on this; its oracle is PHP PCRE too (`.`
 * excludes only `\n`), the same payload grammar since 2026-12-13.
 *
 * Pure: no imports, no module state (the sticky head regex of a shape is reset
 * before every use, synchronously).
 */

/** The payload delimiters of the grammar. */
const DATA_OPEN = '-data:';
const DATA_CLOSE = ':data]';
/** The grammar's label cap (`[^-]{0,22}`). */
const LABEL_MAX = 22;

/**
 * What follows the id, one of the five forms the grammar's families use:
 *  - `group`:            `(-label-data:payload:data)?]`  (index, page, reference)
 *  - `labelOptional`:    `(-label)?-data:payload:data]`  (svg, draw, geo, note, lang)
 *  - `labelRequired`:    `-label-data:payload:data]`     (person)
 *  - `bothOptional`:     `(-label)?(-data:payload:data)?]` (indexation-grid deleteMarks)
 *  - `labelThenOptional`: `-label(-data:payload:data)?]`  (grid person / lang)
 */
export type MarkTail =
	| 'group'
	| 'labelOptional'
	| 'labelRequired'
	| 'bothOptional'
	| 'labelThenOptional';

/** A declarative mark family. Every field mirrors one piece of the retired regex. */
export interface MarkShapeSpec {
	/** The type alternation, in order (`(index|geo|…)`). */
	readonly types: readonly string[];
	/** `\/` absent, `\/{0,1}` / `\/?`, or required. */
	readonly slash: 'none' | 'optional' | 'required';
	/** A fixed state letter (`index-d-…`); absent = `[a-z]`. */
	readonly state?: string;
	/** A fixed literal id; absent = `[0-9]{idMinDigits,6}`. */
	readonly id?: string;
	/** `0` only for person (`[0-9]{0,6}`); default 1. */
	readonly idMinDigits?: 0 | 1;
	readonly tail: MarkTail;
}

/** A compiled shape: the spec plus its bounded sticky head regex. */
export interface MarkShape extends MarkShapeSpec {
	readonly head: RegExp;
}

/** One mark found: its span and the grammar's captures (`undefined` = the group did not participate). */
export interface MarkMatch {
	readonly start: number;
	readonly end: number;
	/** The mark's own text (`text.slice(start, end)`). */
	readonly mark: string;
	readonly slash: boolean;
	readonly type: string;
	readonly state: string;
	readonly id: string;
	readonly label: string | undefined;
	readonly payload: string | undefined;
}

function escapeLiteral(value: string): string {
	return value.replace(/[.*+?^${}()|[\]\\/-]/g, '\\$&');
}

/** The slash piece of the head; `none` keeps an empty, always-participating group. */
const SLASH_SOURCE: Record<MarkShapeSpec['slash'], string> = {
	none: '(?<slash>)',
	optional: '(?<slash>\\/)?',
	required: '(?<slash>\\/)',
};

/** Compile a family's shape (its head regex is built once, here). */
export function markShape(spec: MarkShapeSpec): MarkShape {
	const types = spec.types.map(escapeLiteral).join('|');
	const state = spec.state === undefined ? '[a-z]' : escapeLiteral(spec.state);
	const id = spec.id === undefined ? `[0-9]{${spec.idMinDigits ?? 1},6}` : escapeLiteral(spec.id);
	const source = `\\[${SLASH_SOURCE[spec.slash]}(?<type>${types})-(?<state>${state})-(?<id>${id})`;
	return Object.freeze({ ...spec, head: new RegExp(source, 'y') });
}

// ---------------------------------------------------------------------------
// The per-text index: closers + line terminators, each collected once
// ---------------------------------------------------------------------------

/** Every `start` of `needle` in `text`, ascending (the needle must not overlap itself). */
export function positionsOf(text: string, needle: string): number[] {
	const positions: number[] = [];
	for (let at = text.indexOf(needle); at !== -1; at = text.indexOf(needle, at + needle.length)) {
		positions.push(at);
	}
	return positions;
}

/** The first element ≥ `from` of an ascending array, or -1 (binary search). */
export function firstAtOrAfter(sorted: readonly number[], from: number): number {
	let low = 0;
	let high = sorted.length;
	while (low < high) {
		const middle = (low + high) >>> 1;
		if ((sorted[middle] as number) < from) low = middle + 1;
		else high = middle;
	}
	return low < sorted.length ? (sorted[low] as number) : -1;
}

/** The INDEX of the last element ≤ `to` of an ascending array, or -1. */
export function lastIndexAtOrBefore(sorted: readonly number[], to: number): number {
	let low = 0;
	let high = sorted.length;
	while (low < high) {
		const middle = (low + high) >>> 1;
		if ((sorted[middle] as number) <= to) low = middle + 1;
		else high = middle;
	}
	return low - 1;
}

/** The one payload terminator: `\n` (PHP PCRE `.`, no `s` modifier). */
function isLineTerminator(code: number): boolean {
	return code === 10;
}

/** The positions PCRE `.` refuses (`\n` only), ascending. */
function lineTerminatorPositions(text: string): number[] {
	const positions: number[] = [];
	for (let at = 0; at < text.length; at++) {
		if (isLineTerminator(text.charCodeAt(at))) positions.push(at);
	}
	return positions;
}

/** One text's scan index. Terminators are collected on first need only. */
export interface MarkIndex {
	readonly text: string;
	readonly closers: readonly number[];
	terminators(): readonly number[];
}

/** Build the index of `text` (O(n)). */
export function createMarkIndex(text: string): MarkIndex {
	const closers = text.includes(DATA_CLOSE) ? positionsOf(text, DATA_CLOSE) : [];
	let terminators: number[] | null = null;
	return {
		text,
		closers,
		terminators() {
			terminators ??= lineTerminatorPositions(text);
			return terminators;
		},
	};
}

/** End (exclusive) of the line holding `from`: the first terminator ≥ `from`, else the text length. */
export function lineEndFrom(index: MarkIndex, from: number): number {
	const terminator = firstAtOrAfter(index.terminators(), from);
	return terminator === -1 ? index.text.length : terminator;
}

// ---------------------------------------------------------------------------
// The tail pieces, in the regex's backtracking order
// ---------------------------------------------------------------------------

interface Tail {
	end: number;
	label?: string;
	payload?: string;
}

/** `-data:(.*?):data\]` at `at`: the FIRST closer ≥ the payload start, no terminator before it. */
function payloadAt(index: MarkIndex, at: number): Tail | null {
	if (!index.text.startsWith(DATA_OPEN, at)) return null;
	const from = at + DATA_OPEN.length;
	const closer = firstAtOrAfter(index.closers, from);
	if (closer === -1) return null;
	const terminator = firstAtOrAfter(index.terminators(), from);
	if (terminator !== -1 && terminator < closer) return null;
	return { end: closer + DATA_CLOSE.length, payload: index.text.slice(from, closer) };
}

/** A bare `]` at `at`. */
function bareAt(index: MarkIndex, at: number): Tail | null {
	return index.text[at] === ']' ? { end: at + 1 } : null;
}

/** `(-data:…:data)?\]` at `at`: the payload first (greedy `?`), then the bare `]`. */
function payloadOrBareAt(index: MarkIndex, at: number): Tail | null {
	return payloadAt(index, at) ?? bareAt(index, at);
}

/** End of the dash-free run from `from`, scanning at most one char past the label cap. */
function labelRunEnd(text: string, from: number): number {
	const limit = Math.min(text.length, from + LABEL_MAX + 1);
	let cursor = from;
	while (cursor < limit && text[cursor] !== '-') cursor++;
	return cursor;
}

/**
 * `-([^-]{0,22})` at `at`, then `rest`: label lengths longest first (greedy).
 * A length shorter than the dash-free run leaves a label char next, which only
 * `]` (a bare close — `[^-]` admits it) can follow; every other is skipped.
 */
function labelledAt(index: MarkIndex, at: number, rest: TailReader): Tail | null {
	const { text } = index;
	if (text[at] !== '-') return null;
	const run = labelRunEnd(text, at + 1) - (at + 1);
	for (let length = Math.min(run, LABEL_MAX); length >= 0; length--) {
		const end = at + 1 + length;
		if (length !== run && text[end] !== ']') continue;
		const tail = rest(index, end);
		if (tail !== null) return { ...tail, label: text.slice(at + 1, end) };
	}
	return null;
}

type TailReader = (index: MarkIndex, at: number) => Tail | null;

/** The tail after the id, per the shape's form (each alternative in the regex's order). */
const TAIL_READERS: Readonly<Record<MarkTail, TailReader>> = Object.freeze({
	group: (index, at) => labelledAt(index, at, payloadAt) ?? bareAt(index, at),
	labelOptional: (index, at) => labelledAt(index, at, payloadAt) ?? payloadAt(index, at),
	labelRequired: (index, at) => labelledAt(index, at, payloadAt),
	bothOptional: (index, at) => labelledAt(index, at, payloadOrBareAt) ?? payloadOrBareAt(index, at),
	labelThenOptional: (index, at) => labelledAt(index, at, payloadOrBareAt),
});

/** A named head capture; a group that did not participate reads ''. */
function headGroup(head: RegExpExecArray, name: string): string {
	return head.groups?.[name] ?? '';
}

/** The shape's mark starting exactly at `at` (the regex's first success there), or null. */
export function markAt(index: MarkIndex, at: number, shape: MarkShape): MarkMatch | null {
	shape.head.lastIndex = at;
	const head = shape.head.exec(index.text);
	if (head === null) return null;
	const tail = TAIL_READERS[shape.tail](index, shape.head.lastIndex);
	if (tail === null) return null;
	return {
		start: at,
		end: tail.end,
		mark: index.text.slice(at, tail.end),
		slash: headGroup(head, 'slash') !== '',
		type: headGroup(head, 'type'),
		state: headGroup(head, 'state'),
		id: headGroup(head, 'id'),
		label: tail.label,
		payload: tail.payload,
	};
}

// ---------------------------------------------------------------------------
// The `g`-regex doors
// ---------------------------------------------------------------------------

/** Visit every non-overlapping match, left to right (`matchAll` / `g` replace order). */
function eachMark(text: string, shape: MarkShape, visit: (match: MarkMatch) => void): void {
	let at = text.indexOf('[');
	if (at === -1) return;
	const index = createMarkIndex(text);
	while (at !== -1) {
		const match = markAt(index, at, shape);
		if (match === null) {
			at = text.indexOf('[', at + 1);
			continue;
		}
		visit(match);
		at = text.indexOf('[', match.end);
	}
}

/** Every match of the shape in `text` (the retired `text.matchAll(pattern)`). */
export function scanMarks(text: string, shape: MarkShape): MarkMatch[] {
	const matches: MarkMatch[] = [];
	eachMark(text, shape, (match) => matches.push(match));
	return matches;
}

/** `text.replace(pattern, fn)` over the shape's matches. */
export function replaceMarks(
	text: string,
	shape: MarkShape,
	replacer: (match: MarkMatch) => string,
): string {
	const parts: string[] = [];
	let kept = 0;
	eachMark(text, shape, (match) => {
		parts.push(text.slice(kept, match.start), replacer(match));
		kept = match.end;
	});
	if (kept === 0 && parts.length === 0) return text;
	parts.push(text.slice(kept));
	return parts.join('');
}

/** `text.replace(pattern, '')`: the text without the shape's marks. */
export function stripMarks(text: string, shape: MarkShape): string {
	return replaceMarks(text, shape, () => '');
}
