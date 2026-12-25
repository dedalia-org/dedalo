/**
 * RELATION_INDEX resolver (RELATIONS_SPEC.md §6.4 — indexation, inverse
 * relations, "who calls me?"): component_relation_index stores nothing
 * meaningful forward; it CALCULATES its data by resolving the dd96 inverse
 * locators (every locator anywhere whose target is this record) through the
 * search_related flat-GIN engine.
 *
 * PHP references: class.component_relation_index.php (get_data :160,
 * get_data_paginated :205, get_target_section :839, get_filter_locator :872),
 * class.search_related.php:489 (get_referenced_locators),
 * component_relation_index_json.
 *
 * The computed inverse question is CONFIGURABLE per component (PHP
 * component_relation_common __construct :217 + get_target_section):
 * - relation TYPE = properties.config_relation.relation_type ?? dd96 (tch60/
 *   tchi59 declare dd151 — a plain "who references me", not an indexation);
 * - pointing sections = the request_config sqo targets when a config exists
 *   (tch60 → tch1/tch100/tch178), else 'all' (hierarchy40).
 * Children follow the PHP json controller's two subdatum strategies: an own
 * request_config expands its ddo_map portal-style (get_subdatum); without one
 * the pointing sections' related_list components are dumped per locator.
 */

import { chargeRequestBudget } from '../../api/request_budget.ts';
import { INVERSE_SCAN_UNITS } from '../../components/component_inverse/emit.ts';
import { configOwnerOf } from '../../concepts/emit_row.ts';
import type { GoverningDdo } from '../../concepts/governing_ddo.ts';
import type { StoredSectionId } from '../../concepts/locator.ts';
import { clampClientLimit } from '../../concepts/sqo.ts';
import { cloneColumns } from '../../db/partial_record.ts';
import { memoizedReadMatrixRecord } from '../../db/record_memo.ts';
import { findRecordTable } from '../../ontology/resolver.ts';
import { buildDataItem, type DataItem, EmissionContext } from '../../resolve/component_data.ts';
import { currentDataLang } from '../../resolve/request_lang.ts';
import { findInverseReferenceWindowBounded } from '../../search/search_related.ts';
import type { RelatedListDdo } from '../../section/related_list.ts';
import { assertEmissionScoped } from '../../security/scope_ledger.ts';
import { depthBoundNotice, MAX_DDO_DEPTH } from '../element_node.ts';
import type { ElementNode, ElementNodeRegistry } from '../element_registry.ts';
import type { EmitDdoFn, RelationEmitContext, RelationModelResolver } from '../registry.ts';
import {
	currentRecordWithholding,
	existenceRecordKey,
	markedExistenceEntries,
	PORTAL_LIST_LIMIT,
} from '../relation_core.ts';
import type { InjectableConfigItem } from '../request_config/caller_injection.ts';
import { requestTargetSections } from '../request_config/target_memo.ts';
import { portalResolver } from './portal.ts';

/** Pointing sections whose CONTEXT SEED (contextSeedId) was already asked for in
 * THIS read — per-read memory in the EmissionContext scratch (S2-29): a column's
 * context is needed once per section per read. The cells are not: every row emits
 * its own page's (RDA-587, WC-2026-12-23-relation-index-list-cells-every-row; PHP
 * lost them past the first row of a section, a shared-instance state bleed). */
const SEEDED_SECTIONS = Symbol('relation_index.seededSections');

/**
 * The page an EMITTED relation_index cell reads from the inverse sink — the
 * ONE client clamp (DEC-07, READ-4), whatever the limit's source.
 *
 * The inverse set is unbounded by the record's own data (every locator
 * anywhere that points here), and the ddo whose limit pages it is
 * CLIENT-REACHABLE: a section read's literal `show.ddo_map` wins
 * (read.ts resolveSectionColumnDdoMap), and the ddo schema admits any
 * non-negative integer as `limit`. The server cannot tell that ddo from an
 * ontology one, so every cell page is bounded here — an over-ceiling value is
 * clamped (loud, clampClientLimit) and the cell's `pagination` names the
 * limit applied beside the full total, so a consumer pages through it.
 * (A PORTAL's limit is not this: it pages the record's OWN stored locators,
 * and limit 0 = "all" there is a contract tool_print relies on.)
 */
function inversePageLimit(rawLimit: number, tipo: string): number {
	return clampClientLimit(rawLimit, `relation_index ${tipo}`);
}

/**
 * THE door of every index window this resolver reads (a cell, an edit page, the
 * pointing sections, a context seed): charged BEFORE it runs, like the backlink
 * scan of component_inverse — the same statements, the same units (RCZ-001). A
 * list of index columns runs one per row however little each row shows.
 */
function chargedIndexWindow(
	filter: Parameters<typeof findInverseReferenceWindowBounded>[0],
	window: Parameters<typeof findInverseReferenceWindowBounded>[1],
): ReturnType<typeof findInverseReferenceWindowBounded> {
	chargeRequestBudget(INVERSE_SCAN_UNITS, 'relation_index.scan');
	return findInverseReferenceWindowBounded(filter, window);
}

/** The component's effective inverse-question filters (see the header). */
interface RelationIndexConfig {
	/** PHP $this->relation_type: config_relation.relation_type ?? dd96. */
	relationType: string;
	/** PHP get_target_section(): request_config sqo targets, else 'all'. */
	targetSections: string[] | 'all';
	/** PHP isset(properties->source->request_config) — picks the subdatum strategy. */
	hasRequestConfig: boolean;
	/** Edit page size: own sqo/sqo_config limit (LAST config item wins) ?? 10. */
	editLimit: number;
}

/**
 * Shared beyond this resolver: ts_object's tree badge counter (PHP
 * get_count_data_group_by → component count_data_group_by, which applies the
 * SAME get_target_section filter) resolves the component's inverse question
 * through this too.
 */
