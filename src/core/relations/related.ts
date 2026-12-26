/**
 * RELATION_RELATED ENGINE (RELATIONS_SPEC.md §6.6) — associative links with
 * directionality and the INDIRECT resolution rule: if a=b and b=c then c=a.
 *
 * Directionality (ontology properties.config_relation.relation_type_rel):
 *   dd620 UNIDIRECTIONAL  — stored links only, no inverse lookup;
 *   dd467 BIDIRECTIONAL   — one inverse hop ("who points at me");
 *   dd621 MULTIDIRECTIONAL — full graph traversal: inverse references AND the
 *         stored links of every visited node expand recursively, deduped by a
 *         visited cache that prevents cycles.
 *
 * PHP references: class.component_relation_related.php —
 * get_references_recursive :274 (the traversal; the ROOT call never re-adds
 * the root's own stored data), get_references :387 (same-section inverse
 * containment on {section_tipo, section_id, from_component_tipo}, string
 * section_ids), get_calculated_references :152 (the {value, label} wrap with
 * the show-ddo label build), get_type_rel :231.
 */

import { chargeRequestBudget } from '../api/request_budget.ts';
import { canonicalizeStoredSectionId } from '../concepts/section_id.ts';
import { DATAFRAME_RELATION_TYPE } from '../concepts/subdatum.ts';
import { memoizedReadMatrixRecord } from '../db/record_memo.ts';
import { DedaloError } from '../errors/dedalo_error.ts';
import { findRecordTable, getMatrixTableFromTipo, getNode } from '../ontology/resolver.ts';
import { countInverseReferences, findInverseReferences } from '../search/search_related.ts';
import { ddoIsAuthorized, type Principal } from '../security/permissions.ts';
import { scopeRecords } from '../security/record_scope.ts';
import { assertEmissionScoped } from '../security/scope_ledger.ts';

export const RELATED_UNIDIRECTIONAL = 'dd620';
export const RELATED_BIDIRECTIONAL = 'dd467';
export const RELATED_MULTIDIRECTIONAL = 'dd621';

/** One computed back-reference (PHP get_references output — string section_id). */
export interface RelatedReference {
	section_tipo: string;
	/**
	 * The canonical INT address (WC-2026-08-10-section-id-int-canonical). The
	 * union keeps the READ side honest: entries walked out of not-yet-swept
	 * stored bags still arrive as strings, and this graph must not corrupt one
	 * it cannot convert (an external remote id keeps its own bytes).
	 */
	section_id: number | string;
	from_component_tipo: string;
}

/** The component's directionality (PHP __construct + get_type_rel :231). */
export function getRelationTypeRel(properties: unknown): string {
	const typeRel = (properties as { config_relation?: { relation_type_rel?: unknown } } | null)
		?.config_relation?.relation_type_rel;
	return typeof typeRel === 'string' && typeRel !== '' ? typeRel : RELATED_UNIDIRECTIONAL;
}

/**
 * Records of the SAME section whose stored relation contains a locator
 * pointing at (sectionTipo, sectionId) from this component (PHP
 * get_references :387). from_component_tipo on the results is always the
 * querying component — the recursion instantiates the same component type.
 *
 * THE TREE ICON PROBE — BOUNDED (RCY-130 review, WC-2026-12-13-related-feed-bounded
 * addendum): the FIRST {@link RELATED_REFERENCES_PAGE} by section_id. Its ONE
 * caller is the tree node builder (ts_object relatedInverseReferences), which
 * runs it on EVERY node of every paint and only needs presence plus a first
 * page (the EQ/BI icon); unbounded, a hub term pointed at by thousands of
 * records materialized them all per paint.
 *
 * NEVER the graph walk's hop (RC deep audit RCZ-013): the related-graph walk,
 * the observer seed, the equivalence expansion and the export column read the
 * COMPLETE inverse hop through {@link readInverseHop} — a capped hop silently
 * narrowed every closure past 100 holders (see CLOSURE BOUNDS: a cut closure
 * is a wrong answer).
 */
export async function getReferences(
	tipo: string,
	sectionTipo: string,
	sectionId: number | string,
	options?: { scope?: NonNullable<Parameters<typeof findInverseReferences>[1]>['scope'] },
): Promise<RelatedReference[]> {
	const hits = await findInverseReferences(inverseHopFilter(tipo, sectionTipo, sectionId), {
		limit: RELATED_REFERENCES_PAGE,
		order: 'section_id',
		sectionTipos: [sectionTipo],
		...(options?.scope === undefined ? {} : { scope: options.scope }),
	});
	return hits.map((hit) => inverseHopReference(hit, tipo));
}

/**
 * The COMPLETE same-section inverse hop of one graph node — the default graph
 * IO's half (RCZ-013). Charged on the request weight budget BEFORE its query
 * (K1: the walk's IO is the work that grows with the class).
 *
 * `wall` — given only by a walk the node wall governs (MULTIDIRECTIONAL: every
 * inverse hit is expanded, so a hop wider than the wall can never belong to a
 * closure the walk accepts): the hop is read at wall + 1 and REFUSED past it —
 * before a hub's whole hit set is held — with the wall's own refusal. Without
 * it (a BIDIRECTIONAL walk: one hop, never expanded, never walled) the hop is
 * read COMPLETE, as before (review-diff 2026-12-17: refusing it there was a new
 * refusal no ruling made).
 */
async function readInverseHop(
	tipo: string,
	sectionTipo: string,
	sectionId: number | string,
	wall?: number,
): Promise<RelatedReference[]> {
	chargeRequestBudget(RELATED_HOP_UNITS, 'related.inverse_hop');
	const hits = await findInverseReferences(inverseHopFilter(tipo, sectionTipo, sectionId), {
		limit: wall === undefined ? false : wall + 1,
		order: 'section_id',
		sectionTipos: [sectionTipo],
	});
	if (wall !== undefined && hits.length > wall) {
		refuseClosure(
			`relation graph too WIDE at ${sectionTipo}/${sectionId}: one hop holds more than ${wall} nodes (component ${tipo})`,
		);
	}
	// CHARGED BY WEIGHT (owner, 2026-12-18): a hop read complete (BIDIRECTIONAL,
	// never refused by count — inverse relations stay complete) costs its rows,
	// so a hub hop spends the request's budget rather than a flat query charge;
	// before the rows are materialized as references.
	chargeInverseRows(hits.length);
	return hits.map((hit) => inverseHopReference(hit, tipo));
}

function inverseHopFilter(tipo: string, sectionTipo: string, sectionId: number | string) {
	return [{ section_tipo: sectionTipo, section_id: Number(sectionId), from_component_tipo: tipo }];
}

function inverseHopReference(
	hit: { section_tipo: string; section_id: number },
	tipo: string,
): RelatedReference {
	// Already an int out of the inverse search — emitted verbatim.
	return { section_tipo: hit.section_tipo, section_id: hit.section_id, from_component_tipo: tipo };
}

/**
 * Weight of ONE graph query (an inverse hop, a stored-bag read, a page count, a
 * scope probe) on the request budget: an indexed statement, half a relation
 * cell (RELATED_CELL_UNITS = 10 is a cell's whole resolution).
 */
export const RELATED_HOP_UNITS = 5;

/**
 * In-memory reach work (RCZ-021): nodes spliced from, or searched in, the
 * per-emission reach memo — no query, a Set lookup and a push each, so one unit
 * stands for this many nodes. The same weight prices an inverse hop's ROWS
 * (`related.inverse_rows`): each one a reference built and walked.
 */
export const RELATED_REACH_NODES_PER_UNIT = 64;

