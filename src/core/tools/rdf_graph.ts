/**
 * RDF/XML GRAPH READER — the triple-level reading tool_import_rdf needs to map a
 * remote linked-data answer through an external ontology (the owl:Class /
 * owl:ObjectProperty map under the import node). Additive next to rdf_xml.ts:
 * it reuses that module's XML reader (`parseXml`) and leaves `parseRdfXml` /
 * `applyRdfMap` (tool_import_rdf's subject list) untouched.
 *
 * What it reads (the RDF 1.1 XML syntax, minus reification):
 *  - namespaces SCOPED per element (`xmlns:p`, the default `xmlns`), `xml:base`
 *    (so `rdf:about="#obverse"` resolves against the document IRI the caller
 *    passes as `baseIri`) and `xml:lang` (inherited by every literal below it);
 *  - subjects from `rdf:about`, `rdf:ID`, `rdf:nodeID`, or a fresh blank node;
 *  - typed node elements (`<nmo:TypeSeriesItem>`) emit `rdf:type` exactly like an
 *    `rdf:type` property; property ATTRIBUTES are literals (`rdf:type` an IRI);
 *  - property elements: `rdf:resource`, `rdf:nodeID`, a nested node element (its
 *    subject becomes the object — recursion), `rdf:parseType` Resource / Literal /
 *    Collection, `rdf:li` numbering, typed (`rdf:datatype`) and tagged literals.
 *
 * Blank nodes are named `_:<nodeID>` when the document names them and `_:#<n>`
 * when it does not (`#` cannot occur in an NCName, so the two never collide).
 *
 * The answer is untrusted input: element nesting is bounded by `maxDepth` (the
 * reader recurses), the statement count by `maxTriples` and the document's
 * distinct prefixes by `maxNamespaces`; past any it throws
 * `tool.rdf_graph_too_large`. Prefixed names in queries are expanded
 * through the CALLER's xmlns map first (the import ontology's own prefixes), then
 * the document's, then the rdf/rdfs/xsd/owl defaults — so a document that binds
 * `nm:` and an ontology that says `nmo:` for the same namespace still meet.
 *
 * No module state: the index (subject → predicate → objects) lives inside the
 * graph object `parseRdfGraph` returns.
 */

import { config } from '../../config/config.ts';
import { DedaloError } from '../errors/index.ts';
import {
	parseXml,
	XML_MAX_ATTRIBUTES,
	XML_MAX_DEPTH,
	XML_MAX_NODES,
	type XmlNode,
} from './rdf_xml.ts';

/** A prefix → namespace map (`{ nmo: 'http://nomisma.org/ontology#' }`). */
export type XmlnsMap = Readonly<Record<string, string>>;

/** An RDF object: an IRI, a blank node (`_:…`), or a literal. */
export type RdfTerm =
	| { readonly kind: 'iri'; readonly value: string }
	| { readonly kind: 'bnode'; readonly value: string }
	| {
			readonly kind: 'literal';
			readonly value: string;
			readonly lang?: string;
			readonly datatype?: string;
	  };

/** One statement. Subject/predicate are full IRIs (a blank-node subject is `_:…`). */
export interface RdfTriple {
	readonly subject: string;
	readonly predicate: string;
	readonly object: RdfTerm;
}

/** A literal as a query answers it: `datatype` shortened (`xsd:gYear`). */
export interface RdfLiteral {
	value: string;
	lang?: string;
	datatype?: string;
}

export interface RdfGraphOptions {
	/** The document's IRI (the address dereferenced) — the base for `#obverse`. */
	baseIri?: string;
	/** Deepest element nesting read (default RDF_GRAPH_MAX_DEPTH). */
	maxDepth?: number;
	/** Most statements read (default RDF_GRAPH_MAX_TRIPLES). */
	maxTriples?: number;
	/** Most distinct prefixes the document may declare (default `rdfGraphMaxNamespaces()`). */
	maxNamespaces?: number;
}

export interface RdfLiteralQuery {
	/**
	 * Absent: any literal. `null`: untagged literals only. A tag (`es`, `en-GB`):
	 * that tag (case-insensitive), or — for a bare primary tag — any of its
	 * regional variants; `literal()` prefers an exact match.
	 */
	lang?: string | null;
	xmlns?: XmlnsMap;
}

