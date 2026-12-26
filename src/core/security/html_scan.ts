/**
 * A LINEAR scan of an HTML string into the tokens Bun's HTMLRewriter (lol-html)
 * would read, for the one job the rewriter cannot do in linear time.
 *
 * WHY IT EXISTS (G1-R6-security-core-1). The rewriter keeps a stack of open
 * elements and searches it for every end tag, and it edits an attribute by
 * searching the element's attribute list. `<b>`×n + `</i>`×n, `<form>`×n, or one
 * tag with n `on*` attributes therefore cost O(n²): one save of 272 KB held the
 * whole engine for 47 s. Here the open elements are counted per name (a stray
 * end tag costs one map lookup) and attributes are plain offsets.
 *
 * THIS MODULE NEVER VOUCHES FOR SAFETY. It PROPOSES a rewritten value;
 * html_sanitize.ts returns it only after the rewriter's own tokenizer has read
 * those bytes and found nothing to change (`tokenizerFindsNothing`). A mistake
 * here can cost a wrong cut or an escaped value, never live markup.
 *
 * It follows the rewriter, not the spec, where they differ (its simulated
 * namespaces, its reading of an unclosed svg). Gate: html_sanitize.test.ts, G7.
 */

/** One attribute: its raw offsets and its value as written (references unresolved). */
interface ScannedAttribute {
	/** ASCII-lowercased, as the rewriter reports it. */
	readonly name: string;
	readonly rawName: string;
	readonly value: string;
	/** The bytes the rewriter re-emits for an attribute nobody changed. */
	readonly raw: string;
}

/** One token: `html.slice(start, end)`. */
interface ScannedToken {
	/**
	 * `verbatim` = a doctype, a CDATA section or `</>`: the rewriter re-emits it.
	 * `tail` = a tag or doctype still open at the end of the input (re-emitted too).
	 */
	readonly kind: 'text' | 'comment' | 'verbatim' | 'start' | 'end' | 'tail';
	readonly start: number;
	readonly end: number;
	/** Start / end tags: the ASCII-lowercased name; otherwise ''. */
	readonly name: string;
	readonly attributes: readonly ScannedAttribute[];
	readonly selfClosing: boolean;
	/** A start tag that opens an element: not void in HTML, not self-closed in foreign content. */
	readonly opens: boolean;
}

const VOID_ELEMENTS: ReadonlySet<string> = new Set(
	'area base basefont bgsound br col embed hr img input keygen link meta param source track wbr'.split(
		' ',
	),
);

/** Start tags that end foreign content. */
const FOREIGN_EXIT: ReadonlySet<string> = new Set(
	'b big blockquote body br center code dd div dl dt em embed h1 h2 h3 h4 h5 h6 head hr i img li listing menu meta nobr ol p pre ruby s small span strong strike sub sup table tt u ul var'.split(
		' ',
	),
);

const MATHML_TEXT_POINTS: ReadonlySet<string> = new Set(['mi', 'mo', 'mn', 'ms', 'mtext']);
const SVG_HTML_POINTS: ReadonlySet<string> = new Set(['desc', 'title', 'foreignobject']);

/** The text state a start tag switches the tokenizer to, in the HTML namespace. */
const TEXT_ELEMENTS: ReadonlySet<string> = new Set(
	'textarea title plaintext script style iframe xmp noembed noframes noscript'.split(' '),
);

type Namespace = 'html' | 'svg' | 'math';

/** ASCII only: `toLowerCase()` would fold U+212A (Kelvin) onto `k`. */
function asciiLower(text: string): string {
	return text.replace(/[A-Z]+/g, (upper) => upper.toLowerCase());
}

/** The rewriter's namespace simulation: foreign content changes how text and CDATA are read. */
class NamespaceStack {
	private readonly stack: Namespace[] = ['html'];

	get current(): Namespace {
		return this.stack.at(-1) ?? 'html';
	}

	private leave(): void {
		if (this.stack.length > 1) this.stack.pop();
	}

	private isIntegrationPoint(
		namespace: Namespace | undefined,
		name: string,
		attributes: readonly ScannedAttribute[],
	): boolean {
		if (namespace === 'svg') return SVG_HTML_POINTS.has(name);
		if (namespace !== 'math') return false;
		return (
			MATHML_TEXT_POINTS.has(name) ||
			(name === 'annotation-xml' &&
				attributes.some(
					(a) => a.name === 'encoding' && /^(?:text\/html|application\/xhtml\+xml)$/i.test(a.value),
				))
		);
	}

