/**
 * THE MATCH TRIM — the ONE whitespace rule for "the same text, as a whole
 * value" (T0-12, D4b): the iri label import trims a label with it, and the
 * Postgres match fold (db/matrix.ts `foldMatchText` /
 * `readSectionIdsByFoldedValue`) strips the SAME set from both sides.
 *
 * Why a set of our own: Postgres `btrim(x)` strips the ASCII SPACE only, while
 * the JS side trimmed with `String.prototype.trim` (all Unicode white space and
 * line terminators). A stored label "Nomisma " or "Nomisma\t" then folded
 * differently from an imported "Nomisma" and a DUPLICATE label was created
 * next to it. This set IS `String.prototype.trim`'s — ECMAScript WhiteSpace
 * (TAB, VT, FF, SP, NBSP, ZWNBSP and every Zs) plus LineTerminator (LF, CR, LS,
 * PS) — pinned code point by code point in `test/unit/match_text.test.ts`.
 *
 * The class is built from CODE POINTS (below) into literal characters, so the
 * same pattern source is valid in a JS RegExp and as a bound Postgres ARE:
 * inside a bracket expression none of them is special.
 */

/** The match-trim code points: ECMAScript WhiteSpace + LineTerminator. */
const MATCH_SPACE_CODE_POINTS = [
	0x09, 0x0a, 0x0b, 0x0c, 0x0d, 0x20, 0xa0, 0x1680, 0x2000, 0x2001, 0x2002, 0x2003, 0x2004, 0x2005,
	0x2006, 0x2007, 0x2008, 0x2009, 0x200a, 0x2028, 0x2029, 0x202f, 0x205f, 0x3000, 0xfeff,
];

const MATCH_SPACE_CLASS = `[${String.fromCodePoint(...MATCH_SPACE_CODE_POINTS)}]`;

/**
 * The pattern (leading OR trailing run), applied with the global flag — the
 * POSTGRES half only (`regexp_replace`, db/matrix.ts). Postgres' regex engine
 * is not a backtracking one; JS's is, and on THIS pattern it is O(n²): the
 * unanchored `[ws]+$` alternative is retried at every space of an INTERIOR
 * run and rescans the run each time (RCX-044 — 'a' + 40k spaces + 'b' took
 * 0.8 s, 1M spaces ~8 min, on an import preflight a read-level user reaches).
 * So the JS half below is an index scan over the SAME code-point set, never
 * this pattern compiled as a JS RegExp.
 */
export const MATCH_TRIM_PATTERN = `^${MATCH_SPACE_CLASS}+|${MATCH_SPACE_CLASS}+$`;

const MATCH_SPACE_UNITS: ReadonlySet<number> = new Set(MATCH_SPACE_CODE_POINTS);

/**
 * A text with the match trim applied (the JS half of the one rule): leading
 * and trailing runs of the match-space set removed, in O(n). Every code point
 * of the set is a single UTF-16 unit, so a unit scan is exact.
 */
export function trimMatchText(text: string): string {
	const start = firstNonSpace(text);
	return text.slice(start, lastNonSpaceEnd(text, start));
}

/** Index of the first unit outside the match-space set (text.length when none). */
function firstNonSpace(text: string): number {
	let index = 0;
	while (index < text.length && MATCH_SPACE_UNITS.has(text.charCodeAt(index))) index += 1;
	return index;
}

/** One past the last unit outside the set, scanning back no further than `floor`. */
function lastNonSpaceEnd(text: string, floor: number): number {
	let end = text.length;
	while (end > floor && MATCH_SPACE_UNITS.has(text.charCodeAt(end - 1))) end -= 1;
	return end;
}