export interface RdfGraph {
	/** Every statement, in document order. */
	readonly triples: readonly RdfTriple[];
	/** The document's prefix declarations (first declaration of a prefix wins). */
	readonly namespaces: XmlnsMap;
	/** Every subject with at least one statement. */
	subjects(): string[];
	/** `nmo:hasMint` → full IRI (caller map, document, defaults); anything else unchanged. */
	expand(name: string, xmlns?: XmlnsMap): string;
	/** Full IRI → `prefix:local` (caller map, document, defaults); unchanged when no prefix covers it. */
	shorten(iri: string, xmlns?: XmlnsMap): string;
	/** All objects of (subject, predicate). */
	objects(subject: string, predicate: string, xmlns?: XmlnsMap): RdfTerm[];
	/** The subject's rdf:type values, shortened, in document order. */
	types(subject: string, xmlns?: XmlnsMap): string[];
	/** The first type (or the first among `among`, compared as full IRIs), shortened; null when none. */
	typeOf(subject: string, xmlns?: XmlnsMap, among?: readonly string[]): string | null;
	/** The first IRI/blank-node object of (subject, predicate), or null. */
	resource(subject: string, predicate: string, xmlns?: XmlnsMap): string | null;
	/** Every IRI/blank-node object of (subject, predicate). */
	resources(subject: string, predicate: string, xmlns?: XmlnsMap): string[];
	/** The first literal of (subject, predicate) matching `query.lang`, or null. */
	literal(subject: string, predicate: string, query?: RdfLiteralQuery): RdfLiteral | null;
	/** Every literal of (subject, predicate) matching `query.lang`. */
	literals(subject: string, predicate: string, query?: RdfLiteralQuery): RdfLiteral[];
}

export const RDF_NS = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#';
const XML_NS = 'http://www.w3.org/XML/1998/namespace';
const RDF_TYPE = `${RDF_NS}type`;

/** The prefixes every query knows, after the caller's map and the document's. */
export const RDF_DEFAULT_XMLNS: XmlnsMap = Object.freeze({
	rdf: RDF_NS,
	rdfs: 'http://www.w3.org/2000/01/rdf-schema#',
	xsd: 'http://www.w3.org/2001/XMLSchema#',
	owl: 'http://www.w3.org/2002/07/owl#',
});

/** Default nesting bound — linked-data answers nest a handful of levels. */
export const RDF_GRAPH_MAX_DEPTH = 64;
/** Default statement bound — one IRI's description is tens to hundreds. */
export const RDF_GRAPH_MAX_TRIPLES = 50_000;
/**
 * Default bound on the DOCUMENT's distinct prefixes (RCY-050 / RCX-083, delta
 * re-audit 2026-12) — config key `DEDALO_RDF_GRAPH_MAX_NAMESPACES` (16 384).
 * A linked-data answer declares tens; every term a query shortens used to scan
 * all of them, so ~1M `xmlns:aN` declarations in one 20 MiB document held the
 * event loop for minutes. Shortening is now an indexed lookup (see
 * {@link NamespaceIndex}), so this bound is WEIGHT, not the only defence: the
 * index is built once per graph, O(K log K). Past it the document is refused,
 * `tool.rdf_graph_too_large` bound `namespaces`, before any query runs.
 */
export function rdfGraphMaxNamespaces(): number {
	return config.ops.rdfGraphMaxNamespaces;
}
/** Reader nodes allowed per statement when a raised `maxTriples` scales the reader's bound. */
const XML_NODES_PER_TRIPLE = 4;
/** Reader attributes allowed per statement, scaled the same way (RCY-050: their own budget). */
const XML_ATTRIBUTES_PER_TRIPLE = 4;

/** rdf: attribute names that are syntax, not property attributes. */
const SYNTAX_NAMES = [
	'about',
	'ID',
	'nodeID',
	'resource',
	'datatype',
	'parseType',
	'bagID',
] as const;
type SyntaxName = (typeof SYNTAX_NAMES)[number];
type SyntaxAttrs = Partial<Record<SyntaxName, string>>;
/** Unprefixed attributes old RDF/XML writers emit, read as their rdf: names. */
const LEGACY_UNPREFIXED: readonly string[] = [
	'about',
	'resource',
	'ID',
	'nodeID',
	'parseType',
	'datatype',
];
/** An IRI with a scheme — never resolved against a base. */
const ABSOLUTE_IRI = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;

/**
 * The in-scope namespaces as a PERSISTENT chain: each element that declares
 * xmlns adds one link holding ONLY its own declarations over the outer chain.
 *
 * RCX-083 (RC deep audit 2026-11-29): the scope used to be a flat map copied
 * as `{ ...outer.ns, ...decls }` for every declaring element — K prefixes in
 * scope × N declaring children; a 4.6 MB document held the event loop 154 s.
 * A link now costs O(its own decls). A lookup walks at most one link per
 * enclosing declaring element, so it is bounded by the nesting depth (maxDepth).
 * Resolution is exactly the flat map's: the innermost link with the prefix as
 * an OWN key wins (the spread's override order), and a key the spread never
 * copied (an `xmlns:__proto__` assignment, which plain-object `decls` ignores)
 * is absent here too.
 */
