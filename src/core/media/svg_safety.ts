/**
 * SVG SAFETY — the ONE definition of how an SVG under the media root may be served.
 *
 * SVG is the only image format that is also a DOCUMENT: it carries <script>, inline
 * event handlers, <foreignObject> (arbitrary HTML) and SMIL animation targets. Served
 * inline from the media origin — which is the SAME ORIGIN as the application in the
 * documented topology — an uploaded .svg is stored XSS against a curator's session.
 *
 * There are TWO populations under the media root and they must be served differently
 * (SECURITY_DECISIONS DECISION 2, "MEDIA-03 refined close", 2026-07-10):
 *
 *  - the SERVER-GENERATED image envelope (`<imageFolder>/…/svg/…/x.svg`, written only
 *    by svg_overlay.ts's fixed template and gated by ENVELOPE_REFUSALS below). The
 *    client renders it INLINE through `<object type="image/svg+xml">` and needs
 *    same-origin contentDocument access (quality switch, vector editor) plus the
 *    same-origin raster `<image>` fetch. `attachment` or a CSP `sandbox` severs all of
 *    that and the edit view renders blank — so this population gets a CSP that blocks
 *    SCRIPT without forcing an opaque origin.
 *  - EVERY OTHER SVG (raw component_svg uploads — uploader bytes). The client only ever
 *    uses those as an `<img src>` subresource, where a Content-Disposition is invisible,
 *    so they get the strict attachment + sandbox lockdown.
 *
 * WHY THIS MODULE EXISTS. The rule was implemented twice, in two languages, for two
 * consumers: `mediaSvgSafetyHeaders()` in src/server.ts (the Bun dev/fallback route) and
 * — since 2026-08-24 — the generated Apache/nginx rules in protection.ts, which are what
 * actually serves media in production. Until then the production origin emitted NO
 * headers at all and DECISION 2's closing sentence ("the production nginx/.htaccess
 * template must mirror the two path-scoped rules when it lands") was simply unpaid. Two
 * hand-written copies of a security rule drift, and the drift is invisible: this module
 * is the single source both consume, and media_protection_tripwire pins that they agree.
 *
 * The JS predicate and the PCRE below are the SAME RULE in two dialects. Keep them that
 * way: the envelope really lives one bucket directory deeper than its `svg/` segment
 * (`image/svg/0/rsc29_rsc170_1.svg`), so a pattern anchoring the file DIRECTLY inside
 * `svg/` matches no real envelope and quietly sends every one of them down the
 * attachment branch — a blank edit view on every Apache/nginx install.
 */

import { Parser } from 'htmlparser2';
import { config } from '../../config/config.ts';

/**
 * The envelope CSP. `script-src 'none'` blocks inline script, `on*` handlers,
 * <foreignObject> script and SMIL-set script; `img-src 'self' data:` admits the raster
 * the envelope embeds and nothing else. NO `sandbox` — sandbox forces an opaque origin,
 * which severs the parent page's contentDocument access and blanks the edit view.
 * (`sandbox allow-same-origin` was rejected: its application to <object>-embedded
 * documents is browser-inconsistent, and a token error silently re-breaks the same
 * contract for no gain over `script-src 'none'`.)
 */
export const SVG_ENVELOPE_CSP =
	"default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; script-src 'none'; form-action 'none'; base-uri 'none'";

/** The lockdown for uploader-supplied vector/XML: no origin, no script, nothing. */
export const SVG_QUARANTINE_CSP = "default-src 'none'; sandbox";

/** Uploader-supplied vector/XML is a DOWNLOAD, never a document the browser parses. */
export const SVG_QUARANTINE_DISPOSITION = 'attachment';

/** Emitted for the WHOLE media root: a .jpg whose bytes sniff as HTML is not a document. */
export const MEDIA_NOSNIFF = 'nosniff';

/**
 * The extensions that get the quarantine treatment. `.svg` and `.xml` are legitimate
 * heritage data (a curator's drawing, a finding aid) — they are SERVED, as a download.
 * Contrast MEDIA_ACTIVE_DOCUMENT_EXTENSIONS below, which are refused outright.
 */
