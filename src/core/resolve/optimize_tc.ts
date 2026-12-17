/**
 * OptimizeTC — the fragment time-code optimiser
 * (PHP oracle: v7_php_frozen/master_dedalo/shared/class.OptimizeTC.php, v1.0.4
 *  — ONE copy in the frozen tree, loaded by core/base/class.loader.php and
 *  consumed by the v1 publication API through
 *  publication/server_api/v1/common/class.web_data.php :2535 and
 *  publication/server_api/v1/common/class.free_node.php :265).
 *
 * Given a transcription's raw text and one indexation tag, this decides which
 * time code the tagged fragment starts and ends at. It is NOT a "nearest mark"
 * scan; it has three stages, and the naive first stage alone drifts by up to a
 * minute on real oral-history material:
 *
 *   1. VALIDATION MARGIN — the neighbouring [TC_…_TC] mark counts only when it
 *      is within 55 characters of the tag. A mark further away is not evidence
 *      about this fragment, it is just the last mark someone happened to drop.
 *   2. FORWARD FALLBACK — for tc_in, when the preceding mark is out of margin
 *      but the FOLLOWING one is inside it, the following mark wins (and the
 *      mirror image for tc_out).
 *   3. VIRTUAL TC — when neither neighbour is inside the margin, the time code
 *      is INTERPOLATED: the seconds between the two surrounding marks are
 *      divided by the characters between them, giving a per-character rate that
 *      is then applied to the characters from the previous mark to the tag.
 *
 * WHY THIS IS ITS OWN MODULE. The v1 publication API is still PHP and still
 * serves the live oral-history websites, so the back office and the public site
 * must agree, mark for mark, about where a fragment begins. They diverged once
 * already (2026-08 oh1 beta audit: 19 of 62 tags off, up to 57 s early) because
 * the back office grew a private, simplified copy. There is exactly one copy of
 * this algorithm on the TS side and it lives here, next to the rest of the
 * TR/OptimizeTC surface; the indexation grid is a CALLER, and so is whatever
 * ports the publication path later.
 *
 * FAITHFULNESS. This is a transliteration, PHP quirks included, because the
 * quirks are observable in published sites:
 *   - `mb_strpos` returning false coerces to position 0 in PHP arithmetic.
 *   - The virtual-TC branch re-locates the marks with `mb_strpos(text, '[TC_'
 *     . $tc)`, i.e. by VALUE from the start of the text — not at the position
 *     it just found them. A repeated time code resolves to its FIRST occurrence.
 *   - `if(!$tcPrevPosAbs && !$tcNextPosAbs)` treats a mark found at absolute
 *     position 0 as "not found", so a text that opens with its only mark yields
 *     an EMPTY time code rather than that mark.
 *   - The `+16` / length arithmetic in `charPrevTCindexIn` overshoots the mark
 *     by the length of the `_TC]` tail; the character count it produces is the
 *     distance from the previous mark to the tag, not from the end of the mark.
 * None of these are "improved" here. A deliberate divergence would need a
 * wire-contract entry; parity needs none.
 *
 * All positions are CHARACTER positions (PHP runs these through `mb_*` with
 * `mb_internal_encoding('UTF-8')`), never UTF-16 code units — see {@link MbText}.
 *
 * Gate: test/unit/indexation_grid_tc_native.test.ts, whose expectations are
 * captured from the frozen PHP class itself.
 */

import { secondsToTc, tcToSeconds } from './tr_marks.ts';

/**
 * PHP TC2seg and the engine's TC producer, re-exported so a caller needs ONE import for
 * the OptimizeTC surface (they live in tr_marks.ts beside the mark patterns).
 */
export { secondsToTc, tcToSeconds };

/**
 * PHP OptimizeTC's seg2tc, QUIRKS INCLUDED — the public site's v1 clip windows show these
 * exact strings, so the grid reproduces them (parity, see the header): a negative value
 * renders '00:00:-5.000' and a fraction rounding to 1000 ms renders '.1000'. NOT the
 * engine's TC producer: every other caller uses tr_marks.secondsToTc, which always spells
 * a mark TC_PATTERN reads back (RCX-100). The two diverge only on those quirk inputs.
 */
