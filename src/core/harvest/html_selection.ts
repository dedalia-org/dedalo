/**
 * READING A HARVESTED PAGE: parse once, select by CSS, read text and attributes.
 *
 * The acquisition tools' source parsers (tools/tool_numisdata_acquisition,
 * tools/tool_bibliography_acquisition) read third-party auction and journal pages that
 * arrived through the harvesting door (harvest.ts). They used to do it with cheerio, whose
 * selector engine pinned `css-what@6` — a line with no fix for three advisories (fixed only
 * in css-what 8.1.0, which no cheerio release accepts). This module is the small, typed
 * query layer those parsers need, built from the same parts cheerio wraps, current majors:
 *
 *   - HTML: `parse5` (the WHATWG tree-construction algorithm — the tree a browser builds,
 *     implied <tbody>, misnested tags repaired) through `parse5-htmlparser2-tree-adapter`,
 *     exactly the parse `cheerio.load(html)` did, so a selector sees the same tree;
 *   - XML (OAI-PMH): `htmlparser2` in xmlMode — what `cheerio.load(xml, { xmlMode: true })`
 *     did; tag names stay case-sensitive and `dc\:title` selects the prefixed element;
 *   - selectors: `css-select` 7 (css-what 8.1.0); inner HTML: parse5's own serializer.
 *
 * ONE known output difference from cheerio, deliberate: parse5 8 serializes a raw `<` / `>`
 * inside an attribute value as `&lt;` / `&gt;` (the current WHATWG serialization rule, an mXSS
 * hardening); cheerio's bundled parse5 7 wrote them raw. Only broken markup carries such a value.
 *
 * The surface is the jQuery-shaped slice the parsers use and nothing more. Its semantics
 * follow cheerio's (each is stated where it is not obvious): `find` searches DESCENDANTS
 * (never the context itself); `parent` never yields the document; `text` concatenates every
 * matched node's text, comments excluded; `attr` and `html` read the FIRST element.
 * Pure: no I/O, no state; a selection never mutates the parsed tree except `remove`
 * (used on a `clone`, as the parsers do).
 */

import { selectAll, is as selectorMatches } from 'css-select';
import {
	type AnyNode,
	cloneNode,
	Document,
	type Element,
	hasChildren,
	isDocument,
	isTag,
	isText,
} from 'domhandler';
import { nextElementSibling, removeElement, uniqueSort } from 'domutils';
import { parseDocument } from 'htmlparser2';
import { parse, serialize } from 'parse5';
import { adapter } from 'parse5-htmlparser2-tree-adapter';

/** How the document was parsed — it decides selector case-sensitivity. */
interface SelectionMode {
	readonly xmlMode: boolean;
}

/** `$(…)`: a selector over the whole document, or a node / nodes wrapped as a selection. */
export interface HtmlQuery {
	(target: string | AnyNode | readonly AnyNode[]): HtmlSelection;
	/** The document itself (its `text()` is the whole page's text). */
	root(): HtmlSelection;
}

/**
 * Concatenated text of `nodes`: text nodes' data, descending into every node with children
 * (a comment has none, so its content never counts; CDATA's does).
 */
function textOf(nodes: readonly AnyNode[]): string {
	let text = '';
	for (const node of nodes) {
		if (isText(node)) text += node.data;
		else if (hasChildren(node)) text += textOf(node.children);
	}
	return text;
}

/** Element children only (no text, comment or directive nodes). */
function elementChildren(node: AnyNode): Element[] {
	return hasChildren(node) ? node.children.filter(isTag) : [];
}

/** Is any strict ancestor of `node` in `set`? */
function hasAncestorIn(node: AnyNode, set: ReadonlySet<AnyNode>): boolean {
	for (let current = node.parent; current !== null; current = current.parent) {
		if (set.has(current)) return true;
	}
	return false;
}

/** A set of nodes from one parsed document, in document order. */
export class HtmlSelection {
	readonly #nodes: readonly AnyNode[];
	readonly #mode: SelectionMode;

	constructor(nodes: readonly AnyNode[], mode: SelectionMode) {
		this.#nodes = nodes;
		this.#mode = mode;
	}

	get length(): number {
		return this.#nodes.length;
	}

	/** The nodes, in order (a copy). */
	toArray(): AnyNode[] {
		return [...this.#nodes];
	}

	#make(nodes: readonly AnyNode[]): HtmlSelection {
		return new HtmlSelection(nodes, this.#mode);
	}

	#elements(): Element[] {
		return this.#nodes.filter(isTag);
	}

