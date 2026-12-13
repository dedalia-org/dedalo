/**
 * TOOL-DECLARED RICH-TEXT STORES — the components a tool names, by ddo_map
 * ROLE, as a store whose string content its client renders as HTML (owner
 * ruling 2026-11-27, rulings sheet row SUBTITLES;
 * WC-2026-11-27-subtitles-store-sanitized).
 *
 * Why a role and not a model: such a store is an ordinary component (today a
 * component_json, render class 'text') that the write engine would store
 * verbatim — it is the TOOL's client that renders it unescaped
 * (tool_subtitles: every non-'tc' block through the transcription's 'html'
 * class, then into CKEditor). So the write engine cannot learn it from the
 * model; it learns it from the tool declaration that names the component.
 * `write_value_gates.applyWriteValueGates` asks {@link isToolRichTextStore}
 * and sanitizes every string leaf of such a value, exactly as a text_area save.
 *
 * {@link RICH_TEXT_TOOL_ROLES} is the ONE place to extend: a tool whose client
 * renders a stored JSON's strings as markup adds its (tool, role) row here.
 *
 * The declaration sources are the two the picker-constraint index reads
 * (relations/picker_constraint.ts toolDeclaredTargetIndex): every ontology
 * node's `properties.tool_config` bag, and the effective tool-configuration
 * overrides (dd996 / dd1324, tools/config.ts). Each named tipo is resolved to
 * its DATA tipo (an alias in a ddo_map covers its target — the save door gates
 * under the data tipo).
 */

import { resolveDataTipo } from '../ontology/alias.ts';
import { createOntologyCache } from '../ontology/cache_factory.ts';
import { currentOntologyGeneration, memoizeAtGeneration } from '../ontology/cache_invalidation.ts';
import { getNodesWithProperty } from '../ontology/resolver.ts';
import { listEffectiveToolConfigurationOverrides, toolConfigGeneration } from './config.ts';

/** One (tool, role) pair whose named component is a rich-text store. */
export interface RichTextToolRole {
	readonly tool: string;
	readonly role: string;
	/** Why the store is rich text — what the tool's client does with it. */
	readonly reason: string;
}

export const RICH_TEXT_TOOL_ROLES: readonly RichTextToolRole[] = [
	{
		tool: 'tool_subtitles',
		role: 'subtitles_component',
		reason:
			'every non-tc block is rendered by the transcription html render class (render_tool_subtitles.js) and handed to CKEditor',
	},
];

/** One tool's ddo_map, from either declaration source. */
export interface ToolDdoMapBag {
	readonly toolName: string;
	readonly ddoMap: unknown;
}

/**
 * The tipos the bags name as a rich-text store — pure. A `tipo` that is not a
 * literal address ('self', missing, non-string) names nothing here: the index
 * has no runtime host to resolve it against.
 */
export function collectRichTextRoleTipos(bags: readonly ToolDdoMapBag[]): Set<string> {
	const tipos = new Set<string>();
	for (const bag of bags) {
		if (!Array.isArray(bag.ddoMap)) continue;
		const roles = rolesOfTool(bag.toolName);
		if (roles.length === 0) continue;
		for (const raw of bag.ddoMap) {
			const tipo = richTextStoreTipoOf(raw, roles);
			if (tipo !== null) tipos.add(tipo);
		}
	}
	return tipos;
}

/** The rich-text-store roles RICH_TEXT_TOOL_ROLES declares for one tool. */
function rolesOfTool(toolName: string): string[] {
	return RICH_TEXT_TOOL_ROLES.filter((entry) => entry.tool === toolName).map((entry) => entry.role);
}

/** One ddo_map entry's literal store tipo when its role is a store role, else null. */
function richTextStoreTipoOf(raw: unknown, roles: readonly string[]): string | null {
	if (raw === null || typeof raw !== 'object') return null;
	const { role, tipo } = raw as { role?: unknown; tipo?: unknown };
	if (typeof role !== 'string' || !roles.includes(role)) return null;
	return isLiteralTipo(tipo) ? tipo : null;
}

/** A literal address ('self', missing, empty or non-string names nothing). */
function isLiteralTipo(tipo: unknown): tipo is string {
	return typeof tipo === 'string' && tipo !== '' && tipo !== 'self';
}

/**
 * The derived index, rebuilt when EITHER source moved: a dd_ontology write
 * clears the ontology cache (factory-registered); a dd996 / dd1324 write bumps
 * the tool-config generation stamped here. One entry keyed by the whole index.
 */
const richTextStoreCache = createOntologyCache<
	'index',
	{ generation: number; tipos: ReadonlySet<string> }
>();

/** Every ontology node's tool_config bag, tool by tool. */
async function ontologyBags(): Promise<ToolDdoMapBag[]> {
	const bags: ToolDdoMapBag[] = [];
	for (const node of await getNodesWithProperty('tool_config')) {
		const bag = node.properties.tool_config;
		if (bag === null || typeof bag !== 'object' || Array.isArray(bag)) continue;
		for (const [toolName, config] of Object.entries(bag as Record<string, unknown>)) {
			bags.push({ toolName, ddoMap: (config as { ddo_map?: unknown } | null)?.ddo_map });
		}
	}
	return bags;
}

async function richTextStoreIndex(): Promise<ReadonlySet<string>> {
	const generation = toolConfigGeneration();
	const ontologyGeneration = currentOntologyGeneration();
	const cached = richTextStoreCache.get('index');
	if (cached !== undefined && cached.generation === generation) return cached.tipos;

	const overrides = await listEffectiveToolConfigurationOverrides();
	const named = collectRichTextRoleTipos([...(await ontologyBags()), ...overrides]);
	const tipos = new Set<string>();
	for (const tipo of named) tipos.add(await resolveDataTipo(tipo));

	// RCD-45: an ontology write that overlapped the build leaves it unmemoized.
	await memoizeAtGeneration(
		richTextStoreCache,
		'index',
		{ generation, tipos },
		ontologyGeneration,
		null,
	);
	return tipos;
}

/** Is `dataTipo` a component some tool declares as a rich-text store? */
export async function isToolRichTextStore(dataTipo: string): Promise<boolean> {
	return (await richTextStoreIndex()).has(dataTipo);
}