export async function resolveIndexConfig(
	tipo: string,
	ownerSectionTipo: string,
): Promise<RelationIndexConfig> {
	const { getNode } = await import('../../ontology/resolver.ts');
	const node = await getNode(tipo);
	const properties = (node?.properties ?? null) as {
		config_relation?: { relation_type?: unknown };
		source?: {
			request_config?: {
				sqo?: { limit?: unknown };
				show?: { sqo_config?: { limit?: unknown } };
			}[];
		};
	} | null;
	const rawType = properties?.config_relation?.relation_type;
	const relationType = typeof rawType === 'string' && rawType !== '' ? rawType : 'dd96';
	const requestConfig = properties?.source?.request_config;
	const hasRequestConfig = requestConfig !== undefined && requestConfig !== null;

	// PHP get_target_section: the request_config sqo targets when a config
	// exists; an EMPTY extraction falls back to the ['all'] default.
	let targetSections: string[] | 'all' = 'all';
	if (hasRequestConfig) {
		const tipos = await requestTargetSections(tipo, ownerSectionTipo, async () => {
			// lazy:cold only a node that declares a request_config needs the builder
			const { getElementTargetSectionTipos } = await import('../request_config/build.ts');
			return getElementTargetSectionTipos;
		});
		if (tipos.length > 0) targetSections = [...tipos];
	}

	// The expandPortal EDIT limit chain (relation_core): sqo.limit ??
	// show.sqo_config.limit, LAST config item wins, default 10.
	let editLimit = 10;
	if (Array.isArray(requestConfig)) {
		for (const item of requestConfig) {
			const candidate = item?.sqo?.limit ?? item?.show?.sqo_config?.limit;
			if (typeof candidate === 'number') editLimit = candidate;
		}
	}
	return { relationType, targetSections, hasRequestConfig, editLimit };
}

export const relationIndexResolver: RelationModelResolver = {
	model: 'component_relation_index',

	async emitDdoItems(context: RelationEmitContext): Promise<void> {
		// PHP component_relation_index_json runs the SAME computed flow in every
		// mode; TS routes list/tm cells AND the edit read through it. Remaining
		// modes (search rows carry no real record to invert) keep the generic
		// portal fallback.
		if (context.ddoMode !== 'list' && context.ddoMode !== 'edit') {
			await portalResolver.emitDdoItems(context);
			return;
		}
		const config = await resolveIndexConfig(
			context.ddo.tipo,
			configOwnerOf(context.row).section_tipo,
		);
		if (config.hasRequestConfig) {
			await emitOwnConfigIndexData(context, config);
			return;
		}
		await emitRelationIndexData(context, config);
	},
};

/**
 * Own-request_config strategy (PHP json controller's get_subdatum branch):
 * the computed inverse page becomes the component's relation slot on a
 * synthetic record, and the generic portal machinery expands the component's
 * OWN ddo_map children over each pointing record (per-locator grouping,
 * self→target resolution, re-stamp rules — all shared). The portal only sees
 * one page, so its pagination.total is re-stamped with the FULL inverse count
 * afterwards (PHP pagination->total = count_data()).
 */
async function emitOwnConfigIndexData(
	context: RelationEmitContext,
	config: RelationIndexConfig,
): Promise<void> {
	const { ddo, row, ddoMode, emission, dataTipo } = context;
	const { parseInverseEntry } = await import('../../resolve/relation_index.ts');

	// The page limit mirrors expandPortal's mode chains EXACTLY, then is pinned
	// onto the delegated ddo so the pre-fetched page and the portal slice agree.
	const limit = inversePageLimit(await ownConfigRawLimit(ddo, ddoMode, config), ddo.tipo);

	const filter = {
		type: config.relationType,
		section_tipo: row.section_tipo,
		section_id: row.section_id,
	};
	// HUB-BOUNDED (RCZ-110, the RCY-158 class): page + locator total + sections in
	// one door whose DB work is bounded however many records point at the row.
	const counted = await chargedIndexWindow(filter, {
		limit,
		sectionTipos: config.targetSections,
	});
	const page = counted.hits;
	if (page.length === 0) return;

	const relationSlot = {
		...((context.record.columns.relation as Record<string, unknown[]> | null) ?? {}),
		[dataTipo]: page.map(parseInverseEntry),
	};
	const syntheticRecord = {
		...context.record,
		columns: Object.assign(
			cloneColumns(context.record, (columns) => ({ ...columns })),
			{ relation: relationSlot },
		),
	};
	// D9 (owner, 2026-11-11): the name + id / blank-columns rule of the
	// config-less index holds for a CONFIGURED one too — every pointer stays an
	// entry, a pointer in a section the viewer may not read expands no child
	// cell, and its sqo section ships existence only (the client's existence
	// cell: label + section_id).
	const unreadable = await withholdUnreadableSections(
		emission.nodes,
		() => emittedIndexNode(context),
		[...page.map((hit) => hit.section_tipo), ...configuredTargetSections(config)],
	);
	const before = emission.items.length;
	await portalResolver.emitDdoItems({
		...context,
		record: syntheticRecord,
		ddo: { ...ddo, limit },
		...(unreadable.size > 0 ? { existenceOnlyTargets: unreadable } : {}),
		...(await indexRecordWithholding()),
	});
	const indexItem = findIndexItem(emission, before, ddo.tipo);
	if (indexItem !== undefined) {
		indexItem.pagination = { total: counted.total, limit, offset: 0 };
	}
}

/** Decides the configured index's raw page limit by mode: ddo limit → list-cell limit → list default (list), ddo limit → edit limit (edit). */
async function ownConfigRawLimit(
	ddo: GoverningDdo,
	ddoMode: string,
	config: RelationIndexConfig,
): Promise<number> {
	if (ddoMode !== 'list') return ddo.limit ?? config.editLimit;
	const { resolveListCellMap } = await import('../../section/list_definitions/section_list.ts');
	return ddo.limit ?? (await resolveListCellMap(ddo.tipo)).cellLimit ?? PORTAL_LIST_LIMIT;
}

/** The FIRST emitted item (from index `from` on) that is the index component `tipo` itself — the one its pagination/id stamp targets. */
function findIndexItem(
	emission: EmissionContext,
	from: number,
	tipo: string,
): DataItem | undefined {
	for (let i = from; i < emission.items.length; i++) {
		const item = emission.items[i] as DataItem;
		if (item.tipo === tipo) return item;
	}
	return undefined;
}

/**
 * Stamp the related_list child cell ITSELF (`childTipo` at the pointing
 * section, the first such item emitted from `from`) — never one of the items
 * its own show expanded. PHP builds
 * the direct cell in the pointing section's 'related_list' mode with no
 * component source (so from_component_tipo echoes its own tipo), while a
 * grandchild is built by that child's own get_subdatum: mode 'list'
 * (trait.request_config_ddo.php resolve_ddo_mode, a non-section caller) and
 * `from_component_tipo` = the child portal (class.common.php :2683-2686,
 * echoed by get_data_item :3665). Re-stamping a grandchild with the direct
 * cell's values would lose both.
 */
