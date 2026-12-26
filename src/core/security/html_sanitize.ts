/**
 * THE rich-text sanitizer for stored HTML (XSS-01 defense in depth, 2026-07-28;
 * rebuilt on a spec tokenizer for CLIENT-2, 2026-10-11).
 *
 * component_text_area is a CKEditor field, so legitimate FORMATTING HTML (bold,
 * paragraphs, links, images, tables) must survive — an escape-everything pass
 * would destroy every curator's content. This is therefore a targeted DENYLIST
 * that removes only the executable/dangerous constructs and leaves formatting
 * intact. Users: the text_area SAVE gate (`mapRichTextChanges`, from
 * src/core/section/record/write_value_gates.ts), the tool-declared rich-text
 * store arm of the same gate (`mapRichTextStoreChanges` — tool_subtitles'
 * subtitles JSON, src/core/tools/rich_text_roles.ts), the indexation grid's
 * text fragments (src/core/section/indexation_grid.ts) and
 * tool_pdf_extractor's html payload
 * (tools/tool_pdf_extractor/server/pdf_payload.ts).
 *
 * A SPEC TOKENIZER, NOT A REGEX. The earlier version rewrote the string with
 * regular expressions, and a regex does not see HTML the way a browser does:
 * `<img/onerror=…>`, a handler glued to a closing quote (`src="x"onerror=…`),
 * a character-referenced scheme (`&#106;avascript:`) and RCDATA/RAWTEXT
 * content (`<title>…</title>`) all passed through it live, while prose such as
 * `x = "javascript:foo" and the onion=3` was corrupted. This pass runs Bun's
 * HTMLRewriter (lol-html, an HTML5 tokenizer with the RCDATA/RAWTEXT/comment
 * states), so a tag is judged by what a browser parses, and:
 *   - TEXT NODES ARE NEVER TOUCHED — prose survives byte for byte (the one
 *     exception: a raw `<` as the very last byte becomes `&lt;`, see 5.);
 *   - an element nothing below applies to is emitted VERBATIM (no
 *     re-serialisation), so benign content comes back byte-identical.
 * The rewriter is built PER CALL (no module singleton — module_state_tripwire).
 * There is no catch-and-passthrough: if the tokenizer throws, the save fails
 * loudly rather than storing an unsanitized value.
 *
 * A TOKENIZER, NOT A TREE BUILDER. lol-html switches its text state by tag NAME
 * alone; a browser's tree builder can veto that switch by context — classic
 * in-select parsing IGNORES `<title>`, so `<select><title><input onfocus=…>` is
 * markup to the browser and RCDATA text (never touched) to lol-html. So NO kept
 * element may own a context-dependent text state: every element lol-html would
 * tokenize as RCDATA/RAWTEXT/script/plaintext is in rule 1, content and all.
 *
 * THE RULES.
 *   1. Removed WITH their content: script, style, iframe, noscript, noembed,
 *      noframes, xmp, plaintext, template, svg, math, title, textarea. These
 *      execute, embed, or hold content a browser re-parses under a different
 *      rule (svg/math are FOREIGN content: CDATA and raw-text rules differ from
 *      HTML's, so keeping their content while dropping the tags re-parses it as
 *      HTML; noscript is parsed differently with scripting on and off — the
 *      mutation-XSS route; title/textarea are RCDATA whose raw-markup content
 *      revives under any re-parse or tree-builder veto). None is CKEditor
 *      formatting.
 *   2. Removed as a TAG, content kept as inert markup: object, embed, form,
 *      base, meta, link, applet, frame, frameset.
 *   3. On EVERY remaining element: every `on*` attribute is removed, and EVERY
 *      attribute value whose decoded form starts with a dangerous scheme
 *      (javascript:, vbscript:, or any data: URL that is not a raster
 *      image/png|jpeg|gif|webp|avif|bmp — the prose attributes listed in
 *      isProseAttribute keep only the old data:text/html + data:application/
 *      denylist) is set to `#` — every attribute, not an href allowlist, because formaction, xlink,
 *      poster, srcset and future attributes all carry URLs; a scheme allowlist
 *      would rewrite legitimate urn:/doi:/ftp: links instead. ONE verdict per
 *      attribute NAME: a duplicated name keeps its FIRST value, as a browser
 *      does, and the later occurrences are dropped (judgeAttributes) — never a
 *      dangerous duplicate stored behind a rewritten first one.
 *   4. Comments are removed — every bogus-comment spelling too (`<!x>`,
 *      `<?x>`, `</ x>`): invisible in rich text, and raw markup hidden in one
 *      revives under any later textual strip. (A doctype needs no rule: every
 *      fragment parse ignores a complete one, and an open one is a rule-5 tail.)
 *   5. THE OUTPUT IS CONTEXT-FREE: it ends in the tokenizer's DATA state, so it
 *      may be wrapped (`<mark>${v}</mark>`) or joined with another sanitized
 *      value and every byte still tokenizes as it did alone. Without this, a
 *      construct left open at EOF — `<img src=x onerror=alert(1) ` (lol-html
 *      emits an EOF-in-tag tail verbatim, with no event to judge), an open
 *      comment, an open RCDATA element — swallows the following bytes, and
 *      raw markup that was harmless INSIDE an attribute value of the next value
 *      (`<p title="--><img onerror=…>">`) comes out live. An open tail is
 *      DROPPED — what a browser does with an EOF-in-tag anyway — and a final
 *      raw `<` (data `<` at EOF, which glues to a following tag name) becomes
 *      `&lt;`, the same character to a browser.
 *      THE CUT IS BOUNDED (CLIENT-2): at most CLOSE_EXACT_PROBES `<` are probed
 *      backwards (one pass each — the exact cut, unchanged for every realistic
 *      tail); a longer tail is cut at the last offset ONE boundary pass proves
 *      to be in the data state, at most CLOSE_VERIFY_LIMIT candidates verified.
 *      Such a cut may also drop invisible markup just before the tail (stray
 *      end tags, comments, a doctype, CDATA) — never text, never an element.
 *      No verified boundary → the value is ESCAPED whole (kept as visible text,
 *      never markup, never silently emptied). Cost: ≤ 23 passes per rule-6
 *      iteration, whatever n is — the old walk spent one pass per `<` of the
 *      tail, O(n²).
 *   6. THE OUTPUT IS A FIXED POINT: rules 1–5 are re-run on their own output
 *      until a pass changes nothing (at most SANITIZE_PASS_LIMIT passes; not
 *      reached → the value is ESCAPED whole). One pass judges its INPUT's
 *      tokens, not the bytes it emits: a removal splices its neighbours
 *      (`<<script></script>img onerror=…>` → a live `<img onerror>`), and an
 *      svg/math implicitly closed by an ancestor's end tag (`<b><svg></b>`)
 *      leaves lol-html in foreign content, emitting `<![CDATA[ …]]>` as text a
 *      browser reads as markup once rule 1 removed the root. The fixed point is
 *      bytes the tokenizer itself read, in the state their reader will, and
 *      found clean — idempotent by construction. Benign content is a fixed
 *      point of the first pass: one pass, byte-identical, as before.
 *
 *   7. THE COST IS LINEAR (G1-R6-security-core-1, 2026-12-22). The rewriter
 *      searches its open elements for every end tag and an element's attributes
 *      for every edit, so `<b>`×n + `</i>`×n or one tag with n attributes cost
 *      O(n²) — 47 s of the whole process for a 272 KB save. A value past
 *      REWRITER_MARKUP_LIMIT `<`, or with an element past
 *      REWRITER_ATTRIBUTE_LIMIT attributes, takes {@link sanitizeByScan}: the
 *      same rules over the linear scan of html_scan.ts, and the SAME bytes. The
 *      scan only proposes; the rewriter's tokenizer confirms the result before
 *      it is returned.
 *
 * THE SCHEME CHECK DECODES. HTMLRewriter hands attribute values back RAW —
 * character references NOT resolved — while a browser resolves them before the
 * URL parser sees the value. `decodeForSchemeCheck` resolves every numeric
 * reference and every NAMED reference whose value is scheme-relevant ASCII —
 * of the whole HTML5 table that is exactly &Tab; &NewLine; &colon; &sol; (the
 * other ASCII-valued names are punctuation no denylisted scheme contains, and
 * &fjlig; "fj" is in none of them) — then applies the WHATWG URL rules: ASCII
 * tab/LF/CR removed anywhere, leading C0-control-or-space removed, scheme compared
 * case-insensitively. The stored value keeps its original bytes; only the
 * verdict uses the decoded form. The gate lists the table's ASCII-valued names,
 * proves each against the spec parser, and spells every denylisted scheme with
 * each of them (html_sanitize.test.ts, "every ASCII-valued named reference").
 *
 * RESIDUAL. The `style` attribute is not inspected: CSS cannot execute script in
 * any supported browser (expression()/behavior: were IE-only). The enforcing CSP
 * (static_asset.ts APP_CSP) remains the primary control; this pass reduces the
 * STORED attack surface so a payload never reaches a context the CSP does not
 * cover (an export renderer, a non-browser consumer, a future CSP relaxation).
 *
 * Gate: test/unit/html_sanitize.test.ts — judged by an independent spec parser
 * (test/helpers/html_oracle.ts, parse5), byte-identity on benign
 * content, idempotence.
 */