	/** Descendants matching `selector` — never a context node itself; unique, document order. */
	find(selector: string): HtmlSelection {
		// css-select matches a context element ITSELF as well as its descendants, and skips a
		// document node given in a context list: a document becomes its top-level elements (real
		// candidates — they ARE its descendants); an element context is dropped from the result
		// unless ANOTHER context contains it (a nested `.x` is a descendant of the outer `.x`).
		const own = new Set<AnyNode>();
		const contexts: Element[] = [];
		for (const node of this.#nodes) {
			if (isDocument(node)) contexts.push(...elementChildren(node));
			else if (isTag(node)) {
				own.add(node);
				contexts.push(node);
			}
		}
		if (contexts.length === 0) return this.#make([]);
		const found = selectAll(selector, contexts, { xmlMode: this.#mode.xmlMode });
		return this.#make(
			uniqueSort(found.filter((node) => !own.has(node) || hasAncestorIn(node, own))),
		);
	}

	first(): HtmlSelection {
		return this.eq(0);
	}

	last(): HtmlSelection {
		return this.eq(this.#nodes.length - 1);
	}

	/** The node at `index` (empty when out of range). */
	eq(index: number): HtmlSelection {
		const node = index >= 0 ? this.#nodes[index] : undefined;
		return this.#make(node === undefined ? [] : [node]);
	}

	/** The nodes for which `keep(index, node)` is true. */
	filter(keep: (index: number, node: AnyNode) => boolean): HtmlSelection {
		return this.#make(this.#nodes.filter((node, index) => keep(index, node)));
	}

	/** Each node's parent element — never the document; unique, document order. */
	parent(): HtmlSelection {
		const parents = new Set<AnyNode>();
		for (const node of this.#nodes) {
			const parent = node.parent;
			if (parent !== null && !isDocument(parent)) parents.add(parent);
		}
		return this.#make(uniqueSort([...parents]));
	}

	/** Each element's NEXT element sibling, kept only when it matches `selector` (if given). */
	next(selector?: string): HtmlSelection {
		const siblings: Element[] = [];
		for (const element of this.#elements()) {
			const sibling = nextElementSibling(element);
			if (sibling !== null && this.#matches(sibling, selector)) siblings.push(sibling);
		}
		return this.#make(uniqueSort(siblings));
	}

	/** Each node's element children, kept only when they match `selector` (if given). */
	children(selector?: string): HtmlSelection {
		const children = this.#nodes.flatMap(elementChildren);
		return this.#make(children.filter((child) => this.#matches(child, selector)));
	}

	/** For each element: itself, else its nearest ancestor element, matching `selector`. */
	closest(selector: string): HtmlSelection {
		const found = new Set<AnyNode>();
		for (const element of this.#elements()) {
			let current: AnyNode | null = element;
			while (current !== null && isTag(current)) {
				if (this.#matches(current, selector)) {
					found.add(current);
					break;
				}
				current = current.parent;
			}
		}
		return this.#make(uniqueSort([...found]));
	}

	#matches(element: Element, selector: string | undefined): boolean {
		return (
			selector === undefined || selectorMatches(element, selector, { xmlMode: this.#mode.xmlMode })
		);
	}

	/** The text of every node, concatenated (comments excluded). */
	text(): string {
		return textOf(this.#nodes);
	}

	/** The FIRST element's attribute `name`, or undefined. */
	attr(name: string): string | undefined {
		const element = this.#elements()[0];
		return element === undefined ? undefined : element.attribs[name];
	}

	/** The FIRST node's inner HTML (parse5's serializer), or null when the selection is empty. */
	html(): string | null {
		const node = this.#nodes[0];
		if (node === undefined) return null;
		return hasChildren(node) ? serialize(node as never, { treeAdapter: adapter }) : '';
	}

	/** A deep copy, detached from the page (under its own document): edit it freely. */
	clone(): HtmlSelection {
		const copies = this.#nodes.map((node) => cloneNode(node, true));
		const holder = new Document(copies);
		for (const copy of copies) copy.parent = holder;
		return this.#make(copies);
	}

	/** Detach every node from its parent; the selection still holds them. */
	remove(): HtmlSelection {
		for (const node of this.#nodes) removeElement(node);
		return this;
	}

	/** Visit each node in order; returning `false` stops the walk. */
	each(visit: (index: number, node: AnyNode) => unknown): HtmlSelection {
		for (let index = 0; index < this.#nodes.length; index++) {
			if (visit(index, this.#nodes[index] as AnyNode) === false) break;
		}
		return this;
	}
}

function queryOver(document: Document, mode: SelectionMode): HtmlQuery {
	const rootSelection = new HtmlSelection([document], mode);
	const query = ((target: string | AnyNode | readonly AnyNode[]) => {
		if (typeof target === 'string') return rootSelection.find(target);
		return new HtmlSelection(Array.isArray(target) ? target : [target as AnyNode], mode);
	}) as HtmlQuery;
	query.root = () => rootSelection;
	return query;
}

/** Parse an HTML page the way a browser does (parse5, scripting on) and query it. */
export function loadHtml(html: string): HtmlQuery {
	const document = parse(html, { treeAdapter: adapter, scriptingEnabled: true }) as Document;
	return queryOver(document, { xmlMode: false });
}

/** Parse an XML document (case-sensitive names, entities decoded) and query it. */
export function loadXml(xml: string): HtmlQuery {
	return queryOver(parseDocument(xml, { xmlMode: true, decodeEntities: true }), {
		xmlMode: true,
	});
}
