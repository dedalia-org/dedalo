/**
 * TS_OBJECT (PHP core/ts_object/class.ts_object.php, read side) — assembles the
 * display payload of ONE thesaurus/ontology tree node for area_thesaurus /
 * area_ontology.
 *
 * A tree node is a section record. Guided by the section's `section_list_thesaurus`
 * ontology config (`properties.show.ddo_map`), buildNodeData iterates the mapped
 * elements (term / icon / link_children) and produces the TsNodeData object the
 * client renders as one tree row. The heavy reads (order, is_indexable,
 * is_descriptor) are batched through node_repository; term strings through
 * term_resolver.
 *
 * COVERAGE LEDGER (format_component_data model branches — PHP :1430):
 *   COVERED: term/string family (string/date/number/iri columns, lang-filtered),
 *   is_descriptor/icon relations, component_relation_index counts,
 *   link_children (children resolution + descriptor/ND classification),
 *   portal/autocomplete_hi (locators → term strings, cached), the 'M' icon's
 *   model_value badge (get_value via the component's request_config ddo_map).
 *   component_relation_related inverse-reference merge (one hop, same section,
 *   every type_rel but dd620 — PHP :1451; the EQ icon on the TARGET term).
 *   DEFERRED (ledgered): the legacy component_relation_struct skip (PHP drops a
 *   relation_index tagged legacy component_relation_struct; TS emits it, so a
 *   v6-legacy install renders one extra count badge).
 *   CLOSED SINCE: component_svg URL/file-exists resolution (2026-09-01,
 *   WC-2026-09-01-ts-object-svg-url) and get_indexation_grid, which is served
 *   by src/core/section/indexation_grid.ts and differential-gated — the line
 *   claiming otherwise was stale.
 *
 * PHP anchors: get_ar_elements (:212), parse_child_data (:329), get_data (:488),
 * get_children_data (:594), has_children_of_type (:714), is_indexable (:827),
 * get_permissions_element (:1111), get_count_data_group_by (:1202),
 * process_element_details/format_component_data/resolve_element_value (:1320-1604).
 */

import { statSync } from 'node:fs';
import { config } from '../../config/config.ts';
import { chargeRequestBudget } from '../api/request_budget.ts';
import { getFlatValueFamily } from '../components/registry.ts';
import type { RenderClass } from '../components/types.ts';
import { compareLocators, type Locator } from '../concepts/locator.ts';
import { canonicalizeStoredSectionId, isSectionId } from '../concepts/section_id.ts';
import { type MatrixRecord, readMatrixRecord } from '../db/matrix.ts';
import { DedaloError } from '../errors/index.ts';
import { createDataCache } from '../ontology/cache_factory.ts';
import { labelByTipo } from '../ontology/labels.ts';
import {
	HIERARCHY_BUTTON_NEW,
	HIERARCHY_MAIN_SECTION,
	SI_NO_YES,
	THESAURUS_BUTTON_DELETE,
	THESAURUS_BUTTON_NEW,
	THESAURUS_SECTION,
} from '../ontology/ontology_tipos.ts';
import {
	findFirstChildByModel,
	findFirstDescendantTipoByModel,
	getColumnNameByModel,
	getMatrixTableFromTipo,
	getModelByTipo,
	getNode,
	getSectionRealTipo,
	getTranslatableByTipo,
} from '../ontology/resolver.ts';
import { getSectionMap, getSectionMapValue } from '../ontology/section_map.ts';
import {
	type ChildLocator,
	childAddresses,
	countChildrenOrNull,
	getChildren,
	getChildrenRecursive,
	getComponentOrderTipo,
} from '../relations/children.ts';
import {
	getReferences,
	getRelationTypeRel,
	RELATED_UNIDIRECTIONAL,
	type RelatedReference,
} from '../relations/related.ts';
import { stripTags } from '../resolve/html_text.ts';
import { currentDataLang } from '../resolve/request_lang.ts';
import { countInverseReferences } from '../search/search_related.ts';
import { recordConfigStamp, treeConfigKeys } from '../section_record/machine_name_save.ts';
import { currentSectionDataGeneration, memoizeDataReadAt } from '../section_record/save_event.ts';
import { escapeHtml } from '../security/html_escape.ts';
import type { Principal } from '../security/permissions.ts';
import { getPermissions, getSectionPermissions } from '../security/permissions.ts';
import { principalCanAccessRecord, rowScopeFor, scopeRecords } from '../security/record_scope.ts';
import { currentPrincipal } from '../security/request_context.ts';
import { assertEmissionScoped } from '../security/scope_ledger.ts';
import { redactStoredSlice } from '../security/secret_value.ts';
import { batchDescriptorFlags, fetchNodeInfo, type NodeLocator } from './node_repository.ts';
import {
	getDdoValueByLocator,
	getTermByLocator,
	invalidateNode as invalidateTermNode,
	stringTermFragment,
	type TermLocator,
} from './term_resolver.ts';

// DEDALO_DATA_LANG is read PER REQUEST via currentDataLang() at each use site
// (S2-11): PHP passes the per-request data lang (class.ts_object.php:1441-1445);
// a module-level capture froze the install default for every session.
/** DEDALO_ONTOLOGY_SECTION_TIPO — the ontology main section root. */
const ONTOLOGY_SECTION_TIPO = 'ontology35';

/** One ddo_map entry (from section_list_thesaurus properties.show.ddo_map). */
interface DdoMapEntry {
	type?: string;
	tipo?: string | string[];
	icon?: string;
	show_data?: string;
	[extra: string]: unknown;
}

/** The caller options bag threaded into a node build (PHP $options stdClass). */
export interface TsOptions {
	order?: number | string | null;
	is_indexable?: boolean;
	model?: boolean | null;
	have_children?: boolean;
	area_model?: string;
}

/** One rendered element in a node's ar_elements. */
export interface TsElement {
	type: string;
	tipo: string | string[];
	value?: unknown;
	model?: string;
	/** 'M'-icon only: the target's model name ('area_tool'), the Ctrl+M badge. */
	model_value?: string;
	show_data?: string;
	count_result?: unknown;
	/**
	 * 'term' only: 'html' — the value is server-built markup (escaped record
	 * text + the optional `<mark>` untranslated wrap); the client renders it
	 * through render_value (WC-2026-11-12-tree-term-escaped).
	 */
	render_class?: RenderClass;
}

/**
 * The node payload (PHP get_data() property insertion order preserved for wire
 * familiarity). children_tipo / has_descriptor_children / model_value are added
 * conditionally, exactly where PHP adds them.
 */
export interface TsNodeData {
	section_tipo: string;
	// A tree node IS a matrix record, so its address is an int
	// (WC-2026-08-10-section-id-int-canonical): every producer canonicalizes
	// before building — parseChildData at the locator boundary, the dd_ts_api
	// door via coerceSectionId, search.ts straight off the int DB column.
	section_id: number;
	ts_id: string;
	ts_parent: string | null;
	order: number | string | null;
	mode: 'list';
	lang: string;
	is_descriptor: boolean;
	is_indexable: boolean;
	ar_elements: TsElement[];
	permissions_button_new: number;
	permissions_button_delete: number;
	children_tipo?: string | null;
	has_descriptor_children?: boolean;
	/**
	 * The machine-name configuration defect KINDS of an ontology node record (staged
	 * machine-name config plan P4, WC-2026-11-04-ontology-machine-names addendum S2) —
	 * present only when non-empty, for an armed in-scope record (machine_name_save.ts
	 * recordConfigStamp, the ONE stamp builder).
	 */
	config_defects?: string[];
	/** `true` when config_defects is present AND the node's last good dd_ontology row exists; else absent. */
	config_held?: true;
}

// ---------------------------------------------------------------------------
// Resolved-child cache for indexation counting (content-keyed; bounded 1000).
// Data-derived (child sets come from relation data of arbitrary thesaurus
// records) with NO cheap reverse mapping from a written section to the cached
// subtrees containing it — so ANY record write/delete drops the whole cache
// (S2-10). PHP's twin was request-scoped; the full clear on write is the
// process-lifetime equivalent (the cache exists for within-request batch
// counting, so post-write cold starts are the designed cost, not a regression).
// ---------------------------------------------------------------------------
const resolvedChildCache = createDataCache<string, ChildLocator[]>((cache) => {
	cache.clear();
});

/** Targeted eviction after a tree write (PHP invalidate_node :1021). */
export function invalidateNode(sectionTipo: string, sectionId: number): void {
	invalidateTermNode(sectionTipo, sectionId);
	resolvedChildCache.clear();
}

