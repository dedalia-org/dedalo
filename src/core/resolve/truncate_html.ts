/**
 * truncate_html — faithful port of PHP component_string_common::truncate_html
 * (:537-686). Used by text_area list values (max_chars 130 by default; the
 * fallback list path uses 200).
 *
 * Behavior contract (must match PHP byte-for-byte on real data):
 * - if the PLAIN text (tags stripped) fits in `length`, return input unchanged;
 * - scan tag/text pairs (a tag as HTML defines it); tags are appended uncounted; void elements ignored
 *   for the open-tag stack; comments passed through;
 * - text length counts HTML entities as ONE character;
 * - cut at the last word boundary (space);
 * - append `ending` ('...') and close all still-open tags in stack order.
 *
 * SAFETY (RDA-045): the pair scanner reads tags as HTML does and never hands out a
 * tag the input ends inside, so a cut cannot fall in an attribute. The SERVED value
 * is guaranteed by the caller, not here: component_text_area/emit.ts
 * servedTextPreview passes it through the one sanitizer.
 *
 * DOS-01 (2026-07-28 audit): one forward scan, linear, over at most MAX_SCAN_CHARS.
 */

import { isRegexWhitespace, trimEndRegexWhitespace } from '../../config/linear_text.ts';

// ---------------------------------------------------------------------------
// Tag classification without backtracking (W3 ReDoS lint, the G2 class).
//
// The PHP-ported patterns this replaces — VOID_ELEMENT_PATTERN
// `^<(\s*.+?\/\s*|\s*(area|…|menuitem)(\s.+?)?)>$` (is), the opening-tag
// `^<\s*([^\s>!]+).*?>$` (s) and the stack-rebuild scan
// (gone: one scanner decides) — were each quadratic on a
// run of whitespace / `<` / `<<\t` inside a stored CKEditor value, which is
// attacker-controllable. Each function below decides the SAME match (and the
// same captures) reading every character a bounded number of times; the
// retired regexes are their oracles in test/unit/redos_timing_proofs_core_native.test.ts.
// ---------------------------------------------------------------------------

/** The void element names, in the retired alternation's order. */
const VOID_ELEMENT_NAMES = [
	'area',
	'base',
	'basefont',
	'br',
	'col',
	'embed',
	'frame',
	'hr',
	'img',
	'input',
	'isindex',
	'link',
	'meta',
	'param',
	'source',
	'track',
	'wbr',
	'command',
	'keygen',
	'menuitem',
] as const;

/**
 * ASCII-only lower-casing: what a non-unicode `i` regex folds. A regex without
 * `u` never folds a non-ASCII character onto an ASCII one, so `String#toLowerCase`
 * (KELVIN SIGN → 'k') would admit names the pattern refused.
 */
function asciiLower(text: string): string {
	let out = '';
	for (let index = 0; index < text.length; index += 1) {
		const code = text.charCodeAt(index);
		out += code >= 65 && code <= 90 ? String.fromCharCode(code + 32) : text.charAt(index);
	}
	return out;
}

/** Index of the first character at or after `from` that is not regex-`\s`. */
function skipWhitespace(text: string, from: number): number {
	let index = from;
	while (index < text.length && isRegexWhitespace(text.charAt(index))) index += 1;
	return index;
}

/**
 * Alternative 1 of the void pattern, `\s*.+?\/\s*` over the tag's INNER text:
 * a `/` followed only by whitespace, with at least one character before it.
 * Since `/` is not whitespace it can only be the last non-whitespace character.
 */
function isSelfClosingInner(inner: string): boolean {
	const content = trimEndRegexWhitespace(inner);
	return content.length >= 2 && content.endsWith('/');
}

/**
 * Alternative 2, `\s*(name)(\s.+?)?`: leading whitespace, a void name (any of
 * them — `base` failing hands over to `basefont`), then nothing, or a
 * whitespace character plus at least one more character.
 */
function isVoidNamedInner(inner: string): boolean {
	const start = skipWhitespace(inner, 0);
	const folded = asciiLower(inner.slice(start, start + 8));
	for (const name of VOID_ELEMENT_NAMES) {
		if (!folded.startsWith(name)) continue;
		const rest = inner.length - start - name.length;
		if (rest === 0 || (rest >= 2 && isRegexWhitespace(inner.charAt(start + name.length))))
			return true;
	}
	return false;
}

