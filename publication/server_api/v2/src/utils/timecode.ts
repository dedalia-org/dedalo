/**
 * THE TRANSCRIPTION TIMELINE — the ONE place v2 turns a character position of a published
 * transcription into a moment of its video, and a text fragment into a media window
 * (`<video>?vbegin=<tc_in>&vend=<tc_out>`, its posterframe and its windowed subtitles). Every fragment that carries a
 * clip URL is built here: the free-search av-fragments (search.service) and the indexation
 * fragment (av-indexation.service).
 *
 * The data. A Dédalo transcription is one text carrying inline POINT marks
 * `[TC_HH:MM:SS.mmm_TC]` — "the speech at this character is at this second" — dropped by
 * the transcriber every so often, not around every sentence. Between two marks nothing
 * says when a word was spoken, so a fragment that starts or ends between marks (a free
 * search hit: always) needs an ESTIMATE. (v2 once read an invented `[tc-in-out]` span
 * grammar no producer writes, so every real clip came back as 0–0.)
 *
 * The estimate (TODO-105). Linear interpolation over SPOKEN characters between the two
 * marks around the position: `prev.seconds + spoken(prev → position) × rate`, where `rate`
 * is the segment's own seconds-per-spoken-character. This is the v1 OptimizeTC idea
 * (`src/core/resolve/optimize_tc.ts` keeps v1's exact algorithm for the back office) with
 * its accuracy defects removed — a deliberate divergence, WC-2026-12-07-publication-api-v2-
 * timecode-estimate:
 *   - characters are SPOKEN characters: other marks (`[index-…]`, `[page-…]`, `[note-…]`…),
 *     HTML tags and entities take no speaking time, so they are not counted (v1 counted
 *     every byte of an index tag's label/data as speech);
 *   - characters are code points, not UTF-16 units;
 *   - no 55-character snap to a neighbouring mark — the interpolation is already exact AT
 *     a mark, and the snap moved positions up to 55 characters (~3 s of speech) off;
 *   - marks are located where they are, never re-found by value (a repeated time code
 *     resolved to its first occurrence in v1);
 *   - outside the marked stretch (before the first mark / after the last) the record's OWN
 *     average rate extrapolates, instead of pinning to the nearest mark.
 * The window is then widened to whole seconds — `floor(in)`, `ceil(out)`, the v1 wire
 * shape — so an estimate never cuts the first or the last word.
 *
 * Positions are first moved OUT of any markup they fall inside (an excerpt boundary is
 * markup-blind and often lands mid `[index-…-data:…:data]` tag): a half tag no longer
 * matches the grammar and would count as speech.
 *
 * Bounded (RCZ-193) — every door walks the WHOLE transcription (an AV record is not cut at
 * MAX_SCAN_LENGTH: the speaking rate and an indexation tag can sit anywhere), so the bound is per
 * TEXT, linear in CPU and a small constant in heap, whatever the markup density:
 *   - nothing keeps an object per match: scans stream (one live match), marks live in typed
 *     arrays (16 bytes a mark), and a text the doors rebuild is joined in bounded batches;
 *   - the timeline keeps no span or per-span anchor: ONE pass records a spoken-character
 *     CHECKPOINT every CHECKPOINT_UNITS of text, at a position outside markup, and a lookup
 *     re-scans at most one checkpoint gap (plus one mark's length) from the checkpoint before it.
 * Gate: tests/av-heap.test.ts (peak heap per door, per character of text).
 */

import { config } from '../config';
import {
	DEDALO_MARK_PATTERN,
	HTML_ENTITY_PATTERN,
	HTML_TAG_PATTERN,
	MARK_DATA_MAX_CHARS,
	TC_TAG_PATTERN,
} from '../constants';

const DATA_OPENER = '-data:';

/**
 * A text rebuilt from many pieces, joined in batches: a flat array of every piece is one object
 * per piece (a dense markup run is millions), so pieces are joined into a chunk every
 * PIECES_PER_CHUNK and only the chunks are kept until the end.
 */