// ---------------------------------------------------------------------------
// GET_AR_ELEMENTS (PHP :212).
// ---------------------------------------------------------------------------

/**
 * The section_list_thesaurus ddo_map of a section (direct child, virtual-aware).
 * The FIRST such child in sibling order — the one ordered primitive
 * (resolver.ts findFirstChildByModel, T2-SC-4b): a section holding two never
 * answers by the order its rows were written. Gate:
 * ordered_child_lookup_native (T2-SC-4b) + ordered_child_lookup_tripwire.
 */
async function readDdoMap(sectionTipo: string): Promise<DdoMapEntry[] | null> {
	const read = async (parent: string) =>
		((await findFirstChildByModel(parent, 'section_list_thesaurus'))?.properties ?? null) as {
			show?: { ddo_map?: DdoMapEntry[] };
		} | null;
	let props = await read(sectionTipo);
	if (props?.show?.ddo_map === undefined) {
		// virtual section → real section fallback (the one law, getSectionRealTipo).
		const real = await getSectionRealTipo(sectionTipo);
		if (real !== sectionTipo) props = await read(real);
	}
	const ddoMap = props?.show?.ddo_map;
	return Array.isArray(ddoMap) ? ddoMap : null;
}

/**
 * The component tipos whose VALUE a tree node of `sectionTipo` shows on the
 * SECTION grant alone (buildNodeData asks no per-component grant): every
 * `term` element's tipos, plus the section_map `machine_name` role when the
 * map also names `use_machine_name` (termTiposShown may show it instead of the
 * label). A tree SEARCH floors exactly these (area/read.ts confineTreeSearch —
 * SEARCH-ACL: the search asks what the read path asks). Never the icon /
 * img / link elements: they show presence, a count or media, never the text,
 * so a content search on them would be the oracle the read path refuses.
 */
export async function treeTermTipos(sectionTipo: string): Promise<string[]> {
	const tipos = new Set<string>();
	for (const entry of (await readDdoMap(sectionTipo)) ?? []) {
		if (entry.type === 'term') addTermEntryTipos(entry, tipos);
	}
	const machineName = await shownMachineNameTipo(sectionTipo);
	if (machineName !== null) tipos.add(machineName);
	return [...tipos];
}

/** A `term` ddo_map entry's declared tipos (one or a list; empty/non-string skipped). */
function addTermEntryTipos(entry: DdoMapEntry, tipos: Set<string>): void {
	const declared = Array.isArray(entry.tipo) ? entry.tipo : [entry.tipo];
	for (const tipo of declared) if (typeof tipo === 'string' && tipo !== '') tipos.add(tipo);
}

/** The section_map `machine_name` tipo when the map also names `use_machine_name`, else null. */
async function shownMachineNameTipo(sectionTipo: string): Promise<string | null> {
	const machineName = await sectionMapRoleTipo(sectionTipo, 'machine_name');
	if (machineName === null) return null;
	return (await sectionMapRoleTipo(sectionTipo, 'use_machine_name')) !== null ? machineName : null;
}

/**
 * The ddo_map elements to render (PHP get_ar_elements :212). model transform:
 * model===false drops 'link_children_model'; model===true drops 'link_children'
 * for the hierarchy/ontology roots and promotes 'link_children_model'→'link_children'.
 */
export async function getArElements(
	sectionTipo: string,
	model: boolean | null = false,
): Promise<DdoMapEntry[]> {
	const ddoMap = await readDdoMap(sectionTipo);
	if (ddoMap === null) return [];
	const elements: DdoMapEntry[] = [];
	for (const current of ddoMap) {
		const type = current.type ?? null;
		if (model === false && type === 'link_children_model') {
			continue;
		}
		if (model === true) {
			if (
				type === 'link_children' &&
				(sectionTipo === HIERARCHY_MAIN_SECTION || sectionTipo === ONTOLOGY_SECTION_TIPO)
			) {
				continue;
			}
			if (type === 'link_children_model') {
				// promote a shallow copy so the shared ddo_map is not mutated.
				elements.push({ ...current, type: 'link_children' });
				continue;
			}
		}
		elements.push(current);
	}
	return elements;
}

// ---------------------------------------------------------------------------
// IS_INDEXABLE (PHP :827).
// ---------------------------------------------------------------------------
export async function isIndexable(sectionTipo: string, sectionId: number): Promise<boolean> {
	if (sectionTipo.startsWith('hierarchy') || sectionTipo.startsWith('ontology')) {
		return false; // roots are always structural
	}
	const model = await getModelByTipo(sectionTipo);
	if (model === null) return false;
	const sectionMap = await getSectionMap(sectionTipo);
	const isIndexableTipo = (sectionMap?.thesaurus as { is_indexable?: unknown } | undefined)
		?.is_indexable;
	if (isIndexableTipo === null || isIndexableTipo === undefined) return false;
	if (isIndexableTipo === false) return false;
	if (typeof isIndexableTipo !== 'string') return false;
	const table = await getMatrixTableFromTipo(sectionTipo);
	if (table === null) return false;
	const record = await readMatrixRecord(table, sectionTipo, sectionId);
	const items =
		((record?.columns.relation as Record<string, { section_id?: unknown }[]> | null)?.[
			isIndexableTipo
		] as { section_id?: unknown }[] | undefined) ?? [];
	const first = items[0];
	return first?.section_id !== undefined && Math.trunc(Number(first.section_id)) === 1;
}

// ---------------------------------------------------------------------------
// GET_PERMISSIONS_ELEMENT (PHP :1111).
// ---------------------------------------------------------------------------

/**
 * First child component of `model` under a section subtree (virtual-aware).
 * Delegates to the canonical (cached, hub-cleared) T3 accessor — audit S2-19.
 */
async function sectionChildTipoByModel(sectionTipo: string, model: string): Promise<string | null> {
	return findFirstDescendantTipoByModel(sectionTipo, model);
}

/** The permission bitmask for a node UI control (PHP get_permissions_element). */
export async function getPermissionsElement(
	sectionTipo: string,
	elementName: 'button_new' | 'button_delete',
	principal: Principal,
): Promise<number> {
	const childPermissions = async (model: string): Promise<number> => {
		const buttonTipo = await sectionChildTipoByModel(sectionTipo, model);
		if (buttonTipo === null) return 0;
		return getPermissions(principal, sectionTipo, buttonTipo);
	};

	if (elementName === 'button_new') {
		if (sectionTipo === HIERARCHY_MAIN_SECTION) {
			return getPermissions(principal, sectionTipo, HIERARCHY_BUTTON_NEW);
		}
		if (sectionTipo === THESAURUS_SECTION) {
			return getPermissions(principal, sectionTipo, THESAURUS_BUTTON_NEW);
		}
		return childPermissions('button_new');
	}
	// button_delete
	if (sectionTipo === HIERARCHY_MAIN_SECTION) {
		return 0; // hierarchy roots are never deletable
	}
	if (sectionTipo === THESAURUS_SECTION) {
		return getPermissions(principal, sectionTipo, THESAURUS_BUTTON_DELETE);
	}
	return childPermissions('button_delete');
}

// ---------------------------------------------------------------------------
// GET_COUNT_DATA_GROUP_BY (PHP :1202) — indexation-icon counts.
// ---------------------------------------------------------------------------

interface CountGroupResult {
	total: number;
	// PHP count_data_group_by items carry `value` (not `count`); ts_object's
	// array_map enriches each with the ontology `label` and flattens `key`.
	totals_group: { key: string; label: string | null; value: number }[];
}

/**
 * Grouped indexation cross-reference count for an index-icon (PHP :1202). When
 * the ddo entry carries `show_data`, the count spans the node AND its recursive
 * descendants; otherwise just the node. The recursive child set is cached by
 * node identity (bounded 1000). Result shape mirrors count_data_group_by with the
 * label-enriched totals_group.
 */
async function filterReadableTargetSections(
	principal: Principal | undefined,
	targetSections: string[] | 'all',
): Promise<string[] | 'all'> {
	if (principal === undefined || targetSections === 'all') return targetSections;
	const kept: string[] = [];
	for (const st of targetSections) {
		if ((await getSectionPermissions(principal, st)) >= 1) kept.push(st);
	}
	return kept;
}

function groupFilterPrincipal(
	principal: Principal | undefined,
	targetSections: string[] | 'all',
): Principal | null {
	if (targetSections !== 'all' || principal === undefined || principal.isGlobalAdmin) {
		return null;
	}
	return principal;
}

