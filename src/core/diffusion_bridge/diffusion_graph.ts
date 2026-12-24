/**
 * Diffusion ontology-graph interpretation — the PURE half of the section
 * diffusion map (src/core/diffusion_bridge/diffusion_map.ts).
 *
 * Everything here is a function of a `DiffusionGraph`: node / children /
 * properties lookups over the dd1190 virtual diffusion tree. The module
 * imports NEITHER postgres.ts NOR env.ts by design — the DB-backed graph is
 * built in diffusion_map.ts (accessor subtree + external dd_ontology reads)
 * and handed in, so the walk rules (alias resolution, consumed reals, the
 * element/database/table context, the media-index selection) are testable
 * without a database and without the ontology drift that makes every element
 * resolve 'unknown' on a stale dd_ontology.
 *
 * The walk rules themselves are PHP diffusion_utils semantics (v7 flat
 * virtual tree, no v6 nested maps):
 *   - real nodes CONSUMED by an alias anywhere in the domain are skipped in
 *     their raw position (the alias re-parents them virtually);
 *   - every node UNDER a diffusion_element / diffusion_element_alias
 *     contributes its related 'section' tipos (the alias's REAL node's
 *     relations as fallback when the alias declares none);
 *   - alias nodes also descend into their real node's children.
 */

import { requireSqlIdentifier } from '../db/sql_identifier.ts';
import { nameOrLabelOf } from '../ontology/labels.ts';
import { globalTableMapsOf, globalTableTiposOf } from './global_tables.ts';

/** The dd_ontology row shape the diffusion walk reads. */
export interface DiffusionNode {
	tipo: string;
	parent: string | null;
	model: string;
	term: Record<string, string> | null;
	/**
	 * The language-free name and its flag (read through labels.ts
	 * nameOrLabelOf). Optional: an in-memory graph node may omit them and then
	 * reads as a row not derived yet (the legacy label reading, counted).
	 */
	machine_name?: string | null;
	use_machine_name?: boolean | null;
	relations: { tipo?: string }[] | null;
}

/**
 * The graph seam: the three ontology lookups the walk needs. The DB-backed
 * implementation resolves in-tree nodes from the accessor subtree and falls
 * back to dd_ontology for anything outside it (alias targets, related
 * sections); a test implementation is a plain in-memory map.
 */
export interface DiffusionGraph {
	node(tipo: string): Promise<DiffusionNode | null>;
	children(tipo: string): Promise<string[]>;
	properties(tipo: string): Promise<Record<string, unknown> | null>;
}

/** One publish target of a section (PHP diffusion_delete step 2). */
export interface DiffusionSqlTarget {
	/**
	 * THE PUBLISHING ELEMENT — the tipo a publication run is enqueued and
	 * ledgered under (job spec diffusion_element_tipo, dd1758 dd1766). For a
	 * diffusion_element_alias that is the ALIAS (RCY-089/095): the real element
	 * it re-parents is consumed domain-wide and never compiles on its own, so a
	 * target keyed by the real tipo matched no runner debt and no compiled plan.
	 */
	element_tipo: string;
	/**
	 * The REAL element an alias re-parents (absent for a real element). Matched
	 * beside element_tipo by every element restriction, so a ledger row written
	 * under the real tipo before RCY-089 still addresses its targets.
	 */
	element_real_tipo?: string;
	type: string;
	database_name: string;
	table_name: string;
	/** true when the emitting node is a table_alias (real tables win selection). */
	table_is_alias?: boolean;
	/**
	 * The GLOBAL (aggregate) tables in the same database that also hold this
	 * section's rows under `<section_tipo>_<section_id>` (the table node's
	 * `global_table_maps`, global_tables.ts). Withdrawn with the source row; a
	 * target is confirmed only when they are. Absent = none.
	 */
	global_tables?: string[];
	/**
	 * RCX-056/066: the OTHER sections whose targets name this same (database,
	 * table). A source table has no section_tipo column — its rows are keyed
	 * (section_id, lang) only — so its ids cannot be attributed to one section:
	 * no delete, reconcile or marker rebuild may act on it (the compile refuses
	 * the shape; this marks what an uncompiled ontology still says). Absent = sole owner.
	 */
	shared_with?: string[];
}

/** One media-index publication target (PHP resolve_media_index_targets). */
export interface MediaIndexTarget {
	database_name: string;
	table_name: string;
	section_tipo: string;
}

