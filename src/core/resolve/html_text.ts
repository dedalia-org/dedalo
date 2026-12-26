/**
 * html_text — the ONE home of regex-shaped tag matching and of `&amp;` decoding
 * for server-side "rich text → plain text" work (CodeQL #7958
 * js/polynomial-redos; #7934/#7935/#7936 js/double-escaping, 2026-10-25).
 *
 * ENFORCED, not claimed: `html_text_tripwire` refuses, in src/, tools/<tool>/server
 * and publication/<pkg>/src, any unanchored regex that matches a tag up to its first `>`
 * (`<…[^>]*>`) and any CHAINED decode step of `&amp;`, outside this file — each
 * survivor carries a named reason in the gate. (`babel.ts sanitizeBabelResult` removes
 * only known elements and keeps any other `<`: a different function, also linear.)
 *
 * WHY A LOOP, NOT `/<[^>]*>/g`. That regex is the right MEANING (a tag ends at
 * the first `>`), but a regex engine retries it at every `<`: on a run of
 * UNCLOSED `<` each attempt scans to the end of the input before failing, so
 * `'<'.repeat(n)` costs O(n²) — measured 0.7 s at 64 KB on Bun/JSC, per call, on
 * the single event loop. `stripTags` returns byte-identical output to
 * `text.replace(/<[^>]*>/g, '')` and is linear: once a `<` has no `>` after it,
 * no later `<` can have one either, so the scan stops instead of retrying.
 * (`/<[^<>]*>/g` is also linear but is NOT the same function — `a<b<c>` keeps
 * `a<b` — so it would change every caller's output on malformed markup.)
 *
 * WHY ONE PASS. Decoding entity by entity (`&amp;` → `&`, then `&lt;` → `<`)
 * decodes TWICE: the literal text `&amp;lt;` (a curator who typed `&lt;`)
 * becomes `<` instead of `&lt;`. PHP `htmlspecialchars_decode` is a single
 * `strtr`, which this mirrors: every entity is matched once, against the
 * original text, and its replacement is never re-scanned.
 *
 * Leaf module: imports nothing, so any layer (core, diffusion, ai) may use it.
 */

/**
 * Replace every complete HTML tag — `<` up to the FIRST following `>` — with
 * `replacement`. Same output as `text.replace(/<[^>]*>/g, replacement)` (or, with
 * `requireInner`, as `/<[^>]+>/g`: an empty `<>` is left alone), in linear time.
 */
export function replaceHtmlTags(text: string, replacement: string, requireInner = false): string {
	let open = text.indexOf('<');
	if (open === -1) return text;
	let out = '';
	let from = 0;
	while (open !== -1) {
		const close = text.indexOf('>', open + 1);
		// No `>` after this `<` ⇒ none after any later `<` either: nothing more matches.
		if (close === -1) break;
		if (requireInner && close === open + 1) {
			// `<>` does not match `<[^>]+>`; the regex resumes at the `>` itself.
			open = text.indexOf('<', close);
			continue;
		}
		out += text.slice(from, open) + replacement;
		from = close + 1;
		open = text.indexOf('<', from);
	}
	return out + text.slice(from);
}

/** Remove every complete HTML tag. Same output as `text.replace(/<[^>]*>/g, '')`, linear. */
export function stripTags(text: string): string {
	return replaceHtmlTags(text, '');
}

/** One tag found by {@link htmlTags}: where it starts, its text, the opener's match. */
export interface HtmlTagMatch {
	readonly index: number;
	readonly tag: string;
	readonly opener: RegExpExecArray;
}

/**
 * Every tag `opener…>` — the opener's match followed by everything up to the
 * FIRST `>` — left to right, non-overlapping: the matches of the global regex
 * `new RegExp(opener.source + '[^>]*>', 'g' + flags)`, in linear time.
 *
 * `opener` must be STICKY (`y`), begin with a literal `<`, and never match a
 * `>` (a name, a lookahead: `/<svg\b/iy`, `/<\/?([a-z]+)\b/iy`). Linear because
 * an opener is tried once per `<` (and cannot cross the next one when it has no
 * `<` in it), and once a `<` has no `>` after it no later `<` has one either.
 */
export function* htmlTags(text: string, opener: RegExp): Generator<HtmlTagMatch> {
	if (!opener.sticky) throw new TypeError(`htmlTags: opener /${opener.source}/ must be sticky (y)`);
	let open = text.indexOf('<');
	while (open !== -1) {
		opener.lastIndex = open;
		const match = opener.exec(text);
		if (match === null) {
			open = text.indexOf('<', open + 1);
			continue;
		}
		const close = text.indexOf('>', open + match[0].length);
		if (close === -1) return;
		yield { index: open, tag: text.slice(open, close + 1), opener: match };
		open = text.indexOf('<', close + 1);
	}
}