async function isReadableGroup(principal: Principal | null, sectionTipo: string): Promise<boolean> {
	if (principal === null) return true;
	return (await getSectionPermissions(principal, sectionTipo)) >= 1;
}

async function buildCountTotalsGroup(
	counted: { total: number; totals_group?: { key: string[]; value: number }[] },
	filterPrincipal: Principal | null,
): Promise<CountGroupResult> {
	let total = 0;
	const totalsGroup: { key: string; label: string | null; value: number }[] = [];
	const groups = counted.totals_group ?? [];
	for (const group of groups) {
		const key = group.key[0] ?? '';
		if (!(await isReadableGroup(filterPrincipal, key))) continue;
		// The pointing section's label in the REQUEST application lang, through
		// the one ontology label chain (labels.ts resolveLabel: requested →
		// equivalent → label-fallback lang → …), null when the node has none
		// (T2 THES-06: it used to be pinned to the install's label-fallback
		// lang, so every user read the group names in one language). S2-27:
		// the cached canonical label module, not a raw per-call query.
		totalsGroup.push({ key, label: await labelByTipo(key), value: group.value });
		total += group.value;
	}
	return { total: filterPrincipal === null ? counted.total : total, totals_group: totalsGroup };
}

export async function getCountDataGroupBy(
	sectionTipo: string,
	sectionId: number,
	componentTipo: string,
	ddoEntry: DdoMapEntry,
): Promise<CountGroupResult> {
	// The component's inverse question (PHP count_data_group_by applies BOTH
	// the config_relation.relation_type and the get_target_section filter —
	// tchi59 on dc1 must NOT count a tch1 pointer). Dynamic import: the
	// relation model modules are a heavier subsystem than this counter needs
	// statically.
	const { resolveIndexConfig } = await import('../relations/models/relation_index.ts');
	const indexConfig = await resolveIndexConfig(componentTipo, sectionTipo);
	const targets: { section_tipo: string; section_id: number }[] = [
		{ section_tipo: sectionTipo, section_id: sectionId },
	];
	const principal = currentPrincipal();
	if (ddoEntry.show_data !== undefined) {
		const cacheKey = `${sectionTipo}_${sectionId}`;
		let records = resolvedChildCache.get(cacheKey);
		if (records === undefined) {
			const generation = currentSectionDataGeneration(); // before the await (RCX-271 class)
			records = await getChildrenRecursive(sectionId, sectionTipo);
			if (resolvedChildCache.size >= 1000) resolvedChildCache.clear();
			memoizeDataReadAt(resolvedChildCache, cacheKey, records, generation);
		}
		// SEC7-092: never serve another principal's scoped descendants from cache;
		// scope descendants per requesting principal before counting references.
		const scopedRecords =
			principal === undefined || records.length === 0
				? records
				: await scopeRecords(
						principal,
						records.map((r) => ({
							section_tipo: r.section_tipo,
							section_id: Number(r.section_id),
						})),
					);
		for (const record of scopedRecords) {
			targets.push({ section_tipo: record.section_tipo, section_id: Number(record.section_id) });
		}
	}

	const filterLocators = targets.map((target) => ({
		type: indexConfig.relationType,
		section_tipo: target.section_tipo,
		section_id: target.section_id,
	}));
	// SEC7-092: filter pointing sections to those the principal can read and apply rowScopeFor.
	const allowedSectionTipos = await filterReadableTargetSections(
		principal,
		indexConfig.targetSections,
	);
	if (Array.isArray(allowedSectionTipos) && allowedSectionTipos.length === 0) {
		return { total: 0, totals_group: [] };
	}
	const scope = principal === undefined ? undefined : rowScopeFor(principal);
	const counted = await countInverseReferences(filterLocators, {
		groupBy: ['section_tipo'],
		sectionTipos: allowedSectionTipos,
		...(scope === undefined ? {} : { scope }),
	});
	return buildCountTotalsGroup(
		counted,
		groupFilterPrincipal(principal, indexConfig.targetSections),
	);
}

// ---------------------------------------------------------------------------
// component data reads for the element loop.
// ---------------------------------------------------------------------------

/** Raw stored items for a component tipo on a preloaded record. */
function readItemsFromRecord(
	record: MatrixRecord | null,
	tipo: string,
	model: string,
): Record<string, unknown>[] {
	if (record === null) return [];
	const column = getColumnNameByModel(model);
	if (column === null) return [];
	const bag = record.columns[column as keyof typeof record.columns] as Record<
		string,
		Record<string, unknown>[]
	> | null;
	return bag?.[tipo] ?? [];
}

/** SEC7-093: check section + record read access for a portal/autocomplete_hi target locator. */
async function canReadPortalLocator(
	principal: Principal | undefined,
	loc: NodeLocator,
): Promise<boolean> {
	if (
		principal === undefined ||
		typeof loc?.section_tipo !== 'string' ||
		loc.section_id === undefined
	) {
		return true;
	}
	const sid = Number(loc.section_id);
	if ((await getSectionPermissions(principal, loc.section_tipo)) < 1) return false;
	if (!Number.isInteger(sid)) return false;
	return principalCanAccessRecord(loc.section_tipo, sid, principal, 'read');
}

/** Resolve portal/autocomplete_hi locators, skipping targets the caller may not read. */
async function resolveAuthorizedPortalValues(items: Record<string, unknown>[]): Promise<unknown[]> {
	const principal = currentPrincipal();
	const values: unknown[] = [];
	for (const locator of items) {
		const loc = locator as NodeLocator;
		if (!(await canReadPortalLocator(principal, loc))) continue;
		values.push(await getTermByLocator(loc, currentDataLang(), true));
	}
	return values;
}

/**
 * The component_data for one element tipo (PHP get_data_lang + format_component_data).
 * relation_children → child locators; relation_index → [] (counted separately);
 * section_id → the record's own id (virtual component, no jsonb column);
 * portal/autocomplete_hi → locators resolved to term strings; relation_related →
 * stored links + one-hop inverse references; translatable string
 * families → lang-filtered items; everything else → raw items.
 */
async function getComponentDataLang(
	record: MatrixRecord | null,
	sectionTipo: string,
	sectionId: number,
	tipo: string,
	model: string,
	lang: string,
): Promise<unknown[] | string> {
	if (model === 'component_relation_index') return [];
	if (model === 'component_relation_children') {
		// only the node's affordance reads it (link_children): UNORDERED addresses,
		// no sibling-order read per child (RCZ-141)
		return childAddresses(sectionId, sectionTipo, tipo);
	}
	if (model === 'component_section_id') {
		// Virtual, read-only: its `column` is the section_id PK, not a jsonb bag,
		// so it can never be read from the record (PHP component_section_id::get_data
		// :63 → [(int)section_id], [null] when unset). The ontology ddo_map term is
		// the 3-tipo array [term, tld, section_id], and the client PARSES that value
		// back with /^(.*) ([a-z]{2,}) ([0-9]+)$/ (render_ts_line.js render_ontology_term)
		// — drop the id and the regex fails, so the whole "Term dd" string renders as
		// the label and the [tipo] badge falls back to section_tipo+section_id.
		return [sectionId !== 0 ? sectionId : null];
	}

	let items = readItemsFromRecord(record, tipo, model);
	// Lang filter for literal families (string/date/iri/geo), in the component's
	// ELEMENT LANG (PHP common::get_element_lang :3684): a translatable component
	// resolves in DEDALO_DATA_LANG, a NON-translatable one in lg-nolan. This is
	// load-bearing for the empty-skip icon check — e.g. a non-translatable
	// text_area holding a lg-spa value is EMPTY for its element lang (lg-nolan),
	// so PHP skips the icon; reading it cross-lang would leak the icon.
	const column = getColumnNameByModel(model);
	const literalColumns = new Set(['string', 'date', 'iri', 'geo']);
	if (column !== null && literalColumns.has(column)) {
		const elementLang = (await getTranslatableByTipo(tipo)) ? lang : 'lg-nolan';
		items = items.filter((item) => (item.lang ?? 'lg-nolan') === elementLang);
	}

	// format_component_data: component_relation_related → stored links + the
	// one-hop inverse references (PHP :1451). Without them the TARGET of an
	// equivalence holds an empty bag and its EQ icon is suppressed as empty.
	if (model === 'component_relation_related') {
		return [...items, ...(await relatedInverseReferences(tipo, sectionTipo, sectionId))];
	}

	// format_component_data: component_svg → the URL of the file ON DISK, as a
	// STRING, replacing the stored media-item array outright (PHP :1349). The
	// client renders the tree's `img` element straight from this value
	// (render_ts_line.js `src: current_element.value`), so an array reaches its
	// DOM builder as a non-URL and is refused — the thesaurus term thumbnails
	// (tool_cataloging's glyph illustrations) simply never appeared. '' when
	// there is no file: the client's own `if(current_element.value)` is then the
	// suppression, exactly as in PHP.
	if (model === 'component_svg') {
		return await svgElementUrl(tipo, sectionTipo, sectionId);
	}

	// SEC7-093: portal/autocomplete_hi → resolve locators only when target section + record are readable.
	if (model === 'component_portal' || model === 'component_autocomplete_hi') {
		return resolveAuthorizedPortalValues(items);
	}
	// SEC7-093: unconditionally redact secretValue models.
	const redacted = await redactStoredSlice(tipo, items);
	return Array.isArray(redacted) ? redacted : [];
}

