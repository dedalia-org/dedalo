/**
 * truncate_html — faithful port of PHP component_string_common::truncate_html
 * (:537-686). Used by text_area list values (max_chars 130 by default; the
 * fallback list path uses 200).
 *
 * Behavior contract (must match PHP byte-for-byte on real data):
 * - if the PLAIN text (tags stripped) fits in `length`, return input unchanged;
 * - scan tag/text pairs; tags are appended uncounted; void elements ignored
 *   for the open-tag stack; comments passed through;
 * - text length counts HTML entities as ONE character;
 * - cut at the last word boundary (space) unless `exact`;
 * - append `ending` ('...') and close all still-open tags in stack order.
 *
 * DOS-01 (2026-07-28 audit): the tag patterns use `<[^>]*>`, NOT `<.+?>`/`<.*?>`.
 * The lazy dot forms backtrack catastrophically on a long run of unclosed `<`
 * (a stored CKEditor value is attacker-controllable) — a 200 KB value froze the
 * event loop ~19 s. `<[^>]*>` stops at the first `>` exactly like the lazy form
 * for well-formed markup and never backtracks — but it is still O(n²) on a run
 * of unclosed `<` (each attempt scans to the end; CodeQL #7958, 2026-10-25). So
 * the plain-length strips use the linear `stripTags` (html_text.ts) and the pair
 * scan below stays bounded by MAX_SCAN_CHARS.
 */

import { isRegexWhitespace, trimEndRegexWhitespace } from '../../config/linear_text.ts';
import { stripTags } from './html_text.ts';

// ---------------------------------------------------------------------------
// Tag classification without backtracking (W3 ReDoS lint, the G2 class).
//
// The PHP-ported patterns this replaces — VOID_ELEMENT_PATTERN
// `^<(\s*.+?\/\s*|\s*(area|…|menuitem)(\s.+?)?)>$` (is), the opening-tag
// `^<\s*([^\s>!]+).*?>$` (s) and the stack-rebuild scan
// `<([^\s>/]+)(?:\s[^>]*)?>|<\/([^\s>]+)>` (gs) — were each quadratic on a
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

/** One match of the stack-rebuild scan: the whole tag and the opening OR closing name. */
export interface StackTagMatch {
	readonly tag: string;
	readonly openName: string | undefined;
	readonly closeName: string | undefined;
}

/**
 * End of a maximal run of `inRun` characters starting at `from`, memoised:
 * every start inside the last computed run ends where that run ends, so a long
 * run of `<` (each one a scan start) is walked once, not once per `<`.
 */
function runEndCache(text: string, inRun: (char: string) => boolean): (from: number) => number {
	let runStart = -1;
	let runEnd = -1;
	return (from) => {
		if (from >= runStart && from <= runEnd) return runEnd;
		runStart = from;
		runEnd = from;
		while (runEnd < text.length && inRun(text.charAt(runEnd))) runEnd += 1;
		return runEnd;
	};
}

/**
 * Find the unquoted closing `>` starting at `from`, memoised forward (a missing
 * `>` stays missing). Quote-aware so a `>` inside `'...'` or `"..."` attribute
 * values never terminates a tag early (SEC7-040).
 */
function findTagClose(text: string, from: number): number {
	let quote = '';
	for (let i = from; i < text.length; i += 1) {
		const ch = text.charAt(i);
		if (quote !== '') {
			if (ch === quote) quote = '';
			continue;
		}
		if (ch === '"' || ch === "'") {
			quote = ch;
			continue;
		}
		if (ch === '>') return i;
	}
	return -1;
}

function nextGreaterThanCache(text: string): (from: number) => number {
	let found = -2;
	let searchedFrom = -1;
	return (from) => {
		if (found === -1 && from >= searchedFrom) return -1;
		if (found >= from && found !== -2 && from >= searchedFrom) return found;
		searchedFrom = from;
		found = findTagClose(text, from);
		return found;
	};
}

/** Scanner state for {@link stackTagMatches}: the memoised runs over one text. */
interface StackScan {
	readonly text: string;
	readonly openRunEnd: (from: number) => number;
	readonly closeRunEnd: (from: number) => number;
	readonly nextGreaterThan: (from: number) => number;
}

/** Alternative 1 at `open`: `<([^\s>/]+)(?:\s[^>]*)?>` — the match end, or -1. */
function openingMatchEnd(scan: StackScan, open: number): number {
	const nameEnd = scan.openRunEnd(open + 1);
	if (nameEnd === open + 1) return -1;
	const after = scan.text.charAt(nameEnd);
	if (after === '>') return nameEnd + 1;
	if (!isRegexWhitespace(after)) return -1;
	const close = scan.nextGreaterThan(nameEnd + 1);
	return close === -1 ? -1 : close + 1;
}