const PIECES_PER_CHUNK = 1024;
class PieceJoiner {
	private pieces: string[] = [];
	private chunks: string[] = [];
	push(piece: string): void {
		this.pieces.push(piece);
		if (this.pieces.length >= PIECES_PER_CHUNK) {
			this.chunks.push(this.pieces.join(''));
			this.pieces = [];
		}
	}
	join(): string {
		this.chunks.push(this.pieces.join(''));
		return this.chunks.join('');
	}
}

/**
 * The text a mark regex is RUN on (RCY-269) — same length, same marks, linear to scan.
 *
 * DEDALO_MARK_PATTERN's `-data:[\s\S]{0,4096}?:data]` payload is bounded per OPENER, not per
 * text: an opener with no `:data]` within MARK_DATA_MAX_CHARS lets the lazy payload try all
 * 4096 lengths before the regex gives up, so a published text flooded with `[index-a-1-data:`
 * cost ~200 ms per megabyte of a single-threaded server on every anonymous AV request.
 *
 * Which openers can never terminate is known in ONE linear pass: the openers in order, and the
 * first `:data]` at or after each (a forward cursor — the terminator search never re-scans text
 * it has passed, and keeps no list of them: RCZ-193). Those openers get their `d` replaced
 * (`-_ata:`): the data alternative then fails at once instead of after 4096 steps, and nothing
 * else changes — the character is not a `-`, `]` or `:` the grammar keys on, so every other
 * alternative and every terminator of a REAL payload matches exactly as in the original (gate:
 * tests/timecode-scan.test.ts). Same length, so a match's index and length address the ORIGINAL
 * text: callers match here and slice there. `ignoreCase` mirrors the flags of the regex the
 * caller runs (the timeline matches case-insensitively).
 */
export function markScanText(text: string, ignoreCase = false): string {
	const scan = buildMarkScanText(text, ignoreCase);
	markScanObserver?.(scan);
	return scan;
}

/**
 * TEST SEAM (review 2026-12-11): sees every text a mark regex is about to run on. The RCY-269
 * gate measures WORK through it — the unterminated `-data:` openers left in what the regex
 * scans, and that every scanning door goes through here — instead of wall-clock ratios a
 * loaded CI host could flake. `null` (the default) in production: no cost.
 */
let markScanObserver: ((scanText: string) => void) | null = null;
export function __observeMarkScan(observer: ((scanText: string) => void) | null): void {
	markScanObserver = observer;
}

/** The index of the first `:data]` at or after `from`; Infinity when none is left. */
function nextTerminator(terminators: RegExp, text: string, from: number): number {
	terminators.lastIndex = from;
	return terminators.exec(text)?.index ?? Number.POSITIVE_INFINITY;
}

function buildMarkScanText(text: string, ignoreCase: boolean): string {
	const flags = ignoreCase ? 'gi' : 'g';
	const openers = new RegExp(DATA_OPENER, flags);
	const terminators = new RegExp(':data\\]', flags);
	let terminator = -1; // the first `:data]` at or after the last opener's payload start; Infinity: none left
	let out: PieceJoiner | null = null;
	let cursor = 0;
	for (let opener = openers.exec(text); opener !== null; opener = openers.exec(text)) {
		const from = opener.index + DATA_OPENER.length;
		if (terminator < from) terminator = nextTerminator(terminators, text, from);
		if (terminator <= from + MARK_DATA_MAX_CHARS) continue;
		// Doomed: an ASCII `_` in place of the opener's `d` — same length, same code points.
		out ??= new PieceJoiner();
		out.push(text.slice(cursor, opener.index + 1));
		out.push('_');
		cursor = opener.index + 2;
	}
	if (out === null) return text;
	out.push(text.slice(cursor));
	return out.join();
}

/** One `[TC_…_TC]` point mark: where it sits (UTF-16 offsets) and the second it pins. */
export interface TcMark {
	start: number;
	end: number;
	seconds: number;
}

/** `HH:MM:SS(.mmm)` → seconds, milliseconds kept. */
function tcToSeconds(hours: string, minutes: string, seconds: string): number {
	return Number(hours) * 3600 + Number(minutes) * 60 + Number(seconds);
}