/**
 * PHP format_component_data, component_relation_related case (:1451): the
 * component's same-section inverse references ("who points at me"), unless the
 * relation is UNIDIRECTIONAL (dd620) — PHP merges for every other type_rel,
 * unknown ones included. ONE hop, as PHP (get_references, not the recursive
 * closure): for icon presence it is equivalent — a node sits in a non-trivial
 * equivalence class iff its stored bag or its one-hop inverse is non-empty.
 * The inverse is the FIRST page only (getReferences, RCY-130 review): this runs
 * per node per paint, and presence is all the icon reads.
 */
async function relatedInverseReferences(
	tipo: string,
	sectionTipo: string,
	sectionId: number,
): Promise<RelatedReference[]> {
	const node = await getNode(tipo);
	if (getRelationTypeRel(node?.properties ?? null) === RELATED_UNIDIRECTIONAL) return [];
	const principal = currentPrincipal();
	const scope = principal === undefined ? undefined : rowScopeFor(principal);
	return getReferences(tipo, sectionTipo, sectionId, scope === undefined ? undefined : { scope });
}

/**
 * The web URL of a component_svg's default-quality file, or '' when nothing is
 * on disk (PHP format_component_data's component_svg case: get_media_filepath →
 * file_exists → get_url, else '').
 *
 * WIRE (WC-2026-09-01-ts-object-svg-url): PHP appended the REQUEST's start time
 * as the cache-buster (`?<start_time()>`), a value that changes on every read
 * and therefore re-downloads every thumbnail of every tree paint. The bust here
 * is the file's own mtime, so a browser re-fetches exactly when the file
 * changed — which is what a cache-buster is for. The path itself is byte-identical.
 *
 * Fail-soft, like every other media URL emitter here: an unresolvable path
 * (an id that is not a record address, a component whose ontology path cannot be
 * built) yields '' rather than failing the whole tree node.
 */
async function svgElementUrl(
	tipo: string,
	sectionTipo: string,
	sectionId: number,
): Promise<string> {
	try {
		const { mediaTypeOf } = await import('../concepts/media.ts');
		const spec = mediaTypeOf('component_svg');
		if (spec === null) return '';
		// Namespace form on purpose: a destructured binding reads as a BARE
		// reference to the section-scoped seam, and the shrink-only census that
		// guards it (media_ingest_properties_native) counts such a binding as one.
		// This call is the RECORD-scoped three-argument form.
		const ontologyPath = await import('../media/ontology_path.ts');
		const { buildMediaLocation } = await import('../media/path.ts');
		// RECORD-scoped, not section-scoped: only this form resolves
		// `properties.additional_path` — the sibling component's value on THIS
		// record, which is the folder the WRITER used. Asking the two-argument
		// form leaves it undefined and the numeric max_items_folder bucket wins,
		// so on an install that names its buckets the thumbnail is stat-ed at a
		// path nothing was ever written to and disappears for good.
		const pathOptions = await ontologyPath.resolveMediaPathOptions(tipo, sectionTipo, sectionId);
		// The identifier's lang follows the NODE's translatable flag, exactly as
		// the writer's own resolver does (media/tool_support.ts) and as PHP's
		// get_id does — `component_svg` is not class-translatable, but the flag
		// lives on the dd_ontology node, and a node that carries it stores
		// `<id>_<lang>.svg`.
		const lang = (await getTranslatableByTipo(tipo)) ? currentDataLang() : null;
		const location = buildMediaLocation(
			spec,
			{ componentTipo: tipo, sectionTipo, sectionId, lang },
			spec.defaultQuality,
			spec.defaultExtension,
			pathOptions,
		);
		const stats = statSync(location.absolutePath, { throwIfNoEntry: false });
		if (stats === undefined) return '';
		return `${config.media.webBase}${location.relativePath}?${Math.trunc(stats.mtimeMs)}`;
	} catch {
		return '';
	}
}

/**
 * PHP is_empty (shared/core_functions.php :2987) — the "pseudo-empty" test behind
 * the icon empty-skip: 0/''/[]/null are empty, a string is empty once trimmed and
 * stripped of tags ('<p></p>'), an array is empty when every entry is.
 *
 * ONE DELIBERATE DIVERGENCE (WC-029): PHP's object branch returns "not empty" for
 * an object with ANY property — and every stored data item is a `{id, lang?, value}`
 * wrapper, so an item whose value was cleared (`{id:1, value:null}`) counts as
 * non-empty forever. That is why an ontology term with EMPTY properties still renders
 * its 'P' icon and opens an empty JSON editor. Here a data-item wrapper is judged by
 * its `value` alone (id/lang are pairing metadata, never content); any other object
 * (a locator) is empty only when every property is.
 */
export function isEmptyData(value: unknown): boolean {
	// PHP empty(): null, false, 0, 0.0, '', '0', [].
	if (value === null || value === undefined || value === false || value === '') return true;
	if (typeof value === 'number' && value === 0) return true;
	if (value === '0') return true;

	if (Array.isArray(value)) return value.every(isEmptyData);
	if (typeof value === 'object') {
		const entries = value as Record<string, unknown>;
		if ('value' in entries) return isEmptyData(entries.value);
		return Object.values(entries).every(isEmptyData);
	}
	if (typeof value === 'string') return stripTags(value).trim() === '';

	return false;
}

/** to_string parity for a scalar element value. */
function toStr(value: unknown): string {
	if (value === null || value === undefined) return '';
	if (typeof value === 'string') return value;
	if (typeof value === 'number' || typeof value === 'boolean') return String(value);
	return JSON.stringify(value);
}

// ---------------------------------------------------------------------------
// HAS_CHILDREN_OF_TYPE (PHP :714) — both kinds in ONE bounded pass (RCZ-141).
// ---------------------------------------------------------------------------

/** Child descriptor flags read per statement (the pass stops once both kinds are seen). */
const CHILD_FLAG_CHUNK = 500;
/** Child addresses one E2 work unit covers (the tree's affordance probe, cheap per child). */
export const CHILD_FLAGS_PER_UNIT = 64;

/**
 * Whether a node's children include a DESCRIPTOR (flag 1) and an ND (flag 2) —
 * the link_children affordance. ONE pass over the flags, in chunks, stopping as
 * soon as both kinds are seen (PHP read every child's flag twice, once per kind),
 * and CHARGED to the request's E2 work budget before it reads (a tree search
 * builds up to 5000 nodes, each probing its own children: the budget bounds what
 * one request can make that cost). An empty child set answers false for both
 * (the only path that read PHP's `have_children` option never ran: its callers
 * skipped an empty set).
 */
