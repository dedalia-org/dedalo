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
 * The IRIs are held with their common beginnings SHARED (rdf_iri.ts): expanding every
 * name into a string of its own copied a long namespace or `xml:base` once per name
 * (RDA-065, RDA-076). A consumer that walks many IRIs takes them as {@link RdfNode}s
 * (`resourceNodes`, `node`, `hasObjects`…), which cost nothing to hold, compare or
 * pass back, and builds the text of the ones it uses; the methods that answer strings
 * build one per answer.
 *
 * No module state: the index (subject → predicate → objects) lives inside the
 * graph object `parseRdfGraph` returns.
 */

import { config } from '../../config/config.ts';
import { DedaloError } from '../errors/index.ts';
import { MAX_URL_LENGTH } from '../harvest/follow.ts';
import {
	type IriBase,
	IriPool,
	type IriText,
	innerBase,
	iriBase,
	platformBaseLength,
	type RdfNode,
	resolveReference,
} from './rdf_iri.ts';
import {
	parseXml,
	XML_MAX_ATTRIBUTES,
	XML_MAX_DEPTH,
	XML_MAX_NODES,
	type XmlNode,
} from './rdf_xml.ts';

/** A subject or predicate asked for: its full IRI (or `prefix:name`), or its node. */
type RdfRef = string | RdfNode;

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
	/** Built when read: a document chooses how long a datatype IRI is. */
	readonly datatype?: string;
	/** The datatype's node, to compare without building its text (not enumerable). */
	readonly datatypeNode?: RdfNode;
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
	/** Every statement, in document order (built on each read). */
	readonly triples: readonly RdfTriple[];
	/** The document's prefix declarations (first declaration of a prefix wins). */
	readonly namespaces: XmlnsMap;
	/** Every subject with at least one statement. */
	subjects(): string[];
	/** `nmo:hasMint` → full IRI (caller map, document, defaults); anything else unchanged. */
	expand(name: string, xmlns?: XmlnsMap): string;
	/** `expand`, as a node: equal names are the same object. */
	expandNode(name: string, xmlns?: XmlnsMap): RdfNode;
	/** The node of an IRI the document names, or null. */
	node(iri: string): RdfNode | null;
	/** Whether the document says anything about the node. */
	describes(node: RdfNode): boolean;
	/** Full IRI → `prefix:local` (caller map, document, defaults); unchanged when no prefix covers it. */
	shorten(iri: string, xmlns?: XmlnsMap): string;
	/** All objects of (subject, predicate). */
	objects(subject: RdfRef, predicate: RdfRef, xmlns?: XmlnsMap): RdfTerm[];
	/** Whether (subject, predicate) has any object. */
	hasObjects(subject: RdfRef, predicate: RdfRef, xmlns?: XmlnsMap): boolean;
	/** The distinct IRI/blank-node objects of (subject, predicate), in document order. */
	resourceNodes(subject: RdfRef, predicate: RdfRef, xmlns?: XmlnsMap): RdfNode[];
	/** The subject's rdf:type values, shortened, in document order. */
	types(subject: RdfRef, xmlns?: XmlnsMap): string[];
	/** The first type (or the first among `among`, compared as full IRIs), shortened; null when none. */
	typeOf(subject: RdfRef, xmlns?: XmlnsMap, among?: readonly string[]): string | null;
	/** The first IRI/blank-node object of (subject, predicate), or null. */
	resource(subject: RdfRef, predicate: RdfRef, xmlns?: XmlnsMap): string | null;
	/** Every IRI/blank-node object of (subject, predicate). */
	resources(subject: RdfRef, predicate: RdfRef, xmlns?: XmlnsMap): string[];
	/** The first literal of (subject, predicate) matching `query.lang`, or null. */
	literal(subject: RdfRef, predicate: RdfRef, query?: RdfLiteralQuery): RdfLiteral | null;
	/** Every literal of (subject, predicate) matching `query.lang`. */
	literals(subject: RdfRef, predicate: RdfRef, query?: RdfLiteralQuery): RdfLiteral[];
}

export const RDF_NS = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#';
const XML_NS = 'http://www.w3.org/XML/1998/namespace';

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
/** The other rdf: names the grammar compares or emits. */
const RDF_NAMES = [
	'RDF',
	'Description',
	'li',
	'type',
	'first',
	'rest',
	'nil',
	'XMLLiteral',
] as const;
type RdfName = (typeof RDF_NAMES)[number];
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