function stampDirectRelatedListCell(
	emission: EmissionContext,
	from: number,
	childTipo: string,
	pointingSection: string,
	indexTipo: string,
): void {
	const items = emission.items;
	for (let i = from; i < items.length; i++) {
		const item = items[i] as DataItem;
		if (item.tipo === childTipo && item.section_tipo === pointingSection) {
			item.mode = 'related_list';
			item.from_component_tipo = item.tipo;
			// Its CONTEXT is a column of the index (PHP stamps parent = the index
			// tipo on every pointing-section context), while its data keeps
			// from_component_tipo = its own tipo (PHP wire) — so the parent is
			// declared explicitly (element_registry.ts bindContextParent).
			emission.nodes.bindContextParent(item, indexTipo);
			return;
		}
	}
}

/**
 * The related_list children of ONE pointing section (emitRelationIndexData):
 * each child tipo resolved against each pool record, one hop deeper; the child
 * cell itself re-stamped as a related_list cell of this index item, and every
 * emitted item (its own expanded children too) given this row's stamps.
 */
async function emitRelatedListChildren(
	context: RelationEmitContext,
	table: string,
	pointingSection: string,
	recordIds: readonly number[],
	childTipos: readonly string[],
	/**
	 * The request's DATA lang (PHP DEDALO_DATA_LANG) — the default lang a
	 * TRANSLATABLE column resolves in (resolver.ts elementLang); never
	 * 'lg-nolan', whose slice of a translatable value is empty.
	 */
	dataLang: string,
): Promise<void> {
	const { ddo, row, callerTipo, emission, depth, emitDdo } = context;
	const plans = await relatedListChildPlans(childTipos);
	for (const recordId of recordIds) {
		// The SECTION-READ door's pool entry leaves the engine here (RCZ-108): the
		// same check the get_data door's emitPoolEntry asks — the pool is the
		// context seed + the admitted page hits, so a withheld hit here is a breach.
		assertEmissionScoped('relation_index.emitRelatedListChildren', pointingSection, recordId);
		const targetRecord = await memoizedReadMatrixRecord(table, pointingSection, recordId);
		if (targetRecord === null) continue;
		for (const childTipo of childTipos) {
			const plan = plans.get(childTipo) as RelatedListChildPlan;
			const before = emission.items.length;
			await emitDdo(
				{
					tipo: childTipo,
					section_tipo: pointingSection,
					parent: ddo.tipo,
					mode: plan.mode,
				},
				[],
				targetRecord,
				{ section_tipo: pointingSection, section_id: recordId },
				plan.mode,
				dataLang,
				callerTipo,
				emission,
				// OWN CHILDREN exactly where PHP expands them (RelatedListChildPlan).
				plan.ownChildren,
				depth + 1,
			);
			// mode + from_component_tipo are the DIRECT cell's only; the row stamps
			// and `parent` reach every item, grandchildren included (PHP
			// :2789-2794 + sub_value->parent).
			stampDirectRelatedListCell(emission, before, childTipo, pointingSection, ddo.tipo);
			for (let i = before; i < emission.items.length; i++) {
				const child = emission.items[i] as DataItem;
				child.row_section_id = row.section_id;
				child.parent_tipo = callerTipo;
				(child as DataItem & { parent?: string }).parent = ddo.tipo;
				emission.markStamped(child); // outer portals must not re-stamp
			}
		}
	}
}

/**
 * How ONE related_list child is emitted (verified 2026-11-04 against
 * component_relation_index_json.php :190-206). PHP's no-request_config branch
 * builds each pointing section in 'related_list' mode
 * (get_section_datum_from_locator) and its get_json runs get_subdatum over the
 * related_list ddos, whose mode stays 'related_list' (trait.request_config_v5
 * .php :117 — a SECTION caller keeps its own mode for its ddos). So:
 *
 *  - a RELATION child with an EXPLICIT request_config expands its OWN show map
 *    (component_portal_json.php :163 — every mode but 'solved' runs
 *    get_subdatum), resolved in 'related_list' mode: its own properties, never
 *    the section_list swap (trait.request_config_utils.php :270 swaps for
 *    list / list_thesaurus / tm only), paged by the default branch;
 *  - a config-less (v5) child resolves NO children in related_list mode
 *    (resolve_ar_related_related_list returns [] for a non-section), and a
 *    literal has none to resolve: both keep the pinned one-level 'list' cell
 *    the parity store recorded.
 */
interface RelatedListChildPlan {
	readonly mode: 'list' | 'related_list';
	readonly ownChildren: boolean;
}

/** The plan of every related_list child tipo (RelatedListChildPlan). */
async function relatedListChildPlans(
	childTipos: readonly string[],
): Promise<Map<string, RelatedListChildPlan>> {
	const { getModelByTipo, getColumnNameByModel } = await import('../../ontology/resolver.ts');
	const plans = new Map<string, RelatedListChildPlan>();
	for (const childTipo of childTipos) {
		const model = await getModelByTipo(childTipo);
		const expands =
			model !== null &&
			getColumnNameByModel(model) === 'relation' &&
			(await declaresOwnRequestConfig(childTipo));
		plans.set(
			childTipo,
			expands ? { mode: 'related_list', ownChildren: true } : { mode: 'list', ownChildren: false },
		);
	}
	return plans;
}

/**
 * Whether `tipo` declares its OWN `properties.source.request_config` (PHP
 * `isset($properties->source->request_config)`).
 */
async function declaresOwnRequestConfig(tipo: string): Promise<boolean> {
	// alias-aware: a component_alias inherits its target's config (ontology/alias.ts)
	const { getEffectivePropertiesByTipo } = await import('../../ontology/alias.ts');
	const properties = (await getEffectivePropertiesByTipo(tipo)) as {
		source?: { request_config?: unknown };
	} | null;
	const requestConfig = properties?.source?.request_config;
	return requestConfig !== undefined && requestConfig !== null;
}

/** A pointing section → its related_list ddos for the current viewer (section/related_list.ts). */
type RelatedLists = Map<string, RelatedListDdo[]>;

/** Per-emission memory of each pointing section's related_list for the
 * current viewer (EmissionContext scratch: request- AND principal-scoped, like
 * SEEDED_SECTIONS — an emission never outlives its request). `[]` = the
 * section contributes NO column (unreadable, or nothing authorised). */