/**
 * Every `[TC_…_TC]` mark of `text`, in text order, handed to `visit` one at a time — nothing is
 * kept (RCZ-193). `visit` answers `false` to stop the scan.
 */
export function forEachTcMark(text: string, visit: (mark: TcMark) => boolean | undefined): void {
	// Fresh /g regex per call: a shared one carries `lastIndex` between callers.
	const pattern = new RegExp(TC_TAG_PATTERN.source, 'g');
	for (let match = pattern.exec(text); match !== null; match = pattern.exec(text)) {
		const mark = {
			start: match.index,
			end: match.index + match[0].length,
			seconds: tcToSeconds(match[1] as string, match[2] as string, match[3] as string),
		};
		if (visit(mark) === false) return;
	}
}

/** A growable column of int32 — a typed array, doubled when full (no object per entry). */
class Int32Column {
	length = 0;
	values = new Int32Array(16);
	push(value: number): void {
		if (this.length === this.values.length) {
			const wider = new Int32Array(this.values.length * 2);
			wider.set(this.values);
			this.values = wider;
		}
		this.values[this.length++] = value;
	}
}

/** The TC marks of a text as columns: `start[i]`, `end[i]`, `seconds[i]`, i < `count`, in text order. */
export interface TcMarkTable {
	count: number;
	start: Int32Array;
	end: Int32Array;
	seconds: Float64Array;
}

/**
 * Every `[TC_…_TC]` mark of `text`, in text order, as columns of exactly 16 bytes a mark: the
 * marks are counted first and the columns sized once (a doubled column would keep every
 * outgrown copy until the collector runs).
 */
export function tcMarkTable(text: string): TcMarkTable {
	let count = 0;
	forEachTcMark(text, () => {
		count++;
	});
	const table: TcMarkTable = {
		count,
		start: new Int32Array(count),
		end: new Int32Array(count),
		seconds: new Float64Array(count),
	};
	let i = 0;
	forEachTcMark(text, (mark) => {
		table.start[i] = mark.start;
		table.end[i] = mark.end;
		table.seconds[i] = mark.seconds;
		i++;
	});
	return table;
}

/** A transcription prepared for timecode lookups — build once per text, query many times. */
export interface Timeline {
	text: string;
	/** The text the markup regex runs on (markScanText, case-insensitive): same length and marks, linear. */
	scan: string;
	marks: TcMarkTable;
	/**
	 * Ascending by unit, the first at 0: a spoken-character count at a position outside markup,
	 * at most CHECKPOINT_UNITS + MAX_MARKUP_UNITS after the previous one.
	 */
	checkpoints: { count: number; unit: Int32Array; spoken: Int32Array };
	/** Seconds per spoken character, first → last mark; null when unknowable. */
	rate: number | null;
}

/** The text between two checkpoints: the most a lookup ever re-scans (plus one markup span). */
const CHECKPOINT_UNITS = 4096;

/**
 * The longest markup span, in UTF-16 units: a mark with the longest label and a full
 * `-data:` payload (`[reference-z-999999-<22>-data:<4096>:data]`); an HTML tag is ≤ 1027,
 * an entity ≤ 34. A span that starts before a position ends within this of it. Pinned against
 * the patterns by tests/timecode-scan.test.ts.
 */
export const MAX_MARKUP_UNITS = MARK_DATA_MAX_CHARS + 64;

/** Marks, HTML tags and entities, in one alternation (entities are markup that speaks ONE character). */
const MARKUP_SOURCE = `(${DEDALO_MARK_PATTERN.source})|(${HTML_TAG_PATTERN.source})|(${HTML_ENTITY_PATTERN.source})`;

/** Code points in a plain-text run. */
function codePoints(text: string, from: number, to: number): number {
	let count = 0;
	for (let unit = from; unit < to; unit++) {
		const code = text.charCodeAt(unit);
		if (code < 0xdc00 || code > 0xdfff) count++; // a low surrogate completes a pair already counted
	}
	return count;
}

/** A plain-text step of at most CHECKPOINT_UNITS from `from` toward `to`, never splitting a surrogate pair. */
function plainStep(text: string, from: number, to: number): number {
	if (to - from <= CHECKPOINT_UNITS) return to;
	const next = from + CHECKPOINT_UNITS;
	const code = text.charCodeAt(next);
	return code >= 0xdc00 && code <= 0xdfff ? next + 1 : next;
}

