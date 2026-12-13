/**
 * The SERVER-DERIVABLE property sets an element may be read with — the only
 * bases the client-config door (client_config.ts) judges a client
 * `source.properties` against (owner ruling D1, RC deep audit 2026-11-30: the
 * ontology's own config is the only inherited source).
 *
 * Two kinds, both ontology-authored, never client-authored:
 *   1. OWN — the element's alias-merged effective properties
 *      (ontology/alias.ts getEffectivePropertiesByTipo), exactly what a read
 *      without `source.properties` resolves from.
 *   2. TOOL ENTRY — a `tool_config.<tool>.ddo_map` entry that names the element
 *      and declares `properties` for it: the ontology bag of any node
 *      (`properties.tool_config`) or an effective tool-configuration override
 *      (dd996 / dd1324, tools/config.ts). The client builds that tool's
 *      component instance with the entry's properties (tool_common.js
 *      load_ddo_map) and sends them back on every read of the instance — e.g.
 *      tool_numisdata_order_coins' numisdata77 entry pages numisdata4 coins with
 *      its own columns. Offered ONLY for a tool the principal holds
 *      (tools/registry.ts getUserTools — the same grant the toolbar uses).
 *
 * The index is built once per ontology generation AND tool-config generation
 * (the picker_constraint.ts toolDeclaredTargetIndex shape) and handed out as
 * deep clones — a judged config is mutated downstream.
 */

import { createOntologyCache } from '../../ontology/cache_factory.ts';
import {
	currentOntologyGeneration,
	memoizeAtGeneration,
} from '../../ontology/cache_invalidation.ts';
import { getNodesWithProperty } from '../../ontology/resolver.ts';
import type { Principal } from '../../security/permissions.ts';
import {
	listEffectiveToolConfigurationOverrides,
	toolConfigGeneration,
} from '../../tools/config.ts';

/** One tool ddo_map entry that declares properties for an element. */
export interface ToolEntryProperties {
	readonly toolName: string;
	readonly properties: Record<string, unknown>;
}

/** element tipo → every tool entry declaring properties for it. */
type ToolEntryIndex = Map<string, ToolEntryProperties[]>;

const toolEntryIndexCache = createOntologyCache<
	'index',
	{ generation: number; index: ToolEntryIndex }
>();

/** A plain (non-array) object. */
export function isPlainObject(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Fold one ddo_map entry into the index when it names a tipo and declares properties. */
function indexEntry(index: ToolEntryIndex, toolName: string, entry: unknown): void {
	if (!isPlainObject(entry)) return;
	if (typeof entry.tipo !== 'string' || !isPlainObject(entry.properties)) return;
	const list = index.get(entry.tipo) ?? [];
	list.push({ toolName, properties: entry.properties });
	index.set(entry.tipo, list);
}

/** Fold one tool's ddo_map into the index. */
function indexDdoMap(index: ToolEntryIndex, toolName: string, ddoMap: unknown): void {
	if (!Array.isArray(ddoMap)) return;
	for (const entry of ddoMap) indexEntry(index, toolName, entry);
}

/** Source 1: every ontology node's `properties.tool_config` bag. */
async function indexOntologyBags(index: ToolEntryIndex): Promise<void> {
	for (const node of await getNodesWithProperty('tool_config')) {
		const bag = node.properties.tool_config;
		if (!isPlainObject(bag)) continue;
		for (const [toolName, config] of Object.entries(bag)) {
			indexDdoMap(index, toolName, isPlainObject(config) ? config.ddo_map : undefined);
		}
	}
}

/** Source 2: the effective tool-configuration overrides (dd996 / dd1324). */
async function indexOverrides(index: ToolEntryIndex): Promise<void> {
	for (const override of await listEffectiveToolConfigurationOverrides()) {
		indexDdoMap(index, override.toolName, override.ddoMap);
	}
}

/** The whole index, rebuilt when either source generation moved. */
async function toolEntryIndex(): Promise<ToolEntryIndex> {
	const generation = toolConfigGeneration();
	const ontologyGeneration = currentOntologyGeneration();
	const cached = toolEntryIndexCache.get('index');
	if (cached !== undefined && cached.generation === generation) return cached.index;
	const index: ToolEntryIndex = new Map();
	await indexOntologyBags(index);
	await indexOverrides(index);
	await memoizeAtGeneration(
		toolEntryIndexCache,
		'index',
		{ generation, index },
		ontologyGeneration,
		null,
	);
	return index;
}

/** The names of the tools the principal holds (undefined principal = internal: every tool). */
async function heldToolNames(principal: Principal | undefined): Promise<Set<string> | null> {
	if (principal === undefined) return null;
	const { getUserTools } = await import('../../tools/registry.ts');
	return new Set((await getUserTools(principal.userId)).map((tool) => tool.name));
}

/**
 * The tool-entry property sets declared for `tipo`, restricted to the tools
 * the principal holds. Deep clones.
 */
export async function toolEntryCandidates(
	tipo: string,
	principal: Principal | undefined,
): Promise<ToolEntryProperties[]> {
	const entries = (await toolEntryIndex()).get(tipo) ?? [];
	if (entries.length === 0) return [];
	const held = await heldToolNames(principal);
	return entries
		.filter((entry) => held === null || held.has(entry.toolName))
		.map((entry) => structuredClone(entry));
}

/** The element's OWN effective properties (alias-merged), a deep clone; `{}` when none. */
export async function ownCandidate(tipo: string): Promise<Record<string, unknown>> {
	const { getEffectivePropertiesByTipo } = await import('../../ontology/alias.ts');
	const own = await getEffectivePropertiesByTipo(tipo);
	return isPlainObject(own) ? structuredClone(own) : {};
}