interface NamespaceScope {
	readonly declared: Readonly<Record<string, string>>;
	readonly outer: NamespaceScope | null;
}

interface Scope {
	readonly ns: NamespaceScope;
	readonly base: string | null;
	readonly lang: string | null;
}

interface PropertyAttr {
	readonly iri: string;
	readonly value: string;
}

interface ParseState {
	readonly triples: RdfTriple[];
	readonly namespaces: Record<string, string>;
	readonly maxDepth: number;
	readonly maxTriples: number;
	readonly maxNamespaces: number;
	/** How many distinct prefixes `namespaces` holds (counted, never re-measured). */
	namespaceCount: number;
	bnodes: number;
}

// --- bounds -----------------------------------------------------------------

function tooLarge(bound: 'depth' | 'triples' | 'namespaces', limit: number): DedaloError {
	return new DedaloError('tool.rdf_graph_too_large', {
		details: { limit },
		coordinates: { bound },
	});
}

function checkDepth(state: ParseState, depth: number): void {
	if (depth > state.maxDepth) throw tooLarge('depth', state.maxDepth);
}

function pushTriple(state: ParseState, subject: string, predicate: string, object: RdfTerm): void {
	if (state.triples.length >= state.maxTriples) throw tooLarge('triples', state.maxTriples);
	state.triples.push({ subject, predicate, object });
}

// --- names, IRIs, terms -----------------------------------------------------

function hasOwn(map: Readonly<Record<string, string>>, key: string): boolean {
	return Object.hasOwn(map, key);
}

function stripFragment(iri: string): string {
	const hash = iri.indexOf('#');
	return hash === -1 ? iri : iri.slice(0, hash);
}

/** Resolve an IRI reference against the in-scope base (absolute ones verbatim, never normalised). */
function resolveIri(ref: string, base: string | null): string {
	if (base === null || ABSOLUTE_IRI.test(ref)) return ref;
	if (ref === '' || ref.startsWith('#')) return stripFragment(base) + ref;
	return resolveRelativeIri(ref, base);
}

function resolveRelativeIri(ref: string, base: string): string {
	try {
		return new URL(ref, base).href;
	} catch (error) {
		// swallow:probe unparseable IRI reference stays verbatim
		if (!(error instanceof TypeError)) throw error;
		return ref;
	}
}

/** The namespace bound to `prefix` by the innermost declaring element, or undefined. */
function lookupNamespace(ns: NamespaceScope, prefix: string): string | undefined {
	for (let link: NamespaceScope | null = ns; link !== null; link = link.outer) {
		if (hasOwn(link.declared, prefix)) return link.declared[prefix];
	}
	return undefined;
}

/** `p:local` (or a bare name in the default namespace) → full IRI; null for an undeclared prefix. */
function expandQName(qname: string, ns: NamespaceScope): string | null {
	const idx = qname.indexOf(':');
	const prefix = idx === -1 ? '' : qname.slice(0, idx);
	const namespace = lookupNamespace(ns, prefix);
	return namespace === undefined ? null : `${namespace}${qname.slice(idx + 1)}`;
}

/** An element's full IRI; an unresolvable name stays as written. */
function elementIri(el: XmlNode, scope: Scope): string {
	return expandQName(el.tag, scope.ns) ?? el.tag;
}

/** An attribute's full IRI; null for namespace/xml: attributes and unknown unprefixed ones. */
function attributeIri(name: string, ns: NamespaceScope): string | null {
	if (name === 'xmlns' || name.startsWith('xmlns:') || name.startsWith('xml:')) return null;
	if (!name.includes(':')) return LEGACY_UNPREFIXED.includes(name) ? RDF_NS + name : null;
	return expandQName(name, ns);
}

function syntaxName(iri: string): SyntaxName | null {
	const local = iri.slice(RDF_NS.length) as SyntaxName;
	return iri.startsWith(RDF_NS) && SYNTAX_NAMES.includes(local) ? local : null;
}

function termOf(node: string): RdfTerm {
	return node.startsWith('_:') ? { kind: 'bnode', value: node } : { kind: 'iri', value: node };
}