async function childKinds(
	children: readonly { section_tipo?: string; section_id?: number }[],
): Promise<{ descriptor: boolean; nd: boolean }> {
	const kinds = { descriptor: false, nd: false };
	if (children.length === 0) return kinds;
	// SEC7-094: scope childAddresses to records the principal can read before
	// probing relation->is_descriptor flags.
	const principal = currentPrincipal();
	let visibleChildren = children;
	if (principal !== undefined) {
		const candidates: { section_tipo: string; section_id: number }[] = [];
		const sectionAllowed = new Map<string, boolean>();
		for (const child of children) {
			if (typeof child.section_tipo !== 'string' || child.section_id === undefined) continue;
			let ok = sectionAllowed.get(child.section_tipo);
			if (ok === undefined) {
				ok = (await getSectionPermissions(principal, child.section_tipo)) >= 1;
				sectionAllowed.set(child.section_tipo, ok);
			}
			if (ok) {
				candidates.push({
					section_tipo: child.section_tipo,
					section_id: Number(child.section_id),
				});
			}
		}
		visibleChildren = candidates.length > 0 ? await scopeRecords(principal, candidates) : [];
		if (visibleChildren.length === 0) return kinds;
	}
	chargeRequestBudget(
		Math.ceil(visibleChildren.length / CHILD_FLAGS_PER_UNIT),
		'ts_object.link_children',
	);
	for (let start = 0; start < visibleChildren.length; start += CHILD_FLAG_CHUNK) {
		const chunk = visibleChildren.slice(start, start + CHILD_FLAG_CHUNK) as NodeLocator[];
		const flags = await batchDescriptorFlags(chunk);
		for (const locator of chunk) {
			const flag = flags.get(`${locator.section_tipo}_${locator.section_id}`);
			if (flag === 1) kinds.descriptor = true;
			else if (flag === 2) kinds.nd = true;
		}
		if (kinds.descriptor && kinds.nd) break;
	}
	return kinds;
}

// ---------------------------------------------------------------------------
// BUILD_NODE_DATA (PHP get_data :488 + element resolution :1320-1604).
// ---------------------------------------------------------------------------
export async function buildNodeData(
	sectionTipo: string,
	sectionId: number,
	options: TsOptions,
	tsParent: string | null,
	principal: Principal,
): Promise<TsNodeData> {
	// THE EMITTER CHECK (security/scope_ledger.ts): a node is a record's
	// content, emitted only when the record-scope predicate admitted it.
	assertEmissionScoped('ts_object.buildNodeData', sectionTipo, sectionId);
	const isIndexableValue =
		options.is_indexable !== undefined
			? Boolean(options.is_indexable)
			: await isIndexable(sectionTipo, sectionId);

	const permissionsButtonNew = await getPermissionsElement(sectionTipo, 'button_new', principal);
	const permissionsButtonDelete = await getPermissionsElement(
		sectionTipo,
		'button_delete',
		principal,
	);

	// Property insertion order mirrors PHP get_data() exactly.
	const data: TsNodeData = {
		section_tipo: sectionTipo,
		// WC-2026-08-10-section-id-int-canonical: repeals the PHP-era law this
		// comment used to state ("set_section_id casts to string, so the payload
		// section_id is ALWAYS a string on the wire"). A tree node addresses a
		// matrix record, so the payload carries the canonical INT — the
		// canonicalization now happens ONCE, at the boundary that builds the
		// locator (parseChildData / the dd_ts_api door), never per emit.
		section_id: sectionId,
		ts_id: `${sectionTipo}_${sectionId}`,
		ts_parent: tsParent,
		order: options.order ?? null,
		mode: 'list',
		lang: currentDataLang(),
		is_descriptor: true,
		is_indexable: isIndexableValue,
		ar_elements: [],
		permissions_button_new: permissionsButtonNew,
		permissions_button_delete: permissionsButtonDelete,
	};
	// The node's machine-name config stamp (absent outside the ontology node sections).
	Object.assign(data, await nodeConfigKeys(sectionTipo, sectionId, principal));

	const arElements = await getArElements(sectionTipo, options.model ?? null);
	if (arElements.length === 0) return data;

	// Preload the record once (all typed columns) for literal/relation reads.
	const table = await getMatrixTableFromTipo(sectionTipo);
	const record = table === null ? null : await readMatrixRecord(table, sectionTipo, sectionId);

	for (const current of arElements) {
		const currentTipo = current.tipo ?? null;
		if (
			currentTipo === null ||
			currentTipo === '' ||
			(Array.isArray(currentTipo) && currentTipo.length === 0)
		) {
			continue;
		}
		// non-descriptor rule: no children config for ND nodes.
		if (data.is_descriptor === false && current.type === 'link_children') {
			data.children_tipo = null;
			continue;
		}
		const declaredTipos = Array.isArray(currentTipo) ? currentTipo : [currentTipo];
		const arElementTipo =
			current.type === 'term'
				? await termTiposShown(sectionTipo, record, declaredTipos)
				: declaredTipos;
		const elementObj: TsElement = {
			type: current.type ?? '',
			tipo: arElementTipo === declaredTipos ? currentTipo : arElementTipo,
		};

		const valid = await processElementDetails(
			current,
			arElementTipo,
			elementObj,
			data,
			record,
			sectionTipo,
			sectionId,
		);
		if (valid) {
			assertImgElementIsRenderable(elementObj, sectionTipo);
			data.ar_elements.push(elementObj);
		}
	}

	return data;
}

/**
 * A tree node's machine-name config keys (TsNodeData.config_defects / config_held) from
 * the ONE stamp builder (machine_name_save.ts recordConfigStamp): `{}` for a complete
 * record and for every record outside the machine-name scope or rules not armed.
 */
async function nodeConfigKeys(
	sectionTipo: string,
	sectionId: number,
	principal: Principal | undefined,
): Promise<{ config_defects?: string[]; config_held?: true }> {
	const stamped = await recordConfigStamp(sectionTipo, sectionId, principal);
	return treeConfigKeys(stamped === null ? null : stamped.stamp);
}

/**
 * A node that keeps a record's PLACE in a tree without any of its content
 * (RC deep audit RCX-110): the tree search's ancestor that lies outside the
 * caller's record scope — the hit below it must still render under a parent,
 * and nothing of the ancestor's record is read or emitted (no element, no
 * write affordance, never indexable). Not an emitter: it reads nothing.
 */
export function withheldNodeData(
	sectionTipo: string,
	sectionId: number,
	order: number | null,
	tsParent: string,
): TsNodeData {
	return {
		section_tipo: sectionTipo,
		section_id: sectionId,
		ts_id: `${sectionTipo}_${sectionId}`,
		ts_parent: tsParent,
		order,
		mode: 'list',
		lang: currentDataLang(),
		is_descriptor: true,
		is_indexable: false,
		ar_elements: [],
		permissions_button_new: 0,
		permissions_button_delete: 0,
	};
}

/**
 * The tipos a node's `term` element SHOWS (WC-2026-11-04-ontology-machine-names).
 * The section_map may name two roles next to `term`: `machine_name` (the
 * language-free name component) and `use_machine_name` (the si/no component
 * saying which one names THIS node). When the node's flag is Yes, the
 * TRANSLATABLE members of the map's `term` — the label — are replaced by
 * `machine_name` (once, at the label's position); the rest of the composite
 * (tld, id) stays as declared. Flag No or unset, or a map without both roles:
 * the ddo_map tipos as declared, the same array instance.
 *
 * Not a fallback: the flag selects, the value is never borrowed. A Yes node
 * with an empty machine name, like a No node with an empty term, renders the
 * client's missing-term marker. The element carries the tipos it shows, so a
 * click on the text edits the component the user is reading.
 */
async function termTiposShown(
	sectionTipo: string,
	record: MatrixRecord | null,
	declaredTipos: string[],
): Promise<string[]> {
	const machineNameTipo = await sectionMapRoleTipo(sectionTipo, 'machine_name');
	const flagTipo = await sectionMapRoleTipo(sectionTipo, 'use_machine_name');
	if (machineNameTipo === null || flagTipo === null) return declaredTipos;
	if (!(await recordFlagIsYes(record, flagTipo))) return declaredTipos;
	const termRole = await getSectionMapValue(sectionTipo, 'thesaurus', 'term');
	const termTipos = new Set(Array.isArray(termRole) ? termRole : [termRole]);
	return (
		(await replaceTranslatableTermTipos(declaredTipos, termTipos, machineNameTipo)) ?? declaredTipos
	);
}

/** A section_map thesaurus role naming one component tipo, or null when not declared. */
async function sectionMapRoleTipo(sectionTipo: string, role: string): Promise<string | null> {
	const tipo = await getSectionMapValue(sectionTipo, 'thesaurus', role);
	return typeof tipo === 'string' && tipo !== '' ? tipo : null;
}

/** True when the record's si/no component holds Yes (the locator law, loose section_id). */
async function recordFlagIsYes(record: MatrixRecord | null, flagTipo: string): Promise<boolean> {
	const flagModel = await getModelByTipo(flagTipo);
	if (flagModel === null) return false;
	const first = readItemsFromRecord(record, flagTipo, flagModel)[0] as Locator | undefined;
	if (first === undefined) return false;
	return compareLocators(first, { section_id: SI_NO_YES } as unknown as Locator, ['section_id']);
}