function chargeReachNodes(nodes: number): void {
	if (nodes > 0)
		chargeRequestBudget(Math.ceil(nodes / RELATED_REACH_NODES_PER_UNIT), 'related.reach');
}

/** An inverse hop's rows, at the reach weight (see readInverseHop). */
function chargeInverseRows(rows: number): void {
	if (rows > 0)
		chargeRequestBudget(Math.ceil(rows / RELATED_REACH_NODES_PER_UNIT), 'related.inverse_rows');
}

/**
 * A stored relation-column entry as the graph walk sees it (loose by design).
 * KEPT UNION: raw stored jsonb — unswept legacy string ids, plus external
 * remote ids ('001338683') that are the value and are never converted.
 */
export interface StoredRelationLink {
	section_tipo?: string;
	section_id?: number | string;
	from_component_tipo?: string;
	type?: string;
}

/**
 * The stored locators of the component at a graph node (its own data).
 *
 * Deliberately the shared full-row reader, not a narrow `relation->$key`
 * projection: with the expansion memo the walk visits each node ONCE, and the
 * measured equivalence components are ≤10 nodes (~0.4ms/visit, single-digit
 * ms per walk — review 2026-08-02), so a bespoke SQL shape in this file is
 * not worth a second confinement home. Revisit only if closure sizes grow.
 */
async function readStoredLinks(
	tipo: string,
	sectionTipo: string,
	sectionId: number | string,
	tableOf: typeof findRecordTable = getMatrixTableFromTipo,
): Promise<StoredRelationLink[]> {
	chargeRequestBudget(RELATED_HOP_UNITS, 'related.stored_hop');
	const table = await tableOf(sectionTipo);
	if (table === null) return [];
	const record = await memoizedReadMatrixRecord(table, sectionTipo, Number(sectionId), [
		'relation',
	]);
	return (
		((record?.columns.relation as Record<string, unknown[]> | null)?.[
			tipo
		] as StoredRelationLink[]) ?? []
	);
}

/**
 * Graph-access seam for the related traversal. The DEFAULT is the live DB
 * (inverse hops via matrix_relation_index, stored links via the matrix row);
 * tests inject an in-memory graph so the TRAVERSAL LAW itself (typeRel gates,
 * cycle cache, root-stored exclusion) is gated hermetically — the D3
 * observer-seed gates depend on the dd621 recursive half being irremovable
 * without a RED test, which only an injectable graph can assert without DB
 * fixtures (observer_seed_native.test.ts).
 */
export interface RelatedGraphIO {
	/** `wall`: refuse a hop wider than it (see readInverseHop); absent = the whole hop. */
	getInverse(
		tipo: string,
		sectionTipo: string,
		sectionId: number | string,
		wall?: number,
	): Promise<RelatedReference[]>;
	readStored(
		tipo: string,
		sectionTipo: string,
		sectionId: number | string,
	): Promise<StoredRelationLink[]>;
}

// Immutable function-pair default (never mutated — module_state rule satisfied).
const DB_GRAPH_IO: RelatedGraphIO = { getInverse: readInverseHop, readStored: readStoredLinks };

/**
 * CLOSURE BOUNDS (audit PERF-04). The walk is linear in QUERIES, but nothing
 * bounded its SIZE: a degenerate equivalence class — a hub every record points
 * at — expands until it has walked the section, on the request thread, inside
 * the caller's FOR UPDATE lock. The audit measured a 70,000-node closure at
 * 17.8 s (the `visited` list was scanned with `.includes`, O((V+E)^2); it is a
 * Set now, and the same walk is ~55 ms) — but 70,000 nodes of a "related"
 * graph is not a slow answer, it is a broken ontology, and answering it at all
 * is the defect.
 *
 * A breach THROWS (`engine.uncovered_scope`) and names the numbers. It never
 * truncates: a silently narrowed closure is a WRONG answer — the observer
 * equivalence-class seed would mirror a partial class and the Referencias grid
 * would drop real references, with nothing red anywhere. (The observers.ts
 * EQUIVALENCE_CLASS_WIDE counter warns and proceeds at 500 because it is a
 * SIGNAL about a class that still resolved; these are the walls behind it.)
 *
 * TWO numbers, not three, and deliberately: DEPTH is the async recursion frame
 * count and NODES is the class size. A separate cap on the RESULT length would
 * be dead code — every reference pushed is first checked against the visited
 * cache, so the result can never be longer than the node count that already has
 * a wall.
 */
const RELATED_CLOSURE_MAX_DEPTH = 2_000;
const RELATED_CLOSURE_MAX_NODES = 50_000;

/**
 * The published closure gauge — the biggest class this process has walked and
 * how many walks were refused. Registered on GET /api/v1/counters from
 * server.ts (the registerOpsGauge inversion: core/relations must not import
 * core/api). Process-wide by nature: it is a HIGH-WATER MARK, carries no user,
 * language, section or record, and a stale value only ages a number on an ops
 * page.
 */
let closureStats: { readonly maxClosureNodes: number; readonly refusals: number } = {
	maxClosureNodes: 0,
	refusals: 0,
};

/** The closure BOUNDS, published so a gate asserts against the real numbers. */
export const RELATED_CLOSURE_BOUNDS = {
	maxDepth: RELATED_CLOSURE_MAX_DEPTH,
	maxNodes: RELATED_CLOSURE_MAX_NODES,
} as const;

/** The closure gauge (ops/introspection): high-water class size + refusals. */
export function relatedClosureStats(): { max_closure_nodes: number; refusals: number } {
	return { max_closure_nodes: closureStats.maxClosureNodes, refusals: closureStats.refusals };
}

/** Reset the gauge (gates only — a high-water mark is otherwise never lowered). */
export function resetRelatedClosureStats(): void {
	closureStats = { maxClosureNodes: 0, refusals: 0 };
}

/**
 * The two walls, in ONE place: the walk body stays about the traversal, and the
 * bounds stay about the bounds (they are also the only two branches in this
 * function, which is where the complexity ratchet wants them).
 */
function assertClosureWithinBounds(
	tipo: string,
	// The node's ADDRESS as already-formatted text, not the locator: this helper
	// only names the offender in a refusal, and taking the locator would add a
	// `number | string` section_id declaration to a file the section_id int
	// tripwire (WC-2026-08-10-section-id-int-canonical) holds to a ceiling.
	address: string,
	depth: number,
	nodes: number,
): void {
	if (depth > RELATED_CLOSURE_MAX_DEPTH) {
		refuseClosure(
			`relation graph too DEEP at ${address}: depth ${depth} exceeds ${RELATED_CLOSURE_MAX_DEPTH} (component ${tipo})`,
		);
	}
	if (nodes > RELATED_CLOSURE_MAX_NODES) {
		refuseClosure(
			`relation graph too WIDE from ${address}: more than ${RELATED_CLOSURE_MAX_NODES} nodes in one closure (component ${tipo})`,
		);
	}
}

/**
 * Raise the high-water mark — from the ROOT frame only, whose `expanded` set is
 * the whole closure. A helper rather than two inline conditions so the walk body
 * keeps its decisions about the traversal (and its complexity budget with them).
 */
function publishClosureSize(recursion: boolean, nodes: number): void {
	if (recursion || nodes <= closureStats.maxClosureNodes) return;
	closureStats = { maxClosureNodes: nodes, refusals: closureStats.refusals };
}

function refuseClosure(message: string): never {
	closureStats = {
		maxClosureNodes: closureStats.maxClosureNodes,
		refusals: closureStats.refusals + 1,
	};
	throw new DedaloError('engine.uncovered_scope', {
		message,
		publicMessage: 'This record is related to too many others to resolve the relation graph',
	});
}

