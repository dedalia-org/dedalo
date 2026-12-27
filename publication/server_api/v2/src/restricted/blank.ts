/**
 * BLANKING the restricted passages of ONE text (RESTRICTED_TERMS; the policy and its limits are
 * in ./passages.ts and the manual, security.md → Restricted passages).
 *
 * A passage is what stands between `[index-<state>-<id>…]` and `[/index-<state>-<id>…]`. Every
 * character of a restricted one is replaced, and the text keeps its LENGTH, so an offset
 * (`position`), a page and a time code read on it mean what they meant:
 *   - `[TC_…_TC]` and `[page-…]` marks stay whole: the timeline and the pages go on;
 *   - other passages' index marks stay, their label and data — words about the passage — as spaces,
 *     so a tag nested in or crossing the passage is still found;
 *   - a known HTML tag stays without its attributes, so the markup around stays balanced;
 *   - every other run becomes ` *** ` (API v1's sign) and spaces, of as many SPOKEN characters: the
 *     markup it held becomes an empty tag, or the time codes of the words after it would move.
 *
 * FAIL CLOSED on a text whose marks do not pair: an opening mark with no closing one hides the
 * text to its end, a closing mark with no opening one hides it from the start (or from the last
 * closing one). Overlapping and nested passages are one: the union of the spans is hidden.
 */

import {
	DEDALO_MARK_PATTERN,
	HTML_ENTITY_PATTERN,
	HTML_TAG_PATTERN,
	MARK_DATA_MAX_CHARS,
} from '../constants';
import { PieceJoiner } from '../utils/piece-joiner';
import { codePoints, markScanText } from '../utils/timecode';

/** Which tag numbers of a text are restricted. */
export type TagTest = (tagId: number) => boolean;

interface Span {
	readonly start: number;
	readonly end: number;
}

/**
 * The start of an index mark, read as a reader ends up seeing it: the bracket and the slash may be
 * stored as character references (`&#91;`) or JSON escapes (`\u005b`, `[\/index-…`). Never
 * the whole mark: one whose label or data is longer than the grammar allows is still a mark HERE.
 */
