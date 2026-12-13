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
 * Bounded: the markup is found in ONE pass per timeline (one per request), which records a
 * spoken-character count at every markup boundary and every CHECKPOINT_UNITS of plain text;
 * a lookup is a binary search plus at most CHECKPOINT_UNITS of counting, never a re-walk of
 * a stretch.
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
 * The text a mark regex is RUN on (RCY-269) — same length, same marks, linear to scan.
 *
 * DEDALO_MARK_PATTERN's `-data:[\s\S]{0,4096}?:data]` payload is bounded per OPENER, not per
 * text: an opener with no `:data]` within MARK_DATA_MAX_CHARS lets the lazy payload try all
 * 4096 lengths before the regex gives up, so a published text flooded with `[index-a-1-data:`
 * cost ~200 ms per megabyte of a single-threaded server on every anonymous AV request.
 *
 * Which openers can never terminate is known in ONE linear pass: the `:data]` positions,
 * sorted, and per opener a binary search for one within its payload range. Those openers get
 * their `d` replaced (`-_ata:`): the data alternative then fails at once instead of after 4096
 * steps, and nothing else changes — the character is not a `-`, `]` or `:` the grammar keys
 * on, so every other alternative and every terminator of a REAL payload matches exactly as in
 * the original (gate: tests/timecode-scan.test.ts). Same length, so a match's index and length
 * address the ORIGINAL text: callers match here and slice there. `ignoreCase` mirrors the flags
 * of the regex the caller runs (the timeline matches case-insensitively).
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

function buildMarkScanText(text: string, ignoreCase: boolean): string {
	const flags = ignoreCase ? 'gi' : 'g';
	const terminators = [...text.matchAll(new RegExp(':data\\]', flags))].map((match) => match.index);
	const doomed: number[] = [];
	for (const opener of text.matchAll(new RegExp(DATA_OPENER, flags))) {
		const from = opener.index + DATA_OPENER.length;
		if (!hasTerminatorWithin(terminators, from, from + MARK_DATA_MAX_CHARS)) doomed.push(opener.index + 1);
	}
	return doomed.length === 0 ? text : withPlaceholders(text, doomed);
}

/** Whether a sorted `terminators` holds one in [from, to]. */
function hasTerminatorWithin(terminators: readonly number[], from: number, to: number): boolean {
	let lo = 0;
	let hi = terminators.length;
	while (lo < hi) {
		const mid = (lo + hi) >> 1;
		if (terminators[mid] < from) lo = mid + 1;
		else hi = mid;
	}
	return lo < terminators.length && terminators[lo] <= to;
}

/** `text` with an ASCII `_` at each (ascending) position — same length, same code points. */
function withPlaceholders(text: string, positions: readonly number[]): string {
	const parts: string[] = [];
	let cursor = 0;
	for (const position of positions) {
		parts.push(text.slice(cursor, position), '_');
		cursor = position + 1;
	}
	parts.push(text.slice(cursor));
	return parts.join('');
}

/** One `[TC_…_TC]` point mark: where it sits (UTF-16 offsets) and the second it pins. */
export interface TcMark {
	start: number;
	end: number;
	seconds: number;
}

/** A spoken-character count at a UTF-16 offset that is never inside markup. */
interface Anchor {
	unit: number;
	spoken: number;
}

/** A transcription prepared for timecode lookups — build once per text, query many times. */
export interface Timeline {
	text: string;
	marks: TcMark[];
	/** Markup spans [start, end), in text order, non-overlapping. */
	spans: Array<{ start: number; end: number }>;
	/** Ascending by unit: every span boundary plus a checkpoint every CHECKPOINT_UNITS of plain text. */
	anchors: Anchor[];
	/** Seconds per spoken character, first → last mark; null when unknowable. */
	rate: number | null;
}

/** Longest plain-text run a lookup ever counts character by character. */
const CHECKPOINT_UNITS = 4096;