/** Frozen constant table (not a cache): the two element models. */
const ELEMENT_MODELS: ReadonlySet<string> = new Set([
	'diffusion_element',
	'diffusion_element_alias',
]);

async function relationsOf(graph: DiffusionGraph, tipo: string): Promise<string[]> {
	return ((await graph.node(tipo))?.relations ?? [])
		.map((link) => link.tipo)
		.filter((t): t is string => typeof t === 'string');
}

async function relatedByModel(
	graph: DiffusionGraph,
	tipo: string,
	wanted: string,
): Promise<string[]> {
	const out: string[] = [];
	for (const target of await relationsOf(graph, tipo)) {
		if ((await graph.node(target))?.model === wanted) out.push(target);
	}
	return out;
}

/**
 * The domain node: the `root` child of model 'diffusion_domain' whose term
 * equals the configured domain name. Null when no child matches (fresh
 * install / misconfigured DEDALO_DIFFUSION_DOMAIN) — the caller returns an
 * empty map, matching PHP's early return.
 */
export async function resolveDomainTipo(
	graph: DiffusionGraph,
	root: string,
	domainName: string,
): Promise<string | null> {
	for (const child of await graph.children(root)) {
		const node = await graph.node(child);
		// The domain is a name node: matched by its machine name (nameOrLabelOf).
		if (node?.model === 'diffusion_domain' && nameOrLabelOf(node) === domainName) {
			return child;
		}
	}
	return null;
}

/**
 * Alias target: the first RELATED node of model (alias's model minus
 * '_alias'), chained up to `depth` hops. Null for a non-alias node, for an
 * alias that relates nothing, and for a chain that exceeds the budget (a
 * cycle terminates there).
 */
export async function resolveAliasTarget(
	graph: DiffusionGraph,
	tipo: string,
	depth = 10,
): Promise<string | null> {
	if (depth <= 0) return null;
	const model = (await graph.node(tipo))?.model ?? '';
	if (!model.includes('_alias')) return null;
	const target = (await relatedByModel(graph, tipo, model.replace('_alias', '')))[0] ?? null;
	if (target === null) return null;
	const targetModel = (await graph.node(target))?.model ?? '';
	return targetModel.includes('_alias') ? resolveAliasTarget(graph, target, depth - 1) : target;
}

/** Every descendant of `tipo`, depth-first (the node itself excluded). */
async function subtreeOf(graph: DiffusionGraph, tipo: string): Promise<string[]> {
	const acc: string[] = [];
	const collect = async (current: string): Promise<void> => {
		for (const child of await graph.children(current)) {
			acc.push(child);
			await collect(child);
		}
	};
	await collect(tipo);
	return acc;
}

/** The REAL nodes the given nodes' aliases point at (non-aliases contribute none). */
async function aliasConsumedReals(
	graph: DiffusionGraph,
	tipos: readonly string[],
): Promise<Set<string>> {
	const consumed = new Set<string>();
	for (const tipo of tipos) {
		const real = await resolveAliasTarget(graph, tipo); // null unless an alias
		if (real !== null) consumed.add(real);
	}
	return consumed;
}

/**
 * Real nodes consumed by an alias anywhere under the domain — they are
 * skipped in their raw tree position because the alias re-parents them.
 */
export async function collectConsumedReals(
	graph: DiffusionGraph,
	domainTipo: string,
): Promise<Set<string>> {
	return aliasConsumedReals(graph, await subtreeOf(graph, domainTipo));
}

/**
 * Is this node re-parented AWAY from its raw tree position by an alias?
 *
 * The one skip rule of both walks, in one place. An alias node is never
 * skipped (it IS the new position). A real ELEMENT is skipped domain-wide (an
 * element alias re-parents the whole element); anything INSIDE an element is
 * skipped only when an alias OF THAT ELEMENT consumes it — a table aliased by
 * a different element still publishes its own section there.
 *
 * `elementKey` is the tipo of the enclosing element AS IT PUBLISHES (an element
 * alias stays the alias) in both walks, as in the compile's (plan/virtual_tree.ts).
 */
