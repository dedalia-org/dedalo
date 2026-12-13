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
 * Pure: no I/O, no module state; a selection never mutates the parsed tree except `remove`
 * (used on a `clone`, as the parsers do).
 *
 * ── THE PAGE IS BOUNDED AT LOAD (RCY-015 / RCY-016, RC delta re-audit 2026-12-13) ──────────
 * THE CLASS: a parser walking a page whose elements NEST. "For every match, search its
 * subtree / read its text" costs the subtree once per enclosing match, so nested markup turns
 * a linear-looking parser quadratic: 270 KB of `<record>` nested in `<record>` held the one
 * Bun event loop for minutes (bibliography preview_html), 128 KB of nested `<i>` under a biddr
 * `.lot-bidding` for ~190 s (numisdata preview_html) — and preview_url reads REMOTE pages of
 * up to 20 MiB the same way. A worker heap cap is no answer (Bun ignores
 * `resourceLimits.maxOldGenerationSizeMb`, measured: 15 GB RSS); the bound is the page's own
 * WEIGHT, taken before the walk. Three bounds, all in this one door every parser loads through:
 *
 *  1. NODES (`DEDALO_HARVEST_HTML_MAX_NODES`) and 2. DEPTH (`DEDALO_HARVEST_HTML_MAX_DEPTH`):
 *     counted WHILE the parser builds the tree (the tree adapter / DOM handler throws at the
 *     first node past a bound, so a hostile page is never materialized whole — and the
 *     parse5 tree-construction steps that scan the open-element stack stay O(depth)), then
 *     verified exactly on the finished tree in the one measuring walk below.
 *  3. WORK (`DEDALO_HARVEST_HTML_WORK_FACTOR`): one budget per loaded page, `factor × nodes`
 *     node visits and `factor × characters` of text. `find` charges the subtree it searches,
 *     `text`/`html` the characters they produce, `clone` what it copies — each BEFORE the
 *     work, from sizes the measuring walk took once — and the selector engine itself pays per
 *     step: css-select runs on a CHARGING adapter (every parent / children / siblings move it
 *     makes while matching costs its nodes), because matching is not linear on its own (a
 *     plain descendant combinator re-walks the ancestors per candidate, ~depth^steps). So
 *     the work any parser does on one page is bounded by `factor × (nodes, characters)`:
 *     a pattern that re-reads nested subtrees, or a selector whose matching explodes on
 *     nested markup, is refused at a bounded cost instead of stalling the process.
 *
 * Past any bound the load / call throws `request.invalid_options` with a public sentence (the
 * operator reads WHY the page was refused) and the bound + limit in the log-only message;
 * nothing partial is returned. A legitimate page sits far below every bound (a real catalogue
 * page is a few thousand elements, under 40 deep, and its parser reads each part a handful of
 * times); an installation that needs more raises the key the message names.
 *
 * The parsers keep their OWN walks linear too (the bounds are the class's floor, not an excuse):
 * a list of cards/records is read through `outermost()` (a card nested inside a card is not a
 * second lot), and `findWhereText` finds a short label in one pass instead of re-reading every
 * element's text. `find` itself searches the outermost of its contexts once — identical
 * results, no subtree walked twice in one call.
 *
 * Gate: test/unit/harvest_html_bounds_native.test.ts.
 */

import { type Options as SelectOptions, selectAll, is as selectorMatches } from 'css-select';
import {
	type AnyNode,
	type ChildNode,
	cloneNode,
	Document,
	DomHandler,
	type DomHandlerOptions,
	type Element,
	hasChildren,
	isDocument,
	isTag,
	isText,
} from 'domhandler';
import * as DomUtils from 'domutils';
import { nextElementSibling, removeElement, uniqueSort } from 'domutils';
import { Parser as XmlParser } from 'htmlparser2';
import { parse, serialize } from 'parse5';
import { adapter } from 'parse5-htmlparser2-tree-adapter';
import { config } from '../../config/config.ts';
import { DedaloError } from '../errors/dedalo_error.ts';

// ---------------------------------------------------------------------------
// THE BOUNDS — read from the configuration catalog (src/config/catalog/ops.ts).
// ---------------------------------------------------------------------------

/** The configured bounds: nodes and depth per page, and the work factor. */
export function harvestHtmlBounds(): ResolvedBounds {
	return {
		/** Most nodes (elements, text runs, comments) one loaded page may hold. */
		maxNodes: config.ops.harvestHtmlMaxNodes,
		/** Deepest element nesting one loaded page may have (the document is level 0). */
		maxDepth: config.ops.harvestHtmlMaxDepth,
		/** One page's work budget: this many node visits per node, characters per character. */
		workFactor: config.ops.harvestHtmlWorkFactor,
	};
}

/** Per-load overrides of the bounds (a gate times a parser under small caps). */
export interface HtmlBounds {
	readonly maxNodes?: number;
	readonly maxDepth?: number;
	readonly workFactor?: number;
}

export interface ResolvedBounds {
	readonly maxNodes: number;
	readonly maxDepth: number;
	readonly workFactor: number;
}

function resolveBounds(bounds: HtmlBounds): ResolvedBounds {
	const configured = harvestHtmlBounds();
	return {
		maxNodes: bounds.maxNodes ?? configured.maxNodes,
		maxDepth: bounds.maxDepth ?? configured.maxDepth,
		workFactor: bounds.workFactor ?? configured.workFactor,
	};
}

/** Which bound a refused page broke. */
export type HtmlBound = 'nodes' | 'depth' | 'work';

const BOUND_KEYS: Readonly<Record<HtmlBound, string>> = {
	nodes: 'DEDALO_HARVEST_HTML_MAX_NODES',
	depth: 'DEDALO_HARVEST_HTML_MAX_DEPTH',
	work: 'DEDALO_HARVEST_HTML_WORK_FACTOR',
};

/** The sentence the operator reads for each bound (the wire's publicMessage). */
function publicSentence(bound: HtmlBound, limit: number): string {
	if (bound === 'nodes') {
		return `The page has more than ${limit} elements, too many to read. Use a single, smaller page.`;
	}
	if (bound === 'depth') {
		return `The page nests its elements more than ${limit} levels deep, too deep to read.`;
	}
	return 'The page is too complex to read: its elements repeat inside one another.';
}

/** THE refusal: typed, public sentence, bound + limit + key in the log-only message. */
export function htmlTooComplex(bound: HtmlBound, limit: number): DedaloError {
	return new DedaloError('request.invalid_options', {
		message: `harvested page refused: over its ${bound} bound (${limit}) — raise ${BOUND_KEYS[bound]} if the page is legitimate`,
		publicMessage: publicSentence(bound, limit),
		coordinates: { bound, limit },
	});
}

// ---------------------------------------------------------------------------
// BOUNDING THE PARSE — the tree is counted while it is built.
// ---------------------------------------------------------------------------

/** Nodes created so far by one parse. */
interface ParseTally {
	nodes: number;
}

function countNode(tally: ParseTally, bounds: ResolvedBounds): void {
	tally.nodes += 1;
	if (tally.nodes > bounds.maxNodes) throw htmlTooComplex('nodes', bounds.maxNodes);
}

/** Is `node` a container whose depth is bounded (an element or a template's content)? */
function isContainer(node: AnyNode): boolean {
	return isTag(node) || isDocument(node);
}

/**
 * The parse5 tree adapter, counting every node it creates and refusing an element deeper
 * than the bound at the moment it is attached. Depth rides a per-parse map (parent depth + 1;
 * the document is 0). A <template>'s content fragment is not in the map: parse5 hands the
 * fragment over (setTemplateContent) BEFORE the template itself is attached, so its depth is
 * read through its template at the moment a child is attached to it (template depth + 1) —
 * recorded at hand-over it would be 1 whatever the nesting, and nested templates would never
 * be refused during the parse. A subtree MOVED by the adoption agency keeps its descendants'
 * recorded depths — the exact depth is re-checked on the finished tree (measureTree).
 */
function boundedHtmlAdapter(bounds: ResolvedBounds, tally: ParseTally): typeof adapter {
	const depthOf = new Map<AnyNode, number>();
	const containerDepth = (parent: AnyNode): number => {
		const template = isDocument(parent) ? parent.parent : null;
		if (template === null) return depthOf.get(parent) ?? 0;
		return (depthOf.get(template) ?? 0) + 1;
	};
	const attach = (parent: AnyNode, node: AnyNode): void => {
		if (!isTag(node)) return;
		const depth = containerDepth(parent) + 1;
		if (depth > bounds.maxDepth) throw htmlTooComplex('depth', bounds.maxDepth);
		depthOf.set(node, depth);
	};
	const lastIsText = (nodes: readonly AnyNode[]): boolean => {
		const last = nodes.at(-1);
		return last !== undefined && isText(last);
	};
	return {
		...adapter,
		createElement(tagName, namespaceURI, attrs) {
			countNode(tally, bounds);
			return adapter.createElement(tagName, namespaceURI, attrs);
		},
		createCommentNode(data) {
			countNode(tally, bounds);
			return adapter.createCommentNode(data);
		},
		appendChild(parentNode, newNode) {
			attach(parentNode, newNode);
			adapter.appendChild(parentNode, newNode);
		},
		insertBefore(parentNode, newNode, referenceNode) {
			attach(parentNode, newNode);
			adapter.insertBefore(parentNode, newNode, referenceNode);
		},
		insertText(parentNode, text) {
			// a run merges into a preceding text node; only a NEW text node is counted.
			if (!lastIsText(parentNode.children)) countNode(tally, bounds);
			adapter.insertText(parentNode, text);
		},
		insertTextBefore(parentNode, text, referenceNode) {
			const previous = referenceNode.prev;
			if (previous === null || !isText(previous)) countNode(tally, bounds);
			adapter.insertTextBefore(parentNode, text, referenceNode);
		},
	};
}

/**
 * The XML DOM handler, counting every node it adds and refusing an element opened past the
 * depth bound. `tagStack` holds the document too, so its length IS the new element's depth.
 */
class BoundedDomHandler extends DomHandler {
	readonly #bounds: ResolvedBounds;
	readonly #tally: ParseTally = { nodes: 0 };

	constructor(bounds: ResolvedBounds, options: DomHandlerOptions) {
		super(undefined, options);
		this.#bounds = bounds;
	}

	override onopentag(name: string, attribs: { [key: string]: string }): void {
		if (this.tagStack.length > this.#bounds.maxDepth) {
			throw htmlTooComplex('depth', this.#bounds.maxDepth);
		}
		super.onopentag(name, attribs);
	}

	protected override addNode(node: ChildNode): void {
		countNode(this.#tally, this.#bounds);
		super.addNode(node);
	}
}

// ---------------------------------------------------------------------------
// MEASURING THE TREE — one walk: exact bounds + every node's weight.
// ---------------------------------------------------------------------------

/** One node's place and weight: preorder index, subtree node count, subtree text length. */
interface NodeWeight {
	readonly pre: number;
	size: number;
	chars: number;
}

interface TreeWeights {
	readonly byNode: Map<AnyNode, NodeWeight>;
	/** Nodes under the root (the root itself not counted). */
	readonly nodes: number;
	/** Characters of the whole tree's text (what `text()` of the root returns). */
	readonly chars: number;
}

interface WalkFrame {
	readonly node: AnyNode;
	readonly depth: number;
}

/** A node's own text characters — the unit `text()` counts (comments never count). */
function ownChars(node: AnyNode): number {
	return isText(node) ? node.data.length : 0;
}

/** Push `node`'s children (reversed: popped in document order), refusing one too deep. */
function pushChildren(frame: WalkFrame, stack: WalkFrame[], bounds: ResolvedBounds): void {
	if (!hasChildren(frame.node)) return;
	const children = frame.node.children;
	const depth = frame.depth + 1;
	for (let index = children.length - 1; index >= 0; index -= 1) {
		const child = children[index] as AnyNode;
		if (depth > bounds.maxDepth && isContainer(child)) {
			throw htmlTooComplex('depth', bounds.maxDepth);
		}
		stack.push({ node: child, depth });
	}
}

/** Preorder over `root`, every node weighed (size 1, own chars), bounds enforced. */
function preorderWeights(root: AnyNode, bounds: ResolvedBounds): Map<AnyNode, NodeWeight> {
	const byNode = new Map<AnyNode, NodeWeight>();
	const stack: WalkFrame[] = [{ node: root, depth: 0 }];
	while (stack.length > 0) {
		const frame = stack.pop() as WalkFrame;
		// the root plus at most maxNodes nodes under it
		if (byNode.size > bounds.maxNodes) throw htmlTooComplex('nodes', bounds.maxNodes);
		byNode.set(frame.node, { pre: byNode.size, size: 1, chars: ownChars(frame.node) });
		pushChildren(frame, stack, bounds);
	}
	return byNode;
}

/**
 * Weigh the tree under `root`: the exact node count and depth checked against `bounds`
 * (whatever the parse-time counters saw), then each node's subtree size and text length,
 * accumulated child → parent in reverse preorder. O(nodes).
 */
function measureTree(root: AnyNode, bounds: ResolvedBounds): TreeWeights {
	const byNode = preorderWeights(root, bounds);
	const nodes = [...byNode.keys()];
	for (let index = nodes.length - 1; index > 0; index -= 1) {
		const node = nodes[index] as AnyNode;
		const parentWeight = node.parent === null ? undefined : byNode.get(node.parent);
		if (parentWeight === undefined) continue;
		const weight = byNode.get(node) as NodeWeight;
		parentWeight.size += weight.size;
		parentWeight.chars += weight.chars;
	}
	const rootWeight = byNode.get(root) as NodeWeight;
	return { byNode, nodes: rootWeight.size - 1, chars: rootWeight.chars };
}

// ---------------------------------------------------------------------------
// THE WORK BUDGET — charged before the work, from the measured weights.
// ---------------------------------------------------------------------------

interface WorkBudget {
	readonly factor: number;
	nodesLeft: number;
	charsLeft: number;
}

/**
 * The size a page's budget is computed from, at least: a parser's FIXED selector count is
 * overhead on a tiny page (fifteen page-wide selections over a ten-node GetRecord answer are
 * fifteen times its size, and harmless). Below these the budget is never what stops a page —
 * they cost microseconds; above them the factor alone decides.
 */
const WORK_FLOOR_NODES = 1024;
const WORK_FLOOR_CHARS = 16_384;

function workBudget(weights: TreeWeights, factor: number): WorkBudget {
	return {
		factor,
		nodesLeft: factor * Math.max(weights.nodes, WORK_FLOOR_NODES),
		charsLeft: factor * Math.max(weights.chars, WORK_FLOOR_CHARS),
	};
}

function chargeNodes(budget: WorkBudget, units: number): void {
	if (units > budget.nodesLeft) throw htmlTooComplex('work', budget.factor);
	budget.nodesLeft -= units;
}

function chargeChars(budget: WorkBudget, units: number): void {
	if (units > budget.charsLeft) throw htmlTooComplex('work', budget.factor);
	budget.charsLeft -= units;
}

/** The selector engine's options for one page: its parse mode and its charging adapter. */
type PageSelectOptions = SelectOptions<AnyNode, Element>;

/**
 * css-select's DOM adapter with every MOVE it makes through the tree charged to the page's
 * work budget, one unit per node it steps to (RCY-015/016 review, 2026-12-13). Matching is
 * work too: css-select 7 matches a descendant combinator with an UNCACHED ancestor walk for a
 * plain selector, so `.a .b .c d` re-walks the ancestors from every ancestor that matched a
 * step — ~depth^(combinators) per candidate. A 37.5 KB numisbids page (115 nested
 * `.left.lot` over 5000 `<a>`) cost 13.8 s through `.browsetext-top .left .lot a` with only
 * the subtree charged. Charged here, `find`, `closest`, `next`, `children(selector)` and every
 * other match pay per step, and the same budget refuses the page.
 */
function chargingAdapter(budget: WorkBudget): PageSelectOptions['adapter'] {
	const charged = <T>(units: number, value: T): T => {
		chargeNodes(budget, Math.max(units, 1));
		return value;
	};
	return {
		...DomUtils,
		isTag,
		getParent: (node) => charged(1, DomUtils.getParent(node)),
		getChildren: (node) => {
			const children = DomUtils.getChildren(node);
			return charged(children.length, children);
		},
		getSiblings: (node) => {
			const siblings = DomUtils.getSiblings(node);
			return charged(siblings.length, siblings);
		},
		prevElementSibling: (node) => charged(1, DomUtils.prevElementSibling(node)),
	} as PageSelectOptions['adapter'];
}

/** One loaded tree: how it was parsed, what it weighs, what work it has left. */
interface PageContext {
	readonly weights: TreeWeights;
	readonly budget: WorkBudget;
	/** css-select options: the parse mode and the charging adapter over `budget`. */
	readonly select: PageSelectOptions;
}

// ---------------------------------------------------------------------------
// TREE HELPERS
// ---------------------------------------------------------------------------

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

/** Is any strict ancestor of `node` in `set`? (Only reached for nodes outside the weights.) */
function hasAncestorIn(node: AnyNode, set: ReadonlySet<AnyNode>): boolean {
	for (let current = node.parent; current !== null; current = current.parent) {
		if (set.has(current)) return true;
	}
	return false;
}

/** The weights of every node, or null when any lies outside the measured tree. */
function weightsOf(nodes: readonly AnyNode[], context: PageContext): NodeWeight[] | null {
	const weights: NodeWeight[] = [];
	for (const node of nodes) {
		const weight = context.weights.byNode.get(node);
		if (weight === undefined) return null;
		weights.push(weight);
	}
	return weights;
}

/** `nodes` unique, in document order (preorder index; domutils' order for foreign nodes). */
function inDocumentOrder(nodes: readonly AnyNode[], context: PageContext): AnyNode[] {
	const weights = weightsOf(nodes, context);
	if (weights === null) return uniqueSort([...nodes]);
	const byPre = new Map<number, AnyNode>();
	nodes.forEach((node, index) => {
		byPre.set((weights[index] as NodeWeight).pre, node);
	});
	return [...byPre.keys()].sort((a, b) => a - b).map((pre) => byPre.get(pre) as AnyNode);
}

/**
 * The nodes of `nodes` that no OTHER node of `nodes` contains, in document order — one sweep
 * over preorder ranges ([pre, pre + size) is a node's subtree).
 */
function outermostOf(nodes: readonly AnyNode[], context: PageContext): AnyNode[] {
	const ordered = inDocumentOrder(nodes, context);
	if (weightsOf(ordered, context) === null) {
		const set = new Set(ordered);
		return ordered.filter((node) => !hasAncestorIn(node, set));
	}
	const kept: AnyNode[] = [];
	let coveredUntil = -1;
	for (const node of ordered) {
		const weight = context.weights.byNode.get(node) as NodeWeight;
		if (weight.pre < coveredUntil) continue;
		kept.push(node);
		coveredUntil = weight.pre + weight.size;
	}
	return kept;
}

/** Subtree nodes under `nodes` (what a search of them visits), measured or counted. */
function subtreeNodes(nodes: readonly AnyNode[], context: PageContext): number {
	let total = 0;
	for (const node of nodes) total += context.weights.byNode.get(node)?.size ?? countSubtree(node);
	return total;
}

/** Text characters under `nodes` (what `text()` of them returns), measured or counted. */
function subtreeChars(nodes: readonly AnyNode[], context: PageContext): number {
	let total = 0;
	for (const node of nodes)
		total += context.weights.byNode.get(node)?.chars ?? textOf([node]).length;
	return total;
}

/** Nodes of a subtree outside the measured tree (a foreign node handed to `$`). */
function countSubtree(node: AnyNode): number {
	let total = 1;
	if (hasChildren(node)) for (const child of node.children) total += countSubtree(child);
	return total;
}

/** A search's contexts and the context nodes it must not return (see `find`). */
interface SearchScope {
	/** The outermost elements to search under, in document order. */
	readonly roots: Element[];
	/** Selection elements no other selection element contains — never a result. */
	readonly excluded: ReadonlySet<AnyNode>;
}

/**
 * css-select matches a context element ITSELF as well as its descendants, and skips a
 * document node given as a context: a document becomes its top-level elements (real
 * candidates — they ARE its descendants); a selection element is excluded from the result
 * unless ANOTHER selection element contains it (a nested `.x` is a descendant of the outer
 * `.x`). Only the OUTERMOST roots are searched: a nested root's subtree is inside its
 * ancestor's, so the result is the same and no subtree is walked twice.
 */
function searchScope(nodes: readonly AnyNode[], context: PageContext): SearchScope {
	const own = nodes.filter(isTag);
	const fromDocuments = nodes.filter(isDocument).flatMap(elementChildren);
	return {
		roots: outermostOf([...own, ...fromDocuments], context).filter(isTag),
		excluded: new Set(outermostOf(own, context)),
	};
}

/** A text if it is at most `maxChars` long, else null (too long for a label). */
function shortText(text: string, maxChars: number): string | null {
	return text.length <= maxChars ? text : null;
}

/** The short text of a container: its children's, concatenated, or null past `maxChars`. */
function joinedShortText(
	node: AnyNode,
	texts: ReadonlyMap<AnyNode, string | null>,
	maxChars: number,
): string | null {
	if (!hasChildren(node)) return '';
	let joined = '';
	for (const child of node.children) {
		const part = texts.get(child);
		if (part === null || part === undefined) return null;
		joined += part;
		if (joined.length > maxChars) return null;
	}
	return joined;
}

/**
 * Preorder of the subtree under `root`, root first. Iterative (the depth is bounded, but a
 * recursion is not needed to walk it).
 */
function preorder(root: AnyNode): AnyNode[] {
	const order: AnyNode[] = [];
	const stack: AnyNode[] = [root];
	while (stack.length > 0) {
		const node = stack.pop() as AnyNode;
		order.push(node);
		if (!hasChildren(node)) continue;
		for (let index = node.children.length - 1; index >= 0; index -= 1) {
			stack.push(node.children[index] as AnyNode);
		}
	}
	return order;
}

/**
 * Every node of `order` (a subtree's preorder) mapped to its whole text when that text is at
 * most `maxChars` long, else null — children before parents (reverse preorder), so each
 * node's text is built once from its children's: O(nodes × maxChars), whatever the nesting.
 */
function shortTexts(order: readonly AnyNode[], maxChars: number): Map<AnyNode, string | null> {
	const texts = new Map<AnyNode, string | null>();
	for (let index = order.length - 1; index >= 0; index -= 1) {
		const node = order[index] as AnyNode;
		const text = isText(node)
			? shortText(node.data, maxChars)
			: joinedShortText(node, texts, maxChars);
		texts.set(node, text);
	}
	return texts;
}

/**
 * The elements under `root` (in document order, the scope's excluded contexts left out) whose
 * whole text is at most `maxChars` long and passes `test` — one pass (see shortTexts).
 */
function elementsWhereText(
	root: AnyNode,
	scope: SearchScope,
	test: (text: string) => boolean,
	maxChars: number,
): AnyNode[] {
	const order = preorder(root);
	const texts = shortTexts(order, maxChars);
	return order.filter((node) => {
		if (!isTag(node) || scope.excluded.has(node)) return false;
		const text = texts.get(node);
		return typeof text === 'string' && test(text);
	});
}

// ---------------------------------------------------------------------------
// THE SELECTION
// ---------------------------------------------------------------------------

/** `$(…)`: a selector over the whole document, or a node / nodes wrapped as a selection. */
export interface HtmlQuery {
	(target: string | AnyNode | readonly AnyNode[]): HtmlSelection;
	/** The document itself (its `text()` is the whole page's text). */
	root(): HtmlSelection;
}

/** A set of nodes from one parsed document, in document order. */
export class HtmlSelection {
	readonly #nodes: readonly AnyNode[];
	readonly #context: PageContext;

	constructor(nodes: readonly AnyNode[], context: PageContext) {
		this.#nodes = nodes;
		this.#context = context;
	}

	get length(): number {
		return this.#nodes.length;
	}

	/** The nodes, in order (a copy). */
	toArray(): AnyNode[] {
		return [...this.#nodes];
	}

	#make(nodes: readonly AnyNode[]): HtmlSelection {
		return new HtmlSelection(nodes, this.#context);
	}

	#elements(): Element[] {
		return this.#nodes.filter(isTag);
	}

	/**
	 * Descendants matching `selector` — never a context node itself; unique, document order.
	 * Charges the subtree it searches (each node once) against the page's work budget.
	 */
	find(selector: string): HtmlSelection {
		const scope = searchScope(this.#nodes, this.#context);
		if (scope.roots.length === 0) return this.#make([]);
		chargeNodes(this.#context.budget, subtreeNodes(scope.roots, this.#context));
		const found = selectAll(selector, scope.roots, this.#context.select);
		return this.#make(
			inDocumentOrder(
				found.filter((node) => !scope.excluded.has(node)),
				this.#context,
			),
		);
	}

	/**
	 * Descendant ELEMENTS whose whole text is at most `maxChars` characters and passes `test`,
	 * in document order (the same scope as `find`). An element with a longer text never
	 * matches — this reads a short LABEL ("Estimate"), not a block. One pass: each node's text
	 * is built once from its children's, so nested markup costs nodes × maxChars at most,
	 * where `find('*').filter(text)` re-read every subtree once per ancestor.
	 */
	findWhereText(test: (text: string) => boolean, maxChars: number): HtmlSelection {
		const scope = searchScope(this.#nodes, this.#context);
		chargeNodes(this.#context.budget, subtreeNodes(scope.roots, this.#context));
		return this.#make(
			scope.roots.flatMap((root) => elementsWhereText(root, scope, test, maxChars)),
		);
	}

	/**
	 * The nodes no OTHER node of this selection contains, in document order. A list of cards
	 * or records is read through it: a card nested inside a card is not a second lot, and
	 * walking each nested one would re-read the same subtree once per enclosing card.
	 */
	outermost(): HtmlSelection {
		return this.#make(outermostOf(this.#nodes, this.#context));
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
		return this.#make(inDocumentOrder([...parents], this.#context));
	}

	/** Each element's NEXT element sibling, kept only when it matches `selector` (if given). */
	next(selector?: string): HtmlSelection {
		const siblings: Element[] = [];
		for (const element of this.#elements()) {
			const sibling = nextElementSibling(element);
			if (sibling !== null && this.#matches(sibling, selector)) siblings.push(sibling);
		}
		return this.#make(inDocumentOrder(siblings, this.#context));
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
			const match = this.#closestOne(element, selector);
			if (match !== null) found.add(match);
		}
		return this.#make(inDocumentOrder([...found], this.#context));
	}

	#closestOne(element: Element, selector: string): AnyNode | null {
		let current: AnyNode | null = element;
		while (current !== null && isTag(current)) {
			if (this.#matches(current, selector)) return current;
			current = current.parent;
		}
		return null;
	}

	#matches(element: Element, selector: string | undefined): boolean {
		return selector === undefined || selectorMatches(element, selector, this.#context.select);
	}

	/** The text of every node, concatenated (comments excluded). Charged before it is read. */
	text(): string {
		chargeChars(this.#context.budget, subtreeChars(this.#nodes, this.#context));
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
		if (!hasChildren(node)) return '';
		chargeNodes(this.#context.budget, subtreeNodes([node], this.#context));
		chargeChars(this.#context.budget, subtreeChars([node], this.#context));
		return serialize(node as never, { treeAdapter: adapter });
	}

	/**
	 * A deep copy, detached from the page (under its own document): edit it freely. The copy
	 * is charged to the page's budget and weighed for the selections made on it.
	 */
	clone(): HtmlSelection {
		chargeNodes(this.#context.budget, subtreeNodes(this.#nodes, this.#context));
		const copies = this.#nodes.map((node) => cloneNode(node, true));
		const holder = new Document(copies);
		for (const copy of copies) copy.parent = holder;
		const weights = measureTree(holder, {
			maxNodes: Number.POSITIVE_INFINITY,
			maxDepth: Number.POSITIVE_INFINITY,
			workFactor: this.#context.budget.factor,
		});
		return new HtmlSelection(copies, { ...this.#context, weights });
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

function queryOver(document: Document, xmlMode: boolean, bounds: ResolvedBounds): HtmlQuery {
	const weights = measureTree(document, bounds);
	const budget = workBudget(weights, bounds.workFactor);
	const context: PageContext = {
		weights,
		budget,
		select: { xmlMode, adapter: chargingAdapter(budget) },
	};
	const rootSelection = new HtmlSelection([document], context);
	const query = ((target: string | AnyNode | readonly AnyNode[]) => {
		if (typeof target === 'string') return rootSelection.find(target);
		return new HtmlSelection(Array.isArray(target) ? target : [target as AnyNode], context);
	}) as HtmlQuery;
	query.root = () => rootSelection;
	return query;
}

/**
 * Parse an HTML page the way a browser does (parse5, scripting on) and query it. Throws
 * `request.invalid_options` (public sentence) for a page past the node / depth bound —
 * counted while the tree is built — and later, from a selection, past its work budget.
 */
export function loadHtml(html: string, bounds: HtmlBounds = {}): HtmlQuery {
	const resolved = resolveBounds(bounds);
	const treeAdapter = boundedHtmlAdapter(resolved, { nodes: 0 });
	const document = parse(html, { treeAdapter, scriptingEnabled: true }) as Document;
	return queryOver(document, false, resolved);
}

/** Parse an XML document (case-sensitive names, entities decoded) and query it — bounded alike. */
export function loadXml(xml: string, bounds: HtmlBounds = {}): HtmlQuery {
	const resolved = resolveBounds(bounds);
	const options = { xmlMode: true, decodeEntities: true };
	const handler = new BoundedDomHandler(resolved, options);
	new XmlParser(handler, options).end(xml);
	return queryOver(handler.root, true, resolved);
}