/**
 * The declared tipos with the translatable members of `term` replaced by the
 * machine-name tipo (once, at the first such position — or nowhere, when the
 * list already declares it: then the label is only dropped); null when no label
 * was declared.
 */
export async function replaceTranslatableTermTipos(
	declaredTipos: string[],
	termTipos: ReadonlySet<unknown>,
	machineNameTipo: string,
): Promise<string[] | null> {
	const shown: string[] = [];
	let replaced = false;
	// a map that already declares the machine name (ontology6: [ontology43, ontology5, …])
	// only loses the label — inserting it again would show the name twice
	let inserted = declaredTipos.includes(machineNameTipo);
	for (const tipo of declaredTipos) {
		const isLabel = termTipos.has(tipo) && (await getTranslatableByTipo(tipo));
		if (!isLabel) shown.push(tipo);
		else if (!inserted) {
			shown.push(machineNameTipo);
			inserted = true;
		}
		replaced ||= isLabel;
	}
	return replaced ? shown : null;
}

/**
 * The element types a TREE PICKER needs to NAVIGATE a node whatever its writer
 * component's config shows (owner decision (i)): the node's label (`term` —
 * what the user picks; without it the picker renders blank rows) and the
 * expand affordances (`link_children`, `link_children_nd`). Everything else a
 * thesaurus map renders — icons with their indexation counts, notes, images,
 * any mapped component's raw data — is DATA of the section, and on a section
 * the principal reads only through the picker's scope it is served only when
 * the writer component's config shows it (trimNodeToScopeColumns).
 */
const SCOPE_NAVIGATION_ELEMENT_TYPES: ReadonlySet<string> = new Set([
	'term',
	'link_children',
	'link_children_nd',
]);

/**
 * A node built for a principal who reads its section ONLY through a tree
 * picker's scope (owner decision (i), W4b review): its `ar_elements` are
 * limited to what the writer component's effective config shows
 * (`columnPairs`, `<section_tipo>_<tipo>` — the same pairs a scoped
 * autocomplete search is limited to, section/read.ts scopedColumnLevel) plus
 * the navigation entries the picker needs (SCOPE_NAVIGATION_ELEMENT_TYPES). A
 * multi-tipo element passes only when EVERY tipo it reads is shown. Returns a
 * new node; the input is not mutated.
 */
export function trimNodeToScopeColumns(
	node: TsNodeData,
	columnPairs: ReadonlySet<string>,
): TsNodeData {
	const shown = (tipo: string) => columnPairs.has(`${node.section_tipo}_${tipo}`);
	const arElements = node.ar_elements.filter((element) => {
		if (SCOPE_NAVIGATION_ELEMENT_TYPES.has(element.type)) return true;
		const tipos = Array.isArray(element.tipo) ? element.tipo : [element.tipo];
		return tipos.length > 0 && tipos.every(shown);
	});
	return { ...node, ar_elements: arElements };
}

/**
 * An `img` element's value is a URL STRING or nothing — the CHOKEPOINT for the
 * class of bug that made this element ship an array (see
 * WC-2026-09-01-ts-object-svg-url).
 *
 * The client assigns the value straight to an `<img>` src
 * (render_ts_line.js), where the scheme allowlist refuses anything that is not
 * an http(s) URL — silently, one console warning per node. Only
 * `component_svg` resolves to a URL here (PHP's format_component_data converts
 * that model and no other), so an ontology that declares `type:'img'` over
 * ANY other media model — `component_image` is the live case, `test213`'s
 * `test99` — hands the client the raw stored items.
 *
 * So the engine says so, once, where an operator can act on it: a
 * configuration failure gets `console.error` (engineering/CONVENTIONS.md), and
 * the value is emptied so the client renders NOTHING rather than an empty
 * `<img>` shell. Never a throw: a mis-declared column must not take down the
 * whole tree of a heritage install.
 */
function assertImgElementIsRenderable(element: TsElement, sectionTipo: string): void {
	if (element.type !== 'img' || typeof element.value === 'string') return;
	console.error(
		`[ts_object] ddo_map declares type:'img' over '${element.tipo}' (section '${sectionTipo}'), ` +
			`whose model resolves to no URL — only component_svg does. The client cannot render it; ` +
			'emitting nothing. Fix the section_list_thesaurus ddo_map or the component model.',
	);
	element.value = '';
}

/** PHP process_element_details (:1320): resolve each tipo, populate elementObj. */
async function processElementDetails(
	current: DdoMapEntry,
	arElementTipo: string[],
	elementObj: TsElement,
	data: TsNodeData,
	record: MatrixRecord | null,
	sectionTipo: string,
	sectionId: number,
): Promise<boolean> {
	for (const elementTipo of arElementTipo) {
		const model = await getModelByTipo(elementTipo);
		if (model === null || model === 'box elements') return false;
		// (legacy component_relation_struct skip is ledgered as deferred)

		const componentData = await getComponentDataLang(
			record,
			sectionTipo,
			sectionId,
			elementTipo,
			model,
			currentDataLang(),
		);

		const ok = await resolveElementValue(
			current,
			elementObj,
			elementTipo,
			model,
			componentData,
			data,
			record,
			sectionTipo,
			sectionId,
		);
		if (ok === false) return false;

		// ontology model case (PHP :518): the 'M' icon carries the MODEL NAME of the
		// term next to it ('area_tool'), which area_ontology renders as the orange
		// badge toggled with Ctrl+M. Gated on the RESOLVED value, exactly like PHP —
		// not on the ddo `icon` key, so a component_relation_index 'M:3' never matches.
		if (elementObj.value === 'M') {
			elementObj.model_value = await resolveModelValue(
				record,
				elementTipo,
				model,
				currentDataLang(),
			);
		}

		if (elementObj.model === undefined) elementObj.model = model;
		if (current.show_data !== undefined) elementObj.show_data = current.show_data;
	}
	return true;
}

// ---------------------------------------------------------------------------
// MODEL_VALUE — the 'M' icon badge (PHP :518 `$element_obj->model_value =
// $component->get_value()`).
// ---------------------------------------------------------------------------

/** component_common::get_grid_value defaults (:1064 / :1071). */
const DEFAULT_FIELDS_SEPARATOR = ', ';
const DEFAULT_RECORDS_SEPARATOR = ' | ';

/** One `show.ddo_map` entry of a relation component's request_config. */
interface ShowDdoEntry {
	tipo?: unknown;
	parent?: unknown;
	section_tipo?: unknown;
}

/** The tipos a relation component displays its TARGET with, plus its separators. */
interface ComponentShowMap {
	tipos: string[];
	fieldsSeparator: string;
	recordsSeparator: string;
}

/**
 * The component's OWN display map — `properties.source.request_config[].show`.
 * PHP get_grid_value builds a grid from exactly these ddo, then resolve_value
 * flattens it to the string get_value() returns.
 *
 * Only `section_tipo:'self'` entries are taken: 'self' is the placeholder PHP
 * substitutes for the resolved target section, i.e. "read this tipo ON the
 * target record" — the flat one-hop shape both live 'M' components use
 * (ontology6 → [ontology5, ontology9], hierarchy27 → [hierarchy25]). An entry
 * naming a real foreign section would be a nested sub-portal hop, which this
 * badge does not resolve.
 */
async function readComponentShowMap(tipo: string): Promise<ComponentShowMap | null> {
	const node = await getNode(tipo);
	const properties = (node?.properties ?? null) as {
		fields_separator?: unknown;
		records_separator?: unknown;
		source?: {
			request_config?: {
				api_engine?: unknown;
				show?: {
					ddo_map?: unknown;
					fields_separator?: unknown;
					records_separator?: unknown;
				};
			}[];
		};
	} | null;

	const requestConfig = properties?.source?.request_config;
	if (!Array.isArray(requestConfig)) return null;
	// PHP array_find api_engine==='dedalo' (:279). 'dedalo' is also the implicit
	// engine of a config that declares none — every stored 'M' component does.
	// An EXTERNAL-only component reaches the adapter first: the badge renders a
	// value per target record, which is what capabilities.listColumns answers.
	const { selectConfigItemForConcern } = await import(
		'../relations/request_config/engine_select.ts'
	);
	const config = await selectConfigItemForConcern(
		requestConfig as { api_engine?: string }[],
		'listColumns',
		'ts_object.readComponentShowMap',
	);
	const show = (
		config as {
			show?: { ddo_map?: unknown; fields_separator?: unknown; records_separator?: unknown };
		} | null
	)?.show;
	const ddoMap = show?.ddo_map;
	if (!Array.isArray(ddoMap)) return null;

	const tipos = (ddoMap as ShowDdoEntry[])
		.filter((entry) => entry?.section_tipo === 'self' || entry?.section_tipo === undefined)
		.map((entry) => entry.tipo)
		.filter((entryTipo): entryTipo is string => typeof entryTipo === 'string');
	if (tipos.length === 0) return null;

	const pickSeparator = (fromShow: unknown, fromProperties: unknown, fallback: string): string =>
		typeof fromShow === 'string'
			? fromShow
			: typeof fromProperties === 'string'
				? fromProperties
				: fallback;

	return {
		tipos,
		fieldsSeparator: pickSeparator(
			show?.fields_separator,
			properties?.fields_separator,
			DEFAULT_FIELDS_SEPARATOR,
		),
		recordsSeparator: pickSeparator(
			show?.records_separator,
			properties?.records_separator,
			DEFAULT_RECORDS_SEPARATOR,
		),
	};
}