/** Alternative 2 at `open`: `<\/([^\s>]+)>` — the match end, or -1. */
function closingMatchEnd(scan: StackScan, open: number): number {
	if (scan.text.charAt(open + 1) !== '/') return -1;
	const nameEnd = scan.closeRunEnd(open + 2);
	return nameEnd > open + 2 && scan.text.charAt(nameEnd) === '>' ? nameEnd + 1 : -1;
}

/** The match at `open` (alternative 1 first, as the regex), or null. */
function stackTagAt(scan: StackScan, open: number): StackTagMatch | null {
	const openingEnd = openingMatchEnd(scan, open);
	if (openingEnd !== -1) {
		const nameEnd = scan.openRunEnd(open + 1);
		return {
			tag: scan.text.slice(open, openingEnd),
			openName: scan.text.slice(open + 1, nameEnd),
			closeName: undefined,
		};
	}
	const closingEnd = closingMatchEnd(scan, open);
	if (closingEnd === -1) return null;
	return {
		tag: scan.text.slice(open, closingEnd),
		openName: undefined,
		closeName: scan.text.slice(open + 2, closingEnd - 1),
	};
}

/** Can `char` be part of a text run between tags (`[^<>]`)? */
function isTextChar(char: string): boolean {
	return char !== '<' && char !== '>';
}

/** End of the `[^<>]*` run starting at `from`. */
function textRunEnd(text: string, from: number): number {
	let end = from;
	while (end < text.length && isTextChar(text.charAt(end))) end += 1;
	return end;
}

/**
 * The (tag?, text) pairs of the retired `[...text.matchAll(/(<[^>]*>)?([^<>]*)/g)]`
 * — entry [1] the tag (undefined when absent), [2] the text run — in linear time.
 * The regex retried `[^>]*>` from every `<` of an unclosed run, each attempt
 * reading to the end: O(n²) (html_text tripwire + W3 ReDoS lint). Here the next
 * `>` is memoised. An empty match (a `<` with no `>` after it, a stray `>`)
 * still yields one empty pair and steps one character, as matchAll does.
 */
export function tagTextPairs(text: string): Array<[string | undefined, string]> {
	const pairs: Array<[string | undefined, string]> = [];
	const nextGreaterThan = nextGreaterThanCache(text);
	let at = 0;
	while (at <= text.length) {
		const close = text.charAt(at) === '<' ? nextGreaterThan(at + 1) : -1;
		const textStart = close === -1 ? at : close + 1;
		const textEnd = textRunEnd(text, textStart);
		pairs.push([
			close === -1 ? undefined : text.slice(at, close + 1),
			text.slice(textStart, textEnd),
		]);
		at = textEnd === at ? at + 1 : textEnd;
	}
	return pairs;
}

/**
 * Every match of the retired `/<([^\s>/]+)(?:\s[^>]*)?>|<\/([^\s>]+)>/gs`,
 * left to right, non-overlapping, in linear time.
 */
export function* stackTagMatches(text: string): Generator<StackTagMatch> {
	const scan: StackScan = {
		text,
		openRunEnd: runEndCache(
			text,
			(char) => char !== '>' && char !== '/' && !isRegexWhitespace(char),
		),
		closeRunEnd: runEndCache(text, (char) => char !== '>' && !isRegexWhitespace(char)),
		nextGreaterThan: nextGreaterThanCache(text),
	};
	let open = text.indexOf('<');
	while (open !== -1) {
		const match = stackTagAt(scan, open);
		if (match === null) {
			open = text.indexOf('<', open + 1);
			continue;
		}
		yield match;
		open = text.indexOf('<', open + match.tag.length);
	}
}
const ENTITY_PATTERN = /&[0-9a-z]{2,8};|&#[0-9]{1,7};|&#x[0-9a-f]{1,6};/gi;

/** Map a plain-text space position back to the HTML string (quote-aware, SEC7-040). */
function htmlSpacePosition(truncate: string, spacePosition: number): number {
	let charCount = 0;
	let inTag = false;
	let quote = '';
	for (let index = 0; index < truncate.length; index++) {
		const char = truncate[index];
		if (inTag) {
			if (quote !== '') {
				if (char === quote) quote = '';
			} else if (char === '"' || char === "'") {
				quote = char;
			} else if (char === '>') {
				inTag = false;
			}
			continue;
		}
		if (char === '<') {
			inTag = true;
			continue;
		}
		if (charCount === spacePosition) return index;
		charCount++;
	}
	return 0;
}

