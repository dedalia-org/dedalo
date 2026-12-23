/**
 * Section-diffusion map (PHP diffusion_utils::get_section_diffusion_map):
 * which sections participate in ANY diffusion output — the O(1) lookup
 * behind tool_diffusion::is_available.
 *
 * Build (one flat VIRTUAL diffusion tree walk, v7 conventions — aliases
 * resolve flat, no v6 nested maps):
 *   1. domain node = the dd1190 child of model 'diffusion_domain' whose term
 *      equals the configured DEDALO_DIFFUSION_DOMAIN name;
 *   2. real nodes CONSUMED by an alias anywhere in the domain are skipped in
 *      their raw position (the alias re-parents them virtually);
 *   3. walk top-down; every node that sits UNDER a diffusion_element /
 *      diffusion_element_alias contributes its related 'section' tipos (the
 *      alias's REAL node's relations as fallback when the alias declares
 *      none); alias nodes also descend into their real node's children.
 *
 * THIS module owns only the DB seam + the two process caches: the walk rules
 * live in the pure ./diffusion_graph.ts (which imports neither postgres.ts
 * nor env.ts), driven through the DiffusionGraph built by
 * createDbDiffusionGraph() below.
 *
 * No configured domain (env DEDALO_DIFFUSION_DOMAIN unset / no match) →
 * EMPTY map, matching PHP's fresh-install early return. An empty map is then NOT
 * "nothing is published": a door that withdraws or ledgers debt asks
 * {@link diffusionDomainState} first (RDA-523/534).
 */

import { readEnv } from '../../config/env.ts';
import { sql } from '../db/postgres.ts';
import {
	currentOntologyGeneration,
	mayMemoizeAt,
	registerOntologyCacheClearer,
} from '../ontology/cache_invalidation.ts';
import {
	getChildrenNodes,
	getOrderedSubtree,
	getPropertiesByTipo,
	type OntologySubtreeNode,
} from '../ontology/resolver.ts';
import {
	type DiffusionGraph,
	type DiffusionNode,
	type DiffusionSqlTarget,
	type ElementIdentity,
	type MediaIndexTarget,
	resolveDomainTipo,
	resolveElementIdentity,
	selectMediaIndexTargets,
	walkDiffusionSections,
	walkDiffusionTargets,
} from './diffusion_graph.ts';

export type { DiffusionSqlTarget, MediaIndexTarget };

const DIFFUSION_ROOT = 'dd1190'; // DEDALO_DIFFUSION_TIPO

let mapCache: Set<string> | null = null;

export function clearDiffusionMapCache(): void {
	mapCache = null;
}

/** Accessor node → the graph's row shape (same fields the raw walk selected). */
function toNodeRow(node: OntologySubtreeNode): DiffusionNode {
	return {
		tipo: node.tipo,
		parent: node.parent,
		model: node.model ?? '',
		term: node.term,
		machine_name: node.machine_name,
		use_machine_name: node.use_machine_name,
		relations: node.relations as { tipo?: string }[] | null,
	};
}

/**
 * The DB-backed DiffusionGraph: the whole dd1190 subtree through the
 * canonical accessor (S2-19/T3 — full structural walk, crossSections, root
 * included), plus lazy dd_ontology reads for anything OUTSIDE it (alias
 * targets and related sections can live anywhere).
 *
 * Sibling order matters: PHP walks children ORDER BY order_number ASC
 * (dd_ontology_db_manager::search), and the walk order decides FIRST-hit
 * selections downstream (which database label an element inherits, which
 * table_alias indexes a section when no real table matches). The accessor's
 * DFS pre-order applies exactly that policy (compareSiblingOrder: order ASC
 * nulls-last, tipo tiebreak), so the grouped children lists are already
 * canonically sorted.
 */
