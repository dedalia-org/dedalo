/**
 * THE ONE BASE OWN-CONFIG RESOLVER — an element's OWN request_config, before
 * any caller injection (PHP `build_request_config` → `get_ar_request_config`
 * over `resolve_source_properties`).
 *
 * Until 2026-11-03 the engine built this three different ways, and they
 * disagreed:
 *   - relations/models/portal.ts (the section-read data path): the RAW node
 *     properties in mode 'edit' for edit cells, and a raw section_list map
 *     (section/list_definitions/section_list.ts) for list cells;
 *   - section/read.ts readComponentData (get_data): the alias-merged
 *     properties in mode 'edit';
 *   - resolve/structure_context.ts (the context): alias-aware, the REAL mode,
 *     the section Site-B swap.
 * The context's build was the most correct one (alias merge, real mode, the
 * list section_list swap, the rqo properties override), so it is THE build;
 * the other two now call this function (through relations/element_node.ts
 * resolveElement) and data and context resolve the same config.
 *
 * THE CHAIN, in order:
 *   1. override  — an rqo `source.properties` REPLACES the ontology properties
 *                  (PHP dd_core_api read :2305-2308 `set_properties` runs before
 *                  the build; tool component instances read this way);
 *   2. alias     — otherwise the alias-merged effective properties
 *                  (ontology/alias.ts getEffectivePropertiesByTipo; a plain
 *                  node's own properties for every non-alias);
 *   3. section_list swap — in list / list_thesaurus mode the section_list(_thesaurus)
 *                  child's properties stand in (PHP resolve_source_properties
 *                  "Site B": here for SECTION owners — a section with its own
 *                  source.request_config keeps it — and inside
 *                  buildRequestConfigForElement for component owners);
 *   4. real mode — built in the mode the element actually renders in (a
 *                  Time Machine cell is mode 'list', WC-2026-08-14).
 *
 * PURE OF REQUEST STATE except what the builders already read through ALS (the
 * section preset's user, a section owner's step-11 grant) — no module state.
 */

import { chargeRequestBudget } from '../../api/request_budget.ts';
import type { ApiNotice } from '../../errors/schema.ts';
import { getModelByTipo, getNode } from '../../ontology/resolver.ts';
import { buildRequestConfigForElement, findSectionListChild } from './build.ts';
import type { JudgedConfig } from './client_config.ts';
import type { ParsedRequestConfigItem } from './explicit.ts';
import { expandFixedFilter, readsOwningRecord } from './filters.ts';
import { childrenViewOf } from './implicit.ts';

/** What the one resolver needs to know about the element. */
export interface OwnConfigRequest {
	readonly tipo: string;
	/** The section the element's config resolves against ('self' targets, fixed_filter owner). */
	readonly sectionTipo: string;
	/** The REAL render mode (list / edit / search / list_thesaurus …). */
	readonly mode: string;
	/** The element's model when the caller already resolved it (saves a lookup). */
	readonly model?: string | null;
	/** Request data lang (filter_by_list expansions). */
	readonly lang?: string;
	/** The owning record (a fixed_filter `component_data` needs it); absent = record-independent. */
	readonly sectionId?: number | string | null;
	/**
	 * An rqo `source.properties` override, AS JUDGED by the client-config door
	 * (client_config.ts resolveClientConfig) — REPLACES the ontology properties
	 * (step 1). The brand: a raw client object does not type-check here.
	 */
	readonly propertiesOverride?: JudgedConfig;
	/**
	 * Where a refused level >= 2 'self' ddo reports its notice (self_depth.ts —
	 * the builder skips the ddo either way). Absent = one log line per map.
	 */
	readonly notices?: ApiNotice[];
	/** Leave the filters that read the owning record unexpanded (fillRecordFilters expands them). */
	readonly deferRecordFilters?: boolean;
}

/**
 * PHP resolve_source_properties (trait.request_config_utils.php:264-309 —
 * "Site B"): the properties the element's request_config/columns_map build
 * feeds from. For a SECTION in list / list_thesaurus mode, swap to the
 * section_list(_thesaurus) child's properties — UNLESS the section declares its
 * own source.request_config (then it keeps its own). All other cases use the
 * element's own properties. NOT the emitted properties/css — that is Site A
 * (structure_context.ts resolveEmittedPropertiesAndCss), which PHP resolves
 * independently.
 */
export async function resolveSourceProperties(
	tipo: string,
	mode: string,
	model: string,
	ownProperties: unknown,
): Promise<unknown> {
	if (!swapsToSectionList(mode, model, ownProperties)) return ownProperties;
	const listModel = mode === 'list_thesaurus' ? 'section_list_thesaurus' : 'section_list';
	// PLAIN direct-children lookup: the trait resolves via get_ar_children_of_this
	// (class.ontology_node.php:1586-88) — never resolve_virtual. The
	// virtual-aware findSectionChildByModel belongs to the LIST-DEFINITIONS
	// machinery (class.section.php:868 resolve_virtual=true), a different site.
	const childTipo = await findSectionListChild(tipo, listModel);
	const child = childTipo === null ? null : await getNode(childTipo);
	// Use the child's properties when found; else the section's own (PHP fallthrough).
	return child?.properties ?? ownProperties;
}

/**
 * Whether resolveSourceProperties swaps to the section_list child: a SECTION in
 * list / list_thesaurus mode WITHOUT its own source.request_config (PHP :274,
 * isset semantics: any non-null value keeps its own).
 */
