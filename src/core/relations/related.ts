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

import { canonicalizeStoredSectionId } from '../concepts/section_id.ts';
import { DATAFRAME_RELATION_TYPE } from '../concepts/subdatum.ts';
import { memoizedReadMatrixRecord } from '../db/record_memo.ts';
import { DedaloError } from '../errors/dedalo_error.ts';
import { getMatrixTableFromTipo, getNode } from '../ontology/resolver.ts';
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
 * BOUNDED (RCY-130 review, WC-2026-12-13-related-feed-bounded addendum): the FIRST
 * {@link RELATED_REFERENCES_PAGE} by section_id — the component's own page. Its
 * one caller, the tree node builder, runs it on EVERY node of every paint, and
 * only needs presence (the EQ/BI icon); unbounded, a hub term pointed at by
 * thousands of records materialized them all per paint.
 */
export async function getReferences(
	tipo: string,
	sectionTipo: string,
	sectionId: number | string,
): Promise<RelatedReference[]> {
	const hits = await findInverseReferences(
		[{ section_tipo: sectionTipo, section_id: Number(sectionId), from_component_tipo: tipo }],
		{ limit: RELATED_REFERENCES_PAGE, order: 'section_id', sectionTipos: [sectionTipo] },
	);
	return hits.map((hit) => ({
		section_tipo: hit.section_tipo,
		// Already an int out of the inverse search — emitted verbatim.
		section_id: hit.section_id,
		from_component_tipo: tipo,
	}));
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
): Promise<StoredRelationLink[]> {
	const table = await getMatrixTableFromTipo(sectionTipo);
	if (table === null) return [];
	const record = await memoizedReadMatrixRecord(table, sectionTipo, Number(sectionId));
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
	getInverse(
		tipo: string,
		sectionTipo: string,
		sectionId: number | string,
	): Promise<RelatedReference[]>;
	readStored(
		tipo: string,
		sectionTipo: string,
		sectionId: number | string,
	): Promise<StoredRelationLink[]>;
}

// Immutable function-pair default (never mutated — module_state rule satisfied).
const DB_GRAPH_IO: RelatedGraphIO = { getInverse: getReferences, readStored: readStoredLinks };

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
}

/** A root walk that also hands back the class it covered (the per-emission class memo). */
export async function walkRelatedClosure(
	tipo: string,
	root: RelatedReference,
	typeRel: string,
	lang: string,
	io: RelatedGraphIO = DB_GRAPH_IO,
): Promise<RelatedClosureWalk> {
	const walk = newClosureWalk(tipo, typeRel, lang, new Set(), io, new Set());
	await expandNode(walk, root, false, 0);
	publishClosureSize(false, walk.expanded.size);
	return { references: walk.out, members: walk.members, frames: walk.frames };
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
}

