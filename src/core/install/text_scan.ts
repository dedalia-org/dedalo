/**
 * LINEAR LINE SCANNING — the small character-class walks the installer, the
 * updater and the publication-host code use where a regex could not be PROVEN
 * linear (RC deep audit W3, the G2 class; test/unit/redos_lint_tripwire.test.ts).
 *
 * Why: a multiline `^\s*X` reads `\s` across line breaks, so EVERY line start
 * of a blank run re-scans the rest of the run (O(lines²)); a `\s+(.+)$` hands
 * the same whitespace back and forth between its two loops. These helpers read
 * each character once and say, by name, which regex semantics they reproduce:
 * `\s` is isRegexWhitespace (concepts/linear_text.ts), a LINE TERMINATOR is
 * what `.` refuses and a multiline `^`/`$` stops at (LF, CR, U+2028, U+2029).
 */

import { isRegexWhitespace } from '../concepts/linear_text.ts';

/** Is `char` a line terminator as the regex `.` / multiline `^` `$` read it? */
export function isLineTerminator(char: string): boolean {
	return char === '\n' || char === '\r' || char === ' ' || char === ' ';
}

/** `\s` that is not a line terminator — what a line's own leading run can hold. */
export function isHorizontalWhitespace(char: string): boolean {
	return isRegexWhitespace(char) && !isLineTerminator(char);
}

/** Index of the first character at/after `from` that `accept` refuses (text.length when none). */
export function skipWhile(text: string, from: number, accept: (char: string) => boolean): number {
	let index = from;
	while (index < text.length && accept(text.charAt(index))) index += 1;
	return index;
}

/** Index of the first line terminator at/after `from`, or -1. */
export function lineTerminatorFrom(text: string, from: number): number {
	const end = skipWhile(text, from, (char) => !isLineTerminator(char));
	return end === text.length ? -1 : end;
}

/** The next multiline `^` position strictly after `from` (one past a terminator), or -1. */
export function nextLineStart(text: string, from: number): number {
	const terminator = lineTerminatorFrom(text, from);
	return terminator === -1 ? -1 : terminator + 1;
}

/**
 * Where the `(.+)` of `\s+(.+)$` (no `m`) starts at `from`, or -1 — the greedy
 * whitespace run, then the rest. A run that reaches the end gives its LAST
 * character back to `.+` (when the run is ≥ 2 long), exactly as the
 * backtracking regex did. Whether `.` can read that rest (no line terminator)
 * is the caller's check — spacedRest, or one precomputed bound for many starts.
 */
export function spacedRestStart(text: string, from: number): number {
	const runEnd = skipWhile(text, from, isRegexWhitespace);
	const restStart = runEnd === text.length ? runEnd - 1 : runEnd;
	return restStart > from ? restStart : -1;
}

/** What `\s+(.+)$` (no `m`) captures at `from`, or null (see spacedRestStart). */
export function spacedRest(text: string, from: number): string | null {
	const restStart = spacedRestStart(text, from);
	if (restStart === -1 || lineTerminatorFrom(text, restStart) !== -1) return null;
	return text.slice(restStart);
}

/** A `KEYWORD <value>;` directive found at a position: its value and its `;`. */
interface SemicolonDirective {
	value: string;
	semicolon: number;
}

/**
 * The directive `keyword\s+([^;]+);` at `at`: null when it is not there, 'none'
 * when no `;` follows (then no later start can match either). `[^;]+` may read
 * whitespace and line breaks; when everything up to the `;` is whitespace, the
 * greedy `\s+` gives its LAST character back to the value (a run of ≥ 2),
 * exactly as the backtracking regex did.
 */
function semicolonDirectiveAt(
	text: string,
	at: number,
	keyword: string,
): SemicolonDirective | null | 'none' {
	const valueFrom = at + keyword.length;
	if (!text.startsWith(keyword, at) || !isRegexWhitespace(text.charAt(valueFrom))) return null;
	const semicolon = text.indexOf(';', valueFrom);
	if (semicolon === -1) return 'none';
	// `;` is no whitespace, so the run stops at it at the latest.
	const valueStart = skipWhile(text, valueFrom, isRegexWhitespace);
	if (valueStart < semicolon) return { value: text.slice(valueStart, semicolon), semicolon };
	return semicolon - valueFrom >= 2 ? { value: text.charAt(semicolon - 1), semicolon } : null;
}

/**
 * The group of every match of `/^\s*KEYWORD\s+([^;]+);/gm`, in order — the
 * nginx `listen` / `server_name` reader, as one pass (W3 ReDoS lint: the
 * multiline `^\s*` re-scanned blank runs from every line start, and `\s+` /
 * `[^;]+` overlapped). A `^\s*` that crosses line breaks lands on the same
 * first non-space character as the LAST line start before it, so each line
 * start skips only its own horizontal whitespace; a match resumes after its `;`.
 */
export function semicolonDirectiveValues(text: string, keyword: string): string[] {
	const values: string[] = [];
	let lineStart = 0;
	while (lineStart !== -1) {
		const found = semicolonDirectiveAt(
			text,
			skipWhile(text, lineStart, isHorizontalWhitespace),
			keyword,
		);
		if (found === 'none') break;
		if (found !== null) values.push(found.value);
		lineStart = nextLineStart(text, found === null ? lineStart : found.semicolon);
	}
	return values;
}

/**
 * The pragmatic single-address shape `^[^\s@]+@[^\s@]+\.[^\s@]+$` (the
 * mailer's isValidEmail and the installer's Let's Encrypt address — one rule,
 * linked): no whitespace, exactly one `@` with something before it, and a `.`
 * in the domain that is neither its first nor its last character. W3 ReDoS
 * lint: the regex's two `[^\s@]+` around the `.` overlapped (every dot of a
 * long dotted domain was a split point to try).
 */
export function hasEmailShape(value: string): boolean {
	if (skipWhile(value, 0, (char) => !isRegexWhitespace(char)) !== value.length) return false;
	const parts = value.split('@');
	return parts.length === 2 && (parts[0] ?? '') !== '' && hasInnerDot(parts[1] ?? '');
}

/** A `.` in `domain` that is neither its first nor its last character. */
function hasInnerDot(domain: string): boolean {
	const dot = domain.indexOf('.', 1);
	return dot !== -1 && dot < domain.length - 1;
}
