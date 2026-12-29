/**
 * THE SEARCH-TEXT VIEW a builder renders, shared by the builders
 * (search/builders/types.ts splitLeafUnits) and the client door's per-SQO term
 * budget (concepts/sqo.ts, RCY-037): ONE normaliser and ONE word split, so the
 * budget counts exactly the tokens the builders fan out to — a copy would drift
 * (a non-string `q` counted as one term while the builder split it into 256).
 * Kernel-pure: no imports.
 */

/**
 * Normalize a q payload to a plain string (PHP extract_normalized_q):
 * unwraps [scalar] and [{value:…}] shapes. Returns null when q is absent.
 */
export function extractNormalizedQ(q: unknown): string | null {
	const value = unboxedQ(q);
	return value === undefined || value === null ? null : String(value);
}

/** The one value of a q: out of its `[…]` list and its `{value: …}` box, whatever its type. */
export function unboxedQ(q: unknown): unknown {
	const unwrapped = Array.isArray(q) ? q[0] : q;
	return isValueBox(unwrapped) ? unwrapped.value : unwrapped;
}

/** A `{value: …}` wrapper (the dataframe / item shape a q may arrive in). */
function isValueBox(value: unknown): value is { value: unknown } {
	return value !== null && typeof value === 'object' && 'value' in value;
}

/** One whitespace unit, exactly as the regex `\s` class reads it. */
const WHITESPACE_RUN = /\s+/y;

/** The end of the whitespace run starting at `index` (== index when there is none). Linear: a sticky greedy run never backtracks. */
function whitespaceRunEnd(text: string, index: number): number {
	WHITESPACE_RUN.lastIndex = index;
	return WHITESPACE_RUN.test(text) ? WHITESPACE_RUN.lastIndex : index;
}

/**
 * `text` with every whitespace run that is directly followed by `*` removed —
 * the linear twin of `.replace(/\s+(\*)/g, '$1')`, which retried at every
 * space of a run with no `*` after it and rescanned the run: O(run²) (RCX-024,
 * 1 MB of spaces ≈ 500 s, for a leaf that yields two tokens).
 */
function glueStarsToPrevious(text: string): string {
	let out = '';
	let index = 0;
	while (index < text.length) {
		const runEnd = whitespaceRunEnd(text, index);
		if (runEnd === index) {
			out += text[index];
			index += 1;
			continue;
		}
		if (text[runEnd] !== '*') out += text.slice(index, runEnd);
		index = runEnd;
	}
	return out;
}

/**
 * The words of a q string as a q_split leaf fans them out: wildcards glued to
 * their word, then whitespace-split. A blank is no part of a sign: `a - b` holds
 * the word `-` (RDA-657). Linear in `q`. No cap here — the builders refuse past
 * MAX_SEARCH_TERMS, the client door past the per-SQO budget.
 */
function splitSearchWords(q: string): string[] {
	return glueStarsToPrevious(q)
		.split(/\s/)
		.filter((token) => token.length > 0);
}

/** A word a builder would read as an operator though it is text: a comparison sign, or nothing but dashes. */
const SIGN_WORD = /^(?:[!=]=|!!|!\*|=|-+$)/;

/**
 * The words of free text with no `q_operator`. The text may begin with `-` ("does not
 * contain", blanks allowed after it), and `-word` excludes anywhere. Any other sign after
 * the first word is the text the title holds (`Museo Nacional - Sala 3`, `Lote = 5`): it
 * goes out behind `+`, the sign that says "this text" (builders/types.ts containsTerm).
 * So does a quoted word, wherever it stands: a literal is compared with the whole value,
 * and here the value holds other words too (`Moneda 'Roma' plata`, RDA-1589). A star
 * between blanks (`Tesoro Dinar * RIC 25`) is a word of its own, that any text answers;
 * glued to `Dinar` it asked that the whole value begin with it.
 */
function splitFreeWords(q: string): string[] {
	const words = q
		.replace(/^\s*-\s+/, '-')
		.split(/\s/)
		.filter((word) => word !== '');
	return words.map((word, index) => {
		if (isLiteralQ(word)) return `+${word}`;
		return index > 0 && SIGN_WORD.test(word) ? `+${withoutEndStars(word)}` : word;
	});
}

/**
 * A sign word without the stars that end it: they would anchor it (`!*` goes out as the
 * text `!`). A star inside it (`=*A*B`) is its text.
 */