function newClosureWalk(
	tipo: string,
	typeRel: string,
	lang: string,
	cache: Set<string>,
	io: RelatedGraphIO,
	expanded: Set<string>,
): ClosureWalk {
	return { tipo, typeRel, lang, cache, expanded, io, out: [], members: [], frames: 0 };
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
	walk.frames++;
	const address = `${locator.section_tipo}/${locator.section_id}`;
	assertClosureWithinBounds(walk.tipo, address, depth, 0);
	const selfKey = walkKey(walk, locator);
	// Re-entry of an already-expanded node contributes nothing (see the memo
	// note above). Callers check first; this stays as the frame's own guard.
	if (walk.expanded.has(selfKey)) return;
	walk.expanded.add(selfKey);
	walk.members.push(locator);
	assertClosureWithinBounds(walk.tipo, address, depth, walk.expanded.size);
	walk.cache.add(selfKey);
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

/** References to me (inverse hop): appended to the output; the new ones returned. */
async function collectInverse(
	walk: ClosureWalk,
	locator: RelatedReference,
): Promise<RelatedReference[]> {
	const inverse = await walk.io.getInverse(
		locator.from_component_tipo,
		locator.section_tipo,
		locator.section_id,
	);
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
	const { resolveCellValue } = await import('../resolve/relation_list.ts');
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
		({ page, total } = await closurePage(tipo, root, lang, options.io, options.classes));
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
 * MULTIDIRECTIONAL page + total of one root, walking each CLASS once per
 * emission (RC deep audit RCY-031). A list page whose rows share one class
 * walked the whole class once PER ROW (only the IO was memoised): N rows over
 * a class of C nodes cost O(N·C). The class of every member is the same node
 * set, so the first member's walk is remembered under every member's key, and
 * a later member's result is DERIVED: the class minus the member itself minus
 * its root-only stored targets (a root's own stored links are walked but never
 * returned — they are its stored data; a target that also points back is an
 * inverse hit and stays). Total cost O(N + C): per row only its own two memo
 * hits and a page scan.
 *
 * ORDER: the first member of a class keeps its own walk order (a single-record
 * read is unchanged); a later member takes the class's expansion order
 * (WC-2026-12-06-related-references-page-scope, addendum 2026-12-13).
 */
export async function closurePage(
	tipo: string,
	root: RelatedReference,
	lang: string,
	io: RelatedGraphIO = DB_GRAPH_IO,
	classes?: RelatedClassMemo,
): Promise<{ page: RelatedReference[]; total: number }> {
	const known = classes?.get(classMemoKey(tipo, root, lang));
	if (known !== undefined) return memberPage(known, root, lang, io);
	const walk = await walkRelatedClosure(tipo, root, RELATED_MULTIDIRECTIONAL, lang, io);
	if (classes !== undefined && isSymmetricClass(walk.members, root, tipo)) {
		rememberClass(classes, tipo, lang, walk.members);
	}
	return { page: walk.references.slice(0, RELATED_REFERENCES_PAGE), total: walk.references.length };
}

/**
 * Is the walked class the SAME node set from every member? Only when every
 * member is the root's section + component: the inverse hop finds holders in
 * the node's OWN section through its OWN component (getReferences), so an edge
 * between two such nodes is traversable both ways; a member elsewhere makes
 * edges one-way (zzA/1 → zzB/9 → zzA/3: zzA/3 alone reaches nothing — RCY-031
 * review). Such a class is walked per root, never derived.
 */
function isSymmetricClass(
	members: RelatedReference[],
	root: RelatedReference,
	tipo: string,
): boolean {
	return members.every(
		(member) => member.section_tipo === root.section_tipo && member.from_component_tipo === tipo,
	);
}

function classMemoKey(tipo: string, node: RelatedReference, lang: string): string {
	return `${tipo}|${nodeKeyOf(node, lang)}`;
}

function rememberClass(
	classes: RelatedClassMemo,
	tipo: string,
	lang: string,
	members: RelatedReference[],
): RelatedClass {
	const cls = classOfMembers(members, lang);
	for (const member of members) classes.set(classMemoKey(tipo, member, lang), cls);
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
 * of N nodes per save). A non-symmetric class (see {@link isSymmetricClass})
 * is walked per root and never remembered. The memo's lifetime is the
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
	if (isSymmetricClass(walk.members, root, tipo)) {
		return rememberClass(classes, tipo, lang, walk.members);
	}
	return classOfMembers(walk.members, lang);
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
	const inverse = await io.getInverse(root.from_component_tipo, root.section_tipo, root.section_id);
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
	const { total } = await countInverseReferences(filter, { sectionTipos: [sectionTipo] });
	return { page, total };
}

/** Wrap a page {value, label}: labels only for admitted records and readable columns. */
async function labelPage(
	page: readonly RelatedReference[],
	lang: string,
	options: ReferencesPageOptions,
): Promise<CalculatedReference[]> {
	const readable = await readableReferenceKeys(page, options.principal);
	const columnsBySection = new Map<string, string[]>();
	const wrapped: CalculatedReference[] = [];
	for (const reference of page) {
		const key = `${reference.section_tipo}_${reference.section_id}`;
		if (readable !== null && !readable.has(key)) {
			wrapped.push({ value: reference, label: null });
			continue;
		}
		let columns = columnsBySection.get(reference.section_tipo);
		if (columns === undefined) {
			columns = await readableColumns(reference.section_tipo, options);
			columnsBySection.set(reference.section_tipo, columns);
		}
		const memoKey = `${key}|${columns.join(',')}`;
		let label = options.labels?.get(memoKey);
		if (label === undefined) {
			label = await labelOfReference(reference, columns, options.fieldsSeparator, lang);
			options.labels?.set(memoKey, label);
		}
		wrapped.push({ value: reference, label });
	}
	return wrapped;
}

/** The record keys of `page` the principal's scope admits; null = no principal (internal). */
async function readableReferenceKeys(
	page: readonly RelatedReference[],
	principal: Principal | undefined,
): Promise<Set<string> | null> {
	if (principal === undefined) return null;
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
 * stored links once, not once per row.
 */
export function memoizedGraphIO(): RelatedGraphIO {
	const inverse = new Map<string, Promise<RelatedReference[]>>();
	const stored = new Map<string, Promise<StoredRelationLink[]>>();
	const keyOf = (tipo: string, sectionTipo: string, sectionId: number | string) =>
		`${tipo}|${sectionTipo}|${sectionId}`;
	return {
		getInverse(tipo, sectionTipo, sectionId) {
			const key = keyOf(tipo, sectionTipo, sectionId);
			let hit = inverse.get(key);
			if (hit === undefined) {
				hit = DB_GRAPH_IO.getInverse(tipo, sectionTipo, sectionId);
				inverse.set(key, hit);
			}
			return hit;
		},
		readStored(tipo, sectionTipo, sectionId) {
			const key = keyOf(tipo, sectionTipo, sectionId);
			let hit = stored.get(key);
			if (hit === undefined) {
				hit = DB_GRAPH_IO.readStored(tipo, sectionTipo, sectionId);
				stored.set(key, hit);
			}
			return hit;
		},
	};
}