/**
 * The relation-graph traversal (PHP get_references_recursive :274, ported
 * exactly including the quirks):
 * - the visited cache keys are "section_tipo_section_id_lang";
 * - every call first collects the node's INVERSE references;
 * - MULTIDIRECTIONAL also walks the node's STORED links — added to the
 *   result only on RECURSIVE calls (the root's own data is already the
 *   caller's stored data) — and recurses into both sets;
 * - stored-link elements are reduced to {section_tipo, section_id,
 *   from_component_tipo} (PHP builds a fresh 3-field element).
 *
 * EXPANSION MEMO (divergence from PHP, RESULT-IDENTICAL — review 2026-08-02):
 * PHP re-recurses into every accumulated reference (its own c=a loop AND every
 * ancestor frame's), firing 2 queries per re-entry that the cycle cache then
 * filters to NOTHING — after a node's FIRST expansion all of its inverse and
 * stored neighbours are in `cache`, so a re-entry deterministically returns
 * []. That makes chain-shaped graphs QUADRATIC in queries (hermetic io-seam
 * measurement: chain n=100 → 10,098 queries ≈ 3-5s inside the caller's FOR
 * UPDATE lock; n=200 → 40,198). The `expanded` set short-circuits re-entries
 * BEFORE any query: each node is expanded exactly once, at the same walk
 * position as PHP's first expansion, so the RESULT (content and order) is
 * byte-identical while chains become linear (~2 queries/node —
 * observer_seed_native.test.ts pins the linear bound).
 *
 * LINEAR IN FRAMES TOO (RC deep audit RCY-031). The memo above stopped the
 * QUERIES, but every frame still re-ENTERED (one async call each) every
 * reference it had accumulated, and copied its children's results into its
 * own array: a stored chain of C nodes cost O(C²) calls and copies (1,999
 * nodes ≈ 376 ms of microtasks with no I/O yield). Now one shared output list
 * is appended in DFS order (the same order the nested pushes produced), and
 * the c=a loop visits only the frame's OWN inverse hits — the only entries of
 * its slice that can still be unexpanded: a stored link is expanded on the
 * spot, and every entry a child returned was expanded by that child's own
 * c=a loop (induction). Each node is entered once: `frames` = class size.
 */
export async function getReferencesRecursive(
	tipo: string,
	// KEPT UNION: the walk cursor re-enters itself with nodes built from the
	// STORED bag (canonicalize passes a non-convertible external id verbatim),
	// so a non-int address legitimately reaches this parameter.
	locator: { section_tipo: string; section_id: number | string; from_component_tipo: string },
	typeRel: string = RELATED_MULTIDIRECTIONAL,
	recursion = false,
	// Only a dedup-key dimension; every caller passes its own lang. The default is
	// the no-language key, never a language literal (request-language law, T2 B10).
	lang = 'lg-nolan',
	// A SET, not a list (audit PERF-04): this is membership-only state, and the
	// `.includes` scan it replaces made the walk quadratic in the CPU on the
	// request thread while every query stayed linear.
	visited: Set<string> = new Set(),
	io: RelatedGraphIO = DB_GRAPH_IO,
	expanded: Set<string> = new Set(),
	depth = 0,
): Promise<RelatedReference[]> {
	const walk = newClosureWalk(tipo, typeRel, lang, recursion ? visited : new Set(), io, expanded);
	await expandNode(walk, locator, recursion, depth);
	// The ROOT frame owns the gauge: `expanded` is the whole closure it walked.
	publishClosureSize(recursion, expanded.size);
	return walk.out;
}

/** What one walk of {@link walkRelatedClosure} produced. */
export interface RelatedClosureWalk {
	/** The root's computed references (getReferencesRecursive's result). */
	references: RelatedReference[];
	/** Every node the walk EXPANDED, in expansion order, the root first: the class. */
	members: RelatedReference[];
	/** Walk frames entered (one per node when the walk is linear — the RCY-031 gate). */
	frames: number;
	/**
	 * The members whose own walk reaches EXACTLY `members` (RCZ-021): the root's
	 * strongly connected component in the walked graph — every member the root
	 * is reachable from. Only these may reuse the class verbatim.
	 */
	rootClass: RelatedReference[];
}

/** A root walk that also hands back the class it covered (the per-emission class memo). */
export async function walkRelatedClosure(
	tipo: string,
	root: RelatedReference,
	typeRel: string,
	lang: string,
	io: RelatedGraphIO = DB_GRAPH_IO,
	reach?: RelatedReachMemo,
): Promise<RelatedClosureWalk> {
	const walk = newClosureWalk(tipo, typeRel, lang, new Set(), io, new Set());
	walk.graph = reach === undefined ? undefined : reachGraphOf(reach, tipo, lang);
	await expandNode(walk, root, false, 0);
	publishClosureSize(false, walk.expanded.size);
	// Only a COMPLETE walk enters the memo (a refused one threw above): every
	// node it expanded fresh now has its whole adjacency recorded.
	if (walk.graph !== undefined) {
		for (const [key, edges] of walk.adjacency) walk.graph.adjacency.set(key, edges);
	}
	return {
		references: walk.out,
		members: walk.members,
		frames: walk.frames,
		rootClass: rootStrongComponent(walk, root),
	};
}

/** The state ONE root walk shares across its frames. */
interface ClosureWalk {
	tipo: string;
	typeRel: string;
	lang: string;
	cache: Set<string>;
	expanded: Set<string>;
	io: RelatedGraphIO;
	/** The root's result, appended in DFS order. */
	out: RelatedReference[];
	/** Expanded nodes in expansion order. */
	members: RelatedReference[];
	frames: number;
	/** Each FRESHLY expanded node's whole adjacency (inverse hits, then stored elements). */
	adjacency: Map<string, RelatedReference[]>;
	/** The emission's reach memo for this (component, lang), when the caller holds one. */
	graph?: ReachGraph;
}

function newClosureWalk(
	tipo: string,
	typeRel: string,
	lang: string,
	cache: Set<string>,
	io: RelatedGraphIO,
	expanded: Set<string>,
): ClosureWalk {
	return {
		tipo,
		typeRel,
		lang,
		cache,
		expanded,
		io,
		out: [],
		members: [],
		frames: 0,
		adjacency: new Map(),
	};
}

/** The visited-cache key of a node (PHP "section_tipo_section_id_lang"). */
function nodeKeyOf(node: { section_tipo: string; section_id: unknown }, lang: string): string {
	return `${node.section_tipo}_${node.section_id}_${lang}`;
}

function walkKey(walk: ClosureWalk, node: { section_tipo: string; section_id: unknown }): string {
	return nodeKeyOf(node, walk.lang);
}

/** One frame: the node's inverse hop, then (MULTIDIRECTIONAL) its stored links and c=a. */
async function expandNode(
	walk: ClosureWalk,
	locator: RelatedReference,
	recursion: boolean,
	depth: number,
): Promise<void> {
	const selfKey = walkKey(walk, locator);
	if (needsNoFrame(walk, locator, recursion, selfKey)) return;
	enterFrame(walk, locator, selfKey, depth);
	const own = await collectInverse(walk, locator);
	if (walk.typeRel !== RELATED_MULTIDIRECTIONAL) return;
	await walkStoredLinks(walk, locator, recursion, depth);
	// References to references (c=a closure) — only the frame's own inverse
	// hits can still be unexpanded (see LINEAR IN FRAMES); checked BEFORE the
	// call, a synchronous Set lookup.
	for (const current of own) {
		if (walk.expanded.has(walkKey(walk, current))) continue;
		await expandNode(walk, current, true, depth + 1);
	}
}