	private exitsForeign(name: string, attributes: readonly ScannedAttribute[]): boolean {
		if (FOREIGN_EXIT.has(name)) return true;
		return name === 'font' && attributes.some((a) => /^(?:color|size|face)$/.test(a.name));
	}

	onStart(name: string, attributes: readonly ScannedAttribute[], selfClosing: boolean): void {
		if (name === 'svg' || name === 'math') {
			this.stack.push(name);
			return;
		}
		if (this.current !== 'html') this.onForeignStart(name, attributes, selfClosing);
	}

	private onForeignStart(
		name: string,
		attributes: readonly ScannedAttribute[],
		selfClosing: boolean,
	): void {
		if (this.exitsForeign(name, attributes)) this.leave();
		else if (!selfClosing && this.isIntegrationPoint(this.current, name, attributes)) {
			this.stack.push('html');
		}
	}

	onEnd(name: string): void {
		const leaves =
			this.current === 'html'
				? this.endsIntegrationPoint(name)
				: name === this.current || name === 'p' || name === 'br';
		if (leaves) this.leave();
	}

	/** Does `</name>` close the integration point the HTML content sits in? */
	private endsIntegrationPoint(name: string): boolean {
		const parent = this.stack.at(-2);
		return (
			this.isIntegrationPoint(parent, name, []) || (parent === 'math' && name === 'annotation-xml')
		);
	}
}

/** The end offset of the regex's next match at or after `from`, or -1. */
function endOfNext(pattern: RegExp, html: string, from: number): number {
	pattern.lastIndex = from;
	return pattern.test(html) ? pattern.lastIndex : -1;
}

/** Where the comment opened at `start` (`<!--`) ends, or -1. `<!-->` and `<!--->` close at once. */
function endOfComment(html: string, start: number): number {
	const close = /--!?>/g;
	close.lastIndex = start + 2;
	for (let match = close.exec(html); match !== null; match = close.exec(html)) {
		if (match[0] === '-->' || match.index >= start + 4) return close.lastIndex;
		close.lastIndex = match.index + 1;
	}
	return -1;
}

type ScriptState = 'plain' | 'escaped' | 'double';

/** What each landmark of script data makes of each state; `end` = the closing tag. */
const SCRIPT_STEPS: Readonly<Record<string, Readonly<Record<ScriptState, ScriptState | 'end'>>>> = {
	'-->': { plain: 'plain', escaped: 'plain', double: 'plain' },
	'<!--': { plain: 'escaped', escaped: 'escaped', double: 'double' },
	'</script': { plain: 'end', escaped: 'end', double: 'escaped' },
	'<script': { plain: 'plain', escaped: 'double', double: 'double' },
};

/** Offset of the `</script` that closes script data begun at `from`, or -1. */
function closingScript(html: string, from: number): number {
	const landmarks = /<!--|-->|<\/?script(?=[\t\n\f\r />])/gi;
	landmarks.lastIndex = from;
	let state: ScriptState = 'plain';
	for (let match = landmarks.exec(html); match !== null; match = landmarks.exec(html)) {
		const next: ScriptState | 'end' | undefined = SCRIPT_STEPS[match[0].toLowerCase()]?.[state];
		if (next === undefined || next === 'end') return match.index;
		state = next;
		// `<!-->` closes itself: its dashes are read again.
		if (match[0] === '<!--') landmarks.lastIndex = match.index + 2;
	}
	return -1;
}

/** Offset of the end tag that closes the text element `name` begun at `from`, or -1. */
function closingTextTag(html: string, from: number, name: string): number {
	if (name === 'plaintext') return -1;
	if (name === 'script') return closingScript(html, from);
	const close = new RegExp(`</${name}(?=[\\t\\n\\f\\r />])`, 'gi');
	close.lastIndex = from;
	return close.exec(html)?.index ?? -1;
}

interface TagBody {
	readonly end: number;
	readonly attributes: ScannedAttribute[];
	readonly selfClosing: boolean;
}

/** The rewriter decodes each name and value on its own, which drops a leading byte-order mark. */
function withoutMark(text: string): string {
	return text.startsWith('\uFEFF') ? text.slice(1) : text;
}