/**
 * The 'M' element's model name (PHP $component->get_value()).
 *
 * Reads the RAW locators off the record — NOT the resolved componentData: for the
 * portal family getComponentDataLang has already flattened those locators through
 * the target's section_map `thesaurus` term scope, which for a dd0 model record is
 * [term, tld, section_id] and, with the untranslated term dropping out, serves the
 * bare tld ('dd') instead of the model name.
 *
 * Empty string when the component declares no usable display map: the badge is
 * suppressed client-side (`if (current_element.model_value)`), and the degraded
 * path is logged rather than thrown — a tree read must not die over a decoration.
 */
async function resolveModelValue(
	record: MatrixRecord | null,
	elementTipo: string,
	model: string,
	lang: string,
): Promise<string> {
	const locators = readItemsFromRecord(record, elementTipo, model) as TermLocator[];
	if (locators.length === 0) return '';

	const showMap = await readComponentShowMap(elementTipo);
	if (showMap === null) {
		console.warn(
			`[ts_object] no request_config show.ddo_map for 'M' component ${elementTipo} (model ${model}) — model badge suppressed`,
		);
		return '';
	}

	const principal = currentPrincipal();
	const values: string[] = [];
	for (const locator of locators) {
		// SEC7-093: enforce target section grant and record scope for 'M' badge reads.
		if (
			principal !== undefined &&
			typeof locator?.section_tipo === 'string' &&
			locator.section_id !== undefined
		) {
			const sid = Number(locator.section_id);
			if (
				(await getSectionPermissions(principal, locator.section_tipo)) < 1 ||
				!Number.isInteger(sid) ||
				!(await principalCanAccessRecord(locator.section_tipo, sid, principal, 'read'))
			) {
				continue;
			}
		}
		const tipos = await targetTiposShown(locator, showMap.tipos);
		const value = await getDdoValueByLocator(locator, tipos, showMap.fieldsSeparator, lang);
		if (value !== '') values.push(value);
	}
	return values.join(showMap.recordsSeparator);
}

/**
 * The display tipos ON one target record: the same section_map role selection a tree
 * term makes (termTiposShown, WC-2026-11-04-ontology-machine-names). A dd0 model record
 * whose ontology44 is Yes is named by ontology43 — its ontology5 label is empty since
 * 7.0 — so the ddo_map's translatable term member is read as the machine name there.
 * A target without the roles, or flagged No, reads the ddo_map as declared.
 */
async function targetTiposShown(locator: TermLocator, tipos: string[]): Promise<string[]> {
	const sectionTipo = locator.section_tipo;
	const sectionId = Number(locator.section_id);
	if (typeof sectionTipo !== 'string' || sectionTipo === '' || !Number.isInteger(sectionId)) {
		return tipos;
	}
	const table = await getMatrixTableFromTipo(sectionTipo);
	if (table === null) return tipos;
	const target = await readMatrixRecord(table, sectionTipo, sectionId);
	return termTiposShown(sectionTipo, target, tipos);
}

/**
 * One ESCAPED piece of the tree's `term` element (resolveElementValue).
 * A literal part follows THE string-fragment law (term_resolver.ts — every item
 * of the lang, then requested → hierarchy main → lg-nolan → project langs); its
 * `untranslated` flag is the ONE source of the `<mark>` decoration, applied
 * after escaping (THES-02, WC-2026-11-22-term-fallback-chain). Any other family
 * shows its first item, escaped.
 */
async function termElementPiece(
	sectionTipo: string,
	elementTipo: string,
	model: string,
	componentData: unknown[] | string,
	record: MatrixRecord | null,
): Promise<string> {
	if (getFlatValueFamily(model) === 'string') {
		const part = await stringTermFragment(
			sectionTipo,
			elementTipo,
			readItemsFromRecord(record, elementTipo, model),
			currentDataLang(),
		);
		const escaped = escapeHtml(part.text);
		return part.untranslated && escaped !== '' ? `<mark>${escaped}</mark>` : escaped;
	}
	return escapeHtml(firstItemText(componentData));
}

/** A non-literal term part: its first item's value (or the item itself), as text. */
function firstItemText(componentData: unknown[] | string): string {
	if (componentData.length === 0) return '';
	const first = componentData[0] as { value?: unknown } | string | undefined;
	return toStr(
		first !== null && typeof first === 'object'
			? ((first as { value?: unknown }).value ?? '')
			: (first ?? ''),
	);
}

/** PHP resolve_element_value (:1504): dispatch by element type; false = skip. */
async function resolveElementValue(
	current: DdoMapEntry,
	elementObj: TsElement,
	elementTipo: string,
	model: string,
	// `mixed` in PHP: format_component_data replaces a component_svg's data with
	// its URL STRING, everything else stays an item array.
	componentData: unknown[] | string,
	data: TsNodeData,
	record: MatrixRecord | null,
	sectionTipo: string,
	sectionId: number,
): Promise<boolean> {
	switch (elementObj.type) {
		case 'term': {
			// The term is server-built MARKUP (render_class 'html'): each record
			// piece is escaped HERE, before the untranslated `<mark>` wrap and
			// before the composite join — a term may not carry markup (owner
			// ruling 2026-11-11, WC-2026-11-12-tree-term-escaped). Caches above
			// hold raw text; the accumulated elementObj.value is already escaped.
			const elementValue = await termElementPiece(
				sectionTipo,
				elementTipo,
				model,
				componentData,
				record,
			);
			elementObj.value =
				elementObj.value !== undefined
					? `${toStr(elementObj.value)} ${elementValue}`
					: elementValue;
			elementObj.render_class = 'html';
			return true;
		}
		case 'icon': {
			if (current.icon === 'CH') return false;
			if (current.icon === 'ND') {
				const first = componentData[0] as { section_id?: unknown } | undefined;
				if (first?.section_id !== undefined && Math.trunc(Number(first.section_id)) === 2) {
					data.is_descriptor = false; // set_term_as_nd leaves the term value unchanged
				}
				return false;
			}
			elementObj.value = current.icon;
			if (model === 'component_relation_index') {
				const count = await getCountDataGroupBy(sectionTipo, sectionId, elementTipo, current);
				if (count.total === 0) return false;
				elementObj.value = `${current.icon}:${count.total}`;
				elementObj.count_result = count;
			} else if (isEmptyData(componentData)) {
				// PHP is_empty (:1565), not a length check: an icon whose component
				// holds only pseudo-empty data ('', '<p></p>', a cleared {id,value:null}
				// wrapper) is suppressed — see isEmptyData / WC-029.
				return false;
			}
			return true;
		}
		case 'link_children': {
			data.children_tipo = elementTipo;
			const children = componentData as { section_tipo?: string; section_id?: number }[];
			const kinds = await childKinds(children);
			data.has_descriptor_children = kinds.descriptor;
			elementObj.value =
				data.has_descriptor_children === true
					? 'button show children'
					: 'button show children unactive';
			if (kinds.nd) {
				data.ar_elements.push({ type: 'link_children_nd', tipo: elementTipo, value: 'ND' });
			}
			return true;
		}
		default:
			elementObj.value = componentData;
			return true;
	}
}

// ---------------------------------------------------------------------------
// PARSE_CHILD_DATA (PHP :329).
// ---------------------------------------------------------------------------

/**
 * A locator as it arrives from a child list / request source.
 *
 * KEPT UNION: this is a DOOR shape — `dd_ts_api.get_children_data` mode B hands
 * `source.children` in verbatim, and the same interface types locators lifted
 * off unswept stored jsonb. The canonicalization happens ONCE, in parseChildData
 * below, so nothing past this boundary carries the string leg.
 */
