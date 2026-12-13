/**
 * RDF/XML parser (PHP tool_import_rdf uses EasyRdf; tool_import_rdf's subject
 * list reads it — tool_import_zotero reads Zotero's CSL-JSON export, csl_json.ts). A from-scratch parser — NO 3rd-party lib, per the
 * project mandate — covering the RDF/XML subset both tools need: a minimal XML
 * reader plus RDF subject/property extraction (rdf:about / typed nodes /
 * rdf:resource references / literal text).
 *
 * Not a full RDF 1.1 implementation (no reification, containers, or datatype/lang
 * tags beyond attributes) — enough to lift bibliographic records into the import
 * pipeline; richer graph features are ledgered.
 */

import { DedaloError } from '../errors/index.ts';

export interface XmlNode {
	tag: string;
	attrs: Record<string, string>;
	children: (XmlNode | string)[];
}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

/** The highest Unicode code point; `String.fromCodePoint` throws a RangeError above it. */
const MAX_CODE_POINT = 0x10ffff;

/**
 * A numeric character reference's text, or the reference itself (kept verbatim)
 * when its number is not a Unicode code point — `&#x110000;` in a remote document
 * must not crash the parse with a RangeError.
 */
function numericReference(match: string, body: string): string {
	const code =
		body[1] === 'x' || body[1] === 'X'
			? Number.parseInt(body.slice(2), 16)
			: Number.parseInt(body.slice(1), 10);
	return Number.isFinite(code) && code <= MAX_CODE_POINT ? String.fromCodePoint(code) : match;
}

/** Decode the XML predefined entities and numeric character references. */
function decodeEntities(text: string): string {
	return text.replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z]+);/g, (match, body: string) =>
		body[0] === '#' ? numericReference(match, body) : (ENTITIES[body] ?? match),
	);
}

// --- attributes ---------------------------------------------------------------
//
// RCX-008 (RC deep audit 2026-11-29): attributes used to be read by the global
// regex `([\w:.-]+)\s*=\s*"([^"]*)"|([\w:.-]+)\s*=\s*'([^']*)'`. Unanchored,
// it retried a long name run that has no '=' from EVERY position of the run,
// each try greedy to the run's end: O(n²) per tag — one remote 1 MB tag held
// the event loop for ~25 minutes. The scanner below gives the identical
// attribute list in one pass. Why it is the same answer: a name is a maximal
// run of [\w:.-] (a shorter one is followed by a name char, which is neither
// whitespace nor '='), so every start inside a run shares that run's end and
// the same continuation — when the run's first position fails, all of them
// fail, and the scanner skips the whole run at once.

/** `[\w:.-]` — ASCII word characters (no `u` flag) plus ':', '.', '-', as a lookup table. */
const NAME_CHARS = (() => {
	const table = new Uint8Array(128);
	const chars = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_:.-';
	for (let index = 0; index < chars.length; index += 1) table[chars.charCodeAt(index)] = 1;
	return table;
})();

function isNameChar(code: number): boolean {
	return code < 128 && NAME_CHARS[code] === 1;
}

/** One character tested against `\s` — the exact set the retired regex used. */
const WHITESPACE_CHAR = /^\s$/;

function skipWhitespace(text: string, from: number): number {
	let index = from;
	while (index < text.length && WHITESPACE_CHAR.test(text.charAt(index))) index += 1;
	return index;
}

function nameRunEnd(text: string, from: number): number {
	let index = from;
	while (index < text.length && isNameChar(text.charCodeAt(index))) index += 1;
	return index;
}

/**
 * The attribute value after `=`: a `"…"` or `'…'` quoted run. Null when the
 * value is unquoted or its quote never closes (the regex's failure). The close
 * is found with indexOf: when it is missing, no later quote of that kind exists
 * either, so at most one such search per kind runs to the end of the text.
 */
function quotedValue(text: string, at: number): { value: string; next: number } | null {
	const quote = text.charAt(at);
	if (quote !== '"' && quote !== "'") return null;
	const close = text.indexOf(quote, at + 1);
	return close === -1 ? null : { value: text.slice(at + 1, close), next: close + 1 };
}

/** `name = "value"` starting at a name run [from, nameEnd); null when the run is not an attribute. */
function attributeAt(
	text: string,
	from: number,
	nameEnd: number,
): { name: string; value: string; next: number } | null {
	const equals = skipWhitespace(text, nameEnd);
	if (text.charAt(equals) !== '=') return null;
	const quoted = quotedValue(text, skipWhitespace(text, equals + 1));
	return quoted === null ? null : { name: text.slice(from, nameEnd), ...quoted };
}