const RELATED_LISTS = Symbol('relation_index.relatedLists');

/**
 * EVERY pointing section → its related_list ddo map for the current viewer,
 * read ONCE per emission (memoised in the scratch) from THE section-mode
 * builder (section/related_list.ts sectionRelatedListConfig). Both the data
 * cells and the context merge are fed from this map, so a column the viewer
 * may not read has neither a ddo nor a data cell.
 *
 * OWNER RULE (2026-11-11): whoever may read the index sees ALL its inverse
 * relations — a record is deleted on the strength of "nobody points at it".
 * So every pointing section stays a KEY of the map (its existence reaches
 * `sqo.section_tipo`, the row renders), and only the CONTENT is withheld: a
 * section the viewer may not read (getPermissions(principal, s, s) < 1, Gate
 * B's own check) maps to `[]` — no column, no cell.
 */
async function relatedListsOf(
	emission: EmissionContext,
	sections: readonly string[],
): Promise<RelatedLists> {
	let memo = emission.scratch.get(RELATED_LISTS) as Map<string, RelatedListDdo[]> | undefined;
	if (memo === undefined) {
		memo = new Map();
		emission.scratch.set(RELATED_LISTS, memo);
	}
	const lists: RelatedLists = new Map();
	for (const section of sections) {
		if (!memo.has(section)) memo.set(section, await readableRelatedList(section));
		lists.set(section, memo.get(section) ?? []);
	}
	return lists;
}

/**
 * One pointing section's related_list for the current viewer ([] when it may
 * not read the section). The predicate is THE shared one
 * (locator_source.ts pointingSectionReadable) — the flat reader and the export
 * walk blank the same pointers through config_children.ts.
 */
async function readableRelatedList(section: string): Promise<RelatedListDdo[]> {
	const { pointingSectionReadable } = await import('../locator_source.ts');
	if (!(await pointingSectionReadable(section))) return [];
	const { sectionRelatedListConfig } = await import('../../section/related_list.ts');
	return sectionRelatedListConfig(section);
}

/**
 * The related_list column tipos of one pointing section. A MISS (a section in
 * the page/pool but not in the merged set: unreadable, column-less, or absent
 * from the pointing-section set it was read from — a write racing the read) is
 * "no columns": a cell must never be emitted without its ddo in the context.
 */
function relatedListTiposOf(lists: RelatedLists, section: string): string[] {
	return lists.get(section)?.map((ddo) => ddo.tipo) ?? [];
}

/** The tipo of an sqo.section_tipo entry (an enriched ddo, or a bare tipo). */
function sqoSectionTipoOf(entry: unknown): string | undefined {
	if (typeof entry === 'string') return entry;
	const tipo = (entry as { tipo?: unknown } | null)?.tipo;
	return typeof tipo === 'string' ? tipo : undefined;
}

/**
 * MERGE the pointing sections' related_list into the index element's NODE
 * config (T0-8; PHP get_section_datum_from_locator appends each pointing
 * section's dedalo `sqo.section_tipo` + `show.ddo_map` to the component's own
 * request_config, and its "update parents" pass re-parents them to the index).
 * The node is what BOTH context doors serialise (the get_data main entry and
 * the section read's column entry), so the client's get_columns_map finds
 * `show.ddo_map` items with `parent === <index tipo>`:
 *
 *   test25 @ test3 (config-less), pointed at from test3
 *   → request_config[dedalo].sqo.section_tipo [{typo:'ddo', tipo:'test3', …enriched}]
 *     request_config[dedalo].show.ddo_map    [{tipo:'test52', section_tipo:'test3',
 *                                              parent:'test25', mode:'related_list', …}]
 *
 * Owner decisions (WC-2026-11-11-relation-index-related-list-context): every
 * mode (D1); `sqo.section_tipo` = the pointing sections only, never the own
 * section (D2); no pointing-section (model section) contexts (D3); the FULL
 * pointing-section set on every page (D4). Idempotent and dedup'd (a list read
 * merges once per row into the one shared node: the union of every row's
 * pointing sections). Built on a FRESH clone, swapped in through the
 * registry — never mutating the cached own config (cross-request bleed).
 */
async function mergeRelatedListIntoNode(
	nodes: ElementNodeRegistry,
	node: ElementNode,
	indexTipo: string,
	lists: RelatedLists,
): Promise<void> {
	if (lists.size === 0) return;
	const config = structuredClone(node.effectiveConfig) as InjectableConfigItem[];
	const { engineOf } = await import('../request_config/engine_select.ts');
	const dedalo = config.find((item) => engineOf(item) === 'dedalo');
	// No dedalo item to merge onto (PHP: final_request_config null ⇒ no merge).
	if (dedalo === undefined) return;
	await appendSqoSections(dedalo, [...lists.keys()]);
	appendRelatedListDdos(dedalo, indexTipo, lists);
	nodes.replaceEffectiveConfig(node, config);
}

/** Append the ENRICHED sqo ddos of the sections the item does not target yet (relations skill rule #4). */
async function appendSqoSections(item: InjectableConfigItem, sections: string[]): Promise<void> {
	const holder = item as { sqo?: Record<string, unknown> };
	holder.sqo ??= {};
	const sqo = holder.sqo;
	const current = Array.isArray(sqo.section_tipo) ? (sqo.section_tipo as unknown[]) : [];
	const known = new Set(current.map(sqoSectionTipoOf));
	const missing = sections.filter((section) => !known.has(section));
	if (missing.length === 0) return;
	const { buildSqoSectionTipoDdos } = await import('../request_config/explicit.ts');
	const enriched = await buildSqoSectionTipoDdos(missing);
	const unreadable = await existenceOnlySections(missing);
	sqo.section_tipo = [...current, ...enriched.map((ddo) => existenceOnlyWhen(ddo, unreadable))];
}

/**
 * The sections of `sections` whose pointers are EXISTENCE ONLY for the
 * ambient requester — THE shared predicate (locator_source.ts
 * pointingSectionReadable), the one the flat reader and the export ask
 * through config_children.ts pointerIsExistenceOnly.
 */
/**
 * The D9 rule for any inverse resolver that delegates to the portal machinery
 * (relation_children, RCX-274): the `sections` the viewer may not read, marked
 * existence only in the emitted node's sqo (the client's existence cell).
 */