/**
 * Whether a node contributes without a frame of its own: re-entry of an
 * already-expanded node contributes nothing (see the memo note above — callers
 * check first; this stays as the frame's own guard), and a node an earlier walk
 * of this emission already expanded contributes its remembered reach, with no
 * frame and no query (RCZ-021).
 */
function needsNoFrame(
	walk: ClosureWalk,
	locator: RelatedReference,
	recursion: boolean,
	selfKey: string,
): boolean {
	if (walk.expanded.has(selfKey)) return true;
	return recursion && spliceKnownReach(walk, locator, selfKey);
}

/** Open a frame: bounds checked before and after the node joins the walk. */
function enterFrame(
	walk: ClosureWalk,
	locator: RelatedReference,
	selfKey: string,
	depth: number,
): void {
	walk.frames++;
	const address = `${locator.section_tipo}/${locator.section_id}`;
	assertClosureWithinBounds(walk.tipo, address, depth, 0);
	walk.expanded.add(selfKey);
	walk.members.push(locator);
	assertClosureWithinBounds(walk.tipo, address, depth, walk.expanded.size);
	walk.cache.add(selfKey);
}

/** References to me (inverse hop): appended to the output; the new ones returned. */
async function collectInverse(
	walk: ClosureWalk,
	locator: RelatedReference,
): Promise<RelatedReference[]> {
	const inverse = await walk.io.getInverse(
		locator.from_component_tipo,
		locator.section_tipo,
		locator.section_id,
		// only a walk that expands every hit is governed by the node wall
		walk.typeRel === RELATED_MULTIDIRECTIONAL ? RELATED_CLOSURE_MAX_NODES : undefined,
	);
	walk.adjacency.set(walkKey(walk, locator), [...inverse]);
	const own: RelatedReference[] = [];
	for (const result of inverse) {
		const key = walkKey(walk, result);
		if (walk.cache.has(key)) continue;
		own.push(result);
		walk.out.push(result);
		walk.cache.add(key);
	}
	return own;
}

/** The node's stored links (a=b: what I point TO joins the graph), each expanded on the spot. */
async function walkStoredLinks(
	walk: ClosureWalk,
	locator: RelatedReference,
	recursion: boolean,
	depth: number,
): Promise<void> {
	const stored = await walk.io.readStored(
		locator.from_component_tipo,
		locator.section_tipo,
		locator.section_id,
	);
	recordStoredEdges(walk, locator, stored);
	const elements = newStoredElements(walk, stored, locator.from_component_tipo);
	// The ROOT's stored targets are its own data — never returned (PHP
	// :333-336). They are ALL marked before any is expanded (RCY-031 review): a
	// target reached first through a sibling target's subtree used to come back
	// as a reference or not depending on the stored ORDER — and the class
	// memo's derivation (class − root − root-only stored) is exact only for the
	// order-free walk. A target that is ALSO an inverse hit of the root was
	// already returned by collectInverse (cached before this point).
	if (!recursion) for (const element of elements) walk.cache.add(walkKey(walk, element));
	for (const element of elements) {
		if (!claimStoredElement(walk, element, recursion)) continue;
		await expandNode(walk, element, true, depth + 1);
	}
}

/**
 * Should the stored element be expanded now? Below the root: once, returned
 * (a reference). At the root: pre-marked, expanded unless a sibling's subtree
 * already did.
 */
function claimStoredElement(
	walk: ClosureWalk,
	element: RelatedReference,
	recursion: boolean,
): boolean {
	const key = walkKey(walk, element);
	if (!recursion) return !walk.expanded.has(key);
	if (walk.cache.has(key)) return false;
	walk.out.push(element);
	walk.cache.add(key);
	return true;
}

/** The node's stored entries as graph nodes not yet seen by the walk (dedup within the bag too). */
function newStoredElements(
	walk: ClosureWalk,
	stored: StoredRelationLink[],
	fallbackComponent: string,
): RelatedReference[] {
	const elements: RelatedReference[] = [];
	const seen = new Set<string>();
	for (const dataLocator of stored) {
		const element = storedElement(dataLocator, fallbackComponent);
		if (element === null) continue;
		const key = walkKey(walk, element);
		if (walk.cache.has(key) || seen.has(key)) continue;
		seen.add(key);
		elements.push(element);
	}
	return elements;
}

/** Append the node's stored elements to its recorded adjacency (the reach memo's edges). */
function recordStoredEdges(
	walk: ClosureWalk,
	locator: RelatedReference,
	stored: StoredRelationLink[],
): void {
	const edges = walk.adjacency.get(walkKey(walk, locator)) ?? [];
	for (const dataLocator of stored) {
		const element = storedElement(dataLocator, locator.from_component_tipo);
		if (element !== null) edges.push(element);
	}
	walk.adjacency.set(walkKey(walk, locator), edges);
}

/**
 * A stored entry as a graph node, or null when it is no node: malformed, or a
 * dd490 DATAFRAME entry — those share the main component's bag in v7 storage
 * but are PAIRING records, not relation data (PHP get_dato never returned
 * them; walking one would treat a frame TARGET as a graph node — review
 * 2026-08-02). Reduced to PHP's fresh 3-field element.
 */
function storedElement(
	dataLocator: StoredRelationLink,
	fallbackComponent: string,
): RelatedReference | null {
	if (typeof dataLocator?.section_tipo !== 'string' || dataLocator.section_id === undefined) {
		return null;
	}
	if (dataLocator.type === DATAFRAME_RELATION_TYPE) return null;
	return {
		section_tipo: dataLocator.section_tipo,
		// Canonicalize what the stored bag holds ('7' → 7) instead of
		// re-stringifying it; a non-convertible id passes verbatim.
		section_id: canonicalizeStoredSectionId(dataLocator.section_id) as number | string,
		from_component_tipo: dataLocator.from_component_tipo ?? fallbackComponent,
	};
}

/**
 * PHP get_dato_with_references (v6 class.component_relation_related.php:149):
 * the component's STORED bag merged with its calculated references — stored
 * first, references appended (array_merge order). The references half follows
 * the get_calculated_references switch exactly: dd620 UNIDIRECTIONAL
 * contributes NOTHING, dd467 BIDIRECTIONAL one inverse hop, dd621
 * MULTIDIRECTIONAL the full recursive closure. This is the peer-expansion
 * primitive of the observer external-value law (D3): set_dato_external seeds
 * its related-mode search with every locator reachable through
 * properties.source.data_from_field, and MEASURED on 19,908 numisdata3
 * records the closure is the difference between correct (19,885 exact / 13
 * locators lost) and a one-hop stored-bag read (247,933 locators lost) —
 * do NOT weaken this to the stored bag.
 *
 * MODEL DISPATCH (review 2026-08-02): PHP's get_dato_with_references is
 * POLYMORPHIC — only component_relation_related OVERRIDES it with the
 * typeRel-switched closure; every other relation model inherits the base,
 * which returns get_dato() alone regardless of any config_relation
 * .relation_type_rel it may carry (v6 class.component_relation_common.php
 * :696-702). `peerModel` reproduces that dispatch: a non-related peer gets
 * the stored bag ONLY, even with dd467/dd621 in its config. All shipped
 * data_from_field peers ARE component_relation_related (app-DB census
 * 2026-08-02: numisdata36/tch40/test200) — the reverse-enumeration census in
 * observer_seed_native.test.ts fails loudly if a new peer ships otherwise.
 *
 * `peerProperties` is the peer NODE's ontology properties (typeRel source —
 * passed in, not re-read, so the law is hermetically testable); `io` injects
 * the graph for tests, defaulting to the live DB.
 */