export function seg2tcPhpParity(seconds: number): string {
	let floor = Math.floor(seconds);
	const hours = floor >= 3600 ? Math.floor(floor / 3600) : 0;
	floor -= hours * 3600;
	const minutes = floor >= 60 ? Math.floor(floor / 60) : 0;
	floor -= minutes * 60;
	const ms = Math.round((seconds - Math.floor(seconds)) * 1000);
	const pad = (value: number, width: number) => String(value).padStart(width, '0');
	return `${pad(hours, 2)}:${pad(minutes, 2)}:${pad(floor, 2)}.${pad(ms, 3)}`;
}

/** PHP `$margen` — the validation margin, in characters. */
const MARGIN_CHARS = 55;

/**
 * PHP TR::get_mark_pattern('tc'). Built per call: a /g RegExp carries
 * `lastIndex`, and a shared one is module state that leaks between requests.
 */
const TC_TAG_SOURCE = '\\[TC_([0-9]{1,2}:[0-9]{1,2}:[0-9]{1,2}(?:\\.[0-9]{1,3})?)_TC\\]';
const tcTagPattern = (): RegExp => new RegExp(TC_TAG_SOURCE, 'g');

/**
 * A string addressed in CHARACTERS, the way PHP's `mb_*` functions address it.
 *
 * This is not pedantry. The 55-character margin and the characters-per-second
 * rate are both measured in characters, and JavaScript string indices count
 * UTF-16 code units — every non-BMP character (Gothic, Linear B, Old Italic,
 * musical notation, emoji: all of them plausible in a heritage transcription)
 * counts twice and silently shifts the result. A text of 20 astral characters
 * between a mark and a tag is 50 characters away for PHP and 70 for a naive
 * JS `indexOf`, which is the difference between "use this mark" and "interpolate".
 *
 * All-BMP strings — the overwhelming majority — take a zero-allocation fast
 * path where character index === code-unit index.
 */
class MbText {
	readonly raw: string;
	/** Code-unit offset of every character; null on the all-BMP fast path. */
	private readonly offsets: number[] | null;
	readonly length: number;

	constructor(raw: string) {
		this.raw = raw;
		if (!/[\uD800-\uDBFF]/.test(raw)) {
			this.offsets = null;
			this.length = raw.length;
			return;
		}
		const offsets: number[] = [];
		for (let unit = 0; unit < raw.length; ) {
			offsets.push(unit);
			unit += (raw.codePointAt(unit) ?? 0) > 0xffff ? 2 : 1;
		}
		this.offsets = offsets;
		this.length = offsets.length;
	}

	/** Code-unit offset of character index `char`, clamped to the string. */
	private unitAt(char: number): number {
		if (this.offsets === null) return Math.min(Math.max(char, 0), this.raw.length);
		if (char <= 0) return 0;
		if (char >= this.offsets.length) return this.raw.length;
		return this.offsets[char] as number;
	}

	/** Character index containing code-unit offset `unit`. */
	private charAt(unit: number): number {
		if (this.offsets === null) return unit;
		let lo = 0;
		let hi = this.offsets.length - 1;
		let found = 0;
		while (lo <= hi) {
			const mid = (lo + hi) >> 1;
			if ((this.offsets[mid] as number) <= unit) {
				found = mid;
				lo = mid + 1;
			} else {
				hi = mid - 1;
			}
		}
		return found;
	}

	/** PHP mb_substr, including its negative-length semantics. */
	substr(start: number, length?: number): string {
		const { from, to } = this.bounds(start, length);
		if (to <= from) return '';
		return this.raw.slice(this.unitAt(from), this.unitAt(to));
	}

	/** mb_strlen(mb_substr(...)) — the character count, with no slice. */
	substrLength(start: number, length?: number): number {
		const { from, to } = this.bounds(start, length);
		return Math.max(to - from, 0);
	}