function literalTerm(value: string, lang: string | null, datatype?: string): RdfTerm {
	if (datatype !== undefined) return { kind: 'literal', value, datatype };
	return lang === null ? { kind: 'literal', value } : { kind: 'literal', value, lang };
}

function newBnode(state: ParseState): string {
	state.bnodes += 1;
	return `_:#${state.bnodes}`;
}

// --- scope ------------------------------------------------------------------

/** The element's own `xmlns` / `xmlns:p` declarations, or null when it has none. */
function namespaceDeclarations(attrs: Record<string, string>): Record<string, string> | null {
	let decls: Record<string, string> | null = null;
	for (const [name, value] of Object.entries(attrs)) {
		const prefix = name === 'xmlns' ? '' : name.startsWith('xmlns:') ? name.slice(6) : null;
		if (prefix === null) continue;
		decls ??= {};
		decls[prefix] = value;
	}
	return decls;
}

/**
 * Copy the element's declarations into the document map (the first declaration
 * of a prefix wins). A NEW prefix past `maxNamespaces` refuses the document
 * BEFORE it is stored — a re-declared prefix costs nothing here.
 */
function recordNamespaces(state: ParseState, decls: Record<string, string> | null): void {
	if (decls === null) return;
	for (const [prefix, ns] of Object.entries(decls)) {
		if (prefix === '' || hasOwn(state.namespaces, prefix)) continue;
		if (state.namespaceCount >= state.maxNamespaces) {
			throw tooLarge('namespaces', state.maxNamespaces);
		}
		state.namespaceCount += 1;
		state.namespaces[prefix] = ns;
	}
}

function inheritedLang(value: string | undefined, outer: string | null): string | null {
	if (value === undefined) return outer;
	return value === '' ? null : value;
}

/** The scope an element opens: its namespaces, base and language over the outer ones. */
function scopeOf(el: XmlNode, outer: Scope, state: ParseState): Scope {
	const decls = namespaceDeclarations(el.attrs);
	recordNamespaces(state, decls);
	const base = el.attrs['xml:base'];
	return {
		ns: decls === null ? outer.ns : { declared: decls, outer: outer.ns },
		base: base === undefined ? outer.base : resolveIri(base, outer.base),
		lang: inheritedLang(el.attrs['xml:lang'], outer.lang),
	};
}

/** Split an element's attributes into rdf: syntax and property attributes. */
function rdfAttrs(el: XmlNode, scope: Scope): { syntax: SyntaxAttrs; props: PropertyAttr[] } {
	const syntax: SyntaxAttrs = {};
	const props: PropertyAttr[] = [];
	for (const [name, value] of Object.entries(el.attrs)) {
		const iri = attributeIri(name, scope.ns);
		if (iri === null) continue;
		const local = syntaxName(iri);
		if (local === null) props.push({ iri, value });
		else syntax[local] = value;
	}
	return { syntax, props };
}

// --- XML helpers ------------------------------------------------------------

function elementChildren(el: XmlNode): XmlNode[] {
	return el.children.filter((c): c is XmlNode => typeof c !== 'string');
}

function textOf(el: XmlNode): string {
	return el.children.filter((c): c is string => typeof c === 'string').join('');
}

function escapeXml(text: string, quote: boolean): string {
	const escaped = text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
	return quote ? escaped.replaceAll('"', '&quot;') : escaped;
}

/** Re-serialise an XML literal's content (rdf:parseType="Literal"). */
function serializeXml(node: XmlNode | string, state: ParseState, depth: number): string {
	if (typeof node === 'string') return escapeXml(node, false);
	checkDepth(state, depth);
	const attrs = Object.entries(node.attrs)
		.map(([name, value]) => ` ${name}="${escapeXml(value, true)}"`)
		.join('');
	const inner = node.children.map((c) => serializeXml(c, state, depth + 1)).join('');
	return `<${node.tag}${attrs}>${inner}</${node.tag}>`;
}

// --- the RDF/XML grammar ----------------------------------------------------

function subjectOf(syntax: SyntaxAttrs, scope: Scope, state: ParseState): string {
	if (syntax.about !== undefined) return resolveIri(syntax.about, scope.base);
	if (syntax.ID !== undefined) return resolveIri(`#${syntax.ID}`, scope.base);
	if (syntax.nodeID !== undefined) return `_:${syntax.nodeID}`;
	return newBnode(state);
}

function propertyAttributes(
	subject: string,
	props: readonly PropertyAttr[],
	scope: Scope,
	state: ParseState,
): void {
	for (const { iri, value } of props) {
		const object =
			iri === RDF_TYPE ? termOf(resolveIri(value, scope.base)) : literalTerm(value, scope.lang);
		pushTriple(state, subject, iri, object);
	}
}