export function buildTimeline(text: string): Timeline {
	const marks = tcMarkTable(text);
	// One checkpoint per CHECKPOINT_UNITS of text at most: the columns stay a 2048th of the text.
	const unit = new Int32Column();
	const spoken = new Int32Column();
	unit.push(0);
	spoken.push(0);
	const timeline: Timeline = {
		text,
		scan: text,
		marks,
		checkpoints: { count: 1, unit: unit.values, spoken: spoken.values },
		rate: null,
	};
	// No mark, nothing to estimate: skip the markup pass.
	if (marks.count === 0) return timeline;
	timeline.scan = markScanText(text, true);

	let count = 0; // spoken characters before `cursor`
	let cursor = 0; // never inside markup
	let last = 0; // the last checkpoint's unit
	const checkpoint = () => {
		if (cursor - last < CHECKPOINT_UNITS) return;
		unit.push(cursor);
		spoken.push(count);
		last = cursor;
	};
	const plainTo = (to: number) => {
		while (cursor < to) {
			const next = plainStep(text, cursor, to);
			count += codePoints(text, cursor, next);
			cursor = next;
			checkpoint();
		}
	};
	// Matched on the scan text (same length and marks, linear: RCY-269), counted on the original.
	const markup = new RegExp(MARKUP_SOURCE, 'gi');
	for (let match = markup.exec(timeline.scan); match !== null; match = markup.exec(timeline.scan)) {
		plainTo(match.index);
		if (match[3] !== undefined) count += 1; // an entity is one spoken character
		cursor = match.index + match[0].length;
		checkpoint();
	}
	plainTo(text.length);
	timeline.checkpoints = { count: unit.length, unit: unit.values, spoken: spoken.values };

	if (marks.count >= 2) timeline.rate = stretchRate(timeline, 0, marks.count - 1);
	return timeline;
}

/** Last index i < `count` with `keys[i]` ≤ `value`, -1 when none (`keys` ascending). */
function lastAtOrBefore(keys: Int32Array, count: number, value: number): number {
	let lo = 0;
	let hi = count - 1;
	let found = -1;
	while (lo <= hi) {
		const mid = (lo + hi) >> 1;
		if ((keys[mid] as number) <= value) {
			found = mid;
			lo = mid + 1;
		} else {
			hi = mid - 1;
		}
	}
	return found;
}

/**
 * Spoken characters from the start of the text to `position` — moved to the start of the
 * markup span it falls strictly inside, if any. Re-scans the markup from the checkpoint before
 * the position, on a window that ends one span past it: a span that starts before the position
 * ends inside the window, so the window matches exactly what the whole-text pass matched there.
 * EXPORTED FOR THE TESTS (tests/timecode-scan.test.ts proves it against the bare regex).
 */
export function spokenAt(timeline: Timeline, position: number): number {
	const { text, scan, checkpoints } = timeline;
	const at = Math.min(Math.max(position, 0), text.length);
	const i = lastAtOrBefore(checkpoints.unit, checkpoints.count, at);
	let cursor = checkpoints.unit[i] as number;
	let count = checkpoints.spoken[i] as number;
	const window = scan.slice(0, Math.min(text.length, at + MAX_MARKUP_UNITS));
	const markup = new RegExp(MARKUP_SOURCE, 'gi');
	markup.lastIndex = cursor;
	for (
		let match = markup.exec(window);
		match !== null && match.index < at;
		match = markup.exec(window)
	) {
		const end = match.index + match[0].length;
		if (end > at) return count + codePoints(text, cursor, match.index); // inside the span: its start
		count += codePoints(text, cursor, match.index) + (match[3] !== undefined ? 1 : 0);
		cursor = end;
	}
	return count + codePoints(text, cursor, at);
}