/** A void / self-closing tag: the retired VOID_ELEMENT_PATTERN, linear. */
export function isVoidElementTag(tag: string): boolean {
	if (tag.length < 2 || !tag.startsWith('<') || !tag.endsWith('>')) return false;
	const inner = tag.slice(1, -1);
	return isSelfClosingInner(inner) || isVoidNamedInner(inner);
}

/** Can `char` be part of an opening tag's name (`[^\s>!]`)? */
function isOpeningNameChar(char: string): boolean {
	return char !== '>' && char !== '!' && !isRegexWhitespace(char);
}

/**
 * The name an OPENING tag pushes on the stack: `^<\s*([^\s>!]+).*?>$` (s),
 * linear. The name run is maximal (a shorter one only hands characters to the
 * `.*?`), and `.*?>$` holds iff the tag ends with `>` — which the name run,
 * never containing `>`, cannot have swallowed.
 */
export function openingTagName(tag: string): string | null {
	if (!isAngleWrapped(tag)) return null;
	const nameStart = skipWhitespace(tag, 1);
	let nameEnd = nameStart;
	while (nameEnd < tag.length && isOpeningNameChar(tag.charAt(nameEnd))) nameEnd += 1;
	return nameEnd > nameStart ? tag.slice(nameStart, nameEnd) : null;
}

/** `<…>` with both brackets (a lone `<>` counts; a lone `<` or `>` does not). */
function isAngleWrapped(tag: string): boolean {
	return tag.length >= 2 && tag.startsWith('<') && tag.endsWith('>');
}

/** Does HTML open markup with `<` + `next`? A letter, `/`, `!` or `?`; any other `<` is text. */
function opensMarkup(next: string): boolean {
	return /^[a-z/!?]$/i.test(next);
}

/** The first `<` at or after `from` that opens markup (the text's end when none does). */
function nextMarkup(text: string, from: number): number {
	let open = text.indexOf('<', from);
	while (open !== -1 && !opensMarkup(text.charAt(open + 1))) open = text.indexOf('<', open + 1);
	return open === -1 ? text.length : open;
}

/** One past the last character of `end` at or after `from`, or -1. */
function endAfter(text: string, end: string, from: number): number {
	const at = text.indexOf(end, from);
	return at === -1 ? -1 : at + end.length;
}

/** End of the comment at `open` (`<!--`): its own `-->`, whatever quotes or `>` it holds. */
function commentEnd(text: string, open: number): number {
	for (const empty of ['<!-->', '<!--->']) {
		if (text.startsWith(empty, open)) return open + empty.length;
	}
	return endAfter(text, '-->', open + 4);
}

/**
 * End of the element tag at `open`, or -1: its first `>` outside an attribute's
 * quoted value (SEC7-040). A quote opens a value only after `=`, as in HTML — in
 * `<p l'anvers>` it is part of a name.
 */
function elementTagEnd(text: string, open: number): number {
	let last = '';
	for (let at = open + 1; at < text.length; at += 1) {
		const char = text.charAt(at);
		if (char === '>') return at + 1;
		if (last === '=') at = quotedValueEnd(text, at);
		last = isRegexWhitespace(char) ? last : char;
	}
	return -1;
}

/** The closing quote of the value starting at `at` (the text's end when never closed); `at` itself when unquoted. */
function quotedValueEnd(text: string, at: number): number {
	const quote = text.charAt(at);
	if (quote !== '"' && quote !== "'") return at;
	const close = text.indexOf(quote, at + 1);
	return close === -1 ? text.length : close;
}

/** End of the markup at `open`, or -1 when the text ends inside it. */
function markupEnd(text: string, open: number): number {
	if (text.startsWith('<!--', open)) return commentEnd(text, open);
	if (/^<\/?[a-z]/i.test(text.slice(open, open + 3))) return elementTagEnd(text, open);
	return endAfter(text, '>', open); // `<!…>`, `<?…>`, `</ …>`: to the first `>`
}

/**
 * The text as (tag?, text) pairs: entry [0] the tag (undefined before the first
 * one), [1] the text up to the next tag. A tag starts and ends where HTML starts
 * and ends it (RDA-045): the PHP pattern `(<.+?>)?([^<>]*)` took ANY `<` for a tag,
 * so a raw `< b '` opened a quote no browser opens and the cut fell inside the next
 * real attribute. Joined, the pairs ARE the text — less a tag the text ends inside,
 * which is no content: so any prefix of pairs ends in the data state. Linear: an
 * unclosed tag ends the scan.
 */