export async function getStoredWithReferences(
	tipo: string,
	sectionTipo: string,
	sectionId: number | string,
	peerProperties: unknown,
	peerModel: string | null,
	lang = 'lg-nolan',
	io: RelatedGraphIO = DB_GRAPH_IO,
	// KEPT UNION (both decls): the stored half passes the bag's ids through
	// canonicalizeStoredSectionId, which leaves a non-convertible external
	// remote id verbatim — the observer seed must search on those bytes.
): Promise<{ section_tipo: string; section_id: number | string }[]> {
	const typeRel = getRelationTypeRel(peerProperties);
	const merged: { section_tipo: string; section_id: number | string }[] = [];
	// Stored half (PHP get_dato()) — malformed entries carry nothing a locator
	// seed could search on; they are dropped exactly like the traversal drops
	// them (getReferencesRecursive's stored-link guard). dd490 frames are
	// PAIRING records, never relation data (PHP get_dato excludes them — same
	// rule as the traversal's stored walk above).
	const stored = await io.readStored(tipo, sectionTipo, sectionId);
	for (const entry of stored) {
		if (typeof entry?.section_tipo !== 'string' || entry.section_id === undefined) continue;
		if (entry.type === DATAFRAME_RELATION_TYPE) continue;
		merged.push({
			section_tipo: entry.section_tipo,
			section_id: canonicalizeStoredSectionId(entry.section_id) as number | string,
		});
	}
	// References half (PHP get_calculated_references(true) — the typeRel
	// switch), reached ONLY through the component_relation_related override
	// (see MODEL DISPATCH above).
	if (
		peerModel === 'component_relation_related' &&
		(typeRel === RELATED_BIDIRECTIONAL || typeRel === RELATED_MULTIDIRECTIONAL)
	) {
		const references = await getReferencesRecursive(
			tipo,
			{ section_tipo: sectionTipo, section_id: sectionId, from_component_tipo: tipo },
			typeRel,
			false,
			lang,
			new Set(),
			io,
		);
		for (const reference of references) {
			merged.push({ section_tipo: reference.section_tipo, section_id: reference.section_id });
		}
	}
	return merged;
}

/**
 * A reference's display label (PHP get_locator_value :1412 over the show-ddo
 * component tipos): each component's flat list VALUE (PHP get_value — the
 * same resolution the Referencias grid uses), EMPTY parts skipped (:1440),
 * survivors joined with the config fields_separator.
 */
async function labelOfReference(
	reference: RelatedReference,
	showDdoTipos: string[],
	fieldsSeparator: string,
	lang: string,
): Promise<string | null> {
	// THE EMITTER CHECK (security/scope_ledger.ts): a label is the referenced
	// record's content — emitted only for a record the predicate admitted.
	assertEmissionScoped('related.labelOfReference', reference.section_tipo, reference.section_id);
	const { resolveCellValue, INTERACTIVE_TARGET_CEILING } = await import(
		'../resolve/relation_list.ts'
	);
	const { getModelByTipo } = await import('../ontology/resolver.ts');
	const unresolved: string[] = [];
	const parts: string[] = [];
	for (const ddoTipo of showDdoTipos) {
		// component_section_id's get_value IS the record id (PHP renders it as
		// a plain string — the '6' in "6 | Colección Privada").
		if ((await getModelByTipo(ddoTipo)) === 'component_section_id') {
			parts.push(String(reference.section_id));
			continue;
		}
		const value = await resolveCellValue(
			reference.section_tipo,
			Number(reference.section_id),
			ddoTipo,
			lang,
			unresolved,
			undefined,
			// a label DISPLAYS: the interactive window of a forward relation (RCZ-018)
			{ targetCeiling: INTERACTIVE_TARGET_CEILING },
		);
		if (value !== null && value.trim() !== '') parts.push(value);
	}
	return parts.length > 0 ? parts.join(fieldsSeparator) : null;
}

/**
 * The computed back-references of one component instance, label-wrapped for
 * the client (PHP get_calculated_references :152): [] for UNIDIRECTIONAL;
 * the graph walk for BI/MULTI; each locator wrapped as {value, label} unless
 * onlyData (the get_data_with_references merge path).
 */
export async function getCalculatedReferences(
	tipo: string,
	sectionTipo: string,
	sectionId: number | string,
	lang: string,
	options: {
		onlyData?: boolean;
		showDdoTipos?: string[];
		fieldsSeparator?: string;
	} = {},
): Promise<unknown[]> {
	const node = await getNode(tipo);
	const typeRel = getRelationTypeRel(node?.properties ?? null);
	if (typeRel !== RELATED_BIDIRECTIONAL && typeRel !== RELATED_MULTIDIRECTIONAL) {
		return [];
	}
	const references = await getReferencesRecursive(
		tipo,
		{ section_tipo: sectionTipo, section_id: sectionId, from_component_tipo: tipo },
		typeRel,
		false,
		lang,
	);
	if (options.onlyData === true) return references;

	const separator = options.fieldsSeparator ?? ' | ';
	const wrapped: unknown[] = [];
	for (const reference of references) {
		wrapped.push({
			value: reference,
			label: await labelOfReference(reference, options.showDdoTipos ?? [], separator, lang),
		});
	}
	return wrapped;
}

/**
 * The page of computed references one item carries (RC deep audit RCX-125):
 * the references beyond it are COUNTED in `references_total`, never emitted —
 * a hub record with thousands of inverse pointers, or a list page over one wide
 * equivalence class, emitted every one of them, labelled.
 */
export const RELATED_REFERENCES_PAGE = 100;

/** One emitted reference: the locator always; the label only when the caller may read it. */
export interface CalculatedReference {
	value: RelatedReference;
	label: string | null;
}

/** Options of {@link getCalculatedReferencesPage}. */
export interface ReferencesPageOptions {
	showDdoTipos: string[];
	fieldsSeparator: string;
	/**
	 * The reading principal. Absent = an internal read (every label resolves).
	 * Present: each reference is judged by the ONE record-scope predicate
	 * (scopeRecords) and each label column by the component read grant at the
	 * reference's own section (ddoIsAuthorized).
	 */
	principal?: Principal;
	/** Graph access — a per-emission memo so a list page walks each node once. */
	io?: RelatedGraphIO;
	/** Per-emission label memo, keyed by record + columns. */
	labels?: Map<string, string | null>;
	/** Per-emission CLASS memo (RCY-031): one MULTIDIRECTIONAL walk per equivalence class. */
	classes?: RelatedClassMemo;
	/** Per-emission REACH memo (RCZ-021): each graph node expanded once per emission. */
	reach?: RelatedReachMemo;
}

/**
 * The computed back-references of one component instance as the client gets
 * them (PHP get_calculated_references :152, BOUNDED and SCOPED — RC deep audit
 * RCX-020 / RCX-125):
 *  - [] for UNIDIRECTIONAL; one inverse hop for BIDIRECTIONAL (a page of
 *    RELATED_REFERENCES_PAGE + the indexed count); the closure for
 *    MULTIDIRECTIONAL (its first RELATED_REFERENCES_PAGE + its size);
 *  - every reference keeps its LOCATOR (owner rule 2026-11-11: inverse
 *    relations are always complete — pointers and total are never scoped);
 *  - its LABEL is the referenced record's content, so it is resolved only for
 *    a record the caller's scope admits, from the show columns the caller may
 *    read there — otherwise `label: null` (existence only).
 */