	/** The CHARACTER range mb_substr(start, length) covers. */
	private bounds(start: number, length?: number): { from: number; to: number } {
		const total = this.length;
		const from = start < 0 ? Math.max(total + start, 0) : Math.min(start, total);
		if (length === undefined) return { from, to: total };
		if (length < 0) return { from, to: Math.max(total + length, from) };
		return { from, to: Math.min(from + length, total) };
	}

	/** PHP mb_strpos: the CHARACTER position of `needle`, or false. */
	strpos(needle: string): number | false {
		const unit = this.raw.indexOf(needle);
		return unit < 0 ? false : this.charAt(unit);
	}

	/** Character position of a code-unit offset produced by a RegExp match. */
	charOfUnit(unit: number): number {
		return this.charAt(unit);
	}
}

/** One complete [TC_…_TC] mark of a text: its CHARACTER span and its value. */
interface TcMark {
	startChar: number;
	endChar: number;
	value: string;
}

/** The longest TC value (`00:00:00.000`): the prefix table's reach. */
const TC_VALUE_MAX = 12;

/**
 * A text prepared ONCE for any number of OptimizeTC questions (RC deep audit
 * RCZ-022). Every question used to rebuild the text's character map, slice
 * the prefix and the suffix of the tag, re-scan both for time-code marks and
 * locate each needle with a full `indexOf` — O(text) per question, so a grid
 * page of 1000 rows over one multi-MiB transcription did O(rows × text) on the
 * request thread. Prepared, a question is binary searches and memo hits; the
 * ANSWERS are byte-identical (see each helper for the equivalence).
 *
 * `known` (optional): the first code-unit position of whole marks the caller
 * already located (the indexation grid's per-text index-mark catalog), so
 * locating a tag is a lookup, not a scan.
 */
export interface TcText {
	readonly mb: MbText;
	/** Every complete TC mark, ascending (the regex's own non-overlapping scan). */
	readonly marks: readonly TcMark[];
	/** `[TC_` + value prefix → its first CHARACTER position (virtualTc's lookups). */
	readonly tcPrefixes: ReadonlyMap<string, number>;
	readonly known: ReadonlyMap<string, number> | undefined;
	/** needle → first CHARACTER position (or false), memoised. */
	readonly found: Map<string, number | false>;
}

/** Prepare `text` once (O(text)); every OptimizeTC question on it is then cheap. */
export function prepareTcText(text: string, known?: ReadonlyMap<string, number>): TcText {
	const mb = new MbText(text);
	const marks: TcMark[] = [];
	for (const hit of text.matchAll(tcTagPattern())) {
		if (hit[1] === undefined) continue;
		// A TC mark is ASCII: its character length IS its code-unit length.
		const startChar = mb.charOfUnit(hit.index);
		marks.push({ startChar, endChar: startChar + hit[0].length, value: hit[1] });
	}
	return { mb, marks, tcPrefixes: tcPrefixTable(text, mb), known, found: new Map() };
}

/**
 * For every `[TC_` in the text, each prefix of the run of value characters
 * after it → the FIRST character position of that `[TC_`. A needle
 * `[TC_<v>` (v of value characters, ≤ TC_VALUE_MAX) occurs at p exactly when
 * v is a prefix of the run after p: its first occurrence is this table's entry.
 */
function tcPrefixTable(text: string, mb: MbText): Map<string, number> {
	const table = new Map<string, number>();
	for (let at = text.indexOf('[TC_'); at !== -1; at = text.indexOf('[TC_', at + 1)) {
		const char = mb.charOfUnit(at);
		const value = /^[0-9:.]*/.exec(text.slice(at + 4, at + 4 + TC_VALUE_MAX))?.[0] ?? '';
		for (let length = 0; length <= value.length; length++) {
			const prefix = value.slice(0, length);
			if (!table.has(prefix)) table.set(prefix, char);
		}
	}
	return table;
}

/**
 * PHP mb_strpos on the prepared text, memoised. A `[TC_<value>` needle is a
 * table lookup; a needle the caller located (a whole index mark) is its known
 * position; anything else is one scan.
 */
/** A tag's character position, 0 when it is absent (PHP's `(int) false`). */
function tagPosition(text: TcText, tag: string | null): number {
	const found = strposIn(text, tag ?? '');
	return found === false ? 0 : found;
}