function isReparentedAway(args: {
	tipo: string;
	model: string;
	elementKey: string | null;
	consumed: ReadonlySet<string>;
	consumedByElement: ReadonlyMap<string, ReadonlySet<string>>;
}): boolean {
	const { tipo, model, elementKey, consumed, consumedByElement } = args;
	if (model.includes('_alias')) return false;
	if (ELEMENT_MODELS.has(model)) return consumed.has(tipo);
	if (elementKey === null) return false;
	return consumedByElement.get(elementKey)?.has(tipo) ?? false;
}

/**
 * The node's related 'section' tipos, with the alias fallback: an alias that
 * declares no relations of its own borrows its REAL node's (PHP resolve_node).
 */
async function relatedSections(
	graph: DiffusionGraph,
	tipo: string,
	realTipo: string | null,
): Promise<string[]> {
	const sections = await relatedByModel(graph, tipo, 'section');
	if (sections.length > 0 || realTipo === null) return sections;
	return relatedByModel(graph, realTipo, 'section');
}

/**
 * Children of the node, plus the real node's children when it is an alias
 * (the alias descends into what it re-parents).
 *
 * `aliasRealTipo` is the ALIAS-RESOLVED target and MUST be null for a non-alias
 * node — pass `resolveAliasTarget()`'s result only after the model check, never
 * unconditionally, or a real node would absorb another node's children.
 */
async function walkChildren(
	graph: DiffusionGraph,
	tipo: string,
	aliasRealTipo: string | null,
): Promise<Set<string>> {
	const children = new Set(await graph.children(tipo));
	if (aliasRealTipo !== null) {
		for (const child of await graph.children(aliasRealTipo)) children.add(child);
	}
	return children;
}

/**
 * Alias-consumed real nodes, SCOPED PER DIFFUSION ELEMENT.
 *
 * A real node is "re-parented" only for the element whose own subtree carries
 * the alias that points at it. The domain-wide variant above cannot express
 * that: the ts_web table mht96 lives under element mht50 and publishes section
 * mht72, but two aliases in OTHER elements (mht149 under mht2, mht147 under
 * mht145) also target it — so mht96 counted as consumed everywhere and the
 * section walk skipped it inside its own element too. mht72 then never entered
 * the section map, `haveSectionDiffusion('mht72')` returned false and the
 * Difusión tool disappeared for those records, while v6 (which enumerates
 * table + table_alias per element and resolves each one's own section) offers
 * it. Keyed by the element's own tipo ONLY: an element alias and its real element
 * (or two aliases of one) have different sets, so an entry under the real tipo
 * was the last writer's, and a delete addressed a table no run had written (RDA-618).
 */
export async function collectConsumedRealsByElement(
	graph: DiffusionGraph,
	domainTipo: string,
): Promise<Map<string, ReadonlySet<string>>> {
	const out = new Map<string, ReadonlySet<string>>();

	const visit = async (tipo: string, depth: number): Promise<void> => {
		if (depth > 20) return;
		const model = (await graph.node(tipo))?.model ?? '';
		if (ELEMENT_MODELS.has(model)) {
			out.set(tipo, await aliasConsumedReals(graph, await subtreeOf(graph, tipo)));
		}
		for (const child of await graph.children(tipo)) await visit(child, depth + 1);
	};
	await visit(domainTipo, 0);
	return out;
}

/**
 * Sections that participate in ANY diffusion output under the domain (the
 * getSectionDiffusionMap keys): a node's FIRST related section, the one it publishes.
 */
export async function walkDiffusionSections(
	graph: DiffusionGraph,
	domainTipo: string,
): Promise<Set<string>> {
	const map = new Set<string>();
	// Domain-wide for ELEMENTS (an element alias re-parents the whole element),
	// element-scoped for the nodes INSIDE one (a table aliased by another
	// element still publishes its own section).
	const consumed = await collectConsumedReals(graph, domainTipo);
	const consumedByElement = await collectConsumedRealsByElement(graph, domainTipo);

	const walk = async (
		tipo: string,
		underElement: boolean,
		depth: number,
		elementTipo: string | null,
	): Promise<void> => {
		if (depth > 20) return;
		const model = (await graph.node(tipo))?.model ?? '';
		const isElement = ELEMENT_MODELS.has(model);
		const currentElementTipo = isElement ? tipo : elementTipo;
		if (
			isReparentedAway({ tipo, model, elementKey: currentElementTipo, consumed, consumedByElement })
		) {
			return;
		}
		const realTipo = model.includes('_alias') ? await resolveAliasTarget(graph, tipo) : null;

		if (underElement) {
			const [section] = await relatedSections(graph, tipo, realTipo);
			if (section !== undefined) map.add(section);
		}

		for (const child of await walkChildren(graph, tipo, realTipo)) {
			await walk(child, underElement || isElement, depth + 1, currentElementTipo);
		}
	};
	await walk(domainTipo, false, 0, null);
	return map;
}