export async function getCalculatedReferencesPage(
	tipo: string,
	sectionTipo: string,
	sectionId: number | string,
	lang: string,
	options: ReferencesPageOptions,
): Promise<{ references: CalculatedReference[]; total: number }> {
	const node = await getNode(tipo);
	const typeRel = getRelationTypeRel(node?.properties ?? null);
	const root = { section_tipo: sectionTipo, section_id: sectionId, from_component_tipo: tipo };
	let page: RelatedReference[];
	let total: number;
	if (typeRel === RELATED_BIDIRECTIONAL) {
		({ page, total } = await inversePage(tipo, sectionTipo, sectionId));
	} else if (typeRel === RELATED_MULTIDIRECTIONAL) {
		({ page, total } = await closurePage(
			tipo,
			root,
			lang,
			options.io,
			options.classes,
			options.reach,
		));
	} else {
		return { references: [], total: 0 };
	}
	return { references: await labelPage(page, lang, options), total };
}

/**
 * One MULTIDIRECTIONAL equivalence class walked in this emission (RC deep audit
 * RCY-031): its members in the walk's expansion order, and their keys.
 */
export interface RelatedClass {
	members: RelatedReference[];
	keys: Set<string>;
}

/** Per-emission class memo: every member's key → its class (dies with the emission). */
export type RelatedClassMemo = Map<string, RelatedClass>;

/**
 * Is a class worth KEEPING for the emission (RDA-016)? Only when at least half of
 * its members share it. A row pointing one way into a class of C terms has a class
 * of its own, C + 1 long, that no other row can ever read: kept, a page of N such
 * rows held N copies of C (gigabytes for one list). Under this rule the members held
 * over ALL kept classes are at most twice the graph's nodes — each node shares one
 * class — so the memo is O(N + C). What is not kept costs time only: the reach graph
 * derives it again with no query (and its last such class is at hand), and that time is
 * charged by the edges walked (chargeReachWork).
 */
function earnsItsKeep(
	members: readonly RelatedReference[],
	sharers: readonly RelatedReference[],
): boolean {
	return sharers.length * 2 >= members.length;
}

/**
 * MULTIDIRECTIONAL page + total of one root, walking each CLASS once per
 * emission (RC deep audit RCY-031, RCZ-021). A list page whose rows share one
 * class walked the whole class once PER ROW (only the IO was memoised): N rows
 * over a class of C nodes cost O(N·C).
 *
 * TWO MEMOS, both exact:
 *  - `classes` (the class memo): a walk remembers its class under every member
 *    of the ROOT'S STRONGLY CONNECTED COMPONENT — exactly the members whose own
 *    walk reaches the same node set. RCY-031 remembered only a class whose
 *    members all sat in the root's section (a sufficient case: the inverse hop
 *    is section-bound, so only same-section edges are two-way); a class that
 *    spans sections (hierarchy94 'Equivalent terms' over every toponymy) was
 *    walked in full per row (RCZ-021). Its non-root members are not reused —
 *    their reach is a SUBSET (zzA/1 → zzB/9 → zzA/3: zzA/3 alone reaches nothing).
 *  - `reach` (the reach memo, RCZ-021): every node an earlier walk of the
 *    emission expanded keeps its adjacency; a later root already in it derives
 *    its class from that graph in memory, and a later walk that REACHES such a
 *    node splices the node's remembered reach instead of expanding it. Each node
 *    is expanded (queried) once per emission: O(N + C) frames for N rows over a
 *    class of C, whatever its sections.
 *
 * A later member's page is DERIVED from its class: the class minus the member
 * itself minus its root-only stored targets (a root's own stored links are
 * walked but never returned — they are its stored data; a target that also
 * points back is an inverse hit and stays).
 *
 * ORDER: a root walked before any other row of the emission keeps its own walk
 * order (a single-record read is unchanged); a derived or spliced row takes its
 * class's memo order (WC-2026-12-06-related-references-page-scope, addenda
 * 2026-12-13 and 2026-12-17). The SET and the total are exact either way.
 */
export async function closurePage(
	tipo: string,
	root: RelatedReference,
	lang: string,
	io: RelatedGraphIO = DB_GRAPH_IO,
	classes?: RelatedClassMemo,
	reach?: RelatedReachMemo,
): Promise<{ page: RelatedReference[]; total: number }> {
	const known =
		classes?.get(classMemoKey(tipo, root, lang)) ?? knownReachClass(reach, tipo, root, lang);
	if (known !== undefined) return memberPage(known, root, lang, io);
	const walk = await walkRelatedClosure(tipo, root, RELATED_MULTIDIRECTIONAL, lang, io, reach);
	// with a reach memo, a class not kept is derived again from the graph, no query
	if (classes !== undefined && (reach === undefined || earnsItsKeep(walk.members, walk.rootClass)))
		rememberClass(classes, tipo, lang, walk.members, walk.rootClass);
	return { page: walk.references.slice(0, RELATED_REFERENCES_PAGE), total: walk.references.length };
}

/**
 * The per-emission REACH memo (RCZ-021) — see {@link closurePage}. One graph per
 * (component, lang): the walk keys a node by section + id + lang only, so two
 * components never share adjacency. Dies with its emission (no module state).
 */
export interface RelatedReachMemo {
	graphs: Map<string, ReachGraph>;
}

/** The walked graph of one (component, lang) in one emission. */
interface ReachGraph {
	/** Node key → its whole adjacency, for every node a COMPLETE walk expanded. */
	adjacency: Map<string, RelatedReference[]>;
	/** Node key → its class ({node} ∪ its reach), shared by its strongly connected component. */
	classes: Map<string, RelatedClass>;
	/** The last derived class {@link earnsItsKeep} refused, and who shares it: ONE, not one a node. */
	latest?: { sharers: ReadonlySet<string>; cls: RelatedClass };
}

/** A fresh reach memo for one emission. */
export function newRelatedReachMemo(): RelatedReachMemo {
	return { graphs: new Map() };
}

function reachGraphOf(reach: RelatedReachMemo, tipo: string, lang: string): ReachGraph {
	const key = `${tipo}|${lang}`;
	let graph = reach.graphs.get(key);
	if (graph === undefined) {
		graph = { adjacency: new Map(), classes: new Map() };
		reach.graphs.set(key, graph);
	}
	return graph;
}

/** The class of a root an earlier walk already expanded, or undefined. */
function knownReachClass(
	reach: RelatedReachMemo | undefined,
	tipo: string,
	root: RelatedReference,
	lang: string,
): RelatedClass | undefined {
	const graph = reach?.graphs.get(`${tipo}|${lang}`);
	const key = nodeKeyOf(root, lang);
	if (graph === undefined || !graph.adjacency.has(key)) return undefined;
	return reachClassOf(graph, root, lang);
}

/**
 * `node`'s class from the recorded graph: its reach (breadth-first over the
 * remembered adjacency — complete, because every node reachable from an
 * expanded node was expanded by the same complete walk), remembered under every
 * member of its strongly connected component. Charged by the nodes and edges it touches.
 */
function reachClassOf(graph: ReachGraph, node: RelatedReference, lang: string): RelatedClass {
	const key = nodeKeyOf(node, lang);
	const known = graph.classes.get(key) ?? latestClassOf(graph, key);
	if (known !== undefined) return known;
	const adjacencyOf = (k: string) => graph.adjacency.get(k);
	const members = reachableFrom(node, lang, adjacencyOf);
	chargeReachWork(members, lang, adjacencyOf);
	const cls = classOfMembers(members, lang);
	const sharers = strongComponentOf(members, lang, adjacencyOf);
	const sharerKeys = sharers.map((member) => nodeKeyOf(member, lang));
	if (earnsItsKeep(members, sharers)) for (const k of sharerKeys) graph.classes.set(k, cls);
	else graph.latest = { sharers: new Set(sharerKeys), cls };
	return cls;
}