/** The text as asked: prepared once by a caller that asks many questions, else now. */
function asPrepared(text: string | TcText): TcText {
	return typeof text === 'string' ? prepareTcText(text) : text;
}

function strposIn(text: TcText, needle: string): number | false {
	const memo = text.found.get(needle);
	if (memo !== undefined) return memo;
	const position = locateNeedle(text, needle);
	text.found.set(needle, position);
	return position;
}

/** The value part of a `[TC_<value>` needle the prefix table answers, or null. */
function tcNeedleValue(needle: string): string | null {
	const value = /^\[TC_([0-9:.]*)$/.exec(needle)?.[1];
	return value !== undefined && value.length <= TC_VALUE_MAX ? value : null;
}

function locateNeedle(text: TcText, needle: string): number | false {
	const value = tcNeedleValue(needle);
	if (value !== null) return text.tcPrefixes.get(value) ?? false;
	const unit = text.known?.get(needle);
	if (unit !== undefined) return text.mb.charOfUnit(unit);
	return text.mb.strpos(needle);
}

/**
 * The LAST mark complete inside the first `indexPos` characters — PHP's
 * lastMark(mb_substr(text, 0, indexPos)). A TC mark is delimited by literals
 * that cannot occur inside one, so the prefix's matches are exactly the
 * text's matches that END by the cut; the position is the same from 0.
 */
function lastMarkBefore(text: TcText, indexPos: number): MarkHit | null {
	const marks = text.marks;
	let lo = 0;
	let hi = marks.length - 1;
	let found = -1;
	while (lo <= hi) {
		const mid = (lo + hi) >> 1;
		if ((marks[mid] as TcMark).endChar <= indexPos) {
			found = mid;
			lo = mid + 1;
		} else {
			hi = mid - 1;
		}
	}
	const mark = marks[found];
	return mark === undefined ? null : { position: mark.startChar, value: mark.value };
}

/**
 * The FIRST mark of the text from character `indexPos` on — PHP's
 * firstMark(mb_substr(text, indexPos)): no match can start inside a mark (its
 * `[` is its first character only), so the suffix's first match is the text's
 * first mark starting at or after the cut; its position counts from the cut.
 */
function firstMarkFrom(text: TcText, indexPos: number): MarkHit | null {
	const marks = text.marks;
	let lo = 0;
	let hi = marks.length - 1;
	let found = marks.length;
	while (lo <= hi) {
		const mid = (lo + hi) >> 1;
		if ((marks[mid] as TcMark).startChar >= indexPos) {
			found = mid;
			hi = mid - 1;
		} else {
			lo = mid + 1;
		}
	}
	const mark = marks[found];
	return mark === undefined ? null : { position: mark.startChar - indexPos, value: mark.value };
}

/** The last / first complete [TC_…_TC] mark of a fragment, with its position. */
interface MarkHit {
	/** Character position of the mark inside the fragment. */
	position: number;
	/** The mark's time-code VALUE (PHP capture group 1). */
	value: string;
}

/**
 * PHP's virtual-TC branch, shared verbatim by optimize_tc_in and
 * optimize_tc_out (the two copies in the PHP class are identical).
 *
 * Returns '' for PHP's falsy-position case: BOTH marks resolving to a position
 * that is false (absent) or 0 (the very start of the text).
 */
function virtualTc(
	text: TcText,
	indexPos: number,
	prevTC: string | null,
	nextTC: string | null,
): string {
	const prevFound = strposIn(text, `[TC_${prevTC ?? ''}`);
	const nextFound = strposIn(text, `[TC_${nextTC ?? ''}`);
	if (!prevFound && !nextFound) return '';

	// PHP arithmetic on a false from mb_strpos treats it as 0.
	const prevPos = prevFound === false ? 0 : prevFound;
	const nextPos = nextFound === false ? 0 : nextFound;

	const difTCchar = nextPos - prevPos;
	const difSeg = tcToSeconds(nextTC ?? '') - tcToSeconds(prevTC ?? '');
	const segChar = difTCchar > 0 ? difSeg / difTCchar : 0;
	const charPrevTCindexIn = text.mb.substrLength(prevPos + 16, indexPos - prevPos);
	return seg2tcPhpParity(charPrevTCindexIn * segChar + tcToSeconds(prevTC ?? ''));
}

/**
 * PHP OptimizeTC::optimize_tc_in — the time code the tagged fragment STARTS at.
 *
 * @param text       the component_text_area raw text, marks included — or the
 *                   same text PREPARED once ({@link prepareTcText}) when many
 *                   questions are asked of it (the indexation grid)
 * @param indexIn    the opening tag, e.g. '[index-n-10-label-data::data]'
 * @param startPosition when given (and non-zero), search freely from this
 *                   CHARACTER position instead of locating `indexIn`. Exactly 0
 *                   is the intentional short circuit and returns '00:00:00.000'.
 * @param inMargin   characters subtracted from the located position; the
 *                   indexation grid passes 0.
 * @returns a time-code string, or '' when the text carries no usable marks.
 */
export function optimizeTcIn(
	text: string | TcText,
	indexIn: string | null,
	startPosition: number | null = null,
	inMargin = 100,
): string {
	// Intentional zero-position case: calculate nothing.
	if (startPosition === 0) return '00:00:00.000';

	const prepared = asPrepared(text);

	// PHP `!empty($start_position)`: null and 0 fall through to the tag search.
	const located = startPosition ?? tagPosition(prepared, indexIn);
	const indexPos = Math.max(located - inMargin, 0);

	// Stage 1 — the preceding mark, if it is inside the validation margin.
	const before = lastMarkBefore(prepared, indexPos);
	const prevTC = before === null ? '00:00:00.000' : before.value;
	let dif = before === null ? 0 : indexPos - before.position;
	if (dif < MARGIN_CHARS && dif > 0) return prevTC;

	// Stage 2 — the following mark, if IT is inside the margin.
	const after = firstMarkFrom(prepared, indexPos);
	const nextTC = after === null ? null : after.value;
	dif = after === null ? 0 : after.position;
	if (dif < MARGIN_CHARS && dif > 0) return nextTC as string;

	// Stage 3 — interpolate.
	return virtualTc(prepared, indexPos, prevTC, nextTC);
}

/**
 * PHP OptimizeTC::optimize_tc_out — the time code the tagged fragment ENDS at.
 *
 * The mirror of {@link optimizeTcIn}: the FOLLOWING mark is consulted first.
 * Note the asymmetry PHP has and the grid depends on — `inMargin` is ADDED
 * here, and the grid passes 100, so a mark within 100 characters after the
 * closing tag is stepped over rather than chosen.
 *
 * @param endPosition when given, search freely from this CHARACTER position
 *                    instead of locating `indexOut`. Unlike the in side, 0 is
 *                    an ordinary value here (PHP checks `is_null`).
 */
export function optimizeTcOut(
	text: string | TcText,
	indexOut: string | null,
	endPosition: number | null = null,
	inMargin = 100,
): string {
	const prepared = asPrepared(text);
	const indexPos = (endPosition ?? tagPosition(prepared, indexOut)) + inMargin;

	// Stage 1 — the following mark, if it is inside the validation margin.
	const after = firstMarkFrom(prepared, indexPos);
	const nextTC = after === null ? null : after.value;
	let dif = after === null ? 0 : after.position;
	if (dif < MARGIN_CHARS && dif > 0) return nextTC as string;

	// Stage 2 — the preceding mark. PHP leaves prevTC NULL here when there is
	// none (the in side defaults it to '00:00:00.000'); the difference is
	// visible in the virtual branch's '[TC_' . $prevTC lookup.
	const before = lastMarkBefore(prepared, indexPos);
	const prevTC = before === null ? null : before.value;
	dif = before === null ? 0 : indexPos - before.position;
	if (dif < MARGIN_CHARS && dif > 0) return prevTC as string;

	// Stage 3 — interpolate.
	return virtualTc(prepared, indexPos, prevTC, nextTC);
}