/** The first {@link htmlTags} match, or null. Same as `text.match(/<opener[^>]*>/)`. */
export function firstHtmlTag(text: string, opener: RegExp): HtmlTagMatch | null {
	for (const match of htmlTags(text, opener)) return match;
	return null;
}

/**
 * Replace the FIRST `opener…>` tag through `replace(tag)`. Same output as
 * `text.replace(/<opener[^>]*>/, replace)` (non-global), linear.
 */
export function replaceFirstHtmlTag(
	text: string,
	opener: RegExp,
	replace: (tag: string) => string,
): string {
	const found = firstHtmlTag(text, opener);
	if (found === null) return text;
	return (
		text.slice(0, found.index) + replace(found.tag) + text.slice(found.index + found.tag.length)
	);
}

const TAG_NAME = /^[a-z][a-z0-9]*$/;

/**
 * Remove every complete tag EXCEPT those named in `keep` (open or closing form,
 * case-insensitive). Same output as
 * `text.replace(/<(?!\/?(?:keep1|keep2)\b)[^>]*>/gi, '')`, linear.
 */
export function stripTagsExcept(text: string, keep: readonly string[]): string {
	for (const name of keep) {
		if (!TAG_NAME.test(name)) throw new TypeError(`stripTagsExcept: '${name}' is not a tag name`);
	}
	const opener = new RegExp(keep.length === 0 ? '<' : `<(?!\\/?(?:${keep.join('|')})\\b)`, 'iy');
	let out = '';
	let from = 0;
	for (const match of htmlTags(text, opener)) {
		out += text.slice(from, match.index);
		from = match.index + match.tag.length;
	}
	return out + text.slice(from);
}

/** What {@link decodeHtmlSpecialChars} decodes beyond the htmlspecialchars set. */
export interface EntityDecodeOptions {
	/** Decode `&nbsp;` to this string (absent ⇒ `&nbsp;` is left as is). */
	readonly nbsp?: string;
	/** Also decode `&apos;` (PHP decodes it only under ENT_XML1/XHTML/HTML5, not the HTML401 default). */
	readonly apos?: boolean;
	/** Also decode EVERY decimal/hex numeric reference (`&#233;`, `&#xE9;`), within Unicode range. */
	readonly numeric?: boolean;
	/** Match the NAMED entities case-insensitively (`&AMP;`, `&Lt;`). */
	readonly ignoreCase?: boolean;
}

/** PHP htmlspecialchars_decode (ENT_QUOTES) table — named part. */
const SPECIAL_CHARS: Readonly<Record<string, string>> = Object.freeze({
	amp: '&',
	lt: '<',
	gt: '>',
	quot: '"',
});

/** The five code points PHP htmlspecialchars_decode (ENT_QUOTES) decodes from a NUMERIC reference. */
const SPECIAL_CODE_POINTS: ReadonlySet<number> = new Set([0x26, 0x3c, 0x3e, 0x22, 0x27]);

const MAX_CODE_POINT = 0x10ffff;

/** The code point a `#39` / `#x27` / `#X27` reference body names. */
function numericRefCodePoint(body: string): number {
	const hex = /^#[xX]/.test(body);
	return hex ? Number.parseInt(body.slice(2), 16) : Number.parseInt(body.slice(1), 10);
}

/** One numeric reference (`#39`, `#x27`…): the five special code points, or any with `numeric`. */
function decodeNumericRef(match: string, body: string, options: EntityDecodeOptions): string {
	const code = numericRefCodePoint(body);
	if (code > MAX_CODE_POINT) return match;
	const decodable = SPECIAL_CODE_POINTS.has(code) || options.numeric === true;
	return decodable ? String.fromCodePoint(code) : match;
}

/** One named reference: the PHP table, plus `nbsp` / `apos` when `options` ask for them. */
function decodeNamedRef(match: string, body: string, options: EntityDecodeOptions): string {
	const name = options.ignoreCase === true ? body.toLowerCase() : body;
	if (name === 'nbsp') return options.nbsp ?? match;
	if (name === 'apos') return options.apos === true ? "'" : match;
	return specialCharOr(name, match);
}

/** The PHP table's character for `name` (own keys only), else `fallback`. */
function specialCharOr(name: string, fallback: string): string {
	return Object.hasOwn(SPECIAL_CHARS, name) ? (SPECIAL_CHARS[name] as string) : fallback;
}