/** Seconds per spoken character over the stretch of marks `from` → `to`; null when it says nothing (no time or no speech). */
function stretchRate(timeline: Timeline, from: number, to: number): number | null {
	const { marks } = timeline;
	const seconds = (marks.seconds[to] as number) - (marks.seconds[from] as number);
	if (!(seconds > 0)) return null;
	const chars =
		spokenAt(timeline, marks.start[to] as number) - spokenAt(timeline, marks.end[from] as number);
	return chars > 0 ? seconds / chars : null;
}

/** Text without Dédalo marks (markup, whitespace and entities untouched). */
export function stripMarks(text: string): string {
	return withoutMatches(text, new RegExp(DEDALO_MARK_PATTERN.source, 'g'));
}

/** Text without Dédalo marks and HTML tags (whitespace and entities untouched). */
export function stripMarkup(text: string): string {
	return stripMarks(text).replace(
		new RegExp(HTML_TAG_PATTERN.source, 'gi'),
		'',
	);
}

/**
 * `text` without what `pattern` (a fresh /g regex) matches — matched on markScanText, cut from
 * the original (RCY-269), joined in bounded batches (RCZ-193). Same result as
 * `text.replace(pattern, '')`, linear in the text.
 */
function withoutMatches(text: string, pattern: RegExp): string {
	const scan = markScanText(text, pattern.ignoreCase);
	const out = new PieceJoiner();
	let cursor = 0;
	for (let match = pattern.exec(scan); match !== null; match = pattern.exec(scan)) {
		out.push(text.slice(cursor, match.index));
		cursor = match.index + match[0].length;
	}
	out.push(text.slice(cursor));
	return out.join();
}

/**
 * The first match of an index-mark regex in `text`, found on markScanText (RCY-269), or null.
 * Index and length address the original text.
 */
export function firstMarkMatch(
	text: string,
	pattern: RegExp,
): { index: number; length: number } | null {
	const match = pattern.exec(markScanText(text, pattern.ignoreCase));
	return match === null ? null : { index: match.index, length: match[0].length };
}

/**
 * The estimated second at which the speech at character `position` is spoken. null when it
 * cannot be placed: the text carries no timecode, or the position follows the last mark of a
 * record with no speaking rate (a single mark) — the mark is then only a lower bound.
 */
export function timecodeAt(timeline: Timeline, position: number): number | null {
	const { marks, rate } = timeline;
	if (marks.count === 0) return null;

	const i = lastAtOrBefore(marks.start, marks.count, position);

	// Before the first mark: walk back from it at the record's rate (never below 0).
	if (i < 0) {
		const nextSeconds = marks.seconds[0] as number;
		return rate === null
			? 0
			: Math.max(
					0,
					nextSeconds -
						(spokenAt(timeline, marks.start[0] as number) - spokenAt(timeline, position)) * rate,
				);
	}

	const prevSeconds = marks.seconds[i] as number;
	if (position < (marks.end[i] as number)) return prevSeconds; // inside the mark itself
	const spokenSince = spokenAt(timeline, position) - spokenAt(timeline, marks.end[i] as number);

	// After the last mark: the record's rate, or unplaceable.
	if (i + 1 >= marks.count) return rate === null ? null : prevSeconds + spokenSince * rate;

	// Inside a stretch: its own rate. A stretch whose marks do not advance (equal or
	// out-of-order time codes) carries no rate — the speech stays at the earlier mark.
	const nextSeconds = marks.seconds[i + 1] as number;
	const stretch = nextSeconds > prevSeconds ? stretchRate(timeline, i, i + 1) : null;
	return stretch === null
		? prevSeconds
		: Math.min(prevSeconds + spokenSince * stretch, nextSeconds);
}

/**
 * The media window of the text fragment `[start, end)`: whole seconds, widened outward.
 * Both 0 when the text has no timecode (the clip is the whole media); `tcOut` 0 alone
 * ("play on" — the Dédalo player then omits `vend`) when the end cannot be placed after
 * the start.
 */
