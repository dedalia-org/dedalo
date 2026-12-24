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

/** The predefined entities — a Map: `&constructor;` must not find Object.prototype (RDA-1666). */
const PREDEFINED_ENTITIES: ReadonlyMap<string, string> = new Map([
	['amp', '&'],
	['lt', '<'],
	['gt', '>'],
	['quot', '"'],
	['apos', "'"],
]);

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

/** The replacement text of a name the document declares, or undefined when it declares none. */
type DeclaredEntity = (name: string) => string | undefined;

/**
 * Decode the predefined entities, numeric character references and what `declared`
 * answers; an entity nobody declares is kept as written.
 */
function decodeEntities(text: string, declared?: DeclaredEntity): string {
	return text.replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z_][\w.-]*);/g, (match, body: string) =>
		body[0] === '#'
			? numericReference(match, body)
			: (PREDEFINED_ENTITIES.get(body) ?? declared?.(body) ?? match),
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
 * charged. `declared` answers the document's own entities.
 */
export function parseXmlAttributes(
	attrText: string,
	charge: () => void = noCharge,
	declared?: DeclaredEntity,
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
		attrs[attribute.name] = decodeEntities(attribute.value, declared);
		index = attribute.next;
	}
	return attrs;
}

/** The charge of a caller that bounds nothing (see parseXmlAttributes). */
function noCharge(): void {}