/**
 * A tag's attribute text → its attributes, entities decoded; a later duplicate
 * wins. Linear (RCX-008); the same answer as the retired regex loop, which the
 * gate keeps verbatim as its differential oracle.
 *
 * `charge` (RCY-050) is called once per attribute BEFORE it is stored — the
 * reader passes its ATTRIBUTE budget here, so one start tag carrying a million
 * `xmlns:aN="x"` declarations is refused at the budget instead of becoming a
 * million-key object. Absent (a caller reading one known tag), nothing is
 * charged.
 */
export function parseXmlAttributes(
	attrText: string,
	charge: () => void = noCharge,
): Record<string, string> {
	const attrs: Record<string, string> = {};
	let index = 0;
	while (index < attrText.length) {
		if (!isNameChar(attrText.charCodeAt(index))) {
			index += 1;
			continue;
		}
		const nameEnd = nameRunEnd(attrText, index);
		const attribute = attributeAt(attrText, index, nameEnd);
		if (attribute === null) {
			index = nameEnd;
			continue;
		}
		charge();
		attrs[attribute.name] = decodeEntities(attribute.value);
		index = attribute.next;
	}
	return attrs;
}

/** The charge of a caller that bounds nothing (see parseXmlAttributes). */
function noCharge(): void {}

function parseTag(
	content: string,
	charge: () => void,
): { tag: string; attrs: Record<string, string> } {
	const trimmed = content.trim();
	const spaceIdx = trimmed.search(/\s/);
	const tag = spaceIdx === -1 ? trimmed : trimmed.slice(0, spaceIdx);
	const attrs = spaceIdx === -1 ? {} : parseXmlAttributes(trimmed.slice(spaceIdx), charge);
	return { tag, attrs };
}

/** Markup the reader skips whole: comments, processing instructions, declarations (in this order). */
const SKIPPED_MARKUP: readonly (readonly [open: string, close: string])[] = [
	['<!--', '-->'],
	['<?', '?>'],
	['<!', '>'],
];

/** Where skipped markup opening at `i` ends (the text's end when unclosed); -1 when `i` opens none. */
function skippedMarkupEnd(text: string, i: number): number {
	const markup = SKIPPED_MARKUP.find(([open]) => text.startsWith(open, i));
	if (markup === undefined) return -1;
	const end = text.indexOf(markup[1], i);
	return end === -1 ? text.length : end + markup[1].length;
}

/**
 * THE READER'S OWN BOUNDS (RCX-081, RC deep audit 2026-11-29). The tree is built
 * from REMOTE documents (tool_import_rdf dereferences any public IRI, 20 MiB a
 * hop): 20 MiB of `<a/>` was 5.2M nodes, ~1 GB per parse, before any graph bound
 * ran. The reader now counts what it builds and stops — `tool.rdf_graph_too_large`,
 * bound `nodes` | `depth` — before the tree exists. The reader's bound is its
 * OWN, independent of the graph's: the defaults sit above what a statement-dense
 * document under rdf_graph.ts RDF_GRAPH_MAX_TRIPLES / RDF_GRAPH_MAX_DEPTH needs
 * (parseRdfGraph scales them with its options), but nodes that make no triple —
 * an XML literal's body (rdf:parseType="Literal"), empty node elements, content
 * after the top element — count here too, so such a document may be refused by
 * the reader although the graph alone would accept it. That refusal is
 * deliberate (fail closed; gate: rdf_graph.test.ts 'bounds and hostile input').
 *
 * Attributes are NOT nodes: they have their own budget, {@link XML_MAX_ATTRIBUTES}.
 */
export const XML_MAX_NODES = 200_000;
/**
 * Most attributes the reader builds, across the whole document (RCY-050, delta
 * re-audit 2026-12). The node budget counted elements and text runs only, so
 * one start tag could carry ~1M attributes (`xmlns:aN="x"` fits 20 MiB) — an
 * unbounded attrs object per tag, and a namespace map the graph then scanned
 * once per term. Every attribute is now charged to THIS budget before it is
 * stored (parseXmlAttributes' `charge`); past it the document is refused,
 * `tool.rdf_graph_too_large` bound `attributes`. Its own budget, not the node
 * one, so no document may build more elements and text than before. A
 * statement carries at most ~3 attributes (`rdf:about`, `xml:lang`,
 * `rdf:datatype` / `rdf:resource`), so 4 per statement at
 * RDF_GRAPH_MAX_TRIPLES is the same headroom the node budget has. Gate:
 * rdf_graph_namespace_bound_native.
 */