function toAttribute(match: RegExpExecArray): ScannedAttribute {
	const rawName = match[1] as string;
	const value = match[2] ?? match[3] ?? match[4];
	return {
		name: asciiLower(withoutMark(rawName)),
		rawName,
		value: withoutMark(value ?? ''),
		raw: value === undefined ? rawName : match[0],
	};
}

/** The match, or null for a quote that never closes: the tag is open to the end of the input. */
function closedAttribute(match: RegExpExecArray | null): RegExpExecArray | null {
	return match?.[5] === undefined ? match : null;
}

/** The attributes and the closing `>` of a tag whose name ends at `from`, or null when it never closes. */
function scanTagBody(html: string, from: number): TagBody | null {
	const attributes: ScannedAttribute[] = [];
	const gap = /[\t\n\f\r /]*/y;
	// name, then an optional quoted / unquoted value (a `=` with nothing after it has none)
	const attribute =
		/([^\t\n\f\r />][^\t\n\f\r />=]*)(?:[\t\n\f\r ]*=[\t\n\f\r ]*(?:"([^"]*)"|'([^']*)'|([^\t\n\f\r >"'][^\t\n\f\r >]*)|(?=>)|(["'])))?/y;
	let at = from;
	let selfClosing = false;
	for (;;) {
		const gapStart = at;
		at = endOfNext(gap, html, at);
		if (at >= html.length) return null;
		selfClosing = at > gapStart && html[at - 1] === '/';
		if (html[at] === '>') break;
		attribute.lastIndex = at;
		const match = closedAttribute(attribute.exec(html));
		if (match === null) return null;
		attributes.push(toAttribute(match));
		at = attribute.lastIndex;
	}
	return { end: at + 1, attributes, selfClosing };
}

type Sink = (token: ScannedToken) => void;

/** One scan. Built per call — never module state. */
class HtmlScan {
	private readonly namespaces = new NamespaceStack();
	private at = 0;
	private textStart = 0;
	/** Where the text element whose content is being read opened, or -1. */
	private textElement = -1;
	/** Where the construct the input ends inside began, or -1: the input ends in the data state. */
	unclosed = -1;

	constructor(
		private readonly html: string,
		private readonly sink: Sink,
	) {}

	run(): void {
		const { html } = this;
		while (this.at < html.length) {
			const open = html.indexOf('<', this.at);
			if (open === -1) break;
			if (!this.markup(open)) this.at = open + 1;
		}
		this.flushText(html.length);
	}

	private emit(kind: ScannedToken['kind'], start: number, end: number): void {
		this.flushText(start);
		this.sink({ kind, start, end, name: '', attributes: [], selfClosing: false, opens: false });
		this.advance(end);
	}

	private advance(to: number): void {
		this.at = to;
		this.textStart = to;
	}

	private flushText(end: number): void {
		const start = this.textStart;
		if (end <= start) return;
		this.textStart = end;
		this.sink({
			kind: 'text',
			start,
			end,
			name: '',
			attributes: [],
			selfClosing: false,
			opens: false,
		});
	}

	/** `end` is -1 when the comment never closes: at the end of the input it is a comment all the same. */
	private comment(start: number, end: number): void {
		if (end === -1) this.unclosed = start;
		this.emit('comment', start, end === -1 ? this.html.length : end);
	}

	/** Read the markup at `<`; false when that `<` is text. */
	private markup(open: number): boolean {
		const next = this.html.charAt(open + 1);
		if (/[a-zA-Z]/.test(next)) return this.tag(open, open + 1, 'start');
		if (next === '/') return this.endTagOrBogus(open);
		if (next === '!') return this.declaration(open);
		if (next !== '?') return false;
		this.bogus(open);
		return true;
	}

	private bogus(open: number): void {
		this.comment(open, endOfNext(/>/g, this.html, open + 2));
	}

	private endTagOrBogus(open: number): boolean {
		const next = this.html.charAt(open + 2);
		if (/[a-zA-Z]/.test(next)) return this.tag(open, open + 2, 'end');
		if (next === '') {
			this.unclosed = open;
			return false;
		}
		// `</>` is no token at all; the rewriter re-emits its bytes
		if (next === '>') this.emit('verbatim', open, open + 3);
		else this.bogus(open);
		return true;
	}