export interface ParseLocator {
	section_tipo?: string;
	section_id?: number | string;
	from_component_tipo?: string;
	[extra: string]: unknown;
}

/**
 * The record addresses of `locators`, canonicalized, first occurrence kept: a
 * locator without a section or whose id is no record address is skipped
 * (WC-2026-08-10-section-id-int-canonical), and a repeated address builds ONE
 * node (RC deep audit RCX-107 — the client list was built once per copy).
 */
function nodeAddresses(
	locators: readonly ParseLocator[],
): { section_tipo: string; section_id: number }[] {
	const seen = new Set<string>();
	const addresses: { section_tipo: string; section_id: number }[] = [];
	for (const locator of locators) {
		if (typeof locator.section_tipo !== 'string') continue;
		const sectionId = canonicalizeStoredSectionId(locator.section_id);
		if (!isSectionId(sectionId)) continue;
		const key = `${locator.section_tipo}_${sectionId}`;
		if (seen.has(key)) continue;
		seen.add(key);
		addresses.push({ section_tipo: locator.section_tipo, section_id: sectionId });
	}
	return addresses;
}

/**
 * Convert child locators into TsNodeData objects (PHP parse_child_data). Assumes
 * homogeneous children (order tipo resolved from the FIRST locator). Prefetches
 * order + is_indexable in one batch, parent-aware when `parentLocator` is given.
 * Invalid locators are skipped.
 *
 * A locator whose id is not a RECORD ADDRESS after canonicalization (a synthetic
 * token, an external remote id, junk) is skipped by that same rule: a tree node
 * is a matrix record, and the pre-canonical code built it anyway with a NaN id —
 * a node that could only render empty (WC-2026-08-10-section-id-int-canonical).
 */
export async function parseChildData(
	locators: ParseLocator[],
	areaModel: string,
	tsObjectOptions: TsOptions | null,
	parentLocator: NodeLocator | null,
	principal: Principal,
	/**
	 * Sections the calling door admits WITHOUT the principal's section grant
	 * (a verified tree picker's targets — ts_api treeAdmission). Their records
	 * still pass the projects filter and the record ACL.
	 */
	admittedSections?: ReadonlySet<string>,
): Promise<TsNodeData[]> {
	void areaModel;
	const childrenData: TsNodeData[] = [];
	const firstLocator = locators[0];
	if (firstLocator === undefined || typeof firstLocator.section_tipo !== 'string') {
		return childrenData;
	}

	const componentOrderTipo = await getComponentOrderTipo(firstLocator.section_tipo);
	// THE RECORD SCOPE (RC deep audit RCX-012): a node IS a record read, so the
	// locators pass the one record-scope predicate before any is built — a
	// record outside the caller's projects (or in a section it cannot read) is
	// pruned, exactly as the list would not show it. buildNodeData refuses to
	// emit an unadmitted record (security/scope_ledger.ts).
	const addressed = nodeAddresses(locators);
	const inScope = await scopeRecords(
		principal,
		addressed,
		admittedSections === undefined ? {} : { admittedSections },
	);
	const prefetched = await fetchNodeInfo(inScope, parentLocator);

	for (const { section_tipo: sectionTipo, section_id: sectionId } of inScope) {
		const tsOptions: TsOptions = { ...(tsObjectOptions ?? {}) };

		const nodeInfo = prefetched.get(`${sectionTipo}_${sectionId}`) ?? null;
		if (nodeInfo !== null) {
			tsOptions.order = componentOrderTipo !== null ? nodeInfo.order : null;
			tsOptions.is_indexable = nodeInfo.is_indexable;
		} else {
			tsOptions.order = null;
		}

		const childObject = await buildNodeData(sectionTipo, sectionId, tsOptions, null, principal);
		childrenData.push(childObject);
	}

	return childrenData;
}

// ---------------------------------------------------------------------------
// GET_CHILDREN_DATA (PHP :594).
// ---------------------------------------------------------------------------

/**
 * The children payload. NOT a wire body: ts_api wraps it (a refusal is a THROW
 * — see the wrong-model refusal below), so nothing here spells `result:false`.
 */
export interface ChildrenDataResult {
	ar_children_data: TsNodeData[];
	pagination: Record<string, unknown>;
}

/** The caller named a component that cannot have children: a caller fault, the only refusal. */
async function assertChildrenComponent(childrenTipo: string, sectionTipo: string): Promise<void> {
	const model = await getModelByTipo(childrenTipo);
	if (model === 'component_relation_children') return;
	throw new DedaloError('request.invalid_model', {
		coordinates: {
			children_tipo: childrenTipo,
			section_tipo: sectionTipo,
			calculated_model: String(model),
		},
	});
}

/** The page the request asks for (a copy), or the default first page. */
function requestedPage(
	pagination: Record<string, unknown> | null,
	defaultLimit: number,
): Record<string, unknown> {
	return pagination !== null && pagination !== undefined
		? { ...pagination }
		: { limit: defaultLimit, offset: 0 };
}

/**
 * RCZ-125 — the children page of a parent the caller may NOT SEE: exactly the page
 * of a parent that does not exist (no child, a stored total of 0 unless the
 * client sent its own, the page it asked for echoed), after the same model check.
 * get_children_data mode A judged only the parent's SECTION, so a sweep of ids
 * counted the children of every record outside the caller's projects; now an
 * out-of-scope parent and a missing one answer the same.
 */
export async function absentParentChildrenData(
	sectionTipo: string,
	childrenTipo: string,
	defaultLimit: number,
	pagination: Record<string, unknown> | null,
): Promise<ChildrenDataResult> {
	await assertChildrenComponent(childrenTipo, sectionTipo);
	const page = requestedPage(pagination, defaultLimit);
	if (page.total === undefined) page.total = 0;
	if (page.limit === undefined) page.limit = defaultLimit;
	return { ar_children_data: [], pagination: page };
}

/**
 * Load, paginate and format the direct children of a node (PHP get_children_data).
 * countChildrenOrNull → load-and-count fallback when null. Paginate whenever
 * limit>0 (a client-supplied total never switches paging off). default limit 300.
 */
export async function getChildrenData(
	sectionTipo: string,
	sectionId: number,
	childrenTipo: string,
	defaultLimit: number,
	areaModel: string,
	tsObjectOptions: TsOptions | null,
	pagination: Record<string, unknown> | null,
	principal: Principal,
	/** As {@link parseChildData}: sections the door admits without a grant. */
	admittedSections?: ReadonlySet<string>,
): Promise<ChildrenDataResult> {
	await assertChildrenComponent(childrenTipo, sectionTipo);
	const currentPagination = requestedPage(pagination, defaultLimit);

	if (currentPagination.total === undefined) {
		let total = await countChildrenOrNull(sectionId, sectionTipo, childrenTipo);
		if (total === null) {
			const loaded = await getChildren(sectionId, sectionTipo, childrenTipo);
			total = loaded.length;
		}
		currentPagination.total = total;
	}

	// The read is PAGED whenever the limit is positive (audit P2-31 / CLI-30).
	// PHP paged only when `total > limit`, and `total` here may be the CLIENT's
	// own cached count — so a client total at or below its limit switched
	// paging OFF and the whole branch came back through a request that named a
	// limit. The total still drives nothing but the echo; the limit itself is
	// clamped at the door (ts_api clampChildrenPagination), so it is never 0
	// from a client. A non-positive limit can only be server-internal.
	const limit = Number(currentPagination.limit ?? defaultLimit);
	const offset = Number(currentPagination.offset ?? 0);
	const usePagination = limit > 0;
	// The echo states the page it SERVED: a request that named no page size
	// (a search-cut level's Show more / reload, RCY-224) gets the default it was
	// paged by — without it the client reads no page size and loses its pager
	// after the first page (WC-2026-09-04-client-limit-bound addendum).
	if (currentPagination.limit === undefined) currentPagination.limit = limit;
	const children = usePagination
		? await getChildren(sectionId, sectionTipo, childrenTipo, limit, offset)
		: await getChildren(sectionId, sectionTipo, childrenTipo);

	const arChildrenData = await parseChildData(
		children as unknown as ParseLocator[],
		areaModel,
		tsObjectOptions,
		{ section_tipo: sectionTipo, section_id: sectionId },
		principal,
		admittedSections,
	);

	return { ar_children_data: arChildrenData, pagination: currentPagination };
}
