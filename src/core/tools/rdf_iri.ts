/**
 * THE IRIs OF ONE RDF DOCUMENT, WITH THEIR COMMON BEGINNINGS SHARED (RDA-065, RDA-076).
 *
 * RDF/XML writes an IRI as a long part said once (an `xmlns:` namespace, an
 * `xml:base`) and a short part said many times. Expanding each name into a string
 * of its own multiplied the long part by the names: a 4 MB document took 4 GB,
 * inside every bound on nodes, triples and prefixes.
 *
 * Here an IRI is a chain of PIECES of {@link PIECE} UTF-16 units, each held once
 * per (chain so far, text). The cuts depend on the position only, so one IRI is one
 * chain however it was written — a prefixed name, a relative reference, in full —
 * and two IRIs are equal exactly when they are the same {@link RdfNode}. A name
 * costs its own text plus at most one piece; the long part costs its length once.
 * The string is built only when a consumer asks for `text()`.
 *
 * {@link resolveReference} answers what `URL.parse(reference, base).href` does
 * without copying the base: the reference is resolved against a SHORT stand-in, and
 * what it did there (how many directories it left, what it added) is replayed on the
 * base's chain. Gate: test/unit/rdf_graph.test.ts (equality with `URL.parse` over a
 * corpus, and the growth of the held text).
 *
 * No module state: an {@link IriPool} lives and dies with the graph that made it.
 */

/** Units per piece: short enough to copy freely, long enough that a chain is short. */
const PIECE = 256;
/** How much of its beginning a node keeps at hand (`https://`). */
const START = 8;

/** One IRI or blank-node name of a document. Equal names are the SAME object. */
export interface RdfNode {
	/** Unique within its graph. */
	readonly id: number;
	/** The length of the full text, known without building it. */
	readonly length: number;
	/** The first characters of the text (enough to tell the scheme, or a `_:`). */
	readonly start: string;
	/** The full text — a new string on each call. */
	text(): string;
}

class Piece implements RdfNode {
	readonly length: number;
	readonly start: string;
	/** The nearest piece at or before this one that holds a `/`. */
	readonly slash: Piece | null;
	next: Map<string, Piece> | null = null;

	constructor(
		readonly id: number,
		readonly before: Piece | null,
		readonly own: string,
	) {
		this.length = (before?.length ?? 0) + own.length;
		this.start = before?.start ?? own.slice(0, START);
		this.slash = own.includes('/') ? this : (before?.slash ?? null);
	}

	text(): string {
		const parts: string[] = [];
		for (let piece: Piece | null = this; piece !== null; piece = piece.before)
			parts.push(piece.own);
		return parts.reverse().join('');
	}
}

/** A text being written: full pieces, then fewer than {@link PIECE} units. */
export interface IriText {
	readonly full: Piece | null;
	readonly rest: string;
}

const EMPTY: IriText = Object.freeze({ full: null, rest: '' });

function lengthOf(text: IriText): number {
	return (text.full?.length ?? 0) + text.rest.length;
}

/** Every IRI of one document. */
export class IriPool {
	private readonly first = new Map<string, Piece>();
	private count = 0;
	/** Units of text held, all pieces together (what a gate measures). */
	held = 0;

	private child(before: Piece | null, own: string): Piece {
		const known = this.known(before, own);
		if (known !== undefined) return known;
		const piece = new Piece(this.count, before, own);
		this.count += 1;
		this.held += own.length;
		if (before === null) this.first.set(own, piece);
		else {
			before.next ??= new Map();
			before.next.set(own, piece);
		}
		return piece;
	}

	private known(before: Piece | null, own: string): Piece | undefined {
		return before === null ? this.first.get(own) : before.next?.get(own);
	}

	/** `text` followed by `added`. Costs `added`, never `text`. */
	append(text: IriText, added: string): IriText {
		let { full, rest } = text;
		let from = 0;
		while (rest.length + added.length - from >= PIECE) {
			const to = from + PIECE - rest.length;
			full = this.child(full, rest + added.slice(from, to));
			rest = '';
			from = to;
		}
		return { full, rest: rest + added.slice(from) };
	}