async function createDbDiffusionGraph(): Promise<DiffusionGraph> {
	const rows = (
		await getOrderedSubtree(DIFFUSION_ROOT, { includeRoot: true, crossSections: true })
	).map(toNodeRow);
	const byTipo = new Map(rows.map((row) => [row.tipo, row]));
	const childrenOf = new Map<string, string[]>();
	for (const row of rows) {
		if (row.parent === null) continue;
		const list = childrenOf.get(row.parent) ?? [];
		list.push(row.tipo);
		childrenOf.set(row.parent, list);
	}

	const external = new Map<string, DiffusionNode | null>();
	const externalChildren = new Map<string, string[]>();

	return {
		async node(tipo: string): Promise<DiffusionNode | null> {
			const inTree = byTipo.get(tipo);
			if (inTree !== undefined) return inTree;
			const cached = external.get(tipo);
			if (cached !== undefined) return cached;
			const node = await readDiffusionNode(tipo);
			external.set(tipo, node);
			return node;
		},
		async children(tipo: string): Promise<string[]> {
			const inTree = childrenOf.get(tipo);
			if (inTree !== undefined || byTipo.has(tipo)) return inTree ?? [];
			const cached = externalChildren.get(tipo);
			if (cached !== undefined) return cached;
			const list = await readChildTipos(tipo);
			externalChildren.set(tipo, list);
			return list;
		},
		properties: readProperties,
	};
}

/**
 * The ONE direct dd_ontology node read of this file (T3 ratchet, S2-19): the
 * resolver's cached getNode carries no term/machine_name, which the diffusion
 * labels need. Children and properties go through the canonical accessors.
 */
async function readDiffusionNode(tipo: string): Promise<DiffusionNode | null> {
	const found = (await sql.unsafe(
		'SELECT tipo, parent, model, term, machine_name, use_machine_name, relations FROM dd_ontology WHERE tipo = $1',
		[tipo],
	)) as DiffusionNode[];
	return found[0] ?? null;
}

/** Direct children, canonical sibling order (resolver getChildrenNodes). */
async function readChildTipos(tipo: string): Promise<string[]> {
	return (await getChildrenNodes(tipo)).map((child) => child.tipo);
}

/** Raw properties through the cached node loader (resolver getPropertiesByTipo). */
async function readProperties(tipo: string): Promise<Record<string, unknown> | null> {
	return ((await getPropertiesByTipo(tipo)) as Record<string, unknown> | null) ?? null;
}

/**
 * An element's publication identity (diffusion_graph.ts resolveElementIdentity)
 * read through a LAZY graph — a handful of dd_ontology rows, never the whole
 * dd1190 subtree: the delete door asks it once per file target of a record.
 */
export async function getElementIdentity(elementTipo: string): Promise<ElementIdentity> {
	return resolveElementIdentity(lazyOntologyGraph(), elementTipo);
}

/** A DiffusionGraph over dd_ontology alone (no subtree preload), memoized per call. */
function lazyOntologyGraph(): DiffusionGraph {
	const nodes = new Map<string, DiffusionNode | null>();
	return {
		async node(tipo: string): Promise<DiffusionNode | null> {
			if (nodes.has(tipo)) return nodes.get(tipo) ?? null;
			const node = await readDiffusionNode(tipo);
			nodes.set(tipo, node);
			return node;
		},
		children: readChildTipos,
		properties: readProperties,
	};
}

/** Sections with diffusion (the map keys). Cached per process. */
export async function getSectionDiffusionMap(): Promise<Set<string>> {
	if (mapCache !== null) return mapCache;
	const generation = currentOntologyGeneration();
	const map = await buildSectionDiffusionMap();
	if (mayMemoizeAt(generation)) mapCache = map;
	return map;
}

/** The uncached map build (empty without a configured or resolvable domain). */
async function buildSectionDiffusionMap(): Promise<Set<string>> {
	const domainName = readEnv('DEDALO_DIFFUSION_DOMAIN');
	if (domainName === undefined || domainName === '') return new Set<string>();
	const graph = await createDbDiffusionGraph();
	const domainTipo = await resolveDomainTipo(graph, DIFFUSION_ROOT, domainName);
	if (domainTipo === null) return new Set<string>();
	return walkDiffusionSections(graph, domainTipo);
}