import { escapeHtml } from './html_escape.ts';
import {
	dataStateChunks,
	type ElementFate,
	exceedsMarkupLimit,
	firstValues,
	openTailStart,
	REWRITER_MARKUP_LIMIT,
	type RewriteRules,
	rewriteByScan,
	scanBoundaries,
} from './html_scan.ts';

/**
 * Elements removed WITH their content (they execute, embed, or re-parse it).
 * Exported for the gate: every member must have a drop-with-content case there.
 */
export const REMOVE_WITH_CONTENT: ReadonlySet<string> = new Set([
	'script',
	'style',
	'iframe',
	'noscript',
	'noembed',
	'noframes',
	'xmp',
	'plaintext',
	'template',
	'svg',
	'math',
	'title',
	'textarea',
]);

/** Elements whose TAGS are removed; their content is kept. */
const REMOVE_TAG_KEEP_CONTENT: ReadonlySet<string> = new Set([
	'object',
	'embed',
	'form',
	'base',
	'meta',
	'link',
	'applet',
	'frame',
	'frameset',
]);

/** The named references that can spell scheme-relevant ASCII. Case-sensitive, as in HTML. */
const SCHEME_NAMED_REFERENCES: Readonly<Record<string, string>> = {
	Tab: '\t',
	NewLine: '\n',
	colon: ':',
	sol: '/',
};