	write(text: string): IriText {
		return this.append(EMPTY, text);
	}

	/** The node of a finished text. */
	node(text: IriText): RdfNode {
		return text.rest === '' && text.full !== null ? text.full : this.child(text.full, text.rest);
	}

	nodeOf(text: string): RdfNode {
		return this.node(this.write(text));
	}

	/** The node of `text` if the document has it; nothing is added. */
	find(text: string): RdfNode | null {
		let piece: Piece | undefined;
		let from = 0;
		do {
			piece = this.known(piece ?? null, text.slice(from, from + PIECE));
			from += PIECE;
		} while (piece !== undefined && from < text.length);
		return piece ?? null;
	}
}

// --- the base ------------------------------------------------------------------

/** The schemes the URL standard resolves one way (a `/` or `\` hierarchy under a host). */
const HIERARCHICAL: ReadonlySet<string> = new Set(['http:', 'https:', 'ws:', 'wss:', 'ftp:']);

/** What relative references need of a base: its parts, already shared. */
interface Hierarchy {
	readonly scheme: string;
	/** `scheme://authority/` */
	readonly root: IriText;
	/** `root` + the path up to and with its last `/`. */
	readonly directory: IriText;
	/** Up to the end of the path. */
	readonly path: IriText;
	/** Up to the end of the query. */
	readonly document: IriText;
}

/** An `xml:base` (or the document's address) as references are resolved against it. */
export interface IriBase {
	/** The base as written, without its fragment: what `#x` is added to. */
	readonly written: IriText;
	/**
	 * The parts of a hierarchical base; else its text for the platform's resolver, null
	 * when it is no URL. The platform reads that text again for EVERY reference, so the
	 * graph refuses a long one ({@link platformBaseLength}).
	 */
	readonly target: Hierarchy | string | null;
}

/** `text` cut back to its last `/`, that one kept. */
function upToSlash(text: IriText): IriText {
	const at = text.rest.lastIndexOf('/');
	if (at >= 0) return { full: text.full, rest: text.rest.slice(0, at + 1) };
	const piece = text.full?.slash ?? null;
	if (piece === null) return EMPTY;
	return { full: piece.before, rest: piece.own.slice(0, piece.own.lastIndexOf('/') + 1) };
}

function withoutLastUnit(text: IriText): IriText {
	if (text.rest !== '') return { full: text.full, rest: text.rest.slice(0, -1) };
	const piece = text.full;
	return piece === null ? EMPTY : { full: piece.before, rest: piece.own.slice(0, -1) };
}

/** `directory` with `levels` of its last directories left (never above `root`). */
function leave(directory: IriText, levels: number, root: IriText): IriText {
	let at = directory;
	const floor = lengthOf(root);
	for (let left = levels; left > 0 && lengthOf(at) > floor; left -= 1) {
		at = upToSlash(withoutLastUnit(at));
	}
	return at;
}

function indexOrEnd(text: string, found: number): number {
	return found === -1 ? text.length : found;
}

function hierarchyOf(url: URL, pool: IriPool): Hierarchy {
	const href = url.href;
	const fragment = indexOrEnd(href, href.indexOf('#'));
	const pathEnd = Math.min(fragment, indexOrEnd(href, href.indexOf('?')));
	const rootEnd = href.indexOf('/', url.protocol.length + 2) + 1;
	const root = pool.write(href.slice(0, rootEnd));
	const path = pool.append(root, href.slice(rootEnd, pathEnd));
	return {
		scheme: url.protocol,
		root,
		path,
		directory: upToSlash(path),
		document: pool.append(path, href.slice(pathEnd, fragment)),
	};
}