/** A node element: its subject, its type, its property attributes and elements. Returns the subject. */
function nodeElement(el: XmlNode, outer: Scope, state: ParseState, depth: number): string {
	checkDepth(state, depth);
	const scope = scopeOf(el, outer, state);
	const { syntax, props } = rdfAttrs(el, scope);
	const subject = subjectOf(syntax, scope, state);
	const name = elementIri(el, scope);
	if (name !== `${RDF_NS}Description`) pushTriple(state, subject, RDF_TYPE, termOf(name));
	propertyAttributes(subject, props, scope, state);
	propertyElements(el, subject, scope, state, depth);
	return subject;
}

/** Every child of a node element is a property element (`rdf:li` numbered `rdf:_1`, `rdf:_2`…). */
function propertyElements(
	el: XmlNode,
	subject: string,
	scope: Scope,
	state: ParseState,
	depth: number,
): void {
	let li = 0;
	for (const child of elementChildren(el)) {
		const childScope = scopeOf(child, scope, state);
		let predicate = elementIri(child, childScope);
		if (predicate === `${RDF_NS}li`) {
			li += 1;
			predicate = `${RDF_NS}_${li}`;
		}
		const object = propertyObject(child, childScope, state, depth + 1);
		pushTriple(state, subject, predicate, object);
	}
}

/** A property element's object. */
function propertyObject(el: XmlNode, scope: Scope, state: ParseState, depth: number): RdfTerm {
	checkDepth(state, depth);
	const { syntax, props } = rdfAttrs(el, scope);
	if (syntax.parseType !== undefined)
		return parseTypeObject(el, syntax.parseType, scope, state, depth);
	const node = elementChildren(el)[0];
	if (node !== undefined) return termOf(nodeElement(node, scope, state, depth + 1));
	if (namesObject(syntax, props)) return emptyPropertyObject(syntax, props, scope, state);
	return literalObject(el, syntax, scope);
}

/** An empty property element that names (or describes) a node rather than holding a literal. */
function namesObject(syntax: SyntaxAttrs, props: readonly PropertyAttr[]): boolean {
	return syntax.resource !== undefined || syntax.nodeID !== undefined || props.length > 0;
}

/** A literal property element: its text, `xml:lang` in scope, `rdf:datatype` resolved. */
function literalObject(el: XmlNode, syntax: SyntaxAttrs, scope: Scope): RdfTerm {
	const datatype =
		syntax.datatype === undefined ? undefined : resolveIri(syntax.datatype, scope.base);
	return literalTerm(textOf(el), scope.lang, datatype);
}

/** An empty property element naming its object (`rdf:resource` / `rdf:nodeID` / a fresh node with attributes). */
function emptyPropertyObject(
	syntax: SyntaxAttrs,
	props: readonly PropertyAttr[],
	scope: Scope,
	state: ParseState,
): RdfTerm {
	const object =
		syntax.resource !== undefined
			? resolveIri(syntax.resource, scope.base)
			: syntax.nodeID !== undefined
				? `_:${syntax.nodeID}`
				: newBnode(state);
	propertyAttributes(object, props, scope, state);
	return termOf(object);
}

function parseTypeObject(
	el: XmlNode,
	parseType: string,
	scope: Scope,
	state: ParseState,
	depth: number,
): RdfTerm {
	if (parseType === 'Resource') {
		const object = newBnode(state);
		propertyElements(el, object, scope, state, depth);
		return termOf(object);
	}
	if (parseType === 'Collection') return collectionObject(el, scope, state, depth);
	// 'Literal' — and, per the RDF/XML grammar, any other value.
	const xml = el.children.map((c) => serializeXml(c, state, depth + 1)).join('');
	return literalTerm(xml, null, `${RDF_NS}XMLLiteral`);
}

/** rdf:parseType="Collection" → an rdf:first/rdf:rest list of the child node elements. */
function collectionObject(el: XmlNode, scope: Scope, state: ParseState, depth: number): RdfTerm {
	const items = elementChildren(el).map((n) => termOf(nodeElement(n, scope, state, depth + 1)));
	let rest: RdfTerm = { kind: 'iri', value: `${RDF_NS}nil` };
	for (const item of items.reverse()) {
		const cell = newBnode(state);
		pushTriple(state, cell, `${RDF_NS}first`, item);
		pushTriple(state, cell, `${RDF_NS}rest`, rest);
		rest = termOf(cell);
	}
	return rest;
}