/**
 * Charge a class derivation by its nodes AND its edges, before the reverse pass: every
 * pass walks the edges, and a dense class of N members holds N² of them (RDA-647).
 */
function chargeReachWork(
	members: readonly RelatedReference[],
	lang: string,
	adjacencyOf: (key: string) => RelatedReference[] | undefined,
): void {
	let touched = members.length;
	for (const member of members) touched += adjacencyOf(nodeKeyOf(member, lang))?.length ?? 0;
	chargeReachNodes(touched);
}

/** The one not-kept class at hand, when `key` shares it. */
function latestClassOf(graph: ReachGraph, key: string): RelatedClass | undefined {
	return graph.latest?.sharers.has(key) === true ? graph.latest.cls : undefined;
}

/** {start} ∪ everything reachable from it over `adjacencyOf`, breadth-first. */
function reachableFrom(
	start: RelatedReference,
	lang: string,
	adjacencyOf: (key: string) => RelatedReference[] | undefined,
): RelatedReference[] {
	const seen = new Set<string>([nodeKeyOf(start, lang)]);
	const members: RelatedReference[] = [start];
	for (let index = 0; index < members.length; index++) {
		const current = members[index] as RelatedReference;
		for (const next of adjacencyOf(nodeKeyOf(current, lang)) ?? []) {
			const nextKey = nodeKeyOf(next, lang);
			if (seen.has(nextKey)) continue;
			seen.add(nextKey);
			members.push(next);
		}
	}
	return members;
}

/**
 * The members of `members` (a reach set, its start FIRST) from which the start
 * is reachable — the start's strongly connected component: one reverse
 * breadth-first pass over the members' own edges.
 */
function strongComponentOf(
	members: RelatedReference[],
	lang: string,
	adjacencyOf: (key: string) => RelatedReference[] | undefined,
): RelatedReference[] {
	const start = members[0];
	if (start === undefined) return [];
	const pointingAt = reverseEdgesWithin(members, lang, adjacencyOf);
	return reachableFrom(start, lang, (key) => pointingAt.get(key));
}

/** Node key → the members pointing at it, over edges between `members` only. */
function reverseEdgesWithin(
	members: RelatedReference[],
	lang: string,
	adjacencyOf: (key: string) => RelatedReference[] | undefined,
): Map<string, RelatedReference[]> {
	const byKey = new Map(members.map((member) => [nodeKeyOf(member, lang), member]));
	const pointingAt = new Map<string, RelatedReference[]>();
	for (const [key, member] of byKey) {
		for (const next of adjacencyOf(key) ?? []) {
			const nextKey = nodeKeyOf(next, lang);
			if (!byKey.has(nextKey)) continue;
			const list = pointingAt.get(nextKey) ?? [];
			list.push(member);
			pointingAt.set(nextKey, list);
		}
	}
	return pointingAt;
}

/** The walk root's strongly connected component (see RelatedClosureWalk.rootClass). */
function rootStrongComponent(walk: ClosureWalk, root: RelatedReference): RelatedReference[] {
	// The root FIRST, then the walk's other members: strongComponentOf starts there.
	const rootKey = walkKey(walk, root);
	const ordered = [root, ...walk.members.filter((m) => walkKey(walk, m) !== rootKey)];
	const adjacencyOf = (key: string) => walk.adjacency.get(key);
	chargeReachWork(ordered, walk.lang, adjacencyOf);
	// Only freshly expanded nodes can reach the root: a node an EARLIER walk
	// expanded that reached this root would have expanded it then.
	return strongComponentOf(ordered, walk.lang, adjacencyOf);
}

/**
 * Splice a node an earlier walk of this emission expanded: its whole reach
 * joins this walk with no frame and no query. The same set the walk would have
 * expanded — every node reachable from it — and each joins `out` exactly when
 * the walk would have returned it (not yet seen: a root-only stored target was
 * pre-marked and stays unreturned).
 */
function spliceKnownReach(walk: ClosureWalk, node: RelatedReference, key: string): boolean {
	const graph = walk.graph;
	if (graph === undefined || !graph.adjacency.has(key)) return false;
	const cls = reachClassOf(graph, node, walk.lang);
	chargeReachNodes(cls.members.length);
	for (const member of cls.members) spliceMember(walk, member);
	assertClosureWithinBounds(walk.tipo, key, 0, walk.expanded.size);
	return true;
}

function spliceMember(walk: ClosureWalk, member: RelatedReference): void {
	const key = walkKey(walk, member);
	if (walk.expanded.has(key)) return;
	walk.expanded.add(key);
	walk.members.push(member);
	if (walk.cache.has(key)) return;
	walk.out.push(member);
	walk.cache.add(key);
}

function classMemoKey(tipo: string, node: RelatedReference, lang: string): string {
	return `${tipo}|${nodeKeyOf(node, lang)}`;
}

/** Remember the class under each member whose own walk reaches it all (`sharers`). */
function rememberClass(
	classes: RelatedClassMemo,
	tipo: string,
	lang: string,
	members: RelatedReference[],
	sharers: RelatedReference[],
): RelatedClass {
	const cls = classOfMembers(members, lang);
	for (const member of sharers) classes.set(classMemoKey(tipo, member, lang), cls);
	return cls;
}

function classOfMembers(members: RelatedReference[], lang: string): RelatedClass {
	return { members, keys: new Set(members.map((m) => nodeKeyOf(m, lang))) };
}

/**
 * The MULTIDIRECTIONAL class of `root` — every node its walk expanded, the root
 * first ({root} ∪ its stored links ∪ its references) — walking each SYMMETRIC
 * class once per memo (RC deep audit RCZ-012: the observer equivalence
 * expansion and every target's seed walked the class once PER MEMBER, N walks
 * of N nodes per save). The class is remembered under the members of the
 * root's strongly connected component only (RCZ-021 — {@link closurePage}): a
 * member outside it reaches a subset and is walked from itself. The memo's lifetime is the
 * caller's: a class read through it is as old as its walk.
 */
export async function equivalenceClassOf(
	tipo: string,
	root: RelatedReference,
	lang: string,
	classes: RelatedClassMemo,
	io: RelatedGraphIO = DB_GRAPH_IO,
): Promise<RelatedClass> {
	const known = classes.get(classMemoKey(tipo, root, lang));
	if (known !== undefined) return known;
	const walk = await walkRelatedClosure(tipo, root, RELATED_MULTIDIRECTIONAL, lang, io);
	return rememberClass(classes, tipo, lang, walk.members, walk.rootClass);
}

/** A later member's page, derived from its class (see {@link closurePage}). */
async function memberPage(
	cls: RelatedClass,
	root: RelatedReference,
	lang: string,
	io: RelatedGraphIO,
): Promise<{ page: RelatedReference[]; total: number }> {
	const skip = await rootOnlyStoredKeys(root, lang, io);
	skip.add(nodeKeyOf(root, lang));
	let skipped = 0;
	for (const key of skip) if (cls.keys.has(key)) skipped++;
	const page: RelatedReference[] = [];
	for (const member of cls.members) {
		if (page.length === RELATED_REFERENCES_PAGE) break;
		if (!skip.has(nodeKeyOf(member, lang))) page.push(member);
	}
	return { page, total: cls.members.length - skipped };
}