export function iriBase(text: string, pool: IriPool): IriBase {
	const url = URL.parse(text);
	const written = pool.write(text.slice(0, indexOrEnd(text, text.indexOf('#'))));
	if (url === null) return { written, target: null };
	return { written, target: HIERARCHICAL.has(url.protocol) ? hierarchyOf(url, pool) : text };
}

/** The length of a base the platform re-reads per reference; 0 for one whose text is shared. */
export function platformBaseLength(base: IriBase): number {
	return typeof base.target === 'string' ? base.target.length : 0;
}

// --- references ------------------------------------------------------------------

/** An IRI with a scheme — never resolved against a base. */
const ABSOLUTE_IRI = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;
/** What the URL parser drops after the ends ({@link withoutEnds}): tabs and line breaks anywhere. */
const BREAKS = /[\t\n\r]/g;
const SEPARATOR = /[/\\]/g;
/** The stand-in base: `scheme` + this. */
const STAND_IN = '//h/';

/**
 * `clean` against the short `scheme//h/…` base, or null when it is no URL. It is given
 * the base's own scheme: `http:a` against an http base IS the relative `a` (the URL
 * standard), and an `a:b` left after such a scheme is a path, not a scheme.
 */
function standIn(clean: string, scheme: string, directories = ''): string | null {
	return URL.parse(scheme + clean, `${scheme}${STAND_IN}${directories}`)?.href ?? null;
}

/** Where a reference leads: the parts of the resolved IRI, the base's text shared. */
interface Resolved {
	readonly target: Hierarchy;
	readonly fragment: string;
}

/** `kept` of the base, then `added` (the rest of the path, a query, a fragment). */
function extended(kept: IriText, added: string, base: Hierarchy, pool: IriPool): Resolved {
	const fragment = indexOrEnd(added, added.indexOf('#'));
	const pathEnd = Math.min(fragment, indexOrEnd(added, added.indexOf('?')));
	const path = pool.append(kept, added.slice(0, pathEnd));
	const document = pool.append(path, added.slice(pathEnd, fragment));
	const directory = upToSlash(path);
	return { target: { ...base, path, directory, document }, fragment: added.slice(fragment) };
}

/** A reference resolved under `levels` stand-in directories: how many it kept, and what it added. */
interface Climb {
	readonly kept: number;
	readonly added: string;
}

/** `clean` under `levels` directories all called `name` (one letter), or null when it is no URL. */
function climbUnder(name: string, clean: string, scheme: string, levels: number): Climb | null {
	const directory = `${name}/`;
	const href = standIn(clean, scheme, directory.repeat(levels));
	if (href === null) return null;
	let at = scheme.length + STAND_IN.length;
	let kept = 0;
	while (kept < levels && href.startsWith(directory, at)) {
		kept += 1;
		at += directory.length;
	}
	return { kept, added: href.slice(at) };
}

/**
 * A reference to a path below, beside or above the base's directory (`a`, `../b?c`).
 * What it adds may itself begin with the stand-in's name and look like a directory it
 * kept; it cannot begin with two names, so of two stand-ins the one that kept fewer is
 * right. Each costs two units per `/` of the reference. (A single name the reference
 * did not contain could be as long as the reference: 1 MB of `~` and `/` made a base of
 * gigabytes and ended the process, RDA-592.)
 */
function pathReference(clean: string, base: Hierarchy, pool: IriPool): Resolved | null {
	// one directory more than the reference could leave
	const levels = (clean.match(SEPARATOR)?.length ?? 0) + 1;
	const one = climbUnder('a', clean, base.scheme, levels);
	const other = climbUnder('b', clean, base.scheme, levels);
	if (one === null || other === null) return null;
	const { kept, added } = one.kept <= other.kept ? one : other;
	return extended(leave(base.directory, levels - kept, base.root), added, base, pool);
}