	private declaration(open: number): boolean {
		const { html } = this;
		if (html.startsWith('--', open + 2)) {
			this.comment(open, endOfComment(html, open));
			return true;
		}
		if (this.namespaces.current !== 'html' && html.startsWith('[CDATA[', open + 2)) {
			return this.cdata(open);
		}
		if (/^doctype$/i.test(html.slice(open + 2, open + 9))) {
			this.doctype(open);
			return true;
		}
		this.bogus(open);
		return true;
	}

	private doctype(open: number): void {
		const end = endOfNext(/>/g, this.html, open + 9);
		if (end === -1) this.tail(open);
		else this.emit('verbatim', open, end);
	}

	/** A tag or doctype open to the end. The end tag of a text element is still inside that element. */
	private tail(open: number): void {
		this.unclosed = this.textElement === -1 ? open : this.textElement;
		this.emit('tail', open, this.html.length);
	}

	/** CDATA content is text the rewriter never touches; its delimiters are not text. */
	private cdata(open: number): boolean {
		const { html } = this;
		this.emit('verbatim', open, open + 9);
		const end = endOfNext(/\]\]>/g, html, open + 9);
		if (end === -1) {
			this.unclosed = open;
			this.at = html.length;
		} else this.emit('verbatim', end - 3, end);
		return true;
	}

	private tag(open: number, nameStart: number, kind: 'start' | 'end'): boolean {
		const { html } = this;
		const nameEnd = endOfNext(/[^\t\n\f\r />]+/y, html, nameStart);
		const body = scanTagBody(html, nameEnd);
		if (body === null) {
			this.tail(open);
			return true;
		}
		const name = asciiLower(html.slice(nameStart, nameEnd));
		this.flushText(open);
		if (kind === 'start') this.startTag(open, name, body);
		else this.endTag(open, name, body);
		return true;
	}

	private startTag(open: number, name: string, body: TagBody): void {
		const { end, attributes, selfClosing } = body;
		const readsText = this.namespaces.current === 'html' && TEXT_ELEMENTS.has(name);
		this.namespaces.onStart(name, attributes, selfClosing);
		const foreign = this.namespaces.current !== 'html';
		const opens = !(foreign ? selfClosing : VOID_ELEMENTS.has(name));
		this.sink({ kind: 'start', start: open, end, name, attributes, selfClosing, opens });
		this.advance(end);
		if (readsText) this.textContent(open, name);
	}

	private endTag(open: number, name: string, body: TagBody): void {
		this.textElement = -1;
		this.namespaces.onEnd(name);
		this.sink({ kind: 'end', start: open, name, opens: false, ...body });
		this.advance(body.end);
	}

	/** Everything up to the closing tag of a text element is ONE text token. */
	private textContent(open: number, name: string): void {
		this.textElement = open;
		const close = closingTextTag(this.html, this.at, name);
		if (close === -1) this.unclosed = open;
		this.at = close === -1 ? this.html.length : close;
		this.flushText(this.at);
	}
}

/** Hand every token of `html`, in order, to `sink`. */
function scanHtml(html: string, sink: Sink): void {
	new HtmlScan(html, sink).run();
}

/**
 * Where the tag, comment, doctype, CDATA or text element that `html` ends INSIDE of begins;
 * -1 when it ends in the data state. PROPOSED only, like every offset here.
 */
export function openTailStart(html: string): number {
	const scan = new HtmlScan(html, () => {});
	scan.run();
	return scan.unclosed;
}

/**
 * The open elements, as the rewriter pairs them: an end tag closes the nearest
 * open element of its name and everything opened since; one with no such element
 * is stray. O(1) amortised — each element is pushed and popped once.
 */
class OpenElements<T> {
	private readonly stack: { readonly name: string; readonly data: T }[] = [];
	private readonly openByName = new Map<string, number>();

	push(name: string, data: T): void {
		this.stack.push({ name, data });
		this.count(name, 1);
	}

	/** Close `name`: the elements it closes, innermost first (the matched one last), or [] when stray. */
	close(name: string): T[] {
		const closed: T[] = [];
		if (!this.openByName.get(name)) return closed;
		for (let top = this.stack.pop(); top !== undefined; top = this.stack.pop()) {
			this.count(top.name, -1);
			closed.push(top.data);
			if (top.name === name) break;
		}
		return closed;
	}