const INDEX_MARK_START =
	/(?:\[|\\u005b|&(?:amp;)*(?:#0*91|#x0*5b|lbrack|lsqb);?)(\\?\/|\\u002f|&(?:amp;)*(?:#0*47|#x0*2f|sol);?)?index-[a-z]-(\d+)/gi;

/** `text` with every restricted passage blanked; the same string when it holds none. */
export function blankPassages(text: string, isRestricted: TagTest): string {
	if (!/index-/i.test(text)) return text;
	const scan = markScanText(text, true);
	const spans = restrictedSpans(scan, isRestricted);
	if (spans.length === 0) return text;
	const out = new PieceJoiner();
	let cursor = 0;
	for (const { start, end } of merged(spans)) {
		out.push(text.slice(cursor, start));
		blankSpan(scan.slice(start, end), text.slice(start, end), out);
		cursor = end;
	}
	out.push(text.slice(cursor));
	return out.join();
}

/** Where one tag stands while the marks are read in order: open since `open`, or closed at `closed`. */
interface TagState {
	open: number | null;
	closed: number;
}

/** One index mark of a restricted tag, where it starts and how much of it INDEX_MARK_START read. */
interface RestrictedMark {
	readonly tagId: number;
	readonly closing: boolean;
	readonly index: number;
	readonly length: number;
}

function* restrictedMarksOf(scan: string, isRestricted: TagTest): Generator<RestrictedMark> {
	for (const mark of scan.matchAll(INDEX_MARK_START)) {
		const tagId = Number(mark[2]);
		if (!isRestricted(tagId)) continue;
		yield { tagId, closing: mark[1] !== undefined, index: mark.index, length: mark[0].length };
	}
}

/** How many marks of restricted tags `text` holds, and whether each passage opens and closes in it. */
export function restrictedMarks(
	text: string,
	isRestricted: TagTest,
): { count: number; paired: boolean } {
	const open = new Set<number>();
	let count = 0;
	let paired = true;
	for (const { tagId, closing } of restrictedMarksOf(text, isRestricted)) {
		count++;
		if (!closing) open.add(tagId);
		else if (!open.delete(tagId)) paired = false;
	}
	return { count, paired: paired && open.size === 0 };
}

/** The spans of every restricted tag, its marks included; they may overlap. */
function restrictedSpans(scan: string, isRestricted: TagTest): Span[] {
	const states = new Map<number, TagState>();
	const spans: Span[] = [];
	const ends = new MarkEnds(scan);
	for (const { tagId, closing, index, length } of restrictedMarksOf(scan, isRestricted)) {
		const state = states.get(tagId) ?? { open: null, closed: 0 };
		states.set(tagId, state);
		if (closing) spans.push(closePassage(state, index, ends.of(index, length)));
		else state.open ??= index;
	}
	for (const { open } of states.values()) {
		if (open !== null) spans.push({ start: open, end: scan.length });
	}
	return spans;
}

/** The passage a closing mark ends: from its opening mark, else from the last place it was closed. */
function closePassage(state: TagState, start: number, end: number): Span {
	const from = Math.min(state.open ?? state.closed, start);
	state.open = null;
	state.closed = end;
	return { start: from, end };
}

/** The bracket that closes a mark, as it may be stored. */
const CLOSING_BRACKET = '(?:\\]|&(?:amp;)*(?:#0*93|#x0*5d|rbrack|rsqb);)';

/**
 * The first match of a pattern at or after a place, for places asked in text order: the search goes
 * on from its last match and reads the text once, however many places ask.
 */
class ForwardSearch {
	private readonly pattern: RegExp;
	private found: Span = { start: -1, end: -1 };
	constructor(
		source: string,
		private readonly text: string,
	) {
		this.pattern = new RegExp(source, 'gi');
	}

	/** A match standing at the end of the text when there is none. */
	from(place: number): Span {
		if (this.found.start < place) {
			this.pattern.lastIndex = place;
			const match = this.pattern.exec(this.text);
			this.found =
				match === null
					? { start: Number.POSITIVE_INFINITY, end: this.text.length }
					: { start: match.index, end: match.index + match[0].length };
		}
		return this.found;
	}
}

/** Where the marks of one text end, asked in text order. */
class MarkEnds {
	private readonly brackets: ForwardSearch;
	private readonly openers: ForwardSearch;
	private readonly dataEnds: ForwardSearch;
	constructor(private readonly scan: string) {
		this.brackets = new ForwardSearch(CLOSING_BRACKET, scan);
		// `d` or `_`: markScanText neutralises the opener of a payload that never ends.
		this.openers = new ForwardSearch('-[d_]ata:', scan);
		this.dataEnds = new ForwardSearch(`:data${CLOSING_BRACKET}`, scan);
	}

	/** Just past the mark at `start`: the whole mark when the grammar reads it, else `loose`. */
	of(start: number, recognised: number): number {
		const whole = new RegExp(DEDALO_MARK_PATTERN.source, 'iy');
		whole.lastIndex = start;
		const match = whole.exec(this.scan);
		return match === null ? this.loose(start + recognised) : start + match[0].length;
	}

	/**
	 * The end of a mark outside the grammar (an encoded bracket, a label or data too long): its first
	 * closing bracket, or past its data when it carries some; the end of the text when it has none.
	 */
	private loose(from: number): number {
		const bracket = this.brackets.from(from);
		return this.openers.from(from).start < bracket.end ? this.dataEnds.from(from).end : bracket.end;
	}
}

/** The union of the spans, in text order. */
function merged(spans: readonly Span[]): Span[] {
	const out: { start: number; end: number }[] = [];
	for (const span of [...spans].sort((a, b) => a.start - b.start)) {
		const last = out.at(-1);
		if (last !== undefined && span.start <= last.end) last.end = Math.max(last.end, span.end);
		else out.push({ ...span });
	}
	return out;
}

/** What the timeline does not count character by character (utils/timecode.ts MARKUP_SOURCE), in its order. */
const TOKEN_SOURCE = `(${DEDALO_MARK_PATTERN.source})|(${HTML_TAG_PATTERN.source})|(${HTML_ENTITY_PATTERN.source})`;

/**
 * One span: its kept tokens, and between two of them one run. A run is blanked WHOLE — how much of
 * it was speech and how much markup, never which stood where — into as many spoken characters and as
 * many that the timeline does not count (utils/timecode.ts): the words after it keep their moment.
 * `scan` addresses the same characters as `text` (markScanText).
 */
function blankSpan(scan: string, text: string, out: PieceJoiner): void {
	let run = emptyRun();
	let cursor = 0;
	for (const token of scan.matchAll(new RegExp(TOKEN_SOURCE, 'gi'))) {
		addText(run, text.slice(cursor, token.index));
		cursor = token.index + token[0].length;
		const kept = keptToken(token);
		if (kept === null) {
			addToken(run, token);
			continue;
		}
		out.push(blankRun(run));
		out.push(kept);
		run = emptyRun();
	}
	addText(run, text.slice(cursor));
	out.push(blankRun(run));
}

/** What stands between two kept tokens: characters the timeline counts, units it does not, and whether there was a word. */
interface Run {
	spoken: number;
	silent: number;
	words: boolean;
}

const emptyRun = (): Run => ({ spoken: 0, silent: 0, words: false });

function addText(run: Run, text: string): void {
	const spoken = codePoints(text, 0, text.length);
	run.spoken += spoken;
	run.silent += text.length - spoken;
	run.words ||= text.trim() !== '';
}

/** A token that goes: an entity is one spoken character, any other none. */
function addToken(run: Run, token: RegExpExecArray): void {
	const spoken = token[3] === undefined ? 0 : 1;
	run.spoken += spoken;
	run.silent += token[0].length - spoken;
	run.words ||= spoken === 1;
}

function blankRun(run: Run): string {
	const { spoken, silent, words } = run;
	if (silent > spoken || silent > 2) return silentRun(run);
	return blankWords(spoken - silent, words) + WIDE_STAR.repeat(silent);
}

/** One character, two units. */
const WIDE_STAR = '\u{1F7B6}';

/** References of 4, 5 and 6 units, each one character spoken: a tab, and a star. */
const SHORT_REFERENCES = ['&#9;', '&#42;', '&#042;'];

/** A run with more silent units than a wide character takes: a tag, or a reference where a tag is too long. */
function silentRun({ spoken, silent, words }: Run): string {
	if (silent >= MIN_TAG_UNITS) return blankWords(spoken, words) + silence(silent);
	if (spoken === 0) return silent === 3 ? '<x>' : `${'<x'.padEnd(silent - 2)}/>`;
	// Three units for one character: only a text that was not well formed itself holds them.
	return blankWords(spoken - 1, words) + (SHORT_REFERENCES[silent - 3] ?? '&x;');
}

/** `***` where there was something to read, spaces for the rest. */
function blankWords(length: number, words: boolean): string {
	if (!words) return ' '.repeat(length);
	return length < 5 ? '*'.repeat(length) : ' *** '.padEnd(length);
}

/** `<wbr/>`: well formed, and nothing in a browser but a place where a line may break. */
const MIN_TAG_UNITS = 6;
/** The longest tag HTML_TAG_PATTERN reads. */
const MAX_TAG_UNITS = 1027;

/** `length` (MIN_TAG_UNITS or more) units that show nothing and are not speech. */
function silence(length: number): string {
	let left = length;
	let out = '';
	while (left > 0) {
		// Never a rest too short for a tag of its own.
		const size = left <= MAX_TAG_UNITS ? left : Math.min(MAX_TAG_UNITS, left - MIN_TAG_UNITS);
		out += `${'<wbr'.padEnd(size - 2)}/>`;
		left -= size;
	}
	return out;
}

/** A token that stays, as long as it was; null for one that goes with the words. */
function keptToken([token, mark, tag]: RegExpExecArray): string | null {
	if (mark !== undefined) return bareMark(mark);
	return tag === undefined ? null : bareTag(token);
}

/** A mark inside a restricted passage: time codes and pages whole, an index mark without its words, any other gone. */
function bareMark(mark: string): string | null {
	if (/^\[(?:TC_|page-[a-z]-\d+\])/i.test(mark)) return mark;
	const short = /^\[\/?(?:index|page)-[a-z]-\d+/i.exec(mark);
	return short === null ? null : `${short[0]}${blankMarkWords(mark.length - short[0].length - 1)}]`;
}

/** The longest `-data:…:data` of a mark. */
const MAX_DATA_UNITS = MARK_DATA_MAX_CHARS + '-data::data'.length;
/** The longest `-label` of a mark. */
const MAX_LABEL_UNITS = 23;

/** A label, and data where the mark had more than a label holds, of spaces: the mark stays one mark. */
function blankMarkWords(length: number): string {
	if (length <= MAX_LABEL_UNITS) return length === 0 ? '' : '-'.padEnd(length);
	const data = Math.min(length, MAX_DATA_UNITS);
	return `${blankMarkWords(length - data)}-data:${' '.repeat(data - '-data::data'.length)}:data`;
}

/** The tags a rich text is written with. Any other `<word …>` may be words of the witness: it goes. */
const RICH_TEXT_TAGS: ReadonlySet<string> = new Set(
	'a b blockquote br code div em figure figcaption h1 h2 h3 h4 h5 h6 hr i img li mark ol p pre s small span strong sub sup table tbody td tfoot th thead tr u ul'.split(
		' ',
	),
);

/** `<p class="x">` → `<p          >`; a closing tag as it is. */
function bareTag(tag: string): string | null {
	const name = /^<\/?([a-z][a-z0-9]*)(?=[\s/>])/i.exec(tag);
	if (name === null || !RICH_TEXT_TAGS.has((name[1] as string).toLowerCase())) return null;
	const end = tag.endsWith('/>') ? '/>' : '>';
	return `${name[0].padEnd(tag.length - end.length)}${end}`;
}