export const XML_MAX_ATTRIBUTES = 200_000;
/** Deepest element nesting the reader builds (the walkers over the tree recurse). */
export const XML_MAX_DEPTH = 256;

export interface XmlBounds {
	/** Most nodes (elements + text runs) built. */
	readonly maxNodes?: number;
	/** Most attributes built, across the document. */
	readonly maxAttributes?: number;
	/** Deepest element nesting. */
	readonly maxDepth?: number;
}

interface ReaderState {
	readonly root: XmlNode;
	readonly stack: XmlNode[];
	readonly maxNodes: number;
	readonly maxAttributes: number;
	readonly maxDepth: number;
	nodes: number;
	attributes: number;
}

function readerTooLarge(bound: 'nodes' | 'attributes' | 'depth', limit: number): DedaloError {
	return new DedaloError('tool.rdf_graph_too_large', {
		details: { limit },
		coordinates: { bound },
	});
}

/** Count one attribute against its own budget, BEFORE it is stored. */
function chargeAttribute(state: ReaderState): void {
	if (state.attributes >= state.maxAttributes) {
		throw readerTooLarge('attributes', state.maxAttributes);
	}
	state.attributes += 1;
}

/** Append one node to the innermost open element, counting it against the bound. */
function appendNode(state: ReaderState, node: XmlNode | string): void {
	if (state.nodes >= state.maxNodes) throw readerTooLarge('nodes', state.maxNodes);
	state.nodes += 1;
	(state.stack.at(-1) ?? state.root).children.push(node);
}

/** Apply the tag `<…>` spanning [i, end]: a close pops, an open pushes, a self-closing one only appends. */
function applyTag(text: string, i: number, end: number, state: ReaderState): void {
	if (text[i + 1] === '/') {
		if (state.stack.length > 1) state.stack.pop();
		return;
	}
	let inner = text.slice(i + 1, end);
	const selfClose = inner.trimEnd().endsWith('/');
	if (selfClose) inner = inner.trimEnd().slice(0, -1);
	const { tag, attrs } = parseTag(inner, () => chargeAttribute(state));
	const node: XmlNode = { tag, attrs, children: [] };
	appendNode(state, node);
	if (selfClose) return;
	// the stack holds the synthetic root too: its length is the new element's depth
	if (state.stack.length > state.maxDepth) throw readerTooLarge('depth', state.maxDepth);
	state.stack.push(node);
}

/** Append the text run starting at `i` (entities decoded, trimmed, dropped when blank); returns its end. */
function applyText(text: string, i: number, state: ReaderState): number {
	const next = text.indexOf('<', i);
	const end = next === -1 ? text.length : next;
	const decoded = decodeEntities(text.slice(i, end)).trim();
	if (decoded !== '') appendNode(state, decoded);
	return end;
}

/**
 * Parse an XML document into a tree rooted at a synthetic '#root'. Past
 * `bounds` (default {@link XML_MAX_NODES} / {@link XML_MAX_DEPTH}) it throws
 * `tool.rdf_graph_too_large` — nothing of the tree is returned.
 */
export function parseXml(text: string, bounds: XmlBounds = {}): XmlNode {
	const state = readerState(bounds);
	let i = 0;
	while (i < text.length) {
		if (text[i] !== '<') {
			i = applyText(text, i, state);
			continue;
		}
		const skipped = skippedMarkupEnd(text, i);
		if (skipped !== -1) {
			i = skipped;
			continue;
		}
		const end = text.indexOf('>', i);
		if (end === -1) break;
		applyTag(text, i, end, state);
		i = end + 1;
	}
	return state.root;
}

function readerState(bounds: XmlBounds): ReaderState {
	const root: XmlNode = { tag: '#root', attrs: {}, children: [] };
	return {
		root,
		stack: [root],
		maxNodes: bounds.maxNodes ?? XML_MAX_NODES,
		maxAttributes: bounds.maxAttributes ?? XML_MAX_ATTRIBUTES,
		maxDepth: bounds.maxDepth ?? XML_MAX_DEPTH,
		nodes: 0,
		attributes: 0,
	};
}