export function tagTextPairs(text: string): Array<[string | undefined, string]> {
	const first = nextMarkup(text, 0);
	const pairs: Array<[string | undefined, string]> = [];
	if (first > 0) pairs.push([undefined, text.slice(0, first)]);
	let open = first;
	while (open < text.length) {
		const end = markupEnd(text, open);
		if (end === -1) break;
		const next = nextMarkup(text, end);
		pairs.push([text.slice(open, end), text.slice(end, next)]);
		open = next;
	}
	return pairs;
}

const ENTITY_PATTERN = /&[0-9a-z]{2,8};|&#[0-9]{1,7};|&#x[0-9a-f]{1,6};/gi;

/** What one tag does to the open-tag stack (innermost first). */
function trackTag(openTags: string[], tag: string): void {
	if (/^<[!?]/.test(tag) || isVoidElementTag(tag)) return;
	const closing = /^<\/([^\s>]+)/.exec(tag)?.[1];
	if (closing !== undefined) {
		dropFirst(openTags, closing.toLowerCase());
		return;
	}
	const openingName = openingTagName(tag);
	if (openingName !== null) openTags.unshift(openingName.toLowerCase());
}

function dropFirst(names: string[], name: string): void {
	const position = names.indexOf(name);
	if (position !== -1) names.splice(position, 1);
}

/** The first `left` characters of a text run, an entity counting as ONE. */
function visiblePrefix(content: string, left: number): string {
	let room = left;
	let entitiesLength = 0;
	for (const entity of content.matchAll(ENTITY_PATTERN)) {
		if (entity.index + 1 - entitiesLength > room) break;
		room--;
		entitiesLength += entity[0].length;
	}
	return content.slice(0, Math.max(0, room + entitiesLength));
}

/** The cut text and the tags still open at the cut (innermost first). */
interface HtmlCut {
	html: string;
	openTags: string[];
}

/** The first `room` visible characters of the pairs, cut at their last space when they have one. */
function cutPairs(pairs: ReadonlyArray<[string | undefined, string]>, room: number): HtmlCut {
	const openTags: string[] = [];
	let html = '';
	let atSpace: HtmlCut | null = null;
	let used = 0;
	for (const [tag = '', content] of pairs) {
		if (tag !== '') trackTag(openTags, tag);
		const shown = visiblePrefix(content, room - used);
		html += tag;
		const space = shown.lastIndexOf(' ');
		if (space !== -1) atSpace = { html: html + shown.slice(0, space), openTags: [...openTags] };
		html += shown;
		used += content.replace(ENTITY_PATTERN, ' ').length;
		if (used >= room) break;
	}
	return atSpace?.html ? atSpace : { html, openTags };
}

/** Every pair, uncut, and the tags left open at its end (innermost first). */
function wholePairs(pairs: ReadonlyArray<[string | undefined, string]>): HtmlCut {
	const openTags: string[] = [];
	let html = '';
	for (const [tag = '', content] of pairs) {
		if (tag !== '') trackTag(openTags, tag);
		html += tag + content;
	}
	return { html, openTags };
}

/**
 * DOS-01 (2026-07-28 audit): this produces a PREVIEW of at most `length` (≤220)
 * plain characters, so the scan sees at most 16 KiB of the input — thousands of
 * plain characters for any real markup ratio.
 */
const MAX_SCAN_CHARS = 16 * 1024;

/**
 * The preview of `text`. `sourceCut`: the caller already dropped the end of the source,
 * so the preview is marked as cut even when everything left of it fits (RDA-664).
 */
export function truncateHtml(
	length: number,
	text: string,
	ending = '...',
	sourceCut = false,
): string {
	const pairs = tagTextPairs(text.slice(0, MAX_SCAN_CHARS));
	const plainLength = pairs.reduce((sum, [, content]) => sum + content.length, 0);
	const cut = sourceCut || text.length > MAX_SCAN_CHARS;
	// The whole text fits: unchanged — less a tag it ends inside, never served open.
	if (plainLength <= length && !cut) return wholePairs(pairs).html;
	const { html, openTags } =
		plainLength <= length ? wholePairs(pairs) : cutPairs(pairs, length - ending.length);
	return html + ending + openTags.map((tag) => `</${tag}>`).join('');
}
