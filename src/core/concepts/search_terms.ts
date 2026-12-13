/**
 * THE SEARCH-TEXT VIEW a builder renders, shared by the builders
 * (search/builders/types.ts splitSearchTerms) and the client door's per-SQO term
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
	const unwrapped = Array.isArray(q) ? q[0] : q;
	const value = isValueBox(unwrapped) ? unwrapped.value : unwrapped;
	return value === undefined || value === null ? null : String(value);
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
 * The words of a q string as a q_split leaf fans them out (PHP
 * split_search_terms): operators and wildcards glued to their word, then
 * whitespace-split. Linear in `q`. No cap here — the builders refuse past
 * MAX_SEARCH_TERMS, the client door past the per-SQO budget.
 */
export function splitSearchWords(q: string): string[] {
	// The operator glue is linear as written: it starts only at an operator and
	// `\s+` after it always succeeds once it matched one char — no failed retry.
	const compacted = glueStarsToPrevious(q.replace(/(!=|==|!!|!\*|=|-)\s+/g, '$1'));
	return compacted.split(/\s/).filter((token) => token.length > 0);
}
