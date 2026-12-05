/**
 * Character-level scanning primitives for the lot parsers (RCX-007, RCX-142).
 *
 * WHY: the parsers used to search lot texts with unanchored regexes such as
 * `([\d.,]+)\s*([A-Z]{3})\b`. On a long digit run with no currency after it,
 * the engine retries the match from EVERY digit and each retry scans to the
 * end of the run: O(n²). A pasted page (preview_html) or a hostile auction
 * page (preview_url) held the one Bun event loop for minutes. The scanners in
 * parser-utils.ts walk each maximal run ONCE instead, built on these helpers.
 *
 * Every predicate mirrors the JS regex class it replaces exactly, so the
 * scanners return what the retired regexes returned (the differential in
 * test/unit/numisdata_parser_linear_native.test.ts holds them to it).
 */

/** One character of the JS `\s` class (the single-character test is linear by construction). */
const WHITESPACE_CHARACTER = /\s/;

/** Line terminators: the characters the regex `.` does NOT match (no `s` flag). */
const LINE_TERMINATOR = /[\n\r\u2028\u2029]/;

export type CharacterTest = (text: string, index: number) => boolean;

/** `\s` at `index` (false past the end). */
export function isWhitespaceAt(text: string, index: number): boolean {
	const character = text[index];
	return character !== undefined && WHITESPACE_CHARACTER.test(character);
}

/** `\d` at `index` — ASCII 0-9 only, as `\d` is without the `u` flag. */
export function isDigitAt(text: string, index: number): boolean {
	const code = text.charCodeAt(index);
	return code >= 48 && code <= 57;
}

/** `[A-Z]` at `index`. */
export function isUpperLetterAt(text: string, index: number): boolean {
	const code = text.charCodeAt(index);
	return code >= 65 && code <= 90;
}

/** `[a-zA-Z]` at `index`. */
export function isAsciiLetterAt(text: string, index: number): boolean {
	const code = text.charCodeAt(index) | 0x20;
	return code >= 97 && code <= 122;
}

/** `\w` at `index` (ASCII letters, digits, `_`); false past either end. */
export function isWordCharacterAt(text: string, index: number): boolean {
	return isAsciiLetterAt(text, index) || isDigitAt(text, index) || text[index] === '_';
}

/** `\b` between `index - 1` and `index`. */
export function isWordBoundaryAt(text: string, index: number): boolean {
	return isWordCharacterAt(text, index - 1) !== isWordCharacterAt(text, index);
}

/** True when `text` holds a character the regex `.` cannot match. */
export function hasLineTerminator(text: string): boolean {
	return LINE_TERMINATOR.test(text);
}

/** The first index at or after `from` where `test` no longer holds (text.length at the end). */
export function skipWhile(text: string, from: number, test: CharacterTest): number {
	let index = from;
	while (index < text.length && test(text, index)) index += 1;
	return index;
}

/**
 * ASCII `literal` at `index`, case-insensitively — the `i` flag (non-unicode)
 * over an ASCII literal folds ASCII letters only (`K` the Kelvin sign is not
 * `k`), so the comparison folds nothing else either.
 */
export function startsWithIgnoreCase(text: string, index: number, literal: string): boolean {
	if (index + literal.length > text.length) return false;
	for (let offset = 0; offset < literal.length; offset += 1) {
		const actual = text.charCodeAt(index + offset);
		const expected = literal.charCodeAt(offset);
		if (actual === expected) continue;
		if (!isAsciiLetterAt(literal, offset) || (actual | 0x20) !== (expected | 0x20)) return false;
	}
	return true;
}

/**
 * Calls `tryAt` at the start of every maximal run of `isMember` characters,
 * left to right, and returns its first non-null answer.
 *
 * WHY run starts only: each pattern scanned this way begins with a greedy run
 * of the member class that cannot give characters back usefully, so a match
 * attempt from inside a run reaches the same run end and succeeds or fails
 * exactly as the attempt from the run's start — which, being further left, is
 * the one the regex reported. `tryAt` must cost O(the run plus its own suffix),
 * so the whole walk stays linear.
 */
export function findAtRunStarts<T>(
	text: string,
	isMember: CharacterTest,
	tryAt: (start: number) => T | null,
): T | null {
	for (let index = 0; index < text.length; index += 1) {
		if (!isMember(text, index) || (index > 0 && isMember(text, index - 1))) continue;
		const found = tryAt(index);
		if (found !== null) return found;
	}
	return null;
}

/**
 * Every index where `literal` occurs in `text`, overlapping ones included, left
 * to right - each position a regex search would try. An empty literal occurs
 * at every index up to text.length (indexOf alone would loop there forever).
 */
export function* occurrencesOf(text: string, literal: string): Generator<number> {
	for (let from = 0; from <= text.length; ) {
		const index = text.indexOf(literal, from);
		if (index === -1 || index < from) return;
		yield index;
		from = index + 1;
	}
}

/**
 * End of `word` matched at `index`, or -1. A space in `word` matches any one
 * `\s` character (the retired patterns turned "half crown" into `half\scrown`).
 */
function wordEndAt(text: string, index: number, word: string): number {
	for (let offset = 0; offset < word.length; offset += 1) {
		const expected = word[offset];
		const matches =
			expected === ' ' ? isWhitespaceAt(text, index + offset) : text[index + offset] === expected;
		if (!matches) return -1;
	}
	return index + word.length;
}

/** End of an optional plural `s?\b` after `end` (greedy, as the regex), or -1. */
function wordBoundaryEnd(text: string, end: number, allowPlural: boolean): number {
	if (allowPlural && text[end] === 's' && isWordBoundaryAt(text, end + 1)) return end + 1;
	return isWordBoundaryAt(text, end) ? end : -1;
}

/**
 * The leftmost `\b<word>\b` (or `\b<word>s?\b` with `allowPlural`) of `text`,
 * as the matched text, or null — the retired per-word `new RegExp(...)` of
 * extractMaterial/extractDenomination (RCX-142: a runtime-built regex the
 * ReDoS checker cannot see) as a scan: O(text × word), linear in the text.
 */
export function findWholeWord(text: string, word: string, allowPlural = false): string | null {
	const firstChunk = word.split(' ')[0] ?? word;
	for (const index of occurrencesOf(text, firstChunk)) {
		if (!isWordBoundaryAt(text, index)) continue;
		const wordEnd = wordEndAt(text, index, word);
		const end = wordEnd === -1 ? -1 : wordBoundaryEnd(text, wordEnd, allowPlural);
		if (end !== -1) return text.slice(index, end);
	}
	return null;
}