/**
 * A language tag of the document, held ONCE however many elements write or inherit it,
 * with the two forms a query compares. Folding the tag at each comparison cost its
 * length per literal: a 5 MB `xml:lang` over 40 000 literals held the server for minutes
 * per language asked (RDA-593).
 */
interface LangTag {
	readonly text: string;
	readonly folded: string;
	/** The primary subtag, folded (`en-GB` → `en`). */
	readonly primary: string;
}

function langTag(text: string): LangTag {
	const folded = text.toLowerCase();
	const dash = folded.indexOf('-');
	return { text, folded, primary: dash === -1 ? folded : folded.slice(0, dash) };
}

interface Scope {
	readonly ns: NamespaceScope;
	readonly base: IriBase | null;
	readonly lang: LangTag | null;
}

interface PropertyAttr {
	readonly iri: RdfNode;
	readonly value: string;
}

/** An object as the graph holds it. */
type HeldTerm =
	| { readonly kind: 'node'; readonly node: RdfNode }
	| {
			readonly kind: 'literal';
			readonly value: string;
			readonly lang?: LangTag;
			readonly datatype?: RdfNode;
	  };
type HeldLiteral = HeldTerm & { kind: 'literal' };

/** A statement as the graph holds it. */
interface Statement {
	readonly subject: RdfNode;
	readonly predicate: RdfNode;
	readonly object: HeldTerm;
}

interface ParseState {
	readonly triples: Statement[];
	readonly iris: IriPool;
	/** Each namespace IRI declared, written once (see {@link namespaceText}). */
	readonly namespaceTexts: Map<string, IriText>;
	/** Each language tag written, by its text. */
	readonly langs: Map<string, LangTag>;
	/** The rdf: names that are syntax, by their node. */
	readonly syntax: ReadonlyMap<RdfNode, SyntaxName>;
	readonly rdf: Readonly<Record<RdfName, RdfNode>>;
	readonly namespaces: Record<string, string>;
	readonly maxDepth: number;
	readonly maxTriples: number;
	readonly maxNamespaces: number;
	/** How many distinct prefixes `namespaces` holds (counted, never re-measured). */
	namespaceCount: number;
	bnodes: number;
}

// --- bounds -----------------------------------------------------------------

function tooLarge(bound: 'depth' | 'triples' | 'namespaces' | 'base', limit: number): DedaloError {
	return new DedaloError('tool.rdf_graph_too_large', {
		details: { limit },
		coordinates: { bound },
	});
}

function checkDepth(state: ParseState, depth: number): void {
	if (depth > state.maxDepth) throw tooLarge('depth', state.maxDepth);
}

function pushTriple(
	state: ParseState,
	subject: RdfNode,
	predicate: RdfNode,
	object: HeldTerm,
): void {
	if (state.triples.length >= state.maxTriples) throw tooLarge('triples', state.maxTriples);
	state.triples.push({ subject, predicate, object });
}

// --- names, IRIs, terms -----------------------------------------------------

function hasOwn(map: Readonly<Record<string, string>>, key: string): boolean {
	return Object.hasOwn(map, key);
}

/** An IRI reference (`rdf:about`, `rdf:resource`…) resolved against the in-scope base. */
function referenceNode(reference: string, scope: Scope, state: ParseState): RdfNode {
	return state.iris.node(resolveReference(reference, scope.base, state.iris));
}

/** The namespace bound to `prefix` by the innermost declaring element, or undefined. */
function lookupNamespace(ns: NamespaceScope, prefix: string): string | undefined {
	for (let link: NamespaceScope | null = ns; link !== null; link = link.outer) {
		if (hasOwn(link.declared, prefix)) return link.declared[prefix];
	}
	return undefined;
}

/** A namespace IRI's text, written into the graph once however many names use it. */
function namespaceText(namespace: string, texts: Map<string, IriText>, iris: IriPool): IriText {
	const known = texts.get(namespace);
	if (known !== undefined) return known;
	const text = iris.write(namespace);
	texts.set(namespace, text);
	return text;
}