/** The element context carried down the walk (database is FIRST-WINS). */
interface ElementContext {
	/** The publishing element (the alias itself for an element alias). */
	tipo: string;
	/** The real element (== tipo for a real element). */
	realTipo: string;
	type: string;
	database: string | null;
}

/** Frozen constant table (not a cache): the two database models. */
const DATABASE_MODELS: ReadonlySet<string> = new Set(['database', 'database_alias']);

/**
 * The context an element node opens: its real tipo + its diffusion type. An
 * alias inherits the real node's properties when it declares none of its own
 * (PHP resolve_node); an element without a declared type is 'unknown'.
 */
async function resolveElementContext(
	graph: DiffusionGraph,
	tipo: string,
	realTipo: string | null,
): Promise<ElementContext> {
	const properties = await elementProperties(graph, tipo, realTipo);
	const declared = (properties as { diffusion?: { type?: string } } | null)?.diffusion?.type;
	return {
		tipo,
		realTipo: realTipo ?? tipo,
		type: declared || 'unknown', // null / '' / absent all mean 'unknown'
		database: null,
	};
}

/** An element's publication identity: the alias resolution and the effective properties. */
export interface ElementIdentity {
	/** The element as named (an alias stays the alias). */
	tipo: string;
	/** The real element an alias re-parents; null for a real element (or an unresolvable alias). */
	realTipo: string | null;
	/** The effective properties: the alias's own when it declares any, else the real node's. */
	properties: Record<string, unknown> | null;
}

/**
 * THE ONE RULE that names an element's effective properties (service_name,
 * type) for every door that has to find what a run published — the delete
 * door's per-record file path, the public_tier reconcile's file scan — the
 * same rule the publish side applies (plan/virtual_tree.ts resolveNode: alias
 * own properties win, the real node's otherwise). RCY-095: those doors read the
 * REAL node's service_name, so an alias declaring its own published into one
 * directory and was withdrawn / reconciled in another.
 */
export async function resolveElementIdentity(
	graph: DiffusionGraph,
	tipo: string,
): Promise<ElementIdentity> {
	const realTipo = await resolveAliasTarget(graph, tipo);
	return { tipo, realTipo, properties: await elementProperties(graph, tipo, realTipo) };
}

/** The element's own properties, or the real node's when it declares none. */
async function elementProperties(
	graph: DiffusionGraph,
	tipo: string,
	realTipo: string | null,
): Promise<Record<string, unknown> | null> {
	const own = await graph.properties(tipo);
	if (realTipo === null) return own;
	return own !== null && Object.keys(own).length > 0 ? own : await graph.properties(realTipo);
}

/**
 * The global table names a table node's maps resolve to (key-level real
 * fallback). Lockstep with the plan compiler (plan/global_tables.ts): a target
 * that is not a `table` node, or whose name the chokepoint rejects, was never
 * published and is skipped here.
 *
 * DELIBERATELY A SUPERSET of what the compiler writes in one respect: a map
 * naming a column that exists nowhere REFUSES its element at compile (owner
 * C11, 2026-11-13 — nothing of that element publishes), yet still names its
 * table here. This is the WITHDRAW set — v6 wrote such maps (skipping the
 * unknown column), so a migrated install holds their rows, and a record delete
 * / reconcile apply must still withdraw them. A DELETE on a row publish never
 * wrote is a no-op. The reconcile's MISSING side does not read this set for
 * globals: it asks the compiled plan (public_tier_reconcile.ts
 * globalWrittenProbe), so the superset never shows as drift no republish clears.
 */
async function globalTablesOfNode(
	graph: DiffusionGraph,
	tipo: string,
	realTipo: string | null,
): Promise<string[]> {
	const maps = globalTableMapsOf(
		await graph.properties(tipo),
		realTipo !== null ? await graph.properties(realTipo) : null,
	);
	const names: string[] = [];
	for (const globalTipo of globalTableTiposOf(maps)) {
		const name = await globalTableNameOf(graph, globalTipo);
		if (name !== null && !names.includes(name)) names.push(name);
	}
	return names;
}