/** Rebuild the open-tags stack from a shortened HTML prefix. */
function rebuildOpenTags(truncate: string): string[] {
	const openTags: string[] = [];
	for (const match of stackTagMatches(truncate)) {
		const fullTag = match.tag;
		if (isVoidElementTag(fullTag) || fullTag.startsWith('<!--')) continue;
		if (match.openName !== undefined) {
			openTags.unshift(match.openName.toLowerCase());
		} else if (match.closeName !== undefined) {
			const position = openTags.indexOf(match.closeName.toLowerCase());
			if (position !== -1) openTags.splice(position, 1);
		}
	}
	return openTags;
}

export function truncateHtml(
	length: number,
	text: string,
	considerHtml = true,
	ending = '...',
	exact = false,
): string {
	let truncate = '';
	let openTags: string[] = [];

	// DOS-01 (2026-07-28 audit): matching `<…>` against a long run of UNCLOSED
	// `<` is O(n²) at EVERY position regardless of the tag pattern (each `<` scans
	// forward for a `>` that never comes) — a 200 KB stored CKEditor value froze
	// the event loop ~19 s. This produces a LIST PREVIEW of at most `length` (≤200)
	// plain chars, so any input far larger carries no preview value: cap the raw
	// input the scan sees. 16 KiB holds thousands of plain chars — vastly more
	// than `length` — for any non-adversarial markup ratio, so a real preview is
	// unchanged while the worst case is bounded to a few hundred ms.
	const MAX_SCAN_CHARS = 16 * 1024;
	if (text.length > MAX_SCAN_CHARS) {
		// biome-ignore lint/style/noParameterAssign: a deliberate input clamp — every later read must see the bounded text, and a shadow variable invites using the unbounded one
		text = text.slice(0, MAX_SCAN_CHARS);
	}

	if (considerHtml) {
		// Whole text fits? (plain length, tags stripped)
		if (stripTags(text).length <= length) {
			return text;
		}
		// Split into (tag?, text) pairs — PHP preg_match_all('/(<.+?>)?([^<>]*)/s').
		const lines = tagTextPairs(text);
		let totalLength = ending.length;

		for (const [tag, content] of lines) {
			if (tag !== undefined && tag !== '') {
				if (/^<!--.*?-->$/s.test(tag)) {
					truncate += tag; // comments pass through
				} else if (isVoidElementTag(tag)) {
					truncate += tag; // void element: no stack effect
				} else {
					const closing = /^<\s*\/([^\s]+?)\s*>$/s.exec(tag);
					if (closing !== null) {
						const position = openTags.indexOf((closing[1] as string).toLowerCase());
						if (position !== -1) openTags.splice(position, 1);
						truncate += tag;
					} else {
						const openingName = openingTagName(tag);
						if (openingName !== null) openTags.unshift(openingName.toLowerCase());
						truncate += tag;
					}
				}
			}
			// Plain-length of this text chunk; entities count as one char.
			const contentLength = content.replace(ENTITY_PATTERN, ' ').length;
			if (totalLength + contentLength > length) {
				let left = length - totalLength;
				let entitiesLength = 0;
				for (const entity of content.matchAll(ENTITY_PATTERN)) {
					if ((entity.index as number) + 1 - entitiesLength <= left) {
						left--;
						entitiesLength += entity[0].length;
					} else {
						break;
					}
				}
				truncate += content.slice(0, left + entitiesLength);
				break;
			}
			truncate += content;
			totalLength += contentLength;
			if (totalLength >= length) break;
		}
	} else {
		if (text.length <= length) return text;
		truncate = text.slice(0, length - ending.length);
	}

	// Word-boundary cut.
	if (!exact) {
		const plainTruncate = considerHtml ? stripTags(truncate) : truncate;
		const spacePosition = plainTruncate.lastIndexOf(' ');
		if (spacePosition !== -1) {
			if (considerHtml) {
				const htmlPosition = htmlSpacePosition(truncate, spacePosition);
				if (htmlPosition > 0) {
					truncate = truncate.slice(0, htmlPosition);
					openTags = rebuildOpenTags(truncate);
				}
			} else {
				truncate = truncate.slice(0, spacePosition);
			}
		}
	}

	truncate += ending;
	if (considerHtml) {
		for (const tag of openTags) {
			truncate += `</${tag}>`;
		}
	}
	return truncate;
}