/**
 * Single-pass decode of the PHP `htmlspecialchars_decode` (ENT_QUOTES, HTML401)
 * set — `&amp; &lt; &gt; &quot;` by name, and ANY decimal/hex numeric reference
 * whose code point is one of `& < > " '` (`&#39;`, `&#039;`, `&#x27;`, `&#60;`,
 * `&#X3C;`…: PHP html.c traverse_for_entities, `!all` ⇒ only those five) — plus
 * whatever `options` adds. Anything unrecognised (an other numeric reference
 * without `numeric`, an out-of-range one) is left verbatim. `&amp;lt;` decodes
 * to `&lt;` — never to `<`.
 */
export function decodeHtmlSpecialChars(text: string, options: EntityDecodeOptions = {}): string {
	if (!text.includes('&')) return text;
	return text.replace(
		// Leading zeros are free (PHP strtol): `&#0000039;` is `'` too.
		/&(#[xX]0*[0-9a-fA-F]{1,6}|#0*[0-9]{1,7}|[A-Za-z]{2,4});/g,
		(match, body: string) =>
			body[0] === '#'
				? decodeNumericRef(match, body, options)
				: decodeNamedRef(match, body, options),
	);
}

/**
 * The LEGACY CLIENT entity map (keyed by entity BODY) — exactly the 11 spellings the old browser export
 * (flat_table) decoded and PHP export_tabulator::clean_text_value kept as a
 * `strtr` (tools/tool_export/class.export_tabulator.php :1020-1032). NOT the
 * htmlspecialchars set: `&nbsp;` and `&apos;` are in it, while `&#x27;`,
 * `&#039;` or `&AMP;` are NOT — a byte port, so {@link decodeHtmlSpecialChars}
 * (a superset) would change exported cells. `&nbsp;` becomes a plain U+0020.
 */
const LEGACY_CLIENT_ENTITIES: Readonly<Record<string, string>> = Object.freeze({
	nbsp: ' ',
	amp: '&',
	'#38': '&',
	lt: '<',
	'#60': '<',
	gt: '>',
	'#62': '>',
	apos: "'",
	'#39': "'",
	quot: '"',
	'#34': '"',
});

/** The longest entity body in {@link LEGACY_CLIENT_ENTITIES}. */
const LEGACY_CLIENT_ENTITY_MAX_BODY = Math.max(
	...Object.keys(LEGACY_CLIENT_ENTITIES).map((body) => body.length),
);

/**
 * Single-pass decode of {@link LEGACY_CLIENT_ENTITIES} (PHP `strtr`): `&amp;lt;`
 * decodes to `&lt;` — never to `<`; anything outside the map is left verbatim.
 * The export text-cell cleanup's decode (diffusion/export/clean_text.ts).
 */
export function decodeLegacyClientEntities(text: string): string {
	let out = '';
	let from = 0;
	for (let amp = text.indexOf('&'); amp !== -1; amp = text.indexOf('&', amp + 1)) {
		const decoded = legacyEntityAt(text, amp);
		if (decoded === undefined) continue;
		out += text.slice(from, amp) + decoded.value;
		from = decoded.end;
		amp = decoded.end - 1;
	}
	return from === 0 ? text : out + text.slice(from);
}

/**
 * The map entry spelled at `amp` (`&body;`), or undefined. A single left-to-right
 * pass, as `strtr` — the former one-alternation `new RegExp` over the map's
 * keys was a runtime pattern the ReDoS lint cannot see (W3). Same matches: a
 * body holds no `;`, so the one candidate is the text up to the first `;`
 * (looked for only within the longest body), and it must be a key exactly —
 * no numeric normalisation (`&#038;` / `&#x26;` are not in the map, so they stay).
 */
function legacyEntityAt(text: string, amp: number): { value: string; end: number } | undefined {
	// Bounded look-ahead: an unbounded indexOf(';') would rescan the rest of the
	// text from every `&` of a long `&&&…` run.
	const window = text.slice(amp + 1, amp + 2 + LEGACY_CLIENT_ENTITY_MAX_BODY);
	const offset = window.indexOf(';');
	if (offset === -1) return undefined;
	const semicolon = amp + 1 + offset;
	const body = text.slice(amp + 1, semicolon);
	if (!Object.hasOwn(LEGACY_CLIENT_ENTITIES, body)) return undefined;
	return { value: LEGACY_CLIENT_ENTITIES[body] as string, end: semicolon + 1 };
}