/** A global node's published name, or null when publish would never have created it. */
async function globalTableNameOf(graph: DiffusionGraph, tipo: string): Promise<string | null> {
	const node = await graph.node(tipo);
	if (node?.model !== 'table') return null;
	try {
		return requireSqlIdentifier(nameOrLabelOf(node) ?? '', 'table');
	} catch {
		return null; // a name publish refuses was never created
	}
}

/** One (section, publishing node) hit of the target walk, materialized after it. */
interface TargetHit {
	section: string;
	element: ElementContext;
	table: string | null;
	tableIsAlias: boolean;
	globalTables: string[];
}

/**
 * The hit a node under an element contributes: its FIRST related section only
 * (RCX-066) — the section the runner publishes through it (plan/virtual_tree.ts
 * publishedSectionOf, the same rule: RDA-553). A second related section
 * was never written there; emitting it made the delete door and the media-index
 * rebuild act on another section's rows under its ids.
 */
async function sectionHitsOf(
	graph: DiffusionGraph,
	node: { tipo: string; realTipo: string | null; model: string; label: string | null },
	element: ElementContext,
): Promise<TargetHit[]> {
	const [section] = await relatedSections(graph, node.tipo, node.realTipo);
	if (section === undefined) return [];
	const globalTables = await globalTablesOfNode(graph, node.tipo, node.realTipo);
	return [
		{
			section,
			element,
			table: node.label,
			tableIsAlias: node.model === 'table_alias',
			globalTables,
		},
	];
}

/** The (database, table) a SOURCE-table target writes, or null (file type / unaddressed). */
function sourceTableKey(target: DiffusionSqlTarget): string | null {
	if (target.type !== 'sql' && target.type !== 'socrata') return null;
	if (target.database_name === '' || target.table_name === '') return null;
	return `${target.database_name}|${target.table_name}`;
}

/**
 * RCX-056/066: mark every source-table target whose (database, table) more
 * than one section claims — `shared_with` names the others. ONE rule, read by
 * every consumer that would attribute a table's ids to one section.
 */
export function markSharedSourceTables(map: ReadonlyMap<string, DiffusionSqlTarget[]>): void {
	const owners = sourceTableOwners(map);
	for (const [section, list] of map) {
		for (const target of list) {
			const set = owners.get(sourceTableKey(target) ?? '');
			if (set === undefined || set.size < 2) continue;
			target.shared_with = [...set].filter((other) => other !== section).sort();
		}
	}
}

/**
 * The targets a publication run WRITES (RDA-1765): one per (section, element), the first
 * real table in walk order, else the first alias — plan/virtual_tree.ts
 * getSectionNodeForElement, the node the compile's own owner check claims by
 * (plan/source_table_owners.ts). `list` is one section's targets, in walk order.
 */
function writtenTargets(list: readonly DiffusionSqlTarget[]): Set<DiffusionSqlTarget> {
	const byElement = new Map<string, DiffusionSqlTarget>();
	for (const target of list.filter(isTableTarget)) {
		const held = byElement.get(target.element_tipo);
		const realOverAlias = held?.table_is_alias === true && target.table_is_alias !== true;
		if (held === undefined || realOverAlias) byElement.set(target.element_tipo, target);
	}
	return new Set(byElement.values());
}

/**
 * Drop a target no run writes when ANOTHER section owns its table (RDA-1765): a second real
 * table node kept for withdrawal is harmless on a table nobody writes, but a delete by
 * section_id there — or a media index built from it — would act on the owner's records.
 */
function dropForeignOwnedTargets(map: Map<string, DiffusionSqlTarget[]>): void {
	const owners = sourceTableOwners(map);
	for (const [section, list] of map) {
		const written = writtenTargets(list);
		const kept = list.filter((target) => {
			const held = owners.get(sourceTableKey(target) ?? '');
			return held === undefined || written.has(target) || held.has(section);
		});
		map.set(section, kept);
	}
}

/** (database|table) → the sections whose WRITTEN source-table target names it. */
function sourceTableOwners(
	map: ReadonlyMap<string, readonly DiffusionSqlTarget[]>,
): Map<string, Set<string>> {
	const owners = new Map<string, Set<string>>();
	for (const [section, list] of map) {
		for (const key of [...writtenTargets(list)].map(sourceTableKey)) {
			if (key === null) continue;
			const set = owners.get(key) ?? new Set<string>();
			set.add(section);
			owners.set(key, set);
		}
	}
	return owners;
}