/** Marks, HTML tags and entities, in one alternation (entities are markup that speaks ONE character). */
const MARKUP_SOURCE = `(${DEDALO_MARK_PATTERN.source})|(${HTML_TAG_PATTERN.source})|(${HTML_ENTITY_PATTERN.source})`;

/** `HH:MM:SS(.mmm)` → seconds, milliseconds kept. */
function tcToSeconds(hours: string, minutes: string, seconds: string): number {
	return Number(hours) * 3600 + Number(minutes) * 60 + Number(seconds);
}

/** Every `[TC_…_TC]` mark of `text`, in text order. */
export function tcMarks(text: string): TcMark[] {
	// Fresh /g regex per call: a shared one carries `lastIndex` between callers.
	const pattern = new RegExp(TC_TAG_PATTERN.source, 'g');
	return [...text.matchAll(pattern)].map((match) => ({
		start: match.index,
		end: match.index + match[0].length,
		seconds: tcToSeconds(match[1], match[2], match[3]),
	}));
}

/** Code points in a plain-text run. */
function codePoints(text: string, from: number, to: number): number {
	let count = 0;
	for (let unit = from; unit < to; unit++) {
		const code = text.charCodeAt(unit);
		if (code < 0xdc00 || code > 0xdfff) count++; // a low surrogate completes a pair already counted
	}
	return count;
}

export function buildTimeline(text: string): Timeline {
	const marks = tcMarks(text);
	const timeline: Timeline = {
		text,
		marks,
		spans: [],
		anchors: [{ unit: 0, spoken: 0 }],
		rate: null,
	};
	// No mark, nothing to estimate: skip the markup pass.
	if (marks.length === 0) return timeline;

	const { spans, anchors } = timeline;
	let spoken = 0;
	let cursor = 0;
	const plainTo = (to: number) => {
		// Checkpoints inside a plain run keep every lookup's count bounded.
		while (to - cursor > CHECKPOINT_UNITS) {
			let next = cursor + CHECKPOINT_UNITS;
			const code = text.charCodeAt(next);
			if (code >= 0xdc00 && code <= 0xdfff) next++; // never split a surrogate pair
			spoken += codePoints(text, cursor, next);
			cursor = next;
			anchors.push({ unit: cursor, spoken });
		}
		spoken += codePoints(text, cursor, to);
		cursor = to;
	};

	// Matched on the scan text (same length and marks, linear: RCY-269), counted on the original.
	for (const match of markScanText(text, true).matchAll(new RegExp(MARKUP_SOURCE, 'gi'))) {
		plainTo(match.index);
		anchors.push({ unit: match.index, spoken });
		spans.push({ start: match.index, end: match.index + match[0].length });
		if (match[3] !== undefined) spoken += 1; // an entity is one spoken character
		cursor = match.index + match[0].length;
		anchors.push({ unit: cursor, spoken });
	}
	plainTo(text.length);
	anchors.push({ unit: text.length, spoken });

	if (marks.length >= 2) timeline.rate = stretchRate(timeline, marks[0], marks[marks.length - 1]);
	return timeline;
}

/** Last index of `items` whose `key` is ≤ `value`, -1 when none. */
function lastAtOrBefore<T>(items: T[], key: (item: T) => number, value: number): number {
	let lo = 0;
	let hi = items.length - 1;
	let found = -1;
	while (lo <= hi) {
		const mid = (lo + hi) >> 1;
		if (key(items[mid]) <= value) {
			found = mid;
			lo = mid + 1;
		} else {
			hi = mid - 1;
		}
	}
	return found;
}

/** `position` moved to the start of the markup span it falls strictly inside, else unchanged. */
function outOfMarkup(timeline: Timeline, position: number): number {
	const i = lastAtOrBefore(timeline.spans, (span) => span.start, position);
	const span = timeline.spans[i];
	return span && position > span.start && position < span.end ? span.start : position;
}

