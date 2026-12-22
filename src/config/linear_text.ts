/**
 * LINEAR TEXT EDGES — trimming a run of characters off the start or the end of
 * a string in O(n), for the places that used an unanchored `X+$` regex
 * (RC deep audit W3, the G2 class).
 *
 * Why not the regex: `/\/+$/`, `/[\r\n]+$/`, `/^_+|_+$/g` … look harmless, but a
 * backtracking engine tries `X+$` at EVERY X of an interior run, consumes the
 * rest of the run, fails at the next character and gives the run back one by
 * one: O(run²). A value with a long interior run (`'/' × 100k + 'a'`) costs
 * seconds on the one event loop. These loops read each character once.
 *
 * The lint that keeps the class closed is test/unit/redos_lint_tripwire.test.ts.
 */

/** Index of the first character of `text` (from `start`) NOT accepted by `inRun`. */
function runEndFrom(text: string, start: number, inRun: (char: string) => boolean): number {
	let index = start;
	while (index < text.length && inRun(text.charAt(index))) index += 1;
	return index;
}

/** One past the last character (down to `floor`) NOT accepted by `inRun`. */
function runStartBefore(text: string, floor: number, inRun: (char: string) => boolean): number {
	let end = text.length;
	while (end > floor && inRun(text.charAt(end - 1))) end -= 1;
	return end;
}

/** A membership test for a literal character set. */
function charSet(chars: string): (char: string) => boolean {
	return (char) => chars.includes(char);
}

/** `text` without its trailing run of `chars` — the linear `text.replace(/[chars]+$/, '')`. */
export function trimEndChars(text: string, chars: string): string {
	return text.slice(0, runStartBefore(text, 0, charSet(chars)));
}

/** `text` without its leading run of `chars` — `text.replace(/^[chars]+/, '')`. */
export function trimStartChars(text: string, chars: string): string {
	return text.slice(runEndFrom(text, 0, charSet(chars)));
}

/** `text` without its leading AND trailing runs of `chars` — `text.replace(/^[c]+|[c]+$/g, '')`. */
export function trimChars(text: string, chars: string): string {
	const inRun = charSet(chars);
	const start = runEndFrom(text, 0, inRun);
	return text.slice(start, runStartBefore(text, start, inRun));
}

/** One whitespace character as the regex `\s` class reads it. */
const WHITESPACE = /^\s$/;

/** Is `char` a regex-`\s` character? */
export function isRegexWhitespace(char: string): boolean {
	return WHITESPACE.test(char);
}

/** `text` without its trailing whitespace run as `\s` reads it — the linear `replace(/\s+$/, '')`. */
export function trimEndRegexWhitespace(text: string): string {
	return text.slice(0, runStartBefore(text, 0, isRegexWhitespace));
}

/** Does `text` end with a run of ≥1 characters accepted by `inRun`? Returns the run's start, or -1. */
export function trailingRunStart(text: string, inRun: (char: string) => boolean): number {
	const start = runStartBefore(text, 0, inRun);
	return start === text.length ? -1 : start;
}

/**
 * `text` without the leading zeros that are followed by a digit — the
 * `replace(/^0+(?=\d)/, '')` of number canonicalisers, without the lookahead the
 * ReDoS checker cannot model: a zero run followed by a digit goes whole; one
 * followed by anything else keeps its last zero (`'000'` → `'0'`, `'00a'` → `'0a'`).
 */
export function trimLeadingZerosBeforeDigit(text: string): string {
	const run = runEndFrom(text, 0, (char) => char === '0');
	const strip = /^\d$/.test(text.charAt(run)) ? run : run - 1;
	return strip > 0 ? text.slice(strip) : text;
}