/** Add one hit to the per-section target map (dedup by element + db|table; globals merged). */
function materializeHit(map: Map<string, DiffusionSqlTarget[]>, hit: TargetHit): void {
	let databaseName: string;
	let tableName: string;
	try {
		databaseName = hit.element.database
			? requireSqlIdentifier(hit.element.database, 'database')
			: '';
		tableName = hit.table ? requireSqlIdentifier(hit.table, 'table') : '';
	} catch {
		return;
	}
	const list = map.get(hit.section) ?? [];
	const existing = list.find(
		(t) =>
			t.element_tipo === hit.element.tipo &&
			t.database_name === databaseName &&
			t.table_name === tableName,
	);
	if (existing !== undefined) {
		mergeGlobalTables(existing, hit.globalTables);
		return;
	}
	const target: DiffusionSqlTarget = {
		element_tipo: hit.element.tipo,
		type: hit.element.type,
		database_name: databaseName,
		table_name: tableName,
		table_is_alias: hit.tableIsAlias,
	};
	if (hit.element.realTipo !== hit.element.tipo) target.element_real_tipo = hit.element.realTipo;
	mergeGlobalTables(target, hit.globalTables);
	list.push(target);
	map.set(hit.section, list);
}

/**
 * Per-section publish targets: every virtual node under a diffusion element
 * becomes a target of its FIRST related section (the one the runner publishes
 * through it; RCX-066), and a (database, table) more than one section claims
 * is marked `shared_with` (RCX-056) — the pair (database node label
 * under the element, the node's own label) is the published table address.
 * File-based types (rdf/xml/markdown) come out with empty db/table.
 *
 * DIFF-A (2026-07-28 audit): the ontology-label database/table names go
 * through the SAME chokepoint the publish plan uses (requireSqlIdentifier),
 * so delete targets are byte-identical to what was published. A label publish
 * would REJECT is skipped here too (keeps the two in lockstep).
 */
export async function walkDiffusionTargets(
	graph: DiffusionGraph,
	domainTipo: string,
): Promise<Map<string, DiffusionSqlTarget[]>> {
	const map = new Map<string, DiffusionSqlTarget[]>();
	const consumed = await collectConsumedReals(graph, domainTipo);
	const consumedByElement = await collectConsumedRealsByElement(graph, domainTipo);

	const pending: TargetHit[] = [];

	const walk = async (
		tipo: string,
		element: ElementContext | null,
		depth: number,
	): Promise<void> => {
		if (depth > 20) return;
		const node = await graph.node(tipo);
		const model = node?.model ?? '';
		// Elements: domain-wide (an element alias re-parents the whole element).
		// Inside an element: scoped — a real table aliased by a DIFFERENT element
		// still publishes its own section here (mht96 -> mht72).
		if (
			isReparentedAway({
				tipo,
				model,
				elementKey: element?.tipo ?? null,
				consumed,
				consumedByElement,
			})
		) {
			return;
		}
		const realTipo = model.includes('_alias') ? await resolveAliasTarget(graph, tipo) : null;
		// Mixed class: database / table nodes are named by their machine name,
		// elements by their label (labels.ts nameOrLabelOf).
		const label = nameOrLabelOf(node ?? undefined);

		let currentElement = element;
		if (ELEMENT_MODELS.has(model)) {
			currentElement = await resolveElementContext(graph, tipo, realTipo);
		} else if (element !== null && DATABASE_MODELS.has(model)) {
			// database node label, FIRST-WINS for the element it hangs under
			if (element.database === null && label !== null) element.database = label;
		}

		if (element !== null) {
			pending.push(...(await sectionHitsOf(graph, { tipo, realTipo, model, label }, element)));
		}

		for (const child of await walkChildren(graph, tipo, realTipo)) {
			await walk(child, currentElement, depth + 1);
		}
	};
	await walk(domainTipo, null, 0);

	// materialize (database labels resolved after the full walk), dedup per
	// section by db|table
	for (const hit of pending) materializeHit(map, hit);
	keepWrittenTargets(map);
	dropForeignOwnedTargets(map);
	markSharedSourceTables(map);
	return map;
}

/** A source-table target (sql/socrata) — the only kind a table node selection applies to. */
function isTableTarget(target: DiffusionSqlTarget): boolean {
	return target.type === 'sql' || target.type === 'socrata';
}