function parseTag(
	content: string,
	charge: () => void,
	declared: DeclaredEntity,
): { tag: string; attrs: Record<string, string> } {
	const trimmed = content.trim();
	const spaceIdx = trimmed.search(/\s/);
	const tag = spaceIdx === -1 ? trimmed : trimmed.slice(0, spaceIdx);
	const attrs =
		spaceIdx === -1 ? {} : parseXmlAttributes(trimmed.slice(spaceIdx), charge, declared);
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
 * Where the markup opening at `from` meets one of `stops` outside a quoted value — XML allows
 * a raw '>' in one (RDA-1665); -1 when it never does. A quote that never closes is read as an
 * ordinary character. Linear: no quote of that kind follows, so each kind fails at most once
 * in the document.
 */
function unquotedIndex(text: string, from: number, stops: string): number {
	for (let index = from; index < text.length; index += 1) {
		const char = text.charAt(index);
		if (stops.includes(char)) return index;
		if (char === '"' || char === "'") {
			const close = text.indexOf(char, index + 1);
			if (close !== -1) index = close;
		}
	}
	return -1;
}

const CDATA_OPEN = '<![CDATA[';
const CDATA_CLOSE = ']]>';
const DOCTYPE_OPEN = '<!DOCTYPE';
const ENTITY_OPEN = '<!ENTITY';

/**
 * THE DOCTYPE, read as ONE unit (RDA-1665, RDA-1681): its internal subset used to end it at
 * the first inner '>', which left a stray ']>' and lost the entities it declares, so
 * `rdf:resource="&nm;emerita"` named a page of the document's own site. Returns its end.
 */
function readDoctype(text: string, from: number, state: ReaderState): number {
	const stop = unquotedIndex(text, from, '[>');
	if (stop === -1) return text.length;
	if (text.charAt(stop) === '>') return stop + 1;
	const subsetEnd = readInternalSubset(text, stop + 1, state);
	const close = text.indexOf('>', subsetEnd);
	return close === -1 ? text.length : close + 1;
}

/** Read the declarations of an internal subset from `from` to its ']'; returns that position. */
function readInternalSubset(text: string, from: number, state: ReaderState): number {
	let index = from;
	while (index < text.length && text.charAt(index) !== ']') {
		index = text.charAt(index) === '<' ? subsetMarkup(text, index, state) : index + 1;
	}
	return index;
}

/** One declaration, comment or processing instruction of the subset at `at`; returns its end. */
function subsetMarkup(text: string, at: number, state: ReaderState): number {
	if (text.startsWith('<!--', at) || text.startsWith('<?', at)) return skippedMarkupEnd(text, at);
	const end = unquotedIndex(text, at, '>');
	if (end === -1) return text.length;
	if (text.startsWith(ENTITY_OPEN, at)) {
		declareEntity(text.slice(at + ENTITY_OPEN.length, end), state);
	}
	return end + 1;
}

/**
 * `name "text"` → a declared entity; the first declaration of a name holds, as in XML. A
 * parameter entity (`% name`) or an external one (`name SYSTEM "…"`) declares nothing here:
 * the reader never fetches. References to entities declared before it are expanded now, so
 * an expansion is never read again (and `charge`d, so no document grows without bound).
 */
function declareEntity(declaration: string, state: ReaderState): void {
	const start = skipWhitespace(declaration, 0);
	const nameEnd = nameRunEnd(declaration, start);
	const name = declaration.slice(start, nameEnd);
	const quoted = quotedValue(declaration, skipWhitespace(declaration, nameEnd));
	if (name === '' || quoted === null || state.entities.has(name)) return;
	state.entities.set(name, decodeEntities(quoted.value, state.declared));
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

/**
 * Most characters the document's own entities may expand to (RDA-1681): the size of the
 * largest document the RDF door reads, so entities never more than double it. Past it:
 * `tool.rdf_graph_too_large`, bound `entities`.
 */
const XML_MAX_EXPANDED_CHARS = 20 * 1024 * 1024;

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
	/** The entities the DOCTYPE declares, and the lookup that charges their expansion. */
	readonly entities: Map<string, string>;
	readonly declared: DeclaredEntity;
	nodes: number;
	attributes: number;
	expandedChars: number;
	/** The stack length of the open `rdf:parseType="Literal"` element; 0 when none is open. */
	literalAt: number;
}

function readerTooLarge(
	bound: 'nodes' | 'attributes' | 'depth' | 'entities',
	limit: number,
): DedaloError {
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

/** A declared entity's text, its length charged to the expansion budget. */
function expandedEntity(state: ReaderState, name: string): string | undefined {
	const value = state.entities.get(name);
	if (value === undefined) return undefined;
	state.expandedChars += value.length;
	if (state.expandedChars > XML_MAX_EXPANDED_CHARS) {
		throw readerTooLarge('entities', XML_MAX_EXPANDED_CHARS);
	}
	return value;
}

/** Append one node to the innermost open element, counting it against the bound. */
function appendNode(state: ReaderState, node: XmlNode | string): void {
	if (state.nodes >= state.maxNodes) throw readerTooLarge('nodes', state.maxNodes);
	state.nodes += 1;
	(state.stack.at(-1) ?? state.root).children.push(node);
}

/**
 * Append character data as written. One text split by a comment, a processing instruction or
 * a CDATA section is ONE run: joined to the previous one, never a second node (RDA-1682). A
 * blank run that starts a text is dropped (the indentation between elements), except inside
 * an XML literal, where every blank is content.
 */
function appendText(state: ReaderState, text: string): void {
	const { children } = state.stack.at(-1) ?? state.root;
	const last = children.at(-1);
	if (typeof last === 'string') {
		children[children.length - 1] = last + text;
		return;
	}
	if (text !== '' && (state.literalAt > 0 || text.trim() !== '')) appendNode(state, text);
}

/** Whether an element holds an XML literal: `rdf:parseType` with any value but the two others. */
function opensLiteral(node: XmlNode): boolean {
	const name = Object.keys(node.attrs).find((attr) => attr.endsWith(':parseType'));
	if (name === undefined) return false;
	return !['Resource', 'Collection'].includes(node.attrs[name] as string);
}

/** Open an element: it becomes the innermost one, and an XML literal's content starts with it. */
function pushElement(state: ReaderState, node: XmlNode): void {
	state.stack.push(node);
	if (state.literalAt === 0 && opensLiteral(node)) state.literalAt = state.stack.length;
}

/** Close the innermost element; outside an XML literal its texts lose their outer blanks. */
function popElement(state: ReaderState): void {
	if (state.literalAt === 0) trimTexts(state.stack.at(-1) as XmlNode);
	if (state.literalAt === state.stack.length) state.literalAt = 0;
	state.stack.pop();
}

function trimTexts(node: XmlNode): void {
	node.children.forEach((child, index) => {
		if (typeof child === 'string') node.children[index] = child.trim();
	});
}

/** Apply the tag `<…>` spanning [i, end]: a close pops, an open pushes, a self-closing one only appends. */
function applyTag(text: string, i: number, end: number, state: ReaderState): void {
	if (text[i + 1] === '/') {
		if (state.stack.length > 1) popElement(state);
		return;
	}
	let inner = text.slice(i + 1, end);
	const selfClose = inner.trimEnd().endsWith('/');
	if (selfClose) inner = inner.trimEnd().slice(0, -1);
	const { tag, attrs } = parseTag(inner, () => chargeAttribute(state), state.declared);
	const node: XmlNode = { tag, attrs, children: [] };
	appendNode(state, node);
	if (selfClose) return;
	// the stack holds the synthetic root too: its length is the new element's depth
	if (state.stack.length > state.maxDepth) throw readerTooLarge('depth', state.maxDepth);
	pushElement(state, node);
}

/** Append the text run starting at `i`, entities decoded; returns its end. */
function applyText(text: string, i: number, state: ReaderState): number {
	const next = text.indexOf('<', i);
	const end = next === -1 ? text.length : next;
	appendText(state, decodeEntities(text.slice(i, end), state.declared));
	return end;
}

/** Append a CDATA section's content as written (RDA-1665); returns its end. */
function applyCdata(text: string, i: number, state: ReaderState): number {
	const close = text.indexOf(CDATA_CLOSE, i);
	const end = close === -1 ? text.length : close;
	appendText(state, text.slice(i + CDATA_OPEN.length, end));
	return end + CDATA_CLOSE.length;
}

/** Read the markup at `i` that is no tag; returns its end, or -1 when `i` opens a tag. */
function applyDeclaration(text: string, i: number, state: ReaderState): number {
	if (text.startsWith(CDATA_OPEN, i)) return applyCdata(text, i, state);
	if (text.startsWith(DOCTYPE_OPEN, i)) return readDoctype(text, i, state);
	return skippedMarkupEnd(text, i);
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
		const read = applyDeclaration(text, i, state);
		if (read !== -1) {
			i = read;
			continue;
		}
		const end = unquotedIndex(text, i, '>');
		if (end === -1) break;
		applyTag(text, i, end, state);
		i = end + 1;
	}
	// a truncated document leaves elements open: their texts are settled as the closed ones'
	state.stack.forEach(trimTexts);
	return state.root;
}

function readerState(bounds: XmlBounds): ReaderState {
	const root: XmlNode = { tag: '#root', attrs: {}, children: [] };
	const state: ReaderState = {
		root,
		stack: [root],
		maxNodes: bounds.maxNodes ?? XML_MAX_NODES,
		maxAttributes: bounds.maxAttributes ?? XML_MAX_ATTRIBUTES,
		maxDepth: bounds.maxDepth ?? XML_MAX_DEPTH,
		entities: new Map(),
		declared: (name) => expandedEntity(state, name),
		nodes: 0,
		attributes: 0,
		expandedChars: 0,
		literalAt: 0,
	};
	return state;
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

/** A property element: its `rdf:resource`, else its first text child, trimmed, as a literal. */
function rdfProperty(prop: XmlNode): RdfProperty {
	const resource = prop.attrs['rdf:resource'] ?? null;
	const text = prop.children.find((c): c is string => typeof c === 'string' && c.trim() !== '');
	const literal = text?.trim() ?? null;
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