/** Find the first element (depth-first) whose tag satisfies `pred`. */
function findElement(node: XmlNode, pred: (tag: string) => boolean): XmlNode | null {
	for (const child of node.children) {
		if (typeof child === 'string') continue;
		if (pred(child.tag)) return child;
		const found = findElement(child, pred);
		if (found !== null) return found;
	}
	return null;
}

export interface RdfProperty {
	predicate: string;
	/** Literal text value (null when the property is a resource reference). */
	value: string | null;
	/** rdf:resource URI (null for literals). */
	resource: string | null;
}

export interface RdfSubject {
	/** rdf:about URI (null for blank nodes). */
	about: string | null;
	/** The subject's RDF type — the typed-node tag, or an rdf:type attr on Description. */
	type: string | null;
	properties: RdfProperty[];
}

/** An RDF field-map entry: which RDF predicate → which component tipo. */
export interface RdfMapEntry {
	predicate: string;
	component_tipo: string;
}

/** A record mapped from an RDF subject (matches import_execute.ts MappedRecord). */
export interface RdfMappedRecord {
	sectionId: number | null;
	fields: { component_tipo: string; values: string[] }[];
}

/**
 * Apply a predicate→component field-map to parsed RDF subjects (the RDF
 * field-map / class-map application). Each subject becomes one record; its
 * mapped predicates' literal-or-resource values populate the components. Subjects
 * with no mapped predicate are dropped. Pure over the subjects + map.
 */
export function applyRdfMap(
	subjects: readonly RdfSubject[],
	map: readonly RdfMapEntry[],
): RdfMappedRecord[] {
	const byPredicate = new Map(map.map((m) => [m.predicate, m.component_tipo]));
	const records: RdfMappedRecord[] = [];
	for (const subject of subjects) {
		const fields = mappedFields(subject, byPredicate);
		if (fields.size > 0) {
			records.push({
				sectionId: null,
				fields: [...fields].map(([component_tipo, values]) => ({ component_tipo, values })),
			});
		}
	}
	return records;
}

/** A property's literal, else its resource; '' when it has neither. */
function propertyValue(prop: RdfProperty): string {
	return prop.value ?? prop.resource ?? '';
}

/** One subject's mapped values, grouped by component tipo in first-seen order. */
function mappedFields(
	subject: RdfSubject,
	byPredicate: ReadonlyMap<string, string>,
): Map<string, string[]> {
	const fields = new Map<string, string[]>();
	for (const prop of subject.properties) {
		const tipo = byPredicate.get(prop.predicate);
		const value = propertyValue(prop);
		if (tipo === undefined || value === '') continue;
		const list = fields.get(tipo) ?? [];
		list.push(value);
		fields.set(tipo, list);
	}
	return fields;
}

function elementChildren(node: XmlNode): XmlNode[] {
	return node.children.filter((child): child is XmlNode => typeof child !== 'string');
}

/** A property element: its `rdf:resource`, else its first text child as a literal. */
function rdfProperty(prop: XmlNode): RdfProperty {
	const resource = prop.attrs['rdf:resource'] ?? null;
	const literal = prop.children.find((c): c is string => typeof c === 'string') ?? null;
	return { predicate: prop.tag, value: resource !== null ? null : literal, resource };
}

/** A node element: `rdf:about`, its type (the typed-node tag or rdf:type on a Description), its properties. */
function rdfSubject(child: XmlNode): RdfSubject {
	const about = child.attrs['rdf:about'] ?? child.attrs.about ?? null;
	const type = child.tag === 'rdf:Description' ? (child.attrs['rdf:type'] ?? null) : child.tag;
	return { about, type, properties: elementChildren(child).map(rdfProperty) };
}

/** Extract RDF subjects from an RDF/XML document (rdf:Description or typed nodes). */
export function parseRdfXml(text: string): { subjects: RdfSubject[] } {
	const root = parseXml(text);
	// Standard RDF/XML wraps subjects in an rdf:RDF container; without it there is
	// no RDF graph to extract (non-RDF input → no subjects, not a crash).
	const rdfEl = findElement(root, (tag) => tag === 'rdf:RDF' || tag.endsWith(':RDF'));
	if (rdfEl === null) return { subjects: [] };
	const subjects = elementChildren(rdfEl).map(rdfSubject);
	return { subjects };
}