/** `p:local` (or a bare name in the default namespace) → its node; null for an undeclared prefix. */
function expandQName(qname: string, ns: NamespaceScope, state: ParseState): RdfNode | null {
	const idx = qname.indexOf(':');
	const prefix = idx === -1 ? '' : qname.slice(0, idx);
	const namespace = lookupNamespace(ns, prefix);
	if (namespace === undefined) return null;
	const text = namespaceText(namespace, state.namespaceTexts, state.iris);
	return state.iris.node(state.iris.append(text, qname.slice(idx + 1)));
}

/** An element's full IRI; an unresolvable name stays as written. */
function elementIri(el: XmlNode, scope: Scope, state: ParseState): RdfNode {
	return expandQName(el.tag, scope.ns, state) ?? state.iris.nodeOf(el.tag);
}

/** An attribute's full IRI; null for namespace/xml: attributes and unknown unprefixed ones. */
function attributeIri(name: string, ns: NamespaceScope, state: ParseState): RdfNode | null {
	if (name === 'xmlns' || name.startsWith('xmlns:') || name.startsWith('xml:')) return null;
	if (name.includes(':')) return expandQName(name, ns, state);
	return LEGACY_UNPREFIXED.includes(name) ? state.iris.nodeOf(RDF_NS + name) : null;
}

/** Whether a node is a blank node's name (`_:…`), not an IRI. */
export function isBlankNode(node: RdfNode): boolean {
	return node.start.startsWith('_:');
}

function termOf(node: RdfNode): HeldTerm {
	return { kind: 'node', node };
}

function literalTerm(value: string, lang: LangTag | null, datatype?: RdfNode): HeldTerm {
	if (datatype !== undefined) return { kind: 'literal', value, datatype };
	return lang === null ? { kind: 'literal', value } : { kind: 'literal', value, lang };
}