export async function withholdUnreadableSections(
	nodes: ElementNodeRegistry,
	node: () => Promise<ElementNode>,
	sections: Iterable<string>,
): Promise<Set<string>> {
	const unreadable = await existenceOnlySections(sections);
	if (unreadable.size > 0) await markExistenceOnlyInNode(nodes, await node(), unreadable);
	return unreadable;
}

async function existenceOnlySections(sections: Iterable<string>): Promise<Set<string>> {
	const { pointingSectionReadable } = await import('../locator_source.ts');
	const unreadable = new Set<string>();
	for (const section of sections) {
		if (!unreadable.has(section) && !(await pointingSectionReadable(section))) {
			unreadable.add(section);
		}
	}
	return unreadable;
}

/** What a pointing section the viewer may NOT read keeps of its enriched sqo ddo. */
const EXISTENCE_KEYS = ['typo', 'tipo', 'model', 'permissions', 'label'] as const;

/**
 * A pointing section the viewer may not read (`unreadable`, from
 * existenceOnlySections — the shared predicate) ships as EXISTENCE ONLY: its
 * tipo, model, the stated grant, its label and the explicit marker
 * `existence_only: true` — never its buttons, color or matrix_table. The
 * MARKER (not the grant) is what the client keys the existence cell on
 * (render_edit_component_portal.js unreadable_target): every relation
 * component's sqo carries real grants, and an ordinary portal with a 0-grant
 * target must keep its look (WC-2026-11-09-component-get-data-host-gate).
 * Any other ddo (a readable section, a bare tipo) is returned unchanged.
 */
function existenceOnlyWhen<T>(ddo: T, unreadable: ReadonlySet<string>): T {
	const tipo = sqoSectionTipoOf(ddo);
	if (tipo === undefined || !unreadable.has(tipo) || typeof ddo !== 'object' || ddo === null) {
		return ddo;
	}
	const reduced = pickExistenceKeys(ddo as Record<string, unknown>);
	reduced.existence_only = true;
	return reduced as T;
}

/** The EXISTENCE_KEYS a ddo carries — everything else of an unreadable section is withheld. */
function pickExistenceKeys(source: Record<string, unknown>): Record<string, unknown> {
	const reduced: Record<string, unknown> = {};
	for (const key of EXISTENCE_KEYS) if (key in source) reduced[key] = source[key];
	return reduced;
}

/** The configured target sections of an index (its request_config sqo), [] for 'all'. */
function configuredTargetSections(config: RelationIndexConfig): string[] {
	return config.targetSections === 'all' ? [] : config.targetSections;
}

/**
 * D9: mark the `unreadable` sections of the node's configured
 * `sqo.section_tipo` EXISTENCE ONLY (existenceOnlyWhen) — on a FRESH clone
 * swapped in through the registry, never mutating the cached own config.
 */
async function markExistenceOnlyInNode(
	nodes: ElementNodeRegistry,
	node: ElementNode,
	unreadable: ReadonlySet<string>,
): Promise<void> {
	const config = structuredClone(node.effectiveConfig) as InjectableConfigItem[];
	let changed = false;
	for (const item of config) {
		const sqo = (item as { sqo?: Record<string, unknown> }).sqo;
		if (sqo === undefined || !Array.isArray(sqo.section_tipo)) continue;
		sqo.section_tipo = (sqo.section_tipo as unknown[]).map((entry) => {
			const marked = existenceOnlyWhen(entry, unreadable);
			if (marked !== entry) changed = true;
			return marked;
		});
	}
	if (changed) nodes.replaceEffectiveConfig(node, config);
}

/** Append every related_list ddo, re-parented to the index, once per (tipo, section_tipo). */
function appendRelatedListDdos(
	item: InjectableConfigItem,
	indexTipo: string,
	lists: RelatedLists,
): void {
	const holder = item as { show?: Record<string, unknown> | null };
	holder.show ??= {};
	const show = holder.show;
	const ddoMap = Array.isArray(show.ddo_map) ? (show.ddo_map as Record<string, unknown>[]) : [];
	const seen = new Set(ddoMap.map((ddo) => `${String(ddo.tipo)}|${String(ddo.section_tipo)}`));
	for (const ddos of lists.values()) {
		for (const ddo of ddos) {
			const key = `${ddo.tipo}|${ddo.section_tipo}`;
			if (seen.has(key)) continue;
			seen.add(key);
			ddoMap.push({ ...ddo, parent: indexTipo });
		}
	}
	show.ddo_map = ddoMap;
}

/**
 * The get_data door's merge: onto the TARGET node the door pinned
 * (section/read.ts pinGetDataTarget — the node its main context entry is
 * serialised from), the index item bound to it. No pinned node (a direct call
 * with a private registry) = no context to complete.
 */
async function mergeIntoGetDataTarget(
	emission: EmissionContext,
	item: DataItem,
	target: { readonly tipo: string; readonly sectionTipo: string; readonly mode: string },
	lists: RelatedLists,
): Promise<void> {
	const targetNode = emission.nodes.targetFor(target.tipo, target.sectionTipo, target.mode);
	if (targetNode === undefined) return;
	emission.nodes.bindItem(item, targetNode);
	await mergeRelatedListIntoNode(emission.nodes, targetNode, target.tipo, lists);
}

/**
 * The sections whose records point at ONE host record through a CONFIG-LESS
 * index (`tipo` @ `sectionTipo`/`sectionId`) — exactly the `sqo.section_tipo`
 * set the read merges into the index context (the bounded window's
 * `sections`, RCZ-110), readable or not. Gate B's host-component admission
 * (security/host_component_read.ts) takes them as the index's targets, so the
 * client's page-2 get_data built from that context — which carries an
 * unreadable pointing section as existence only — is admitted as the HOST read
 * it is: the inverse read never consults `sqo.section_tipo`, and every locator
 * it can return is the host's own (the owner rule: all inverse relations are
 * visible to whoever reads the index). An index WITH a request_config has its
 * targets in that config (no merge): [].
 */
export async function hostPointingSections(
	tipo: string,
	sectionTipo: string,
	sectionId: number,
): Promise<string[]> {
	const config = await resolveIndexConfig(tipo, sectionTipo);
	if (config.hasRequestConfig) return [];
	// HUB-BOUNDED (RCZ-110): the sections alone — a one-row window's companion
	return (
		await chargedIndexWindow(
			{ type: config.relationType, section_tipo: sectionTipo, section_id: sectionId },
			{ limit: 1, sectionTipos: config.targetSections },
		)
	).sections;
}