/** An IRI that takes nothing from the base. */
function independent(href: string | undefined, pool: IriPool): Resolved | null {
	const url = href === undefined ? null : URL.parse(href);
	if (url === null || !HIERARCHICAL.has(url.protocol)) return null;
	return {
		target: hierarchyOf(url, pool),
		fragment: url.href.slice(indexOrEnd(url.href, url.href.indexOf('#'))),
	};
}

/** A cleaned reference without a scheme of its own. */
function hierarchical(clean: string, base: Hierarchy, pool: IriPool): Resolved | null {
	if (/^[/\\]{2}/.test(clean)) return independent(standIn(clean, base.scheme) ?? undefined, pool);
	if (!/^(?:$|[#?/\\])/.test(clean)) return pathReference(clean, base, pool);
	return rootReference(clean, base, pool);
}

/** A reference that is empty or starts with '#', '?', '/' or '\\': the base's own parts and what it adds. */
function rootReference(clean: string, base: Hierarchy, pool: IriPool): Resolved | null {
	const first = clean.charAt(0);
	const href = standIn(clean, base.scheme);
	if (href === null) return null;
	const added = href.slice(base.scheme.length + STAND_IN.length);
	if (first === '' || first === '#') return { target: base, fragment: added };
	return extended(first === '?' ? base.path : base.root, added, base, pool);
}

/** Without the C0 controls and spaces at its ends: what the URL parser drops first. */
function withoutEnds(text: string): string {
	let from = 0;
	let to = text.length;
	while (from < to && text.charCodeAt(from) <= 0x20) from++;
	while (to > from && text.charCodeAt(to - 1) <= 0x20) to--;
	return text.slice(from, to);
}

/** `URL.parse(reference, base)`, the base's text shared; null when only the platform can tell. */
function resolved(reference: string, base: Hierarchy, pool: IriPool): Resolved | null {
	const clean = withoutEnds(reference).replace(BREAKS, '');
	const scheme = ABSOLUTE_IRI.exec(clean)?.[0];
	if (scheme === undefined) return hierarchical(clean, base, pool);
	const after = clean.slice(scheme.length);
	return scheme.toLowerCase() === base.scheme && !after.startsWith('//')
		? hierarchical(after, base, pool)
		: independent(clean, pool);
}

/** The text of a reference the shared resolution does not cover: the platform's answer, or as written. */
function platformText(reference: string, base: IriBase): string {
	const { target } = base;
	if (typeof target === 'string') return URL.parse(reference, target)?.href ?? reference;
	// a hierarchical base never enters: such a reference has a scheme of its own, or no answer
	return (target === null ? null : URL.parse(reference)?.href) ?? reference;
}

/**
 * An IRI reference against the base in scope: an absolute one verbatim (never
 * normalised), a fragment added to the base as written, any other as the URL
 * standard resolves it — or as written when it cannot be.
 */
export function resolveReference(reference: string, base: IriBase | null, pool: IriPool): IriText {
	if (base === null || ABSOLUTE_IRI.test(reference)) return pool.write(reference);
	if (reference === '' || reference.startsWith('#')) return pool.append(base.written, reference);
	const answer = sharedAnswer(reference, base, pool);
	if (answer === null) return pool.write(platformText(reference, base));
	return pool.append(answer.target.document, answer.fragment);
}

function sharedAnswer(reference: string, base: IriBase, pool: IriPool): Resolved | null {
	const { target } = base;
	return target === null || typeof target === 'string' ? null : resolved(reference, target, pool);
}

/**
 * The base an `xml:base` opens under the one in scope. A relative one keeps the
 * outer base's text shared, so a base per element costs its own reference.
 */
export function innerBase(reference: string, outer: IriBase | null, pool: IriPool): IriBase {
	if (outer === null || ABSOLUTE_IRI.test(reference)) return iriBase(reference, pool);
	if (reference === '' || reference.startsWith('#')) return outer;
	const answer = sharedAnswer(reference, outer, pool);
	if (answer === null) return iriBase(platformText(reference, outer), pool);
	return { written: answer.target.document, target: answer.target };
}