/** The root's stored targets that are not also inverse hits (walked, never returned). */
async function rootOnlyStoredKeys(
	root: RelatedReference,
	lang: string,
	io: RelatedGraphIO,
): Promise<Set<string>> {
	const stored = await io.readStored(root.from_component_tipo, root.section_tipo, root.section_id);
	// a class is a MULTIDIRECTIONAL walk's: its root hop is read walled, as the walk read it
	const inverse = await io.getInverse(
		root.from_component_tipo,
		root.section_tipo,
		root.section_id,
		RELATED_CLOSURE_MAX_NODES,
	);
	const inverseKeys = new Set(inverse.map((hit) => nodeKeyOf(hit, lang)));
	const keys = new Set<string>();
	for (const link of stored) {
		const element = storedElement(link, root.from_component_tipo);
		if (element === null) continue;
		const key = nodeKeyOf(element, lang);
		if (!inverseKeys.has(key)) keys.add(key);
	}
	return keys;
}

/** BIDIRECTIONAL: the first page of the one inverse hop, and its indexed count. */
async function inversePage(
	tipo: string,
	sectionTipo: string,
	sectionId: number | string,
): Promise<{ page: RelatedReference[]; total: number }> {
	const filter = [
		{ section_tipo: sectionTipo, section_id: Number(sectionId), from_component_tipo: tipo },
	];
	chargeRequestBudget(RELATED_HOP_UNITS, 'related.references_page');
	const hits = await findInverseReferences(filter, {
		limit: RELATED_REFERENCES_PAGE,
		order: 'section_id',
		sectionTipos: [sectionTipo],
	});
	const page = hits.map((hit) => ({
		section_tipo: hit.section_tipo,
		section_id: hit.section_id,
		from_component_tipo: tipo,
	}));
	if (page.length < RELATED_REFERENCES_PAGE) return { page, total: page.length };
	chargeRequestBudget(RELATED_HOP_UNITS, 'related.references_page');
	const { total } = await countInverseReferences(filter, { sectionTipos: [sectionTipo] });
	return { page, total };
}

/**
 * Wrap a page {value, label}: labels only for admitted records and readable
 * columns. WEIGHED BEFORE THE WORK (RC deep audit RCZ-014, K1): the references
 * of every emitted item — list cells included — resolve up to a page of labels
 * × show columns, each a relation-list cell's resolution; the labels this
 * emission has not resolved yet are charged at RELATED_CELL_UNITS each (the
 * relation_list.cells law) before the first one is read, so an over-weight read
 * is refused with nothing resolved.
 */
async function labelPage(
	page: readonly RelatedReference[],
	lang: string,
	options: ReferencesPageOptions,
): Promise<CalculatedReference[]> {
	const readable = await readableReferenceKeys(page, options.principal);
	const columnsBySection = await readableColumnsBySection(page, readable, options);
	const plan = page.map((reference) => labelPlanOf(reference, readable, columnsBySection, options));
	await chargeLabelWork(plan);
	const wrapped: CalculatedReference[] = [];
	for (const step of plan) {
		if (step.columns === null) {
			wrapped.push({ value: step.reference, label: null });
			continue;
		}
		let label = options.labels?.get(step.memoKey);
		if (label === undefined) {
			label = await labelOfReference(step.reference, step.columns, options.fieldsSeparator, lang);
			options.labels?.set(step.memoKey, label);
		}
		wrapped.push({ value: step.reference, label });
	}
	return wrapped;
}

/** One reference's label work: null columns = existence only (not admitted). */
interface LabelStep {
	reference: RelatedReference;
	columns: string[] | null;
	memoKey: string;
	/** Columns still to resolve (0 when the emission's label memo holds it). */
	pending: number;
}

function labelPlanOf(
	reference: RelatedReference,
	readable: Set<string> | null,
	columnsBySection: Map<string, string[]>,
	options: ReferencesPageOptions,
): LabelStep {
	const key = `${reference.section_tipo}_${reference.section_id}`;
	if (readable !== null && !readable.has(key)) {
		return { reference, columns: null, memoKey: key, pending: 0 };
	}
	const columns = columnsBySection.get(reference.section_tipo) ?? [];
	const memoKey = `${key}|${columns.join(',')}`;
	const pending = options.labels?.has(memoKey) === true ? 0 : columns.length;
	return { reference, columns, memoKey, pending };
}

/** Charge the page's unresolved label cells (RCZ-014) — before any is read. */
async function chargeLabelWork(plan: readonly LabelStep[]): Promise<void> {
	let cells = 0;
	for (const step of plan) cells += step.pending;
	if (cells === 0) return;
	const { RELATED_CELL_UNITS } = await import('../resolve/relation_list.ts');
	chargeRequestBudget(cells * RELATED_CELL_UNITS, 'related.reference_labels');
}

/** The readable show columns of every section the admitted references sit in. */
async function readableColumnsBySection(
	page: readonly RelatedReference[],
	readable: Set<string> | null,
	options: ReferencesPageOptions,
): Promise<Map<string, string[]>> {
	const bySection = new Map<string, string[]>();
	for (const reference of page) {
		if (bySection.has(reference.section_tipo)) continue;
		if (readable !== null && !readable.has(`${reference.section_tipo}_${reference.section_id}`)) {
			continue;
		}
		bySection.set(reference.section_tipo, await readableColumns(reference.section_tipo, options));
	}
	return bySection;
}

/** The record keys of `page` the principal's scope admits; null = no principal (internal). */
async function readableReferenceKeys(
	page: readonly RelatedReference[],
	principal: Principal | undefined,
): Promise<Set<string> | null> {
	if (principal === undefined) return null;
	if (page.length > 0) chargeRequestBudget(RELATED_HOP_UNITS, 'related.references_scope');
	const kept = await scopeRecords(principal, page);
	return new Set(kept.map((reference) => `${reference.section_tipo}_${reference.section_id}`));
}

/** The show columns the principal may read at `sectionTipo` (all of them for an internal read). */
async function readableColumns(
	sectionTipo: string,
	options: ReferencesPageOptions,
): Promise<string[]> {
	const principal = options.principal;
	if (principal === undefined) return options.showDdoTipos;
	const kept: string[] = [];
	for (const tipo of options.showDdoTipos) {
		if (await ddoIsAuthorized(principal, sectionTipo, tipo)) kept.push(tipo);
	}
	return kept;
}

/**
 * A graph-access memo for ONE emission (RC deep audit RCX-125): a list page
 * whose rows share an equivalence class walks each node's inverse hop and
 * stored links once, not once per row. A DISPLAY graph: a member whose section names a
 * table this version does not hold has no links to show (RDA-634). The default IO refuses
 * it — an observer's class must not be narrowed by it.
 */
export function memoizedGraphIO(): RelatedGraphIO {
	const inverse = new Map<string, Promise<RelatedReference[]>>();
	const stored = new Map<string, Promise<StoredRelationLink[]>>();
	const keyOf = (tipo: string, sectionTipo: string, sectionId: number | string) =>
		`${tipo}|${sectionTipo}|${sectionId}`;
	return {
		// the WALL is part of the answer (a walled read refuses what a complete
		// one returns): forwarded, and in the key (review pass 3 — the memo dropped
		// it, so every emission walk read a hub hop unbounded)
		getInverse(tipo, sectionTipo, sectionId, wall) {
			const key = `${keyOf(tipo, sectionTipo, sectionId)}|${wall ?? 'all'}`;
			let hit = inverse.get(key);
			if (hit === undefined) {
				hit = DB_GRAPH_IO.getInverse(tipo, sectionTipo, sectionId, wall);
				inverse.set(key, hit);
			}
			return hit;
		},
		readStored(tipo, sectionTipo, sectionId) {
			const key = keyOf(tipo, sectionTipo, sectionId);
			let hit = stored.get(key);
			if (hit === undefined) {
				hit = readStoredLinks(tipo, sectionTipo, sectionId, findRecordTable);
				stored.set(key, hit);
			}
			return hit;
		},
	};
}