export const SVG_QUARANTINE_EXTENSIONS = ['svg', 'xml', 'xsl', 'xslt'] as const;

/**
 * Extensions no media model accepts and that no web server should ever hand a browser
 * as a document (checked against every `allowedExtensions` list in config/catalog/media).
 * These are DENIED, not quarantined: nothing legitimate under the media root has them,
 * so a file with one of these names is either an attack or debris.
 */
export const MEDIA_ACTIVE_DOCUMENT_EXTENSIONS = [
	'html',
	'htm',
	'xhtml',
	'xht',
	'shtml',
	'swf',
	'hta',
] as const;

/** The image folder as a path SEGMENT (config stores it with a leading slash). */
function imageFolderSegment(): string {
	return withoutTrailingSlashes(config.media.image.folder.replace(/^\/+/, ''));
}

/**
 * `value` without its trailing `/` run. A scan, not `/\/+$/`: that regex retries
 * every `/` of a run that is not at the end (`/` × n + `x`), O(n²) — the value is
 * operator config, not request input, but the ReDoS lint holds src/ to "provably
 * linear" and this costs nothing (RC deep audit W3, with RCX-011).
 */
function withoutTrailingSlashes(value: string): string {
	let end = value.length;
	while (end > 0 && value[end - 1] === '/') end -= 1;
	return value.slice(0, end);
}

/**
 * Is this media-root-relative path a server-generated image envelope?
 * THE selection rule, in JS. `relSegments` e.g. ['image','svg','0','x.svg'].
 */
export function isImageEnvelopeSvg(relSegments: readonly string[]): boolean {
	return relSegments[0] === imageFolderSegment() && relSegments.includes('svg');
}

/**
 * THE SAME RULE as a PCRE over the request URI, for the generated web-server rules.
 * Anchored at the media URL space (`/dedalo/<mediaDir>`), because that — not the
 * filesystem root — is what Apache's `<If>` and nginx's `map` actually see.
 *
 * Mirrors isImageEnvelopeSvg exactly: first segment is the image folder, SOME later
 * segment is literally `svg`, and the file ends in `.svg`. The `(?:[^/]+/)*` on BOTH
 * sides of `svg/` is the part that matters — the envelope sits in a bucket directory
 * below it, and an install may carry a non-empty initial media path above it.
 */
export function imageEnvelopePcre(): string {
	const url = `/dedalo/${config.mediaDir}`;
	return `^${escapePcreLiteral(url)}/${escapePcreLiteral(imageFolderSegment())}/(?:[^/]+/)*svg/(?:[^/]+/)*[^/]+\\.svg$`;
}

/** The quarantine population as a PCRE (extension alternation), for the same consumers. */
export function svgQuarantinePcre(): string {
	return `\\.(?:${SVG_QUARANTINE_EXTENSIONS.join('|')})$`;
}