/** The document element: an rdf:RDF wrapper of node elements, or a single node element. */
function readDocument(top: XmlNode, scope: Scope, state: ParseState): void {
	const topScope = scopeOf(top, scope, state);
	if (elementIri(top, topScope) !== `${RDF_NS}RDF`) {
		nodeElement(top, scope, state, 1);
		return;
	}
	for (const child of elementChildren(top)) nodeElement(child, topScope, state, 2);
}

// --- queries ----------------------------------------------------------------

function namespaceFor(prefix: string, maps: readonly XmlnsMap[]): string | undefined {
	return maps.find((map) => hasOwn(map, prefix))?.[prefix];
}

/** `prefix:local` → full IRI through the maps in order; an IRI (`http://…`) or unknown prefix unchanged. */
function expandName(name: string, maps: readonly XmlnsMap[]): string {
	const idx = name.indexOf(':');
	if (idx <= 0 || name.startsWith('//', idx + 1)) return name;
	const ns = namespaceFor(name.slice(0, idx), maps);
	return ns === undefined ? name : ns + name.slice(idx + 1);
}

// --- shortening: an INDEXED longest-namespace lookup (RCY-050) ----------------
//
// `shorten` answers the LONGEST namespace of a map that is a prefix of the IRI
// (its first prefix in the map's entry order when several prefixes name that
// namespace), as `prefix:local`. It used to scan every entry of the map per
// call: O(K) per term, K the document's prefix count — chosen by the remote
// document. The index below answers the same in O(log K):
//
//   - the distinct namespaces, SORTED by UTF-16 code units (the order
//     `startsWith` and `<` agree on);
//   - for each, its PARENT: the longest OTHER namespace that is a proper
//     prefix of it (a stack walk over the sorted list, built once);
//   - binary-lifting jumps over the parent chain (log K levels).
//
// The lookup: p = the greatest namespace <= the IRI. Every namespace that is
// a prefix of the IRI sorts at or before the IRI, and the longest of them,
// s, is also a prefix of p (anything between s and the IRI in that order
// starts with s). So s is on p's parent chain — the first namespace on it no
// longer than lcp(p, IRI) — found by the jumps without walking the chain.

/** One map's namespaces, indexed for the longest-prefix lookup. */
interface NamespaceIndex {
	/** Distinct non-empty namespaces, sorted by code units. */
	readonly sorted: readonly string[];
	/** namespace → its first prefix in the map's entry order. */
	readonly prefixOf: ReadonlyMap<string, string>;
	/** jumps[k][i]: the 2^k-th ancestor of sorted[i] on the parent chain, -1 past the root. */
	readonly jumps: readonly (readonly number[])[];
}

function byCodeUnits(a: string, b: string): number {
	return a < b ? -1 : a > b ? 1 : 0;
}

/** namespace → first prefix (entry order); an empty prefix or namespace never shortens. */
function firstPrefixes(map: XmlnsMap): Map<string, string> {
	const prefixOf = new Map<string, string>();
	for (const [prefix, ns] of Object.entries(map)) {
		if (prefix !== '' && ns !== '' && !prefixOf.has(ns)) prefixOf.set(ns, prefix);
	}
	return prefixOf;
}

/** Each sorted namespace's longest proper-prefix namespace (-1: none) — one stack walk. */
function prefixParents(sorted: readonly string[]): number[] {
	const parents: number[] = [];
	const chain: number[] = [];
	for (const [index, ns] of sorted.entries()) {
		while (chain.length > 0 && !ns.startsWith(sorted[chain.at(-1) as number] as string))
			chain.pop();
		parents.push(chain.at(-1) ?? -1);
		chain.push(index);
	}
	return parents;
}

/** The binary-lifting table over `parents`: level k jumps 2^k ancestors. */
function liftingJumps(parents: readonly number[]): number[][] {
	const jumps: number[][] = [[...parents]];
	for (let span = 2; span <= parents.length; span *= 2) {
		const below = jumps.at(-1) as number[];
		jumps.push(below.map((ancestor) => (ancestor < 0 ? -1 : (below[ancestor] as number))));
	}
	return jumps;
}

function namespaceIndex(map: XmlnsMap): NamespaceIndex {
	const prefixOf = firstPrefixes(map);
	const sorted = [...prefixOf.keys()].sort(byCodeUnits);
	return { sorted, prefixOf, jumps: liftingJumps(prefixParents(sorted)) };
}