/** tool_diffusion::is_available — sections only, O(1) map lookup. */
export async function haveSectionDiffusion(sectionTipo: string): Promise<boolean> {
	return (await getSectionDiffusionMap()).has(sectionTipo);
}

interface TargetMap {
	/** The configured name (and the node it matched) the targets were built from. */
	domainName: string;
	domainTipo: string | null;
	targets: Map<string, DiffusionSqlTarget[]>;
}

let targetsCache: TargetMap | null = null;

export function clearDiffusionTargetsCache(): void {
	targetsCache = null;
}

/**
 * Per-section publish targets (PHP get_section_diffusion_nodes + the
 * diffusion_delete grouping): every virtual node under a diffusion element
 * that relates to the section becomes a target — for 'sql'/'socrata'
 * elements the pair (database node label under the element, the related
 * node's alias-aware label) is the published table address. File-based
 * types (rdf/xml/markdown) are collected with empty db/table (the caller
 * ledgers them).
 */
export async function getSectionDiffusionTargets(
	sectionTipo: string,
): Promise<DiffusionSqlTarget[]> {
	return (await cachedDiffusionTargets()).targets.get(sectionTipo) ?? [];
}

/**
 * The WHOLE per-section target map (every section that publishes, every
 * element/target it publishes to — sql AND file types). The public_tier
 * reconcile walks it to ask, per target, what the matrix says should be
 * there (2026-09-03, P1-12). Read-only view of the process cache.
 */
export async function getAllSectionDiffusionTargets(): Promise<
	ReadonlyMap<string, readonly DiffusionSqlTarget[]>
> {
	return (await cachedDiffusionTargets()).targets;
}

/**
 * What an EMPTY target map means (RDA-523/534): `resolved` — the ontology answers, a section
 * without targets is not published; `unset` — no DEDALO_DIFFUSION_DOMAIN; `unresolved` — the
 * configured name matches no dd1190 domain node (mistyped, or renamed in the ontology). In the
 * last two nobody knows what is published.
 */
export type DiffusionDomainState = 'resolved' | 'unset' | 'unresolved';

export async function diffusionDomainState(): Promise<DiffusionDomainState> {
	const map = await cachedDiffusionTargets();
	if (map.domainName === '') return 'unset';
	return map.domainTipo === null ? 'unresolved' : 'resolved';
}

/**
 * EVERY sql/socrata publication target of the diffusion map, deduped by
 * (database, table, section) — PHP dd_diffusion_api::resolve_media_index_targets.
 * The selection rule itself is pure: ./diffusion_graph.ts selectMediaIndexTargets.
 */
export async function getAllMediaIndexTargets(): Promise<MediaIndexTarget[]> {
	return selectMediaIndexTargets(await getAllSectionDiffusionTargets());
}

/** The per-section target map, memoized under the hub generation (RCD-45). */
async function cachedDiffusionTargets(): Promise<TargetMap> {
	if (targetsCache !== null) return targetsCache;
	const generation = currentOntologyGeneration();
	const targets = await buildDiffusionTargets();
	if (mayMemoizeAt(generation)) targetsCache = targets;
	return targets;
}

async function buildDiffusionTargets(): Promise<TargetMap> {
	const domainName = readEnv('DEDALO_DIFFUSION_DOMAIN') ?? '';
	if (domainName === '') return { domainName, domainTipo: null, targets: new Map() };

	const graph = await createDbDiffusionGraph();
	const domainTipo = await resolveDomainTipo(graph, DIFFUSION_ROOT, domainName);
	const targets =
		domainTipo === null
			? new Map<string, DiffusionSqlTarget[]>()
			: await walkDiffusionTargets(graph, domainTipo);
	return { domainName, domainTipo, targets };
}

// Both caches are pure dd_ontology interpretation (dd1190 is runtime-mutable
// by design), so any ontology write invalidates them — register with the
// write-chokepoint hub at module load (the hub is a leaf import; an unloaded
// module holds no stale cache).
registerOntologyCacheClearer(clearDiffusionMapCache);
registerOntologyCacheClearer(clearDiffusionTargetsCache);