function newBnode(state: ParseState): RdfNode {
	state.bnodes += 1;
	return state.iris.nodeOf(`_:#${state.bnodes}`);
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

function inheritedLang(
	value: string | undefined,
	outer: LangTag | null,
	langs: Map<string, LangTag>,
): LangTag | null {
	if (value === undefined) return outer;
	if (value === '') return null;
	const tag = langs.get(value) ?? langTag(value);
	langs.set(value, tag);
	return tag;
}

/**
 * The base an element's `xml:base` opens. One of a scheme whose references only the
 * platform can resolve (`file:`, `x:`) may be no longer than an address the harvest
 * reads (MAX_URL_LENGTH): each reference reads it whole again, so 10 MB of it under
 * 40 000 references held the server for minutes (RDA-594). A web base has no such
 * bound: its text is shared.
 */
function scopeBase(reference: string, outer: IriBase | null, state: ParseState): IriBase {
	const base = innerBase(reference, outer, state.iris);
	if (platformBaseLength(base) > MAX_URL_LENGTH) throw tooLarge('base', MAX_URL_LENGTH);
	return base;
}

/** The scope an element opens: its namespaces, base and language over the outer ones. */
function scopeOf(el: XmlNode, outer: Scope, state: ParseState): Scope {
	const decls = namespaceDeclarations(el.attrs);
	recordNamespaces(state, decls);
	const base = el.attrs['xml:base'];
	return {
		ns: decls === null ? outer.ns : { declared: decls, outer: outer.ns },
		base: base === undefined ? outer.base : scopeBase(base, outer.base, state),
		lang: inheritedLang(el.attrs['xml:lang'], outer.lang, state.langs),
	};
}

/** Split an element's attributes into rdf: syntax and property attributes. */
function rdfAttrs(
	el: XmlNode,
	scope: Scope,
	state: ParseState,
): { syntax: SyntaxAttrs; props: PropertyAttr[] } {
	const syntax: SyntaxAttrs = {};
	const props: PropertyAttr[] = [];
	for (const [name, value] of Object.entries(el.attrs)) {
		const iri = attributeIri(name, scope.ns, state);
		if (iri === null) continue;
		const local = state.syntax.get(iri);
		if (local === undefined) props.push({ iri, value });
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

function subjectOf(syntax: SyntaxAttrs, scope: Scope, state: ParseState): RdfNode {
	if (syntax.about !== undefined) return referenceNode(syntax.about, scope, state);
	if (syntax.ID !== undefined) return referenceNode(`#${syntax.ID}`, scope, state);
	if (syntax.nodeID !== undefined) return state.iris.nodeOf(`_:${syntax.nodeID}`);
	return newBnode(state);
}

function propertyAttributes(
	subject: RdfNode,
	props: readonly PropertyAttr[],
	scope: Scope,
	state: ParseState,
): void {
	for (const { iri, value } of props) {
		const object =
			iri === state.rdf.type
				? termOf(referenceNode(value, scope, state))
				: literalTerm(value, scope.lang);
		pushTriple(state, subject, iri, object);
	}
}

/** A node element: its subject, its type, its property attributes and elements. Returns the subject. */
function nodeElement(el: XmlNode, outer: Scope, state: ParseState, depth: number): RdfNode {
	checkDepth(state, depth);
	const scope = scopeOf(el, outer, state);
	const { syntax, props } = rdfAttrs(el, scope, state);
	const subject = subjectOf(syntax, scope, state);
	const name = elementIri(el, scope, state);
	if (name !== state.rdf.Description) pushTriple(state, subject, state.rdf.type, termOf(name));
	propertyAttributes(subject, props, scope, state);
	propertyElements(el, subject, scope, state, depth);
	return subject;
}

/** Every child of a node element is a property element (`rdf:li` numbered `rdf:_1`, `rdf:_2`…). */
function propertyElements(
	el: XmlNode,
	subject: RdfNode,
	scope: Scope,
	state: ParseState,
	depth: number,
): void {
	let li = 0;
	for (const child of elementChildren(el)) {
		const childScope = scopeOf(child, scope, state);
		let predicate = elementIri(child, childScope, state);
		if (predicate === state.rdf.li) {
			li += 1;
			predicate = state.iris.nodeOf(`${RDF_NS}_${li}`);
		}
		const object = propertyObject(child, childScope, state, depth + 1);
		pushTriple(state, subject, predicate, object);
	}
}

/** A property element's object. */
function propertyObject(el: XmlNode, scope: Scope, state: ParseState, depth: number): HeldTerm {
	checkDepth(state, depth);
	const { syntax, props } = rdfAttrs(el, scope, state);
	if (syntax.parseType !== undefined)
		return parseTypeObject(el, syntax.parseType, scope, state, depth);
	const node = elementChildren(el)[0];
	if (node !== undefined) return termOf(nodeElement(node, scope, state, depth + 1));
	if (namesObject(syntax, props)) return emptyPropertyObject(syntax, props, scope, state);
	return literalObject(el, syntax, scope, state);
}

/** An empty property element that names (or describes) a node rather than holding a literal. */
function namesObject(syntax: SyntaxAttrs, props: readonly PropertyAttr[]): boolean {
	return syntax.resource !== undefined || syntax.nodeID !== undefined || props.length > 0;
}

/** A literal property element: its text, `xml:lang` in scope, `rdf:datatype` resolved. */
function literalObject(
	el: XmlNode,
	syntax: SyntaxAttrs,
	scope: Scope,
	state: ParseState,
): HeldTerm {
	const datatype =
		syntax.datatype === undefined ? undefined : referenceNode(syntax.datatype, scope, state);
	return literalTerm(textOf(el), scope.lang, datatype);
}

/** An empty property element naming its object (`rdf:resource` / `rdf:nodeID` / a fresh node with attributes). */
function emptyPropertyObject(
	syntax: SyntaxAttrs,
	props: readonly PropertyAttr[],
	scope: Scope,
	state: ParseState,
): HeldTerm {
	const object =
		syntax.resource !== undefined
			? referenceNode(syntax.resource, scope, state)
			: syntax.nodeID !== undefined
				? state.iris.nodeOf(`_:${syntax.nodeID}`)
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
): HeldTerm {
	if (parseType === 'Resource') {
		const object = newBnode(state);
		propertyElements(el, object, scope, state, depth);
		return termOf(object);
	}
	if (parseType === 'Collection') return collectionObject(el, scope, state, depth);
	// 'Literal' — and, per the RDF/XML grammar, any other value.
	const xml = el.children.map((c) => serializeXml(c, state, depth + 1)).join('');
	return literalTerm(xml.trim(), null, state.rdf.XMLLiteral);
}

/** rdf:parseType="Collection" → an rdf:first/rdf:rest list of the child node elements. */
function collectionObject(el: XmlNode, scope: Scope, state: ParseState, depth: number): HeldTerm {
	const items = elementChildren(el).map((n) => termOf(nodeElement(n, scope, state, depth + 1)));
	let rest = termOf(state.rdf.nil);
	for (const item of items.reverse()) {
		const cell = newBnode(state);
		pushTriple(state, cell, state.rdf.first, item);
		pushTriple(state, cell, state.rdf.rest, rest);
		rest = termOf(cell);
	}
	return rest;
}

/** The document element: an rdf:RDF wrapper of node elements, or a single node element. */
function readDocument(top: XmlNode, scope: Scope, state: ParseState): void {
	const topScope = scopeOf(top, scope, state);
	if (elementIri(top, topScope, state) !== state.rdf.RDF) {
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

/** Which literals a query's `lang` takes: any (undefined), the untagged (null), or a tag's. */
function langFilter(wanted: string | null | undefined): (literal: HeldLiteral) => boolean {
	if (wanted === undefined) return () => true;
	if (wanted === null) return ({ lang }) => lang === undefined;
	const tag = langTag(wanted);
	const bare = !wanted.includes('-');
	// the same tag, or a regional variant of a bare primary tag
	return ({ lang }) =>
		lang !== undefined && (lang.folded === tag.folded || (bare && lang.primary === tag.primary));
}

/** The literal in the very tag asked for, else the first. */
function preferredLiteral(
	literals: readonly HeldLiteral[],
	wanted: string | null | undefined,
): HeldLiteral | undefined {
	if (typeof wanted !== 'string') return literals[0];
	const folded = wanted.toLowerCase();
	return literals.find(({ lang }) => lang?.folded === folded) ?? literals[0];
}

function toLiteral(term: HeldLiteral, shorten: (iri: string) => string): RdfLiteral {
	const literal: RdfLiteral = { value: term.value };
	if (term.lang !== undefined) literal.lang = term.lang.text;
	const node = term.datatype;
	if (node === undefined) return literal;
	return Object.defineProperties(literal, {
		datatype: { enumerable: true, get: () => shorten(node.text()) },
		datatypeNode: { value: node },
	});
}

function isLiteral(term: HeldTerm): term is HeldLiteral {
	return term.kind === 'literal';
}

/** A held object as the public term. */
function toTerm(term: HeldTerm): RdfTerm {
	if (term.kind === 'node') {
		return { kind: isBlankNode(term.node) ? 'bnode' : 'iri', value: term.node.text() };
	}
	const { kind, value, lang, datatype } = term;
	return {
		kind,
		value,
		...(lang === undefined ? {} : { lang: lang.text }),
		...(datatype === undefined ? {} : { datatype: datatype.text() }),
	};
}

type StatementIndex = Map<RdfNode, Map<RdfNode, HeldTerm[]>>;

function indexTriples(triples: readonly Statement[]): StatementIndex {
	const index: StatementIndex = new Map();
	for (const { subject, predicate, object } of triples) {
		const byPredicate = index.get(subject) ?? new Map<RdfNode, HeldTerm[]>();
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

/** `expandName` as a node: the namespace's text is shared, never copied per name. */
function expandedNode(name: string, maps: readonly XmlnsMap[], state: ParseState): RdfNode {
	const idx = name.indexOf(':');
	const named = idx > 0 && !name.startsWith('//', idx + 1);
	const ns = named ? namespaceFor(name.slice(0, idx), maps) : undefined;
	if (ns === undefined) return state.iris.nodeOf(name);
	const text = namespaceText(ns, state.namespaceTexts, state.iris);
	return state.iris.node(state.iris.append(text, name.slice(idx + 1)));
}

function buildGraph(state: ParseState): RdfGraph {
	const index = indexTriples(state.triples);
	const namespaces: XmlnsMap = Object.freeze({ ...state.namespaces });
	const maps = (xmlns?: XmlnsMap): XmlnsMap[] => [xmlns ?? {}, namespaces, RDF_DEFAULT_XMLNS];
	const indexesFor = shortenIndexes(namespaces);
	const expandNode = (name: string, xmlns?: XmlnsMap): RdfNode =>
		expandedNode(name, maps(xmlns), state);
	const shorten = (iri: string, xmlns?: XmlnsMap): string => shortenName(iri, indexesFor(xmlns));
	const subjectNode = (s: RdfRef, xmlns?: XmlnsMap): RdfNode => {
		if (typeof s !== 'string') return s;
		const own = state.iris.find(s);
		return own !== null && index.has(own) ? own : expandNode(s, xmlns);
	};
	const held = (s: RdfRef, p: RdfRef, xmlns?: XmlnsMap): readonly HeldTerm[] => {
		const predicate = typeof p === 'string' ? expandNode(p, xmlns) : p;
		return index.get(subjectNode(s, xmlns))?.get(predicate) ?? [];
	};
	const nodes = (s: RdfRef, p: RdfRef, xmlns?: XmlnsMap): RdfNode[] =>
		held(s, p, xmlns).flatMap((term) => (term.kind === 'node' ? [term.node] : []));
	const typeNodes = (s: RdfRef, xmlns?: XmlnsMap): RdfNode[] =>
		nodes(s, state.rdf.type, xmlns).filter((type) => !isBlankNode(type));
	const heldLiterals = (s: RdfRef, p: RdfRef, query: RdfLiteralQuery): HeldLiteral[] =>
		held(s, p, query.xmlns).filter(isLiteral).filter(langFilter(query.lang));
	const asLiteral = (term: HeldLiteral, query: RdfLiteralQuery): RdfLiteral =>
		toLiteral(term, (iri) => shorten(iri, query.xmlns));
	return {
		get triples() {
			return state.triples.map(({ subject, predicate, object }) => ({
				subject: subject.text(),
				predicate: predicate.text(),
				object: toTerm(object),
			}));
		},
		namespaces,
		subjects: () => [...index.keys()].map((node) => node.text()),
		expand: (name, xmlns) => expandName(name, maps(xmlns)),
		expandNode,
		node: (iri) => state.iris.find(iri),
		describes: (node) => index.has(node),
		shorten,
		objects: (s, p, xmlns) => held(s, p, xmlns).map(toTerm),
		hasObjects: (s, p, xmlns) => held(s, p, xmlns).length > 0,
		resourceNodes: (s, p, xmlns) => [...new Set(nodes(s, p, xmlns))],
		types: (s, xmlns) => typeNodes(s, xmlns).map((type) => shorten(type.text(), xmlns)),
		typeOf: (s, xmlns, among) => {
			const wanted = among?.map((name) => expandNode(name, xmlns));
			const hit = typeNodes(s, xmlns).find((t) => wanted === undefined || wanted.includes(t));
			return hit === undefined ? null : shorten(hit.text(), xmlns);
		},
		resource: (s, p, xmlns) => nodes(s, p, xmlns)[0]?.text() ?? null,
		resources: (s, p, xmlns) => nodes(s, p, xmlns).map((node) => node.text()),
		literal: (s, p, query = {}) => {
			const found = preferredLiteral(heldLiterals(s, p, query), query.lang);
			return found === undefined ? null : asLiteral(found, query);
		},
		literals: (s, p, query = {}) => heldLiterals(s, p, query).map((term) => asLiteral(term, query)),
	};
}

/** The rdf: names the grammar knows, as nodes of this document's pool. */
function rdfNodes(iris: IriPool): Pick<ParseState, 'rdf' | 'syntax'> {
	const node = (name: string): RdfNode => iris.nodeOf(RDF_NS + name);
	const rdf = Object.fromEntries(RDF_NAMES.map((name) => [name, node(name)]));
	return {
		rdf: rdf as Record<RdfName, RdfNode>,
		syntax: new Map(SYNTAX_NAMES.map((name) => [node(name), name])),
	};
}

/**
 * Read an RDF/XML document into a queryable graph. Input that is not RDF/XML
 * yields an empty graph, never a crash; a document past `maxDepth` / `maxTriples`
 * throws `tool.rdf_graph_too_large`.
 */
export function parseRdfGraph(text: string, options: RdfGraphOptions = {}): RdfGraph {
	const iris = new IriPool();
	const state: ParseState = {
		triples: [],
		iris,
		namespaceTexts: new Map(),
		langs: new Map(),
		...rdfNodes(iris),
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
		base: options.baseIri === undefined ? null : iriBase(options.baseIri, iris),
		lang: null,
	};
	if (top !== undefined) readDocument(top, scope, state);
	return buildGraph(state);
}