/** Spoken characters from the start of the text to `position` (moved out of markup). */
function spokenAt(timeline: Timeline, position: number): number {
	const at = outOfMarkup(timeline, Math.min(Math.max(position, 0), timeline.text.length));
	const anchor = timeline.anchors[lastAtOrBefore(timeline.anchors, (a) => a.unit, at)];
	return anchor.spoken + codePoints(timeline.text, anchor.unit, at);
}

/** Seconds per spoken character over a stretch of two marks; null when it says nothing (no time or no speech). */
function stretchRate(timeline: Timeline, from: TcMark, to: TcMark): number | null {
	const seconds = to.seconds - from.seconds;
	if (!(seconds > 0)) return null;
	const chars = spokenAt(timeline, to.start) - spokenAt(timeline, from.end);
	return chars > 0 ? seconds / chars : null;
}

/** Text without Dédalo marks and HTML tags (whitespace and entities untouched). */
export function stripMarkup(text: string): string {
	return withoutMatches(text, new RegExp(DEDALO_MARK_PATTERN.source, 'g')).replace(
		new RegExp(HTML_TAG_PATTERN.source, 'gi'),
		'',
	);
}

/**
 * `text` without what `pattern` (a fresh /g regex) matches — matched on markScanText, cut from
 * the original (RCY-269). Same result as `text.replace(pattern, '')`, linear in the text.
 */
function withoutMatches(text: string, pattern: RegExp): string {
	const parts: string[] = [];
	let cursor = 0;
	for (const match of markScanText(text, pattern.ignoreCase).matchAll(pattern)) {
		parts.push(text.slice(cursor, match.index));
		cursor = match.index + match[0].length;
	}
	parts.push(text.slice(cursor));
	return parts.join('');
}

/**
 * The first match of an index-mark regex in `text`, found on markScanText (RCY-269), or null.
 * Index and length address the original text.
 */
export function firstMarkMatch(text: string, pattern: RegExp): { index: number; length: number } | null {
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
	if (marks.length === 0) return null;

	const i = lastAtOrBefore(marks, (mark) => mark.start, position);

	// Before the first mark: walk back from it at the record's rate (never below 0).
	if (i < 0) {
		const next = marks[0];
		return rate === null
			? 0
			: Math.max(
					0,
					next.seconds - (spokenAt(timeline, next.start) - spokenAt(timeline, position)) * rate,
				);
	}

	const prev = marks[i];
	if (position < prev.end) return prev.seconds; // inside the mark itself
	const spokenSince = spokenAt(timeline, position) - spokenAt(timeline, prev.end);
	const next = marks[i + 1];

	// After the last mark: the record's rate, or unplaceable.
	if (!next) return rate === null ? null : prev.seconds + spokenSince * rate;

	// Inside a stretch: its own rate. A stretch whose marks do not advance (equal or
	// out-of-order time codes) carries no rate — the speech stays at the earlier mark.
	const stretch = next.seconds > prev.seconds ? stretchRate(timeline, prev, next) : null;
	return stretch === null
		? prev.seconds
		: Math.min(prev.seconds + spokenSince * stretch, next.seconds);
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
	if (marks.length === 0) return { tcIn: 0, tcOut: 0 };
	// An unplaceable start still has the last mark before it as a lower bound.
	const inSeconds =
		timecodeAt(timeline, start) ??
		marks[lastAtOrBefore(marks, (mark) => mark.start, start)].seconds;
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
export function mediaUrl(value: unknown): string {
	if (typeof value !== 'string' || value === '') return '';
	return /^(?:\/|[a-z][a-z0-9+.-]*:)/i.test(value) ? value : `${config.MEDIA_BASE_URL}/${value}`;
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
	const window = [tcIn ? `tc_in=${tcIn}` : '', tcOut ? `tc_out=${tcOut}` : '']
		.filter(Boolean)
		.join('&');
	if (!window) return subtitles;
	return `${subtitles}${subtitles.includes('?') ? '&' : '?'}${window}`;
}