	private count(name: string, by: number): void {
		this.openByName.set(name, (this.openByName.get(name) ?? 0) + by);
	}
}

/** What happens to one element: kept, unwrapped (its tags go, its content stays), or removed whole. */
export type ElementFate = 'keep' | 'unwrap' | 'remove';

/** The rules a rewrite applies; html_sanitize.ts owns them. */
export interface RewriteRules {
	readonly fateOf: (name: string) => ElementFate;
	/** The value to store for an attribute, or null to remove it. */
	readonly judge: (name: string, value: string) => string | null;
}

/** Occurrences and FIRST value of each attribute name, in order of appearance. */
export function firstValues(
	attributes: Iterable<readonly [string, string]>,
): Map<string, { count: number; value: string }> {
	const found = new Map<string, { count: number; value: string }>();
	for (const [name, value] of attributes) {
		const known = found.get(name);
		if (known === undefined) found.set(name, { count: 1, value });
		else known.count++;
	}
	return found;
}

function writtenAttribute(name: string, value: string): string {
	return `${name}="${value.replaceAll('"', '&quot;')}"`;
}

/** A repeated name written once — unless its verdict is removal, or it is one (`=x`) the rewriter cannot add. */
function reAdded(name: string, judged: string | null): string[] {
	return judged === null || name.startsWith('=') ? [] : [writtenAttribute(name, judged)];
}

/**
 * The attributes to emit, or null when none changes. A repeated name is judged
 * once, on its first value, and written once at the end — where the rewriter's
 * remove-then-set puts it.
 */
function judgedAttributes(token: ScannedToken, rules: RewriteRules): string[] | null {
	const { verdicts, repeated } = changedVerdicts(token, rules);
	if (verdicts.size === 0) return null;
	const kept: string[] = [];
	for (const { name, rawName, raw } of token.attributes) {
		const verdict = verdicts.get(name);
		if (verdict === undefined) kept.push(raw);
		else if (verdict !== null) kept.push(writtenAttribute(rawName, verdict));
	}
	return [...kept, ...repeated];
}

/** The names that change, each with the value written in place (null: none), and the repeated names to write at the end. */
function changedVerdicts(
	token: ScannedToken,
	rules: RewriteRules,
): { verdicts: Map<string, string | null>; repeated: string[] } {
	const verdicts = new Map<string, string | null>();
	const repeated: string[] = [];
	const occurrences = firstValues(token.attributes.map(({ name, value }) => [name, value]));
	for (const [name, { count, value }] of occurrences) {
		const judged = rules.judge(name, value);
		if (count === 1 && judged === value) continue;
		verdicts.set(name, count === 1 ? judged : null);
		if (count > 1) repeated.push(...reAdded(name, judged));
	}
	return { verdicts, repeated };
}

/** One rewrite in progress. Built per call. */
class ScanRewrite {
	readonly output: string[] = [];
	private readonly open = new OpenElements<ElementFate>();
	private removing = 0;

	constructor(
		private readonly html: string,
		private readonly rules: RewriteRules,
	) {}

	accept(token: ScannedToken): void {
		if (token.kind === 'start') this.startTag(token);
		else if (token.kind === 'end') this.endTag(token);
		else if (token.kind !== 'comment') this.keep(token);
	}

	private keep(token: ScannedToken): void {
		if (this.removing === 0) this.output.push(this.html.slice(token.start, token.end));
	}

	private startTag(token: ScannedToken): void {
		const fate = this.rules.fateOf(token.name);
		if (fate === 'keep' && this.removing === 0) this.output.push(this.judgedTag(token));
		if (!token.opens) return;
		this.open.push(token.name, fate);
		if (fate === 'remove') this.removing++;
	}

	private judgedTag(token: ScannedToken): string {
		const verbatim = this.html.slice(token.start, token.end);
		const attributes = judgedAttributes(token, this.rules);
		if (attributes === null) return verbatim;
		const name = verbatim.slice(1, 1 + token.name.length);
		const close = token.selfClosing ? '/>' : '>';
		if (attributes.length === 0) return `<${name}${close}`;
		return `<${name} ${attributes.join(' ')}${token.selfClosing ? ' ' : ''}${close}`;
	}