/**
 * The index element's node in a SECTION read (the same resolveEmittedElement
 * input emitDdoData's binding pass would use — so that pass, the column
 * context and this merge all meet ONE memoised node).
 */
export async function emittedIndexNode(context: RelationEmitContext): Promise<ElementNode> {
	const { resolveEmittedElement } = await import('../element_node.ts');
	return resolveEmittedElement({
		ddo: context.ddo,
		ddoMap: context.ddoMap,
		row: context.row,
		model: context.model,
		ddoMode: context.ddoMode,
		ddoLang: context.ddoLang,
		defaultMode: context.defaultMode,
		defaultLang: context.defaultLang,
		callerTipo: context.callerTipo,
		registry: context.emission.nodes,
		...(context.scope !== undefined ? { scope: context.scope } : {}),
		useOwnConfig: context.allowOwnConfigChildren,
	});
}

/**
 * No-request_config strategy (PHP json controller's per-locator branch):
 * entries = one page of inverse locators (+ full count pagination);
 * children = the pointing sections' related_list components resolved against
 * [context seed (once per section per read), …this row's page records].
 * No inverse references → NO data item at all (PHP skips on empty page).
 */
async function emitRelationIndexData(
	context: RelationEmitContext,
	config: RelationIndexConfig,
): Promise<void> {
	const { ddo, row, ddoMode, callerTipo, emission, depth } = context;
	// The related_list children resolve in the CURRENT data lang (PHP
	// DEDALO_DATA_LANG) — the same lang the get_data door hands
	// readRelationIndexData (section/read.ts), so the two doors cannot drift.
	// Read per call from the request scope, never captured at module level.
	const dataLang = currentDataLang();
	const { parseInverseEntry } = await import('../../resolve/relation_index.ts');
	const filter = {
		type: config.relationType,
		section_tipo: row.section_tipo,
		section_id: row.section_id,
	};
	// list/tm keep the pinned 1-locator cell page; the edit read pages at the
	// component's edit limit (PHP get_data_paginated pagination->limit).
	const limit = inversePageLimit(
		ddoMode === 'list' ? PORTAL_LIST_LIMIT : (ddo.limit ?? config.editLimit),
		ddo.tipo,
	);
	// HUB-BOUNDED (RCZ-110): page + locator total + pointing sections, one door.
	const counted = await chargedIndexWindow(filter, {
		limit,
		sectionTipos: config.targetSections,
	});
	const page = counted.hits;
	if (page.length === 0) return;

	// RCY-033: the page's records the viewer's scope withholds stay entries
	// (marked existence-only), never pool records (no related_list cells).
	const withheld = await withheldPageRecords(page);
	const item = buildDataItem(
		ddo.tipo,
		row.section_tipo,
		row.section_id,
		ddoMode,
		'lg-nolan',
		markedExistenceEntries(page.map(parseInverseEntry) as Record<string, unknown>[], withheld),
	);
	item.from_component_tipo = ddo.tipo;
	item.row_section_id = row.section_id;
	item.parent_tipo = callerTipo;
	item.pagination = { total: counted.total, limit, offset: 0 };
	emission.items.push(item);

	// The index's columns = the related_list of EVERY pointing section (D4),
	// merged into the node its item is bound to — the node the column context
	// is serialised from (mergeRelatedListIntoNode). Bound HERE so emitDdoData's
	// binding pass and the context door meet this same node.
	const relatedLists = await relatedListsOf(emission, counted.sections);
	const node = await emittedIndexNode(context);
	emission.nodes.bindItem(item, node);
	await mergeRelatedListIntoNode(emission.nodes, node, ddo.tipo, relatedLists);

	const admitted = admittedHits(page, withheld);
	for (const pointingSection of counted.sections) {
		const table = await findRecordTable(pointingSection);
		if (table === null) continue;
		// Record pool: the section's CONTEXT SEED first (contextSeedId), then
		// this page's locators of the same section (pool accumulation).
		const pool = new Set(await firstContextSeed(emission, filter, pointingSection));
		for (const hit of admitted) {
			if (hit.section_tipo === pointingSection) pool.add(hit.section_id);
		}
		if (pool.size === 0) continue;
		const recordIds = [...pool];
		const childTipos = relatedListTiposOf(relatedLists, pointingSection);
		if (childTipos.length === 0) continue;
		// DEPTH BOUND (element_node.ts MAX_DDO_DEPTH): the related_list children
		// sit one hop deeper, and the portal resolver's stop is not on this hop.
		// Their tipos come from the ONTOLOGY (the pointing section's relation_list
		// nodes), never from a client map — ordinary data, so stop here with a
		// typed notice; the index item is emitted and the rest of the read
		// completes.
		if (depth + 1 > MAX_DDO_DEPTH) {
			emission.nodes.addNotices([await depthBoundNotice(row, ddo.tipo, depth)]);
			continue;
		}
		await emitRelatedListChildren(context, table, pointingSection, recordIds, childTipos, dataLang);
	}
}

/**
 * relation_index get_data (PHP component_relation_index_json through the
 * component read): offset-aware inverse page + the record pool's children,
 * each pool record ONCE (linear in the page). The pool = the page hits,
 * unique, insertion order (PHP seeded it, at offset 0, with each pointing
 * section's MIN(section_id) "representative" — not a pointer, possibly outside
 * the reader's projects; never emitted, RCX-126). PHP's per-locator loop called
 * get_json on the SAME cached related_list section instance, whose pool only
 * grew, so pass i re-emitted every pool record so far (limit 3 → 3+6+9 child
 * items); TS emits its last pass only
 * (WC-2026-11-28-relation-index-pool-dump-linear). Children: mode
 * 'related_list', row/parent stamped with the TARGET record (row_section_id =
 * target id, parent_tipo = the pointing section tipo).
 */
