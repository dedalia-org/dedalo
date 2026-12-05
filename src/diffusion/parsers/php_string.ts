/**
 * PHP string semantics shared by the parser family.
 *
 * LEAF MODULE ON PURPOSE: parser_text and parser_helper both need phpTrim and
 * parser_text already imports parser_helper (merge/replace), so hosting it in
 * either one closes a static-import cycle (import_scc_tripwire, S2-20).
 * Keep this file dependency-free.
 */

/**
 * PHP trim() semantics, which are NOT JavaScript's.
 *
 * PHP trims exactly " \t\n\r\0\x0B". JS String.prototype.trim() also strips every
 * Unicode WhiteSpace code point — including U+00A0 NO-BREAK SPACE, which a
 * decoded `&nbsp;` becomes. v6 therefore publishes a trailing nbsp and a JS
 * .trim() silently eats it, one character per affected cell (measured: 140 cells
 * across games.body and games.abstract, every one differing by exactly this).
 * Oracle: v6 class.component_text_area.php :1262-1264 — the boundary `&nbsp;`
 * ENTITY is stripped by the preg_replace above it; the DECODED character is not.
 */
export function phpTrim(value: string): string {
	// Index scan, not `/^[…]+|[…]+$/g`: the unanchored `[…]+$` alternative is
	// O(run²) on a long interior run (W3 ReDoS lint). Inlined: leaf module.
	let start = 0;
	let end = value.length;
	while (start < end && PHP_TRIM_CHARS.includes(value.charAt(start))) start += 1;
	while (end > start && PHP_TRIM_CHARS.includes(value.charAt(end - 1))) end -= 1;
	return value.slice(start, end);
}

/** PHP trim()'s default charlist — \0 and \x0B included. */
const PHP_TRIM_CHARS = ' \t\n\r\0\x0B';