/** Index of the greatest namespace <= `iri`, -1 when every namespace sorts after it. */
function predecessorOf(sorted: readonly string[], iri: string): number {
	let low = 0;
	let high = sorted.length - 1;
	let found = -1;
	while (low <= high) {
		const middle = (low + high) >> 1;
		if ((sorted[middle] as string) <= iri) {
			found = middle;
			low = middle + 1;
		} else {
			high = middle - 1;
		}
	}
	return found;
}

function commonPrefixLength(a: string, b: string): number {
	const limit = Math.min(a.length, b.length);
	let index = 0;
	while (index < limit && a.charCodeAt(index) === b.charCodeAt(index)) index += 1;
	return index;
}

/** Is the namespace at `at` longer than `limit` (so it cannot be a prefix of the IRI)? */
function longerThan(index: NamespaceIndex, at: number, limit: number): boolean {
	return (index.sorted[at] as string).length > limit;
}

/** Where `at` jumps at `level` when the target is still too long; `at` itself otherwise. */
function liftWhileTooLong(index: NamespaceIndex, at: number, level: number, limit: number): number {
	const jump = index.jumps[level]?.[at] ?? -1;
	return jump >= 0 && longerThan(index, jump, limit) ? jump : at;
}

/** The first namespace on `start`'s chain (itself included) no longer than `limit`; -1 when none. */
function ancestorWithin(index: NamespaceIndex, start: number, limit: number): number {
	if (!longerThan(index, start, limit)) return start;
	let at = start;
	for (let level = index.jumps.length - 1; level >= 0; level -= 1) {
		at = liftWhileTooLong(index, at, level, limit);
	}
	return index.jumps[0]?.[at] ?? -1;
}

/** The longest namespace of the index covering `iri`, as `prefix:local`; null when none does. */
function shortenWith(iri: string, index: NamespaceIndex): string | null {
	const nearest = predecessorOf(index.sorted, iri);
	if (nearest < 0) return null;
	const limit = commonPrefixLength(index.sorted[nearest] as string, iri);
	const hit = ancestorWithin(index, nearest, limit);
	if (hit < 0) return null;
	const ns = index.sorted[hit] as string;
	return `${index.prefixOf.get(ns) as string}:${iri.slice(ns.length)}`;
}

function shortenName(iri: string, indexes: readonly NamespaceIndex[]): string {
	for (const index of indexes) {
		const short = shortenWith(iri, index);
		if (short !== null) return short;
	}
	return iri;
}

/** Primary subtag of a language tag, lower-cased (`en-GB` → `en`). */
function primaryTag(tag: string): string {
	return tag.split('-')[0]?.toLowerCase() ?? '';
}

/** A tagged literal against a wanted tag: the same tag, or a regional variant of a bare primary tag. */
function tagMatches(lang: string, wanted: string): boolean {
	if (lang.toLowerCase() === wanted.toLowerCase()) return true;
	return !wanted.includes('-') && primaryTag(lang) === primaryTag(wanted);
}

function langMatches(lang: string | undefined, wanted: string | null | undefined): boolean {
	if (wanted === undefined) return true;
	if (wanted === null || lang === undefined) return wanted === null && lang === undefined;
	return tagMatches(lang, wanted);
}

function isExactLang(literal: RdfLiteral, wanted: string | null | undefined): boolean {
	return typeof wanted !== 'string' || literal.lang?.toLowerCase() === wanted.toLowerCase();
}

function toLiteral(
	term: RdfTerm & { kind: 'literal' },
	shorten: (iri: string) => string,
): RdfLiteral {
	const literal: RdfLiteral = { value: term.value };
	if (term.lang !== undefined) literal.lang = term.lang;
	if (term.datatype !== undefined) literal.datatype = shorten(term.datatype);
	return literal;
}

function isLiteral(term: RdfTerm): term is RdfTerm & { kind: 'literal' } {
	return term.kind === 'literal';
}

function indexTriples(triples: readonly RdfTriple[]): Map<string, Map<string, RdfTerm[]>> {
	const index = new Map<string, Map<string, RdfTerm[]>>();
	for (const { subject, predicate, object } of triples) {
		const byPredicate = index.get(subject) ?? new Map<string, RdfTerm[]>();
		index.set(subject, byPredicate);
		const list = byPredicate.get(predicate) ?? [];
		byPredicate.set(predicate, list);
		list.push(object);
	}
	return index;
}

/**
 * The shortening indexes of a graph: the document's and the defaults', built
 * once; a CALLER map's, built on first use and kept for the graph's life
 * (keyed by the map object — the import ontology passes one frozen map).
 */