	/** The rewriter drops an end tag that also closes an element it unwraps or removes. */
	private endTag(token: ScannedToken): void {
		let dropped = false;
		for (const fate of this.open.close(token.name)) {
			if (fate !== 'keep') dropped = true;
			if (fate === 'remove') this.removing--;
		}
		if (!dropped) this.keep(token);
	}
}

/** `html` with `rules` applied — the bytes the rewriter would emit, in linear time. A PROPOSAL (see the header). */
export function rewriteByScan(html: string, rules: RewriteRules): string {
	const rewrite = new ScanRewrite(html, rules);
	scanHtml(html, (token) => rewrite.accept(token));
	return rewrite.output.join('');
}

type BoundaryRole = 'plain' | 'text' | 'foreign' | 'ignored';

/** The boundary walk of one scan: which offsets sit in the data state. Built per call. */
class BoundaryWalk {
	readonly boundaries = [0];
	private readonly open = new OpenElements<BoundaryRole>();
	private inText = false;
	private foreignDepth = 0;

	constructor(private readonly html: string) {}

	accept(token: ScannedToken): void {
		if (token.kind === 'start') this.startTag(token);
		else if (token.kind === 'end') this.endTag(token);
		else if (token.kind === 'text') this.text(token);
	}

	private mark(offset: number): void {
		if (offset !== this.boundaries.at(-1)) this.boundaries.push(offset);
	}

	private get inData(): boolean {
		return !this.inText && this.foreignDepth === 0;
	}

	private text(token: ScannedToken): void {
		if (this.inData && !this.html.endsWith('</', token.end)) this.mark(token.end);
	}

	private roleOf(name: string): BoundaryRole {
		if (name === 'svg' || name === 'math') return this.inText ? 'ignored' : 'foreign';
		if (!this.inData) return 'ignored';
		return TEXT_ELEMENTS.has(name) ? 'text' : 'plain';
	}

	private startTag(token: ScannedToken): void {
		const role = this.roleOf(token.name);
		if (this.inData) this.markStartTag(token, role);
		if (!token.opens) return;
		this.open.push(token.name, role);
		if (role === 'text') this.inText = true;
		if (role === 'foreign') this.foreignDepth++;
	}

	private markStartTag(token: ScannedToken, role: BoundaryRole): void {
		if (role !== 'plain') this.mark(token.start);
		if (role !== 'text') this.mark(token.end);
	}

	private endTag(token: ScannedToken): void {
		for (const role of this.open.close(token.name)) {
			if (role === 'text') this.inText = false;
			if (role === 'foreign') this.foreignDepth--;
			if (role !== 'ignored' && this.inData) this.mark(token.end);
		}
	}
}

/**
 * The data-state offsets of `html`, ascending from 0: the list
 * `dataStateBoundaries` (html_sanitize.ts) reads from the rewriter, in linear
 * time. PROPOSED only: the caller verifies each one it uses.
 */
export function scanBoundaries(html: string): number[] {
	const walk = new BoundaryWalk(html);
	scanHtml(html, (token) => walk.accept(token));
	return walk.boundaries;
}

/**
 * A value with more `<` than this never goes through the rewriter in one piece.
 * The rewriter's cost grows with the SQUARE of the tags of one value, so the
 * limit is also the ceiling of its cost per byte when a request carries many.
 */
export const REWRITER_MARKUP_LIMIT = 1024;

/** True when `html` holds more than `limit` `<`. */
export function exceedsMarkupLimit(html: string, limit = REWRITER_MARKUP_LIMIT): boolean {
	let found = 0;
	for (let at = html.indexOf('<'); at !== -1; at = html.indexOf('<', at + 1)) {
		if (++found > limit) return true;
	}
	return false;
}

/** The size a chunk aims at (larger only where nothing can be cut). */
const CHUNK_SIZE = 4096;

/**
 * `html` cut at data-state offsets into chunks the rewriter can read one by one
 * with a short stack of open elements. The cuts are PROPOSED: the caller must
 * see each chunk end in the data state.
 */
export function dataStateChunks(html: string): string[] {
	const cuts = [...scanBoundaries(html), html.length];
	const chunks: string[] = [];
	let start = 0;
	for (let i = 0; i < cuts.length; i++) {
		const end = cuts[i] as number;
		const next = cuts[i + 1];
		if (next !== undefined && next - start <= CHUNK_SIZE) continue;
		if (end > start) chunks.push(html.slice(start, end));
		start = end;
	}
	return chunks;
}