export function fragmentWindow(
	timeline: Timeline,
	start: number,
	end: number,
): { tcIn: number; tcOut: number } {
	const { marks } = timeline;
	if (marks.count === 0) return { tcIn: 0, tcOut: 0 };
	// An unplaceable start still has the last mark before it as a lower bound.
	const inSeconds =
		timecodeAt(timeline, start) ??
		(marks.seconds[lastAtOrBefore(marks.start, marks.count, start)] as number);
	const outSeconds = timecodeAt(timeline, end);
	const tcIn = Math.floor(inSeconds);
	const tcOut = outSeconds === null ? 0 : Math.ceil(outSeconds);
	return { tcIn, tcOut: tcOut > tcIn ? tcOut : 0 };
}

/**
 * A stored media value as a URL — THE rule for every media URL the API builds. Diffusion
 * publishes media as a path already (`/dedalo/media/av/404/rsc35_rsc167_59.mp4`), which is
 * served as stored, like any `/records` column; a value with a URL scheme too. Only a bare
 * file name is placed under MEDIA_BASE_URL (prefixing a path doubled it: `/dedalo/media//dedalo/…`).
 */
/**
 * Allowlist safe media URL forms (SEC7-187):
 *   - http: / https: absolute URLs
 *   - single-leading-slash relative paths (never protocol-relative `//host`)
 */
export function isAllowedMediaUrl(value: string): boolean {
	// biome-ignore lint/suspicious/noControlCharactersInRegex: reject control chars explicitly
	if (/[\u0000-\u001f\u007f]/.test(value)) return false;
	if (value.startsWith('/')) {
		return !/^\/[/\\]/.test(value) && !value.includes('\\');
	}
	if (/^[a-z][a-z0-9+.-]*:/i.test(value)) {
		try {
			const parsed = new URL(value);
			return parsed.protocol === 'http:' || parsed.protocol === 'https:';
		} catch {
			return false;
		}
	}
	return false;
}

export function mediaUrl(value: unknown): string {
	if (typeof value !== 'string' || value === '') return '';
	if (value.startsWith('/') || /^[a-z][a-z0-9+.-]*:/i.test(value)) {
		return isAllowedMediaUrl(value) ? value : '';
	}
	return `${config.MEDIA_BASE_URL}/${value}`;
}

/**
 * The clip URL: `?vbegin=&vend=` is the contract a Dédalo media player reads to seek and
 * stop, in whole seconds widened outward (v1). '' when the record has no video, so a client
 * can test the field directly.
 */
export function mediaWindowUrl(video: unknown, tcIn: number, tcOut: number): string {
	const url = mediaUrl(video);
	return url ? `${url}?vbegin=${Math.floor(tcIn)}&vend=${Math.ceil(tcOut)}` : '';
}

/**
 * The video's posterframe, a media derivative rather than a published column (v1
 * get_posterframe_from_video): the quality folder — the segment after the `av` media folder,
 * wherever a bucket subfolder puts the file — becomes `posterframe`, the extension `.jpg`:
 * `/dedalo/media/av/404/0/x.mp4` → `/dedalo/media/av/posterframe/0/x.jpg`. '' when the URL
 * has no quality folder to swap (a bare file name, a foreign URL): guessing one would invent
 * a path, or rewrite a host.
 */
export function posterframeUrl(video: unknown): string {
	const url = mediaUrl(video);
	// (?<!/) keeps a scheme's `//av/` host out of the match
	const quality = /(?<!\/)\/av\/[^/]+\//;
	if (!quality.test(url)) return '';
	return url.replace(quality, '/av/posterframe/').replace(/\.[^./]*$/, '.jpg');
}

/**
 * The published subtitles URL (diffusion stores it ready: `…/subtitles/?section_id=59&lang=lg-cat`)
 * cut to the window with v1's keys (get_subtitles_url): `tc_in`/`tc_out`, each only when non-zero.
 */
export function subtitlesWindowUrl(subtitles: unknown, tcIn: number, tcOut: number): string {
	if (typeof subtitles !== 'string' || subtitles === '') return '';
	if (!isAllowedMediaUrl(subtitles)) return '';
	const window = [tcIn ? `tc_in=${tcIn}` : '', tcOut ? `tc_out=${tcOut}` : '']
		.filter(Boolean)
		.join('&');
	if (!window) return subtitles;
	return `${subtitles}${subtitles.includes('?') ? '&' : '?'}${window}`;
}