export async function readRelationIndexData(
	tipo: string,
	sectionTipo: string,
	sectionId: string,
	limit: number,
	offset: number,
	requestLang: string,
	emitDdo: EmitDdoFn,
	mode = 'list',
	/**
	 * The producer's node registry (section/read.ts ProducedData): the
	 * emissions below resolve their element nodes into it, so a get_data of a
	 * relation_index hands its nodes on like every other producer. Absent = a
	 * private one.
	 */
	nodes?: ElementNodeRegistry,
): Promise<DataItem[]> {
	const { parseInverseEntry } = await import('../../resolve/relation_index.ts');
	const config = await resolveIndexConfig(tipo, sectionTipo);
	const filter = { type: config.relationType, section_tipo: sectionTipo, section_id: sectionId };
	// HUB-BOUNDED (RCZ-110): page + locator total + pointing sections, one door.
	// A deep offset is a page like any other (the skip happens in the index).
	const counted = await chargedIndexWindow(filter, {
		limit,
		offset: Number.isSafeInteger(offset) && offset >= 0 ? offset : 0,
		sectionTipos: config.targetSections,
	});
	const page = counted.hits;
	if (page.length === 0) return [];

	// Own-request_config strategy: delegate to the portal machinery over a
	// synthetic record holding the computed page (see emitOwnConfigIndexData);
	// no representative seeding, no record pool (PHP get_subdatum branch).
	if (config.hasRequestConfig) {
		return readOwnConfigIndexData(
			{ tipo, sectionTipo, sectionId, limit, offset, requestLang, emitDdo, mode, nodes },
			config,
			page,
			counted.total,
			parseInverseEntry,
		);
	}

	const emission = new EmissionContext([], nodes === undefined ? {} : { nodes });
	// RCY-033: withheld page records stay entries (existence-only), never pool records.
	const withheld = await withheldPageRecords(page);
	const item = buildDataItem(
		tipo,
		sectionTipo,
		sectionId, // the source's raw (string) id — PHP echoes it as given
		mode,
		'lg-nolan',
		markedExistenceEntries(page.map(parseInverseEntry) as Record<string, unknown>[], withheld),
	);
	item.pagination = { total: counted.total, limit, offset };
	item.parent_tipo = tipo;
	emission.items.push(item);

	// The columns: the FULL pointing-section set on EVERY page (D4 — PHP only
	// merged the page's sections past offset 0), merged into the get_data
	// TARGET node the door pinned (section/read.ts pinGetDataTarget) — the node
	// its main context entry is serialised from.
	const relatedLists = await relatedListsOf(emission, counted.sections);
	await mergeIntoGetDataTarget(emission, item, { tipo, sectionTipo, mode }, relatedLists);

	// The record pool (unique targets, insertion order).
	const pool: { sectionTipo: string; sectionId: number }[] = [];
	const seen = new Set<string>();
	const poolAdd = (targetSection: string, targetId: number): void => {
		const key = `${targetSection}_${targetId}`;
		if (seen.has(key)) return;
		seen.add(key);
		pool.push({ sectionTipo: targetSection, sectionId: targetId });
	};
	if (offset === 0) {
		for (const pointingSection of counted.sections) {
			const seed = await contextSeedId(filter, pointingSection);
			if (seed !== null) poolAdd(pointingSection, seed);
		}
	}
	for (const hit of admittedHits(page, withheld)) poolAdd(hit.section_tipo, hit.section_id);
	// Each pool record ONCE, in pool order — PHP's LAST locator pass. PHP
	// re-dumped the whole pool on every pass (its cached related_list section
	// instance only grew: ≈N²/2 × columns items, N ≤ CLIENT_MAX_LIMIT); the
	// earlier passes were pure repeats no client reads
	// (WC-2026-11-28-relation-index-pool-dump-linear).
	for (const entry of pool) {
		await emitPoolEntry(emission, entry, relatedLists, tipo, requestLang, emitDdo);
	}
	return emission.items as DataItem[];
}

/** readRelationIndexData's request, threaded to its own-config strategy. */
interface IndexDataRequest {
	tipo: string;
	sectionTipo: string;
	sectionId: string;
	limit: number;
	offset: number;
	requestLang: string;
	emitDdo: EmitDdoFn;
	mode: string;
	nodes: ElementNodeRegistry | undefined;
}

/**
 * Own-request_config strategy of readRelationIndexData: delegate to the portal
 * machinery over a synthetic record holding the computed page (see
 * emitOwnConfigIndexData); no representative seeding, no record pool (PHP
 * get_subdatum branch).
 */
async function readOwnConfigIndexData<Hit extends { section_tipo: string }>(
	request: IndexDataRequest,
	config: RelationIndexConfig,
	page: Hit[],
	total: number,
	parseInverseEntry: (hit: Hit) => unknown,
): Promise<DataItem[]> {
	const { tipo, sectionTipo, sectionId, limit, offset, requestLang, emitDdo, mode, nodes } =
		request;
	const emission = new EmissionContext([], nodes === undefined ? {} : { nodes });
	// D9: the configured index's existence-only pointers (emitOwnConfigIndexData)
	const unreadable = await existenceOnlySections([
		...page.map((hit) => hit.section_tipo),
		...configuredTargetSections(config),
	]);
	await markGetDataTargetExistenceOnly(emission, request, unreadable);
	const syntheticRecord = {
		id: 0,
		section_id: Number(sectionId),
		section_tipo: sectionTipo,
		columns: { relation: { [tipo]: page.map(parseInverseEntry) } },
		rawText: {},
	};
	await portalResolver.emitDdoItems({
		ddo: { tipo, section_tipo: sectionTipo, mode, limit },
		ddoMap: [],
		record: syntheticRecord,
		row: { section_tipo: sectionTipo, section_id: Number(sectionId) },
		model: 'component_relation_index',
		dataTipo: tipo,
		ddoMode: mode,
		ddoLang: 'lg-nolan',
		defaultMode: mode,
		defaultLang: requestLang,
		callerTipo: tipo,
		emission,
		allowOwnConfigChildren: true,
		depth: 0,
		emitDdo,
		...(unreadable.size > 0 ? { existenceOnlyTargets: unreadable } : {}),
		...(await indexRecordWithholding()),
	});
	const indexItem = findIndexItem(emission, 0, tipo);
	if (indexItem !== undefined) {
		// get_data echoes the source's RAW (string) id + the FULL count.
		indexItem.section_id = sectionId;
		indexItem.pagination = { total, limit, offset };
	}
	return emission.items as DataItem[];
}

/** D9 on the get_data path: marks the `unreadable` sections existence-only in the TARGET node the door pinned, when there is one. */
async function markGetDataTargetExistenceOnly(
	emission: EmissionContext,
	request: Pick<IndexDataRequest, 'tipo' | 'sectionTipo' | 'mode'>,
	unreadable: ReadonlySet<string>,
): Promise<void> {
	if (unreadable.size === 0) return;
	const targetNode = emission.nodes.targetFor(request.tipo, request.sectionTipo, request.mode);
	if (targetNode === undefined) return;
	await markExistenceOnlyInNode(emission.nodes, targetNode, unreadable);
}