function withoutEndStars(word: string): string {
	let end = word.length;
	while (end > 0 && word[end - 1] === '*') end -= 1;
	return word.slice(0, end);
}

/**
 * The q the search panel sends when the operator box is filled and the value box
 * is not (client core/search/js/search.js): an ABSENT value, never a text.
 */
const ONLY_OPERATOR_Q = 'only_operator';

/** A leaf's q as given, the {@link ONLY_OPERATOR_Q} sentinel (bare, or boxed) read as absent (RDA-043). */
export function searchLeafQ(q: unknown): unknown {
	return extractNormalizedQ(q) === ONLY_OPERATOR_Q ? null : q;
}

/** Operators that compare with a value: without one they ask nothing (owner C41). */
const VALUE_OPERATORS: ReadonlySet<string> = new Set([
	'',
	'=',
	'==',
	'!=',
	'!==',
	'>',
	'>=',
	'<',
	'<=',
	'-',
	'...',
	',',
]);

/**
 * Does the leaf ask NOTHING — no value, and no operator that needs none (`*`,
 * `!*`, `!!`)? An empty input contributes nothing to the search. An object or a
 * list of objects (a locator, a date) is a value; its emptiness is its builder's.
 */
export function isEmptySearchInput(q: unknown, qOperator: string | null | undefined): boolean {
	return searchValues(q).every((value) => isEmptyValue(searchLeafQ(value), qOperator));
}

function isEmptyValue(value: unknown, qOperator: string | null | undefined): boolean {
	if (isStructured(Array.isArray(value) ? value[0] : value)) return false;
	return VALUE_OPERATORS.has(`${qOperator ?? ''}${extractNormalizedQ(value) ?? ''}`.trim());
}

/**
 * The values of a q: the members of its list that hold something, any of which may
 * match (WC-2026-12-23-search-leaf-applied-or-refused). A q of one value, or of none,
 * is answered as it came. A relation's locator list is ONE value: its builder reads it.
 */
export function searchValues(q: unknown): unknown[] {
	if (!Array.isArray(q) || q.length < 2) return [q];
	const held = q.filter(holdsSearchValue);
	return held.length === 0 ? [q[0]] : held;
}

/** Does one member of a q list hold a value? null, a blank text and the panel's sentinel do not. */
function holdsSearchValue(member: unknown): boolean {
	return isStructured(member) || (extractNormalizedQ(searchLeafQ(member)) ?? '').trim() !== '';
}

/** An object that is a value of its own (a locator, a date), not a `{value}` box. */
export function isStructured(value: unknown): boolean {
	return value !== null && typeof value === 'object' && !isValueBox(value);
}

/** PHP search::is_literal — q wrapped in single quotes means exact match. */
export function isLiteralQ(q: string): boolean {
	return q.length >= 2 && q.startsWith("'") && q.endsWith("'");
}

/** An operator that is applied to the WHOLE term, with the blanks typed after it. */
const WHOLE_TERM_OPERATOR = /^(!\*|!=|==|!!|=|\*)\s*/;

/**
 * THE UNITS of a text leaf with q_split (RDA-021): only free text (and `-`, "does
 * not contain") fans out word by word; an operator that reads the whole value —
 * `==`, `=`, `!=`, `!!`, `!*`, `*`, a quoted literal, `text*` / `*text` — keeps its
 * term in ONE unit, wherever the operator travels (q_operator or glued to q). It
 * was split first and read after, so `!=Roma Antica` asked "not Roma AND contains
 * Antica" and `==` could match nothing. Shared by the builder, the deep path, the
 * duplicate-aggregate count and the client term budget.
 */
export function splitSearchUnits(q: string, qOperator: string | null | undefined): string[] {
	const term = q.trim();
	if (term === '') return [];
	if (qOperator) return WHOLE_TERM_OPERATOR.test(qOperator) ? [term] : splitSearchWords(q);
	return isWholeTerm(term) ? [term.replace(WHOLE_TERM_OPERATOR, '$1')] : splitFreeWords(q);
}

/** Does a glued q read the whole value (an operator, a literal, an anchored wildcard)? */
function isWholeTerm(term: string): boolean {
	return WHOLE_TERM_OPERATOR.test(term) || isLiteralQ(term) || term.endsWith('*');
}

/** For search_bounds_linear_native: the word split against its retired regex, and its cost. */
export const __test = { splitSearchWords };