function shortenIndexes(namespaces: XmlnsMap): (xmlns?: XmlnsMap) => NamespaceIndex[] {
	const fixed = [namespaceIndex(namespaces), namespaceIndex(RDF_DEFAULT_XMLNS)];
	const callers = new WeakMap<XmlnsMap, NamespaceIndex>();
	return (xmlns) => {
		if (xmlns === undefined) return fixed;
		let caller = callers.get(xmlns);
		if (caller === undefined) {
			caller = namespaceIndex(xmlns);
			callers.set(xmlns, caller);
		}
		return [caller, ...fixed];
	};
}

function buildGraph(state: ParseState): RdfGraph {
	const index = indexTriples(state.triples);
	const namespaces: XmlnsMap = Object.freeze({ ...state.namespaces });
	const maps = (xmlns?: XmlnsMap): XmlnsMap[] => [xmlns ?? {}, namespaces, RDF_DEFAULT_XMLNS];
	const indexesFor = shortenIndexes(namespaces);
	const expand = (name: string, xmlns?: XmlnsMap): string => expandName(name, maps(xmlns));
	const shorten = (iri: string, xmlns?: XmlnsMap): string => shortenName(iri, indexesFor(xmlns));
	const subjectKey = (s: string, xmlns?: XmlnsMap): string => (index.has(s) ? s : expand(s, xmlns));
	const objects = (s: string, p: string, xmlns?: XmlnsMap): RdfTerm[] => [
		...(index.get(subjectKey(s, xmlns))?.get(expand(p, xmlns)) ?? []),
	];
	const resources = (s: string, p: string, xmlns?: XmlnsMap): string[] =>
		objects(s, p, xmlns)
			.filter((o) => !isLiteral(o))
			.map((o) => o.value);
	const typeIris = (s: string, xmlns?: XmlnsMap): string[] =>
		resources(s, RDF_TYPE, xmlns).filter((t) => !t.startsWith('_:'));
	const literals = (s: string, p: string, query: RdfLiteralQuery = {}): RdfLiteral[] =>
		objects(s, p, query.xmlns)
			.filter(isLiteral)
			.filter((o) => langMatches(o.lang, query.lang))
			.map((o) => toLiteral(o, (iri) => shorten(iri, query.xmlns)));
	return {
		triples: state.triples,
		namespaces,
		subjects: () => [...index.keys()],
		expand,
		shorten,
		objects,
		types: (s, xmlns) => typeIris(s, xmlns).map((t) => shorten(t, xmlns)),
		typeOf: (s, xmlns, among) => {
			const wanted = among?.map((name) => expand(name, xmlns));
			const hit = typeIris(s, xmlns).find((t) => wanted === undefined || wanted.includes(t));
			return hit === undefined ? null : shorten(hit, xmlns);
		},
		resource: (s, p, xmlns) => resources(s, p, xmlns)[0] ?? null,
		resources,
		literal: (s, p, query = {}) => {
			const all = literals(s, p, query);
			return all.find((l) => isExactLang(l, query.lang)) ?? all[0] ?? null;
		},
		literals,
	};
}

/**
 * Read an RDF/XML document into a queryable graph. Input that is not RDF/XML
 * yields an empty graph, never a crash; a document past `maxDepth` / `maxTriples`
 * throws `tool.rdf_graph_too_large`.
 */
export function parseRdfGraph(text: string, options: RdfGraphOptions = {}): RdfGraph {
	const state: ParseState = {
		triples: [],
		namespaces: {},
		maxDepth: options.maxDepth ?? RDF_GRAPH_MAX_DEPTH,
		maxTriples: options.maxTriples ?? RDF_GRAPH_MAX_TRIPLES,
		maxNamespaces: options.maxNamespaces ?? rdfGraphMaxNamespaces(),
		namespaceCount: 0,
		bnodes: 0,
	};
	// the reader's own bounds (RCX-081) stay above this graph's, scaled with them
	// (attributes on their own budget, scaled the same way — RCY-050)
	const xml = parseXml(text, {
		maxDepth: Math.max(XML_MAX_DEPTH, state.maxDepth + 2),
		maxNodes: Math.max(XML_MAX_NODES, XML_NODES_PER_TRIPLE * state.maxTriples),
		maxAttributes: Math.max(XML_MAX_ATTRIBUTES, XML_ATTRIBUTES_PER_TRIPLE * state.maxTriples),
	});
	const top = elementChildren(xml)[0];
	const scope: Scope = {
		ns: { declared: { xml: XML_NS }, outer: null },
		base: options.baseIri ?? null,
		lang: null,
	};
	if (top !== undefined) readDocument(top, scope, state);
	return buildGraph(state);
}