/**
 * THE INDEX'S RECORD BOUNDARY (RCY-033 — the RCX-274 rule on the index): every
 * pointer stays an entry (inverse relations are always complete), but a pointer
 * whose RECORD the viewer's scope does not admit (relation_core.ts
 * currentRecordWithholding — the one boundary the children engine uses) is
 * marked existence-only and its cells are never emitted — on the config-less
 * pool (withheldPageRecords) and on the configured index's portal expansion
 * (indexRecordWithholding). Only the PAGE is scoped.
 */
async function withheldPageRecords(
	page: readonly { section_tipo: string; section_id: unknown }[],
): Promise<ReadonlySet<string>> {
	const withhold = await currentRecordWithholding();
	return withhold === undefined ? new Set() : withhold(page as readonly Record<string, unknown>[]);
}

/** The page hits whose records are not withheld. */
function admittedHits<Hit extends { section_tipo: string; section_id: unknown }>(
	page: readonly Hit[],
	withheld: ReadonlySet<string>,
): Hit[] {
	if (withheld.size === 0) return [...page];
	return page.filter((hit) => !withheld.has(existenceRecordKey(hit.section_tipo, hit.section_id)));
}

/** The configured index's portal option: the record boundary, asked by expandPortal of its page. */
async function indexRecordWithholding(): Promise<Pick<RelationEmitContext, 'withheldRecords'>> {
	const withheldRecords = await currentRecordWithholding();
	return withheldRecords === undefined ? {} : { withheldRecords };
}

/** The section's context seed the FIRST time this read meets it; [] after that (SEEDED_SECTIONS). */
async function firstContextSeed(
	emission: EmissionContext,
	filter: Parameters<typeof contextSeedId>[0],
	pointingSection: string,
): Promise<number[]> {
	let seeded = emission.scratch.get(SEEDED_SECTIONS) as Set<string> | undefined;
	if (seeded === undefined) {
		seeded = new Set();
		emission.scratch.set(SEEDED_SECTIONS, seeded);
	}
	if (seeded.has(pointingSection)) return [];
	seeded.add(pointingSection);
	const seed = await contextSeedId(filter, pointingSection);
	return seed === null ? [] : [seed];
}

/** How many of a pointing section's first pointers {@link contextSeedId} asks the scope about. */
const CONTEXT_SEED_PROBE = 50;

/**
 * THE CONTEXT SEED of one pointing section (RC deep audit RCX-126,
 * WC-2026-12-06-relation-index-context-seed): the record whose related_list
 * cells carry that section's column context on a page none of whose hits lie
 * in it. PHP seeded the pool with the section's MIN(section_id) — a record that
 * need not point at the host and may lie outside the reader's projects, whose
 * cells were then served. The seed is now the FIRST POINTER of that section
 * (section_id order) the reader's scope admits (security/record_scope.ts
 * scopeRecords), so a seed cell is always one of the host's own pointers the
 * reader may read; none admitted among the first CONTEXT_SEED_PROBE = no seed.
 * An internal read (no principal) takes the first pointer.
 */
async function contextSeedId(
	filter: { type: string; section_tipo: string; section_id: StoredSectionId },
	pointingSection: string,
): Promise<number | null> {
	const { parseInverseEntry } = await import('../../resolve/relation_index.ts');
	const { currentPrincipal } = await import('../../security/request_context.ts');
	const { scopeRecords } = await import('../../security/record_scope.ts');
	// HUB-BOUNDED (RCZ-110): the probe's page through the same bounded door
	const pointers = (
		await chargedIndexWindow(filter as never, {
			limit: CONTEXT_SEED_PROBE,
			sectionTipos: [pointingSection],
		})
	).hits.map(parseInverseEntry) as { section_tipo: string; section_id: number }[];
	const principal = currentPrincipal();
	const admitted = principal === undefined ? pointers : await scopeRecords(principal, pointers);
	const seed = admitted[0];
	return seed === undefined ? null : Number(seed.section_id);
}

/** Emits ONE pool record's related_list children (mode 'related_list', stamped with the TARGET record and the index as parent). */
async function emitPoolEntry(
	emission: EmissionContext,
	entry: { sectionTipo: string; sectionId: number },
	relatedLists: Parameters<typeof relatedListTiposOf>[0],
	tipo: string,
	requestLang: string,
	emitDdo: EmitDdoFn,
): Promise<void> {
	// the pool is admitted by construction (scoped seeds + admitted page hits): held to it (RCY-429)
	assertEmissionScoped('relation_index.emitPoolEntry', entry.sectionTipo, entry.sectionId);
	const table = await findRecordTable(entry.sectionTipo);
	if (table === null) return;
	const targetRecord = await memoizedReadMatrixRecord(table, entry.sectionTipo, entry.sectionId);
	if (targetRecord === null) return;
	const childTipos = relatedListTiposOf(relatedLists, entry.sectionTipo);
	const plans = await relatedListChildPlans(childTipos);
	for (const childTipo of childTipos) {
		const plan = plans.get(childTipo) as RelatedListChildPlan;
		const before = emission.items.length;
		await emitDdo(
			{
				tipo: childTipo,
				section_tipo: entry.sectionTipo,
				parent: tipo,
				mode: plan.mode,
			},
			[],
			targetRecord,
			{ section_tipo: entry.sectionTipo, section_id: entry.sectionId },
			plan.mode,
			requestLang,
			entry.sectionTipo, // parent_tipo = the pointing SECTION here
			emission,
			// OWN CHILDREN exactly where PHP expands them (RelatedListChildPlan).
			plan.ownChildren,
			1,
		);
		stampDirectRelatedListCell(emission, before, childTipo, entry.sectionTipo, tipo);
		markPoolEntryParent(emission, before, tipo);
	}
}

/** PHP sub_value->parent: every item of a pool entry (grandchildren too) belongs to the index — the section path stamps the same. */
function markPoolEntryParent(emission: EmissionContext, from: number, tipo: string): void {
	for (let i = from; i < emission.items.length; i++) {
		const child = emission.items[i] as DataItem & { parent?: string };
		child.parent = tipo;
		emission.markStamped(child);
	}
}