/** Escape a literal for embedding in a PCRE (media dir / image folder carry '.' and '-'). */
function escapePcreLiteral(value: string): string {
	return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * SVG CONSTRUCTS AN ENVELOPE MAY NOT CARRY, and the same table used to DESCRIBE what an
 * uploaded SVG contains.
 *
 * Two consumers, two different verdicts, deliberately:
 *  - svg_overlay.writeSvgEnvelope REFUSES a payload matching any of these. The envelope
 *    is generated by our own vector editor from a drawing; a match means the payload is
 *    not what it claims to be, and the write fails loudly.
 *  - the UPLOAD path only NOTICES them. Refusing a curator's SVG because it carries a
 *    <foreignObject> is data loss — a heritage archive may legitimately hold a vector
 *    file we did not author, and the serving-side quarantine (attachment + sandbox) is
 *    what actually makes it inert. The notice exists so an operator can find such files,
 *    not so the engine can reject them.
 */
export const ENVELOPE_REFUSALS: readonly { pattern: RegExp; what: string }[] = [
	{ pattern: /<\s*script\b/i, what: '<script>' },
	{ pattern: /<\s*foreignObject\b/i, what: '<foreignObject> (arbitrary HTML)' },
	{
		pattern: /<\s*(iframe|embed|object|animate|set|handler)\b/i,
		what: 'an embedding/animation element',
	},
	{ pattern: /<!DOCTYPE/i, what: 'a DOCTYPE (entity expansion / XXE)' },
	{ pattern: /<!ENTITY/i, what: 'an ENTITY declaration' },
	// The QUOTE is required, and that is not a weakening: an envelope is served as
	// image/svg+xml and loaded by the client through an <object>, i.e. parsed as
	// XML, where an unquoted attribute value is a fatal parse error — `onload=x`
	// without quotes cannot execute because the document never renders. Requiring
	// it keeps the ANNOTATION TEXT of a drawing out of the refusal: a curator
	// marking up a switch position ("on=off") wrote no attribute, and a save that
	// refuses their drawing forever — the stored item replays through this gate on
	// every later save — is a false positive with no way out.
	{ pattern: /\son[a-z]+\s*=\s*["']/i, what: 'an inline event handler (on…=)' },
	// LINEAR BY CONSTRUCTION (RCX-011). The retired spelling `=\s*["']?\s*` put two
	// `\s*` side by side around an OPTIONAL quote, so both could take the same
	// whitespace run: `to=` + N blanks and no scheme cost O(N²) backtracking — one
	// 8 MB upload held the event loop for hours. Folding the second run INTO the
	// optional group (`(?:["']\s*)?`) leaves every `\s*` separated from the next by a
	// required character, and decides exactly as before: the scheme words start with
	// neither whitespace nor a quote, so "blanks, quote?, blanks" and "blanks, (quote,
	// blanks)?" admit the same strings (seeded differential in
	// media_linear_scan_native.test.ts). Every other pattern in this table is already
	// linear — each `\s*` / `[a-z]+` run is followed by a required literal — and the
	// gate times them all.
	{
		pattern:
			/(?:href|src|from|to|values)\s*=\s*(?:["']\s*)?(?:javascript|data:text\/html|vbscript)/i,
		what: 'a script URL',
	},
];

/** The namespaces whose elements a browser renders or runs in an SVG document. */
const SVG_NS = 'http://www.w3.org/2000/svg';
const XHTML_NS = 'http://www.w3.org/1999/xhtml';
const XML_NS = 'http://www.w3.org/XML/1998/namespace';

/**
 * The SVG elements an annotation envelope may hold (SVG-Edit's drawing output, the
 * engine's raster template, gradients/filters/markers a drawing uses). Everything that
 * runs, animates or embeds a document is absent: script, foreignObject, animate*, set,
 * mpath, handler, discard, iframe/video/audio/canvas.
 */
const ENVELOPE_SVG_ELEMENTS: ReadonlySet<string> = new Set([
	'svg',
	'g',
	'defs',
	'title',
	'desc',
	'metadata',
	'symbol',
	'use',
	'image',
	'switch',
	'a',
	'path',
	'rect',
	'circle',
	'ellipse',
	'line',
	'polyline',
	'polygon',
	'text',
	'tspan',
	'textPath',
	'marker',
	'pattern',
	'clipPath',
	'mask',
	'linearGradient',
	'radialGradient',
	'stop',
	'style',
	'filter',
	'feBlend',
	'feColorMatrix',
	'feComponentTransfer',
	'feComposite',
	'feConvolveMatrix',
	'feDiffuseLighting',
	'feDisplacementMap',
	'feDistantLight',
	'feDropShadow',
	'feFlood',
	'feFuncA',
	'feFuncB',
	'feFuncG',
	'feFuncR',
	'feGaussianBlur',
	'feImage',
	'feMerge',
	'feMergeNode',
	'feMorphology',
	'feOffset',
	'fePointLight',
	'feSpecularLighting',
	'feSpotLight',
	'feTile',
	'feTurbulence',
]);

/** A URL-valued attribute's value is a script URL (after entity decoding, blanks/controls dropped). */
function isScriptUrl(value: string): boolean {
	// biome-ignore lint/suspicious/noControlCharactersInRegex: browsers skip C0 controls in a scheme
	const compact = value.replace(/[\u0000-\u0020\u007f]+/g, '').toLowerCase();
	if (compact.startsWith('javascript:') || compact.startsWith('vbscript:')) return true;
	return compact.startsWith('data:') && !compact.startsWith('data:image/');
}

/** Split a qualified XML name into [prefix, local]. */
function qualified(name: string): [string | null, string] {
	const colon = name.indexOf(':');
	return colon < 0 ? [null, name] : [name.slice(0, colon), name.slice(colon + 1)];
}

/**
 * THE ENVELOPE PARSE BOUNDS (RCZ-010). An envelope is svgcanvas drawing markup: a
 * handful of nested groups and a root carrying a few xmlns declarations. Past
 * these the payload is REFUSED, and the parse stops at once (`pause()`): an
 * element nested deeper than MAX_ENVELOPE_DEPTH, or one declaring more than
 * MAX_ENVELOPE_XMLNS_PER_ELEMENT namespaces. The depth bound is also what keeps
 * htmlparser2's own open-element stack (an array it `unshift`s / `indexOf`s per
 * tag) short, so no tag costs more than a bounded walk.
 */
export const MAX_ENVELOPE_DEPTH = 64;
export const MAX_ENVELOPE_XMLNS_PER_ELEMENT = 64;

/**
 * The live xmlns scope of a SAX walk, O(own declarations) per element (RCZ-010).
 * One stack of values PER PREFIX (the innermost declaration on top) plus, per open
 * element, the prefixes it declared — so opening an element pushes only what it
 * declares and closing it pops only that, and a lookup is one Map read. The retired
 * shape copied the whole inherited map at every element: O(declarations × elements),
 * minutes of blocked event loop on one 8 MiB save.
 */
class NamespaceScope {
	private readonly bindings = new Map<string, string[]>([['xml', [XML_NS]]]);
	/** Per open element, the prefixes it declared (null = none). */
	private readonly frames: (string[] | null)[] = [];

	get depth(): number {
		return this.frames.length;
	}

	/** An element opened (its name is known, its attributes not yet). */
	open(): void {
		this.frames.push(null);
	}

	/**
	 * The innermost open element's attributes arrived: bind its declarations.
	 * Returns how many it declared.
	 */
	declare(attribs: Record<string, string>): number {
		const declared: string[] = [];
		for (const [name, value] of Object.entries(attribs)) {
			const prefix = declaredPrefix(name);
			if (prefix === null) continue;
			this.bind(prefix, value);
			declared.push(prefix);
		}
		if (declared.length > 0 && this.frames.length > 0)
			this.frames[this.frames.length - 1] = declared;
		return declared.length;
	}

	/** Push one binding of `prefix` (its stack is popped when the declaring element closes). */
	private bind(prefix: string, value: string): void {
		const stack = this.bindings.get(prefix);
		if (stack === undefined) this.bindings.set(prefix, [value]);
		else stack.push(value);
	}

	/** The innermost open element closed: unbind what it declared. */
	close(): void {
		for (const prefix of this.frames.pop() ?? []) this.bindings.get(prefix)?.pop();
	}

	/** The namespace a prefix (null = the default one) resolves to, or null. */
	resolve(prefix: string | null): string | null {
		return this.bindings.get(prefix ?? '')?.at(-1) ?? null;
	}
}

/** The prefix an attribute declares (`xmlns` → '', `xmlns:p` → 'p'), or null when it declares none. */
function declaredPrefix(name: string): string | null {
	if (name === 'xmlns') return '';
	return name.startsWith('xmlns:') ? name.slice(6) : null;
}

/** Why one attribute is refused, or null (any namespace: an `on…` name is refused whatever its prefix). */
function attributeRefusal(name: string, value: string): string | null {
	const local = qualified(name)[1].toLowerCase();
	if (local.startsWith('on')) return 'an inline event handler (on…=)';
	if (['href', 'src', 'from', 'to', 'values', 'begin'].includes(local) && isScriptUrl(value)) {
		return 'a script URL';
	}
	return null;
}

/** Why one element is refused in its namespace scope, or null. */
function elementRefusal(name: string, scope: NamespaceScope): string | null {
	const [prefix, local] = qualified(name);
	const namespace = scope.resolve(prefix);
	if (namespace === XHTML_NS) return 'an XHTML element (arbitrary HTML)';
	if (namespace === SVG_NS && !ENVELOPE_SVG_ELEMENTS.has(local)) {
		return `an SVG <${local}> element (not drawing markup)`;
	}
	// Any other namespace (RDF metadata, an editor's own) and no namespace: rendered by
	// no browser, run by none — inert, and refusing it would refuse real drawings.
	return null;
}

/**
 * THE ENVELOPE LAW, BY STRUCTURE (RCX-095): why an envelope payload is refused, or null.
 * The payload is PARSED as XML (htmlparser2, xmlMode — entities decoded, prefixes
 * resolved through their xmlns declarations), so a construct is judged by what a browser
 * will build, not by how it is spelled: `<x:script xmlns:x="…/2000/svg">` is an SVG
 * script and `&#106;avascript:` is javascript:, neither of which the spelling table
 * (ENVELOPE_REFUSALS) sees. SVG-namespace elements must be drawing markup (an
 * allowlist); XHTML-namespace elements are refused; DOCTYPE / ENTITY / processing
 * instructions other than the XML declaration are refused; an `on…` attribute or a
 * script URL in a URL-valued attribute is refused. The serving CSP (script-src 'none')
 * stays the second wall, not the only one.
 */
export function svgEnvelopeRefusal(svgString: string): string | null {
	let refusal: string | null = null;
	const scope = new NamespaceScope();
	// The first refusal stops the parse: nothing after it can change the verdict, and a
	// bound's refusal must not pay for the rest of the payload.
	const refuse = (why: string): void => {
		refusal ??= why;
		parser.pause();
	};
	const parser = new Parser(
		{
			onopentagname() {
				scope.open();
				if (scope.depth > MAX_ENVELOPE_DEPTH) {
					refuse(`elements nested deeper than ${String(MAX_ENVELOPE_DEPTH)} levels`);
				}
			},
			onopentag(name, attribs) {
				if (refusal !== null) return;
				if (scope.declare(attribs) > MAX_ENVELOPE_XMLNS_PER_ELEMENT) {
					refuse(
						`an element declaring more than ${String(MAX_ENVELOPE_XMLNS_PER_ELEMENT)} namespaces`,
					);
					return;
				}
				const why = elementRefusal(name, scope);
				if (why !== null) return refuse(why);
				for (const [attribute, value] of Object.entries(attribs)) {
					const attributeWhy = attributeRefusal(attribute, value);
					if (attributeWhy !== null) return refuse(attributeWhy);
				}
			},
			onclosetag() {
				scope.close();
			},
			onprocessinginstruction(name) {
				if (name.toLowerCase() !== '?xml') refuse('a DOCTYPE, ENTITY or processing instruction');
			},
		},
		{ xmlMode: true, decodeEntities: true, recognizeCDATA: true },
	);
	parser.write(svgString);
	if (refusal === null) parser.end();
	return refusal;
}

/**
 * Which active-content constructs an SVG payload carries, by name. Empty = none found.
 * DESCRIPTIVE ONLY — a caller decides whether that is a refusal or a notice. The names
 * are this table's own English and never echo the payload.
 */
export function detectActiveSvgContent(svgString: string): string[] {
	const found: string[] = [];
	for (const { pattern, what } of ENVELOPE_REFUSALS) {
		if (pattern.test(svgString)) found.push(what);
	}
	return found;
}
