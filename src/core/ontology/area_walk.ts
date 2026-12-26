/**
 * THE AREA WALK — the ordered, model-filtered area and section nodes of the installed
 * ontology. A leaf: the menu, the maintenance catalogs and the records-filter datalist
 * read it without reaching the menu's own permission and tool layers.
 */

import { config } from '../../config/config.ts';
import {
	AREA_CHILD_EXCLUDE_MODELS,
	AREA_CHILD_INCLUDE_MODELS,
	applyAreasDeny,
	MENU_ROOT_MODEL_ORDER,
} from '../concepts/area.ts';
import { DD_ONTOLOGY_SIBLING_ORDER_SQL } from '../db/dd_ontology.ts';
import { sql } from '../db/postgres.ts';
import { getEffectiveAreasDeny } from '../resolve/server_state.ts';
import { createOntologyCache } from './cache_factory.ts';
import {
	currentOntologyGeneration,
	memoizeAtGeneration,
	registerOntologyCacheClearer,
} from './cache_invalidation.ts';
import { compareSiblingOrder, getModelByTipo } from './resolver.ts';

/** One raw ontology row used by the walk. */
interface OntologyAreaRow {
	tipo: string;
	model: string;
	parent: string | null;
	order_number: number | null;
	id: number;
	term: Record<string, string> | null;
	properties: { tool_config?: unknown } | null;
}

/**
 * Cached ordered area walk (singleton key). The rows carry RAW `term` lang-maps
 * — label resolution (resolveLabel, per-request application lang) happens
 * downstream on every call, so the key needs NO lang dimension. Consumers must
 * treat the rows as READ-ONLY (the section_tool enrichment deep-clones
 * tool_config before enriching). The section_tool term-row cache moved to
 * ontology/labels.ts (getOntologyTermLabel, cleared with clearLabelCache) —
 * via term_label.ts 2026-07-10, folded into labels.ts 2026-11-04.
 */
const areaWalkCache = createOntologyCache<'walk', OntologyAreaRow[]>();

export function clearAreaWalkCache(): void {
	areaWalkCache.clear();
}
registerOntologyCacheClearer(clearAreaWalkCache);

/**
 * The raw ordered area walk shared by the menu (deny-filters it) and the
 * config_areas/menu_skip_tipos widget catalogs (which must see EVERYTHING):
 * roots in the fixed model order, then a depth-first pre-order walk of the
 * include/exclude-filtered ontology children. No deny filter here.
 *
 * Callers: the menu (handlers/menu.ts), the boot warm-up and {@link shownAreaRows}.
 */
export async function collectAreaRows(): Promise<OntologyAreaRow[]> {
	const cached = areaWalkCache.get('walk');
	if (cached !== undefined) return cached;
	const generation = currentOntologyGeneration();

	// One bulk read of every node that can appear in (or be a root of) the menu,
	// then walk it in memory — far cheaper than a query per node.
	const wantedModels = [...MENU_ROOT_MODEL_ORDER, ...AREA_CHILD_INCLUDE_MODELS];
	const placeholders = wantedModels.map((_, index) => `$${index + 1}`).join(', ');
	// Rows in THE sibling order (DD_ONTOLOGY_SIBLING_ORDER_SQL), so the root
	// pick below (`rows.find` per root model) is the ordered one — the same row
	// the permissions tree picks (T2-SC-5b).
	const rows = (await sql.unsafe(
		`SELECT tipo, model, parent, order_number, id, term, properties
		 FROM dd_ontology
		 WHERE model IN (${placeholders})
		 ORDER BY ${DD_ONTOLOGY_SIBLING_ORDER_SQL}`,
		wantedModels,
	)) as OntologyAreaRow[];

	const childrenByParent = new Map<string, OntologyAreaRow[]>();
	for (const row of rows) {
		if (row.parent === null) continue;
		const siblings = childrenByParent.get(row.parent);
		if (siblings === undefined) childrenByParent.set(row.parent, [row]);
		else siblings.push(row);
	}
	// THE sibling order (resolver.ts compareSiblingOrder: order_number, NULL
	// last, tipo) — the order the permissions tree walks too.
	for (const siblings of childrenByParent.values()) {
		siblings.sort((a, b) => compareSiblingOrder(siblingKey(a), siblingKey(b)));
	}

	const collected: OntologyAreaRow[] = [];

	// Depth-first pre-order over the kept children (recursion descends only into
	// nodes whose model passes the include/exclude filter).
	const walkChildren = async (parentTipo: string): Promise<void> => {
		const children = childrenByParent.get(parentTipo) ?? [];
		for (const child of children) {
			const runtimeModel = (await getModelByTipo(child.tipo)) ?? child.model;
			if (
				!AREA_CHILD_INCLUDE_MODELS.has(runtimeModel) ||
				AREA_CHILD_EXCLUDE_MODELS.has(runtimeModel)
			) {
				continue;
			}
			collected.push(child);
			await walkChildren(child.tipo);
		}
	};

	// Roots in the fixed model order; each root is a singleton in the ontology.
	for (const rootModel of MENU_ROOT_MODEL_ORDER) {
		// the FIRST row of the model in sibling order (rows arrive ordered)
		const rootRow = rows.find((row) => row.model === rootModel);
		if (rootRow === undefined) continue; // model not defined on this install
		collected.push(rootRow);
		await walkChildren(rootRow.tipo);
	}

	await memoizeAtGeneration(areaWalkCache, 'walk', collected, generation, null);
	return collected;
}

/** A walk row as compareSiblingOrder reads it (NULL order_number sorts last). */
function siblingKey(row: OntologyAreaRow): { orderNumber: number; tipo: string } {
	return {
		orderNumber: row.order_number === null ? Number.POSITIVE_INFINITY : Number(row.order_number),
		tipo: row.tipo,
	};
}

/**
 * The walk without the denied areas. THE AREAS DENY LAW (concepts/area.ts
 * applyAreasDeny — the one filter the permissions tree applies too): a denied area
 * hides itself AND its subtree.
 */
export async function shownAreaRows(): Promise<OntologyAreaRow[]> {
	const denySet = new Set(getEffectiveAreasDeny(config.menu.areasDeny));
	return applyAreasDeny(await collectAreaRows(), denySet);
}