/**
 * THE ONE NODE-SELECTION RULE (RCY-253): keep only the table targets a
 * publication run WRITES. The compile publishes a section through ONE node
 * per element (plan/virtual_tree.ts getSectionNodeForElement): a REAL 'table'
 * wins over a 'table_alias', an alias only as fallback (first alias). So per
 * (section, element), an alias target is dropped when the element also has a
 * real table for the section, and every alias after the first is dropped when
 * it has none. v6 wrote the same way, so nothing was ever published there.
 *
 * Every consumer reads THIS list — the delete door, the shared-table owner
 * rule (markSharedSourceTables), the public_tier reconcile and the media-index
 * selection — so an alias node the compile never writes can no longer mark
 * another section's table `shared_with` (which made that section's record
 * deletes terminal) nor be indexed. Real tables are all kept: deleting a row
 * a run never wrote is a no-op, and a withdraw set may be a superset — except on a
 * table another section owns (dropForeignOwnedTargets). WHO owns a table is a narrower
 * question than what may be withdrawn: only the written node claims it (writtenTargets).
 */
export function keepWrittenTargets(map: Map<string, DiffusionSqlTarget[]>): void {
	for (const [section, list] of map) {
		const withRealTable = new Set(
			list.filter((t) => isTableTarget(t) && t.table_is_alias !== true).map((t) => t.element_tipo),
		);
		const aliasKept = new Set<string>();
		const kept = list.filter((target) => {
			if (!isTableTarget(target) || target.table_is_alias !== true) return true;
			if (withRealTable.has(target.element_tipo)) return false; // real wins
			if (aliasKept.has(target.element_tipo)) return false; // first alias only
			aliasKept.add(target.element_tipo);
			return true;
		});
		map.set(section, kept);
	}
}

/** Only a sql/socrata target with a database writes global tables. */
function writesGlobalTables(target: DiffusionSqlTarget): boolean {
	return (target.type === 'sql' || target.type === 'socrata') && target.database_name !== '';
}

/** Add global table names to a target (only sql/socrata targets with a database write them). */
function mergeGlobalTables(target: DiffusionSqlTarget, names: readonly string[]): void {
	if (names.length === 0 || !writesGlobalTables(target)) return;
	const merged = [...(target.global_tables ?? [])];
	for (const name of names) if (!merged.includes(name)) merged.push(name);
	target.global_tables = merged;
}

/**
 * EVERY sql/socrata publication target, deduped — PHP
 * dd_diffusion_api::resolve_media_index_targets. File-based elements
 * (rdf/xml/markdown) and targets without a database or table name are
 * skipped, as PHP does. The node selection (a REAL 'table' wins over a
 * 'table_alias', first alias as fallback) is applied ONCE, per (section,
 * element), by the target walk itself (keepWrittenTargets, RCY-253) — the same
 * rule the compile writes by — so this selection only dedupes what is left by
 * (database, table). Order is section-major — the engine treats the list as a
 * set.
 *
 * D12, FIXED 2026-08-09: the key is (database, table), never `database_name`
 * alone. RCY-253, 2026-12-11: the real-preferred rule moved from per DATABASE
 * (across elements) to per ELEMENT (what the compile writes): an alias table
 * another element writes in a database that also holds a real table is
 * indexed now. Ledgered:
 * engineering/wire_contract/WC-2026-08-09-media-index-target-selection.md.
 */
export function selectMediaIndexTargets(
	bySection: ReadonlyMap<string, readonly DiffusionSqlTarget[]>,
): MediaIndexTarget[] {
	const targets: MediaIndexTarget[] = [];
	for (const [sectionTipo, list] of bySection) {
		for (const target of selectSectionMediaIndexTargets(list)) {
			targets.push({
				database_name: target.database_name,
				table_name: target.table_name,
				section_tipo: sectionTipo,
			});
		}
	}
	return targets;
}

/** One section's indexable targets, in first-seen order: every distinct (database, table) pair. */
function selectSectionMediaIndexTargets(list: readonly DiffusionSqlTarget[]): DiffusionSqlTarget[] {
	const chosen = new Map<string, DiffusionSqlTarget>();
	for (const target of list) {
		const key = sourceTableKey(target);
		if (key !== null && !chosen.has(key)) chosen.set(key, target);
	}
	return [...chosen.values()];
}