/** A numeric reference's code point as the HTML spec resolves it (NUL / out of range / surrogate → U+FFFD). */
function codePointToString(codePoint: number): string {
	if (
		!Number.isFinite(codePoint) ||
		codePoint === 0 ||
		codePoint > 0x10ffff ||
		(codePoint >= 0xd800 && codePoint <= 0xdfff)
	) {
		return '�';
	}
	return String.fromCodePoint(codePoint);
}

/**
 * The attribute value as the browser's URL parser would see it — for the VERDICT
 * only. Numeric references (decimal and hex, with or without `;`, any zero
 * padding) and the scheme-relevant named references are resolved; then the
 * WHATWG URL pre-processing: tab/LF/CR removed anywhere, leading C0+space
 * removed; lowercased (schemes are ASCII case-insensitive).
 */
export function decodeForSchemeCheck(raw: string): string {
	const decoded = raw.replace(
		/&(?:#[xX]([0-9a-fA-F]+);?|#([0-9]+);?|([A-Za-z]+);)/g,
		(match, hex: string | undefined, dec: string | undefined, name: string | undefined) => {
			if (hex !== undefined) return codePointToString(Number.parseInt(hex, 16));
			if (dec !== undefined) return codePointToString(Number.parseInt(dec, 10));
			if (name !== undefined && Object.hasOwn(SCHEME_NAMED_REFERENCES, name)) {
				return SCHEME_NAMED_REFERENCES[name] as string;
			}
			return match;
		},
	);
	return (
		decoded
			.replace(/[\t\n\r]/g, '')
			// biome-ignore lint/suspicious/noControlCharactersInRegex: the URL parser strips leading C0 controls — that IS the rule being applied
			.replace(/^[\u0000- ]+/, '')
			.toLowerCase()
	);
}

/**
 * The only `data:` URLs an attribute may keep: RASTER images (CodeQL #9673,
 * 2026-10-25). The scheme check stays a denylist (urn:/doi:/ftp: must survive),
 * but `data:` is inverted to an allowlist — a denylist of media types missed
 * `data:image/svg+xml` (scriptable), `data:text/xml`, and `data: text/html`
 * (the data-URL parser strips the space). Anything else after `data:` → `#`.
 */
const RASTER_DATA_URL = /^data:image\/(?:png|jpeg|jpg|gif|webp|avif|bmp)(?:[;,]|$)/;

/**
 * Attributes a browser never resolves as a URL, so a value that merely STARTS
 * with "data:" there is prose (`alt="Data: 1923"`), not a data URL. Only the
 * `data:` allowlist skips them; the javascript:/vbscript: denylist still
 * applies to every attribute. A name not listed (including any future URL
 * attribute) gets the allowlist — the safe default.
 */
const PROSE_ATTRIBUTES: ReadonlySet<string> = new Set([
	'alt',
	'title',
	'class',
	'id',
	'lang',
	'dir',
]);

function isProseAttribute(name: string): boolean {
	return PROSE_ATTRIBUTES.has(name) || /^(?:aria|data)-/.test(name);
}

/** True when an already-decoded attribute value uses a dangerous scheme. */
function isDangerousUrl(normalized: string, attributeName: string): boolean {
	if (normalized.startsWith('javascript:') || normalized.startsWith('vbscript:')) return true;
	if (!normalized.startsWith('data:')) return false;
	if (isProseAttribute(attributeName)) {
		// Prose attribute: the historical media-type denylist only.
		return normalized.startsWith('data:text/html') || normalized.startsWith('data:application/');
	}
	return !RASTER_DATA_URL.test(normalized);
}

/**
 * True when `html` ends in the tokenizer's DATA state — nothing left open. A
 * probe comment carrying a per-call nonce is appended: only in the data state
 * does its `<` open a comment of its own; inside an open tag, attribute value,
 * comment, doctype or raw-text element it is swallowed and never read as that
 * comment. The nonce makes the probe unforgeable by the content itself. A
 * comment, not an element: with no element handler the rewriter keeps no stack
 * of open elements, so the probe is linear whatever the markup.
 */
function endsInDataState(html: string): boolean {
	const nonce = crypto.randomUUID();
	let seen = false;
	new HTMLRewriter()
		.onDocument({
			comments(comment) {
				if (comment.text === nonce) seen = true;
			},
		})
		.transform(`${html}<!--${nonce}-->`);
	return seen;
}

/**
 * How many `<` the exact backward walk of rule 5 probes (one pass each) before
 * it hands over to the boundary pass. A tail with this many `<` or fewer is cut
 * exactly where the unbounded walk cut it.
 */
export const CLOSE_EXACT_PROBES = 16;

/** How many boundary candidates rule 5 verifies (one pass each) before it escapes. */
export const CLOSE_VERIFY_LIMIT = 4;

/** Raw-text / RCDATA / script / plaintext elements: no data-state offset inside them. */
const RAW_TEXT_ELEMENTS: ReadonlySet<string> = new Set([
	'script',
	'style',
	'xmp',
	'iframe',
	'noembed',
	'noframes',
	'noscript',
	'textarea',
	'title',
	'plaintext',
]);

/** Foreign-content roots: CDATA and breakout rules differ, so no offset inside them. */
const FOREIGN_ROOTS: ReadonlySet<string> = new Set(['svg', 'math']);

/**
 * The per-call state of ONE {@link dataStateBoundaries} pass: the nonce marker,
 * its insert options, and where the tokenizer sits (inside a raw-text element,
 * how deep inside foreign content). Built per call — never module state.
 */
interface BoundaryMarking {
	readonly marker: string;
	readonly insert: { readonly html: true };
	rawOpen: boolean;
	foreignDepth: number;
}

/** {@link dataStateBoundaries}' element rule: the offsets around ONE element. */
function markElementBoundaries(element: HTMLRewriterTypes.Element, marking: BoundaryMarking): void {
	if (marking.rawOpen || marking.foreignDepth > 0) {
		trackNestedForeignRoot(element, marking);
		return;
	}
	const name = element.tagName.toLowerCase();
	if (RAW_TEXT_ELEMENTS.has(name)) {
		markRawTextElement(element, marking);
		return;
	}
	if (FOREIGN_ROOTS.has(name)) {
		markForeignRoot(element, marking);
		return;
	}
	const { marker, insert } = marking;
	if (!element.canHaveContent) {
		element.after(marker, insert);
		return;
	}
	element.prepend(marker, insert);
	element.onEndTag((end) => {
		if (!marking.rawOpen && marking.foreignDepth === 0) end.after(marker, insert);
	});
}

/**
 * Inside raw text or foreign content nothing is marked; only nested foreign
 * roots are tracked, so the depth returns to 0 at the matching end tag.
 */
function trackNestedForeignRoot(
	element: HTMLRewriterTypes.Element,
	marking: BoundaryMarking,
): void {
	const name = element.tagName.toLowerCase();
	if (marking.foreignDepth > 0 && FOREIGN_ROOTS.has(name) && element.canHaveContent) {
		marking.foreignDepth++;
		element.onEndTag(() => {
			marking.foreignDepth--;
		});
	}
}

/** A raw-text element: marked BEFORE its start tag and after its end tag, never inside. */
function markRawTextElement(element: HTMLRewriterTypes.Element, marking: BoundaryMarking): void {
	const { marker, insert } = marking;
	element.before(marker, insert);
	if (!element.canHaveContent) return;
	marking.rawOpen = true;
	element.onEndTag((end) => {
		marking.rawOpen = false;
		end.after(marker, insert);
	});
}

/**
 * An svg/math root: marked before it and right after its own start tag (still
 * the data state — CDATA can only open after it); nothing inside is marked.
 */
function markForeignRoot(element: HTMLRewriterTypes.Element, marking: BoundaryMarking): void {
	const { marker, insert } = marking;
	element.before(marker, insert);
	if (!element.canHaveContent) {
		element.after(marker, insert);
		return;
	}
	element.prepend(marker, insert);
	marking.foreignDepth++;
	element.onEndTag((end) => {
		marking.foreignDepth--;
		if (marking.foreignDepth === 0) end.after(marker, insert);
	});
}

/**
 * Every offset of `html` that ONE tokenizer pass places in the DATA state,
 * ascending, starting with 0 — or `[]` when the pass cannot vouch for them.
 *
 * A per-call nonce marker (wrapped in private-use characters, unforgeable by
 * the content) is inserted where the tokenizer provably sits in the data state:
 *   - after a whole text node (never after one ending in `</`, which is an
 *     end-tag-open at EOF, not data);
 *   - right after the start tag of an element that can hold content, after its
 *     end tag, and after a void / self-closing element;
 *   - BEFORE the start tag of a raw-text element (script, style, xmp, iframe,
 *     noembed, noframes, noscript, textarea, title, plaintext) — never inside
 *     it until its end tag; and before / right after an svg/math root's start
 *     tag, never inside foreign content (lol-html emits CDATA there as text,
 *     and its breakout differs from the spec's).
 * The marked output is split on the marker; when the parts do not join back to
 * `html` byte for byte (the pass re-encoded something — a lone surrogate
 * becomes U+FFFD), the offsets would point into another string, so `[]`.
 * Every offset is still VERIFIED by the caller before a cut — this pass
 * proposes, {@link endsInDataState} decides.
 */
export function dataStateBoundaries(html: string): number[] {
	const marking: BoundaryMarking = {
		marker: `\uE000${crypto.randomUUID()}\uE001`,
		insert: { html: true },
		rawOpen: false,
		foreignDepth: 0,
	};
	const { marker, insert } = marking;
	let textNode = '';
	const marked = new HTMLRewriter()
		.onDocument({
			text(text) {
				textNode += text.text;
				if (!text.lastInTextNode) return;
				const whole = textNode;
				textNode = '';
				if (marking.rawOpen || marking.foreignDepth > 0 || whole.endsWith('</')) return;
				text.after(marker, insert);
			},
		})
		.on('*', {
			element(element) {
				markElementBoundaries(element, marking);
			},
		})
		.transform(html);
	const parts = marked.split(marker);
	if (parts.join('') !== html) return [];
	const boundaries = [0];
	let offset = 0;
	for (let i = 0; i < parts.length - 1; i++) {
		offset += (parts[i] as string).length;
		if (offset !== boundaries[boundaries.length - 1]) boundaries.push(offset);
	}
	return boundaries;
}

/**
 * Rule 5: make `html` end in the data state, in a bounded number of passes.
 *   1. Already in the data state → kept whole.
 *   2. The SCANNED cut: html_scan.ts reads the value once and says where its open
 *      tail starts; ONE pass verifies that everything before it ends in the data
 *      state. This is the answer of the exact walk, for the price of two passes:
 *      walking back cost one pass of the whole value per `<` of the tail, in each
 *      of the fixed point's passes, ~1 s per MB of a crafted value (RDA-583).
 *      3–5 run only if the scan and the tokenizer disagree.
 *   3. The EXACT walk: an open tail always begins at a `<`, and every `<`
 *      inside it has a prefix that is itself still open — so the LAST `<`
 *      whose prefix ends in the data state is where the tail starts. At most
 *      CLOSE_EXACT_PROBES `<` are probed; within that the cut is exact.
 *   4. Beyond it: ONE boundary pass ({@link dataStateBoundaries}), then at most
 *      CLOSE_VERIFY_LIMIT candidates verified from the last. The first verified
 *      one is the cut (it may sit before invisible markup the exact walk kept:
 *      stray end tags, comments, a doctype, CDATA — never text or an element).
 *   5. Nothing verified → the value is ESCAPED whole: kept as visible text,
 *      never markup, never silently dropped.
 * The tail is dropped (a browser drops an EOF-in-tag as well). A final raw `<`
 * is escaped: harmless alone, it would open a tag with whatever bytes follow.
 * Passes: 1 + 1 scan + 1 (the tokenizer agreeing); 24 at most if it never does.
 * Independent of the tail's length either way.
 */
export function closeAtDataState(
	html: string,
	boundariesOf: (html: string) => readonly number[] = dataStateBoundaries,
): string {
	let out = html;
	if (!endsInDataState(out)) {
		out =
			scannedCut(html) ??
			exactCut(html) ??
			boundedCut(html, boundariesOf(html)) ??
			escapeHtml(html);
	}
	return out.endsWith('<') ? `${out.slice(0, -1)}&lt;` : out;
}

/** Step 2 of {@link closeAtDataState}: the prefix before the scan's open tail, or null when it does not verify. */
function scannedCut(html: string): string | null {
	const start = openTailStart(html);
	if (start === -1) return null;
	const prefix = html.slice(0, start);
	return endsInDataState(prefix) ? prefix : null;
}

/** Step 3 of {@link closeAtDataState}: the exact backward walk, or null past its probe budget. */
function exactCut(html: string): string | null {
	let cut = html.lastIndexOf('<');
	for (let probes = 0; cut > 0; probes++) {
		if (probes >= CLOSE_EXACT_PROBES) return null;
		if (endsInDataState(html.slice(0, cut))) return html.slice(0, cut);
		cut = html.lastIndexOf('<', cut - 1);
	}
	// reached the start (or no `<` at all): the whole value is the open tail
	return '';
}

/**
 * Step 4 of {@link closeAtDataState}: the last of `boundaries` that verifies,
 * trying at most CLOSE_VERIFY_LIMIT of them (one pass each) — or null. The list
 * is a PARAMETER so the gate can hand it candidates that all fail verification:
 * the boundary pass never proposes one in practice (G3), so without that seam
 * the cap — the half of the rule-5 bound that keeps a wrong boundary pass from
 * costing O(n) passes of O(n) on the SAVE path — would be untested.
 */
export function boundedCut(html: string, boundaries: readonly number[]): string | null {
	let verified = 0;
	for (let i = boundaries.length - 1; i >= 0 && verified < CLOSE_VERIFY_LIMIT; i--) {
		const prefix = html.slice(0, boundaries[i] as number);
		verified++;
		if (endsInDataState(prefix)) return prefix;
	}
	return null;
}

/**
 * Rule 3 on one element, ONE VERDICT PER ATTRIBUTE NAME — the name a browser
 * keeps. A duplicated name is a parse error a browser resolves by keeping the
 * FIRST occurrence and dropping the rest; lol-html lists every occurrence, but
 * `setAttribute`/`removeAttribute` touch only the first. Judging occurrence by
 * occurrence therefore rewrote the benign first `href` to `#` and STORED the
 * dangerous duplicate behind it — dead in a browser, live for any last-wins
 * consumer (an export re-serialiser, a non-browser parser), the very consumers
 * this denylist exists for. So: the first value is judged, every occurrence is
 * removed, and the name is set ONCE to the judged value. A name the rewriter
 * cannot emit (`=x`) is left removed — dropping an attribute is the safe side.
 * A name that occurs once keeps its original bytes unless it is rewritten.
 */
function judgeAttributes(element: HTMLRewriterTypes.Element): void {
	// The list is read ONCE: asking the element for each name searches the list
	// again. Names come back lowercased, so `href` and `HREF` are one name, as in
	// a browser.
	for (const [name, { count, value }] of firstValues(element.attributes)) {
		judgeAttributeName(element, name, count, value);
	}
}

/** {@link judgeAttributes} for ONE name occurring `count` times, first with the value `first`. */
function judgeAttributeName(
	element: HTMLRewriterTypes.Element,
	name: string,
	count: number,
	first: string,
): void {
	const judged = attributeVerdict(name, first);
	if (count > 1 || judged === null) {
		removeEveryOccurrence(element, name, count);
		if (judged !== null) setIfEmittable(element, name, judged);
	} else if (judged !== first) {
		element.setAttribute(name, judged);
	}
}

/** Set a name again after its occurrences were removed; one the rewriter cannot emit stays removed. */
function setIfEmittable(element: HTMLRewriterTypes.Element, name: string, judged: string): void {
	try {
		element.setAttribute(name, judged);
	} catch {
		// swallow:cleanup unemittable attribute name stays removed after strip
	}
}

/** Rule 3 on one attribute: the value to store, or null when the attribute goes (`on*`). */
function attributeVerdict(name: string, value: string): string | null {
	return /^on/i.test(name) ? null : judgedAttributeValue(name, value);
}

/** Rule 3's verdict on one attribute value: a dangerous URL becomes `#`. */
function judgedAttributeValue(name: string, value: string): string {
	return isDangerousUrl(decodeForSchemeCheck(value), name) ? '#' : value;
}

/** Remove every occurrence of `name` (removeAttribute touches only the first). */
function removeEveryOccurrence(
	element: HTMLRewriterTypes.Element,
	name: string,
	count: number,
): void {
	for (let i = 0; i < count && element.hasAttribute(name); i++) element.removeAttribute(name);
}

/**
 * How many rewriter passes {@link sanitizeRichText} runs to reach a FIXED
 * POINT (rule 6) before it gives up and escapes the value whole. Benign content
 * is a fixed point of the first pass; each level of a nested splice costs one.
 */
export const SANITIZE_PASS_LIMIT = 4;

/** Rules 1 and 2 as one lookup. */
function fateOf(name: string): ElementFate {
	const tag = name.toLowerCase();
	if (REMOVE_WITH_CONTENT.has(tag)) return 'remove';
	return REMOVE_TAG_KEEP_CONTENT.has(tag) ? 'unwrap' : 'keep';
}

const SANITIZE_RULES: RewriteRules = { fateOf, judge: attributeVerdict };

/** An element with more attributes than this is left to {@link sanitizeByScan}. */
const REWRITER_ATTRIBUTE_LIMIT = 64;

/** ONE pass of rules 1–4 (the rewriter), built per call; null = an element past the attribute limit. */
function rewriteOnce(input: string): string | null {
	let tooManyAttributes = false;
	// Built per call: a rewriter is stateful, and a module-level one would be
	// shared by concurrent requests.
	const output = new HTMLRewriter()
		.onDocument({
			comments(comment) {
				comment.remove();
			},
		})
		.on('*', {
			element(element) {
				const fate = fateOf(element.tagName);
				if (fate === 'remove') {
					element.remove();
					return;
				}
				if (fate === 'unwrap') element.removeAndKeepContent();
				if ([...element.attributes].length > REWRITER_ATTRIBUTE_LIMIT) tooManyAttributes = true;
				else judgeAttributes(element);
			},
		})
		.transform(input);
	return tooManyAttributes ? null : output;
}

/** True when rules 1–4 would change this element. Never edits it, so it is linear in its attributes. */
function needsChange(element: HTMLRewriterTypes.Element): boolean {
	if (fateOf(element.tagName) !== 'keep') return true;
	for (const [name, { count, value }] of firstValues(element.attributes)) {
		if (count > 1 || attributeVerdict(name, value) !== value) return true;
	}
	return false;
}

/** One chunk of {@link tokenizerFindsNothing}: clean, and read to its end in the data state. */
function chunkIsClean(chunk: string): boolean {
	const nonce = crypto.randomUUID();
	let probes = 0;
	let clean = true;
	new HTMLRewriter()
		.onDocument({
			comments(comment) {
				if (comment.text === nonce) probes++;
				else clean = false;
			},
		})
		.on('*', {
			element(element) {
				if (needsChange(element)) clean = false;
			},
		})
		.transform(`${chunk}<!--${nonce}-->`);
	return clean && probes === 1;
}

/**
 * True when the REWRITER'S OWN TOKENIZER reads `html` and finds nothing rules
 * 1–5 would change — the proof {@link sanitizeByScan} needs before it returns
 * bytes that html_scan.ts proposed.
 *
 * Read in chunks, so the open-element stack stays short. That loses nothing: a
 * chunk is accepted only when it ends in the data state and holds no element of
 * rules 1–2 (hence no svg/math and no raw-text element), so the next chunk
 * starts in the state the whole value would be in there; and with no such
 * element, which end tag closes what has no effect on any rule. The offsets are
 * the scan's proposals; a wrong one fails its chunk.
 */
function tokenizerFindsNothing(html: string): boolean {
	return dataStateChunks(html).every(chunkIsClean);
}

/** The rewriter reads UTF-8, where a lone surrogate is U+FFFD. */
function wellFormed(text: string): string {
	return text.replace(/\p{Surrogate}/gu, '\uFFFD');
}

/** The rewriter answers decoded UTF-8: the decoder drops one leading byte-order mark. */
function withoutByteOrderMark(text: string): string {
	return text.startsWith('\uFEFF') ? text.slice(1) : text;
}

/**
 * {@link sanitizeRichText} for a value whose markup would cost the rewriter
 * O(n²): the same rules, the same cut and the same fixed point, computed by the
 * linear scan — and returned only when {@link tokenizerFindsNothing}. If the
 * scan and the tokenizer ever disagree, the value is ESCAPED whole.
 */
function sanitizeByScan(input: string): string {
	let current = input;
	for (let pass = 0; pass < SANITIZE_PASS_LIMIT; pass++) {
		const rewritten = withoutByteOrderMark(rewriteByScan(wellFormed(current), SANITIZE_RULES));
		const next = closeAtDataState(rewritten, scanBoundaries);
		if (next === current) return tokenizerFindsNothing(current) ? current : escapeHtml(current);
		current = next;
	}
	return escapeHtml(current);
}

/**
 * Sanitize a stored rich-text HTML string. Non-strings / empty pass through.
 *
 * Rule 6 — THE OUTPUT IS A FIXED POINT: it is returned only once one more pass
 * (rules 1–5) leaves it byte-identical, i.e. the tokenizer read THE STORED
 * BYTES and found nothing to change. One pass is not enough, because a pass
 * judges its INPUT's tokens and emits other bytes:
 *   - a removal SPLICES its neighbours: `<<script></script>img onerror=…>` —
 *     the text `<` and the text `img …>` meet across the removed element and
 *     the output is a live `<img onerror>` no pass ever saw as a tag (any
 *     rule-1/2/4 removal: an element, a tag, a comment);
 *   - lol-html's tokenizer can sit in a state the output's reader never will:
 *     an ancestor's end tag implicitly closes an svg/math (`<b><svg></b>`),
 *     lol-html stays in FOREIGN content and emits `<![CDATA[ a><img onerror>]]>`
 *     as text (never touched), while the output — its svg start tag removed by
 *     rule 1 — parses as plain HTML: a bogus comment ending at the first `>`,
 *     then live markup.
 * The next pass reads the output itself, in the state its reader will (no
 * svg/math is left to enter foreign content; no text-state element is left —
 * rule 1), so a fixed point holds no construct the tokenizer did not judge.
 * Not reached in SANITIZE_PASS_LIMIT passes (a splice nested deeper than any
 * real text) → the last pass's output is ESCAPED whole: visible text, never
 * markup, never silently dropped — and itself a fixed point. Idempotence
 * (`s(s(x)) === s(x)`) follows by construction.
 *
 * `markupLimit` is a parameter so the gate can send any value down the linear
 * path (rule 7) and compare; every caller takes the default.
 */
export function sanitizeRichText(input: string, markupLimit = REWRITER_MARKUP_LIMIT): string {
	if (typeof input !== 'string' || input === '') return input;
	return exceedsMarkupLimit(input, markupLimit) ? sanitizeByScan(input) : sanitizeByRewriter(input);
}

/** Rules 1–6 by the rewriter alone (a short value). */
function sanitizeByRewriter(input: string): string {
	let current = input;
	for (let pass = 0; pass < SANITIZE_PASS_LIMIT; pass++) {
		const rewritten = rewriteOnce(current);
		if (rewritten === null) return sanitizeByScan(input);
		const next = closeAtDataState(rewritten);
		if (next === current) return current;
		current = next;
	}
	return escapeHtml(current);
}

/**
 * Apply {@link sanitizeRichText} to the string `value` of every item in a
 * save change set (mirrors the shape of password_hash.hashPasswordChanges) —
 * the XSS-01 SAVE gate for component_text_area, funnelling every write door
 * (client API, MCP tools, agent change-plan, import) through one place.
 */
export function sanitizeRichTextChanges<T extends { value: unknown }>(changes: readonly T[]): T[] {
	return mapRichTextChanges(changes, sanitizeRichText);
}

/** Apply `transform` to the string `value` of every item in a save change set. */
export function mapRichTextChanges<T extends { value: unknown }>(
	changes: readonly T[],
	transform: (value: string) => string,
): T[] {
	const applyItem = (item: unknown): unknown => {
		if (
			item !== null &&
			typeof item === 'object' &&
			typeof (item as { value?: unknown }).value === 'string'
		) {
			return { ...item, value: transform((item as { value: string }).value) };
		}
		return item;
	};
	return changes.map((change) =>
		Array.isArray(change.value)
			? { ...change, value: change.value.map(applyItem) }
			: { ...change, value: applyItem(change.value) },
	);
}

/**
 * A NEW structure with `transform` applied to EVERY string leaf of `value`, at
 * any depth — object keys, numbers, booleans and null untouched; the input is
 * never mutated. The walk for a rich-text STORE (a JSON whose string content a
 * tool's client renders as markup): every string leaf is rich text by contract.
 */
export function mapRichTextLeaves(value: unknown, transform: (value: string) => string): unknown {
	if (typeof value === 'string') return transform(value);
	if (Array.isArray(value)) return value.map((item) => mapRichTextLeaves(item, transform));
	if (value === null || typeof value !== 'object') return value;
	const mapped: Record<string, unknown> = {};
	for (const [key, item] of Object.entries(value)) mapped[key] = mapRichTextLeaves(item, transform);
	return mapped;
}

/**
 * {@link mapRichTextLeaves} over the `value` of every item in a save change set
 * (an item array or one item, as {@link mapRichTextChanges}). An item that is
 * not a `{value}` object is walked whole — fail closed, a bare string included.
 */
export function mapRichTextStoreChanges<T extends { value: unknown }>(
	changes: readonly T[],
	transform: (value: string) => string,
): T[] {
	const applyItem = (item: unknown): unknown =>
		item !== null && typeof item === 'object' && !Array.isArray(item) && 'value' in item
			? { ...item, value: mapRichTextLeaves((item as { value: unknown }).value, transform) }
			: mapRichTextLeaves(item, transform);
	return changes.map((change) =>
		Array.isArray(change.value)
			? { ...change, value: change.value.map(applyItem) }
			: { ...change, value: applyItem(change.value) },
	);
}