function swapsToSectionList(mode: string, model: string, ownProperties: unknown): boolean {
	if (mode !== 'list' && mode !== 'list_thesaurus') return false;
	if (model !== 'section') return false;
	const ownConfig = (ownProperties as { source?: { request_config?: unknown } } | null)?.source
		?.request_config;
	return ownConfig === undefined || ownConfig === null;
}

/** Steps 1 + 2: the override, else the alias-merged effective properties. */
async function basePropertiesOf(request: OwnConfigRequest): Promise<unknown> {
	if (request.propertiesOverride !== undefined) return request.propertiesOverride;
	const { getEffectivePropertiesByTipo } = await import('../../ontology/alias.ts');
	return (await getEffectivePropertiesByTipo(request.tipo)) ?? null;
}

/**
 * The element's OWN request_config (module header: override → alias →
 * section_list swap → real mode). `[]` when the element declares and derives
 * none (a node with no config and no relation graph — PHP omits it too).
 */
export async function resolveOwnRequestConfig(
	request: OwnConfigRequest,
): Promise<ParsedRequestConfigItem[]> {
	const model = request.model ?? (await getModelByTipo(request.tipo)) ?? '';
	const baseProperties = await basePropertiesOf(request);
	const sourceProperties = await resolveSourceProperties(
		request.tipo,
		request.mode,
		model,
		baseProperties,
	);
	return buildRequestConfigForElement(sourceProperties, {
		ownerTipo: request.tipo,
		ownerSectionTipo: request.sectionTipo,
		mode: request.mode,
		ownerIsSection: model === 'section',
		// The owner's OWN children_view, read BEFORE the section_list swap (PHP
		// reads $this->properties, which Site B never replaces).
		ownerChildrenView: childrenViewOf(baseProperties),
		...(request.sectionId !== undefined ? { ownerSectionId: request.sectionId } : {}),
		...(request.lang !== undefined ? { lang: request.lang } : {}),
		...(request.notices !== undefined ? { notices: request.notices } : {}),
		deferRecordFilters: request.deferRecordFilters === true,
	});
}

/** What expanding one record's own filters costs the request budget (a walk of its data). */
const RECORD_FILTER_UNITS = 10;

/**
 * A deferred config with ONE owning record's filters expanded (RDA-141). Only the
 * `component_data` descriptors are left to expand; every other part is the shared
 * build's, and an item is copied before its filter is set.
 */
export async function fillRecordFilters(
	config: readonly ParsedRequestConfigItem[],
	sectionTipo: string,
	sectionId: number | string | null,
): Promise<ParsedRequestConfigItem[]> {
	chargeRequestBudget(RECORD_FILTER_UNITS, 'request_config.record_filter');
	const filled: ParsedRequestConfigItem[] = [];
	for (const item of config) {
		const filters = item.sqo.fixed_filter;
		if (!Array.isArray(filters) || !filters.some(readsOwningRecord)) {
			filled.push(item);
			continue;
		}
		const groups: unknown[] = [];
		for (const filter of filters) {
			groups.push(
				...(readsOwningRecord(filter)
					? await expandFixedFilter([filter], sectionTipo, sectionId)
					: [filter]),
			);
		}
		filled.push({ ...item, sqo: { ...item.sqo, fixed_filter: groups } });
	}
	return filled;
}

/** Whether any request_config item of `properties` carries a filter that reads the owning record. */
export function declaresRecordFilter(properties: unknown): boolean {
	const items = (properties as { source?: { request_config?: unknown } } | null)?.source
		?.request_config;
	if (!Array.isArray(items)) return false;
	return items.some((item) => {
		const filters = (item as { sqo?: { fixed_filter?: unknown } } | null)?.sqo?.fixed_filter;
		return Array.isArray(filters) && filters.some(readsOwningRecord);
	});
}

/**
 * Whether the element's own config can differ PER RECORD — today exactly when
 * a config it resolves through declares a `component_data` fixed_filter (it
 * reads the owning record: filters.ts readsOwningRecord; a `fixed_dato` or
 * `hierarchy_terms` one does not — RDA-141). Every other config is a pure
 * function of (tipo, section, mode), so ONE node serves every row of a read;
 * a record-dependent one gets a node per owning record (element_node.ts key),
 * built from one shared config (fillRecordFilters).
 * Both the element's own properties and, in a list-like mode, its
 * section_list child's are consulted — either may be the one that builds.
 */
export async function ownConfigDependsOnRecord(request: OwnConfigRequest): Promise<boolean> {
	if (declaresRecordFilter(await basePropertiesOf(request))) return true;
	return declaresRecordFilter(await sectionListPropertiesOf(request));
}

/** The element's section_list(_thesaurus) child's properties in a list-like mode, else null. */
async function sectionListPropertiesOf(request: OwnConfigRequest): Promise<unknown> {
	if (request.mode !== 'list' && request.mode !== 'list_thesaurus') return null;
	const listModel = request.mode === 'list_thesaurus' ? 'section_list_thesaurus' : 'section_list';
	const childTipo = await findSectionListChild(request.tipo, listModel);
	if (childTipo === null) return null;
	return (await getNode(childTipo))?.properties ?? null;
}

/** Reached by the gates only. */
export const __test = { RECORD_FILTER_UNITS };
