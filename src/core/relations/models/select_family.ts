/**
 * SELECT family resolver (RELATIONS_SPEC.md §6.1, list-of-values models):
 * component_select, component_select_lang, component_radio_button,
 * component_check_box, component_publication, component_relation_model.
 *
 * These relations offer the FULL records of the target section as options.
 * The mode switch is the one every PHP json controller of the family spells
 * (component_<model>_json.php, `switch($mode)`):
 * - `list` → the datalist LABEL strings of the stored locators
 *   (PHP component_relation_common::get_list_value);
 * - EVERY other mode (`case 'edit': default:`) → the stored locators as entries
 *   + the full datalist of options (PHP component_common::get_list_of_values,
 *   class.component_common.php:2740). That includes `search` and the `solved`
 *   mode the dataframe rating hide ddo declares (`role:'rating'`,
 *   WC-2026-09-29-select-family-mode-datalist): the client paints the rating
 *   chip from THAT item's datalist, and an item without one crashed the portal
 *   refresh after a time machine apply.
 *
 * The PHP controllers' third arm — the retired display mode of the Time
 * Machine (list value, or data+datalist for a radio_button inside a
 * dataframe) — has no reachable input here: that mode is retired
 * (WC-2026-08-14-tm-ddo-mode-retired), history cells are LIST reads, and the
 * tool's preview pane renders an EDIT read.
 *
 * No mode takes the generic portal path: PHP never paginated a select-family
 * value nor expanded its option targets into subdatum rows. The ONE subdatum
 * PHP did emit is the DATAFRAME of a component_select (component_select_json
 * :196-234, v6 :90-108 — `get_subdatum` restricted to the dataframe ddo of the
 * config's show map): edit/default arm, non-empty value, one frame item per
 * stored item × slot, appended AFTER the select's own item
 * (emitStoredItemFrames; WC-2026-11-12-select-dataframe-subdatum).
 */

import { configOwnerOf } from '../../concepts/emit_row.ts';
import type { GoverningDdo } from '../../concepts/governing_ddo.ts';
import { getModelByTipo, getNode } from '../../ontology/resolver.ts';
import type { DataItem } from '../../resolve/component_data.ts';
import { buildDataItem } from '../../resolve/component_data.ts';
import { datalistLabelLang, getEditDatalist, getRelationListValue } from '../datalist.ts';
import type { ElementNode, EmitScope } from '../element_registry.ts';
import type { RelationEmitContext, RelationModelResolver } from '../registry.ts';
import { emitDataframeItem, mainItemPairId, markedUnopenableEntries } from '../relation_core.ts';

/** Relation models whose LIST value is label strings (relation_common get_list_value). */
export const SELECT_FAMILY_MODELS: ReadonlySet<string> = new Set([
	'component_select',
	'component_select_lang',
	'component_radio_button',
	'component_check_box',
	'component_publication',
	'component_relation_model',
]);

/**
 * The select-family models whose stored items pair with dataframe frames.
 * PHP: only component_select_json calls get_subdatum (select_lang /
 * radio_button / check_box / publication / relation_model controllers: none).
 */
const FRAME_PAIRING_SELECT_MODELS: ReadonlySet<string> = new Set(['component_select']);

export type StoredLocator = { id?: unknown; section_tipo?: unknown; section_id?: unknown };
type NodeProperties = Parameters<typeof getEditDatalist>[1];

/** The component's stored locators (keyed by the DATA tipo — WC-020 aliases). */
function readStoredLocators(context: RelationEmitContext): StoredLocator[] {
	const relation = context.record.columns.relation as Record<string, unknown[]> | null;
	return (relation?.[context.dataTipo] as StoredLocator[] | undefined) ?? [];
}

/**
 * LIST value: the labels of the stored locators. component_select_lang
 * overrides the option source — the project default languages, not the records
 * of a target section (PHP class.component_select_lang get_list_value).
 */
async function listLabels(
	context: RelationEmitContext,
	storedLocators: StoredLocator[],
	properties: NodeProperties,
): Promise<string[]> {
	if (context.model === 'component_select_lang') {
		const { currentDataLang } = await import('../../resolve/request_lang.ts');
		const { getSelectLangListValue } = await import('../select_lang.ts');
		return getSelectLangListValue(storedLocators, currentDataLang());
	}
	return getRelationListValue(
		context.ddo.tipo,
		properties,
		configOwnerOf(context.row),
		await datalistLabelLang(),
		storedLocators,
		context.emission, // one build per emission (RCZ-089)
	);
}

/** Per emission: a label item → the stored locators whose terms it prints. */
const LABEL_SOURCES: unique symbol = Symbol('select_family.label_sources');

/**
 * The records an item's labels were read from. A label is bare text in the response (the wire has
 * no locator beside it), so a reader that must know which section a text LEFT — the RAG
 * never-egress list — asks here, for a select at any depth of the emission (RDA-612). Empty for
 * an item that is not a label item.
 */
export function labelSourcesOf(
	emission: RelationEmitContext['emission'],
	item: object,
): readonly StoredLocator[] {
	const noted = emission.scratch.get(LABEL_SOURCES) as WeakMap<object, StoredLocator[]> | undefined;
	return noted?.get(item) ?? [];
}

function noteLabelSources(
	emission: RelationEmitContext['emission'],
	item: object,
	storedLocators: StoredLocator[],
): void {
	const noted =
		(emission.scratch.get(LABEL_SOURCES) as WeakMap<object, StoredLocator[]> | undefined) ??
		new WeakMap<object, StoredLocator[]>();
	noted.set(item, storedLocators);
	emission.scratch.set(LABEL_SOURCES, noted);
}

/** `list` mode: one item carrying the label strings (null when none). */
async function buildListItem(
	context: RelationEmitContext,
	storedLocators: StoredLocator[],
	properties: NodeProperties,
): Promise<DataItem> {
	const labels = await listLabels(context, storedLocators, properties);
	const item = buildDataItem(
		context.ddo.tipo,
		context.row.section_tipo,
		context.row.section_id,
		context.ddoMode,
		'lg-nolan',
		labels.length > 0 ? labels : null,
	);
	noteLabelSources(context.emission, item, storedLocators);
	return item;
}

/**
 * Every other mode: the stored locators as entries + the option datalist.
 * Empty → [] (NOT null) so the client's data.entries is always an array
 * (life-cycle suites assert Array.isArray(entries), e.g.
 * test_component_check_box:222). getEditDatalist is the ONE edit door: it
 * applies the model's own option source (select_lang → project langs,
 * descriptor `datalistSource`) and its edit guard against the stored value
 * (select_lang → the "<name> *" entry of a non-project lang), so the
 * save/temporal echoes that call it cannot diverge from this read.
 */
async function buildOptionsItem(
	context: RelationEmitContext,
	storedLocators: StoredLocator[],
	properties: NodeProperties,
): Promise<DataItem> {
	const datalist =
		(await ownReadOnlyDatalist(context, storedLocators, properties)) ??
		(await getEditDatalist(
			context.ddo.tipo,
			properties,
			configOwnerOf(context.row),
			await datalistLabelLang(),
			storedLocators,
			'stored',
			context.emission, // one build per emission (RCZ-089)
		));
	const item = buildDataItem(
		context.ddo.tipo,
		context.row.section_tipo,
		context.row.section_id,
		context.ddoMode,
		'lg-nolan',
		await storedEntries(context, storedLocators),
	);
	item.datalist = datalist;
	return item;
}

/**
 * The stored locators as the item's entries. A component_select's edit view
 * offers a pen that opens the SELECTED record: the stored locator says when this
 * reader may not open it (`target_openable: false`, relation_core
 * markedUnopenableEntries — WC-2026-12-30-link-targets-not-project-scoped), so
 * the pen is never offered for an open the server would refuse. On the STORED
 * value, never on the datalist: the option list is cached and shared, a verdict
 * is one reader's. The other option models open the target LIST, not a record.
 */
async function storedEntries(
	context: RelationEmitContext,
	storedLocators: StoredLocator[],
): Promise<unknown[]> {
	if (context.model !== 'component_select') return storedLocators;
	return markedUnopenableEntries(storedLocators, context.ddoMode, context.emission);
}

/**
 * YOUR OWN USER RECORD, READ-ONLY (TODO-071): tool_user_admin shows the actor's
 * profile (dd1725) read-only, but its option labels come from the Profiles
 * section, which most profiles grant nothing on — request_config drops the label
 * ddo and the name rendered blank. A read-only field offers no choice, so the
 * datalist carries only the STORED option(s), labelled without the per-user ddo
 * filter: the user learns the name of their own profile, never the list of
 * profiles. null = not this case (another record, or the field is editable).
 */
async function ownReadOnlyDatalist(
	context: RelationEmitContext,
	storedLocators: StoredLocator[],
	properties: NodeProperties,
): Promise<Awaited<ReturnType<typeof getEditDatalist>> | null> {
	if (storedLocators.length === 0) return null;
	const { currentRequestContext } = await import('../../security/request_context.ts');
	const requestContext = currentRequestContext();
	const principal = requestContext?.principal;
	if (requestContext === undefined || principal === undefined) return null;
	const { getRecordComponentPermission, isActorsOwnUserRecord } = await import(
		'../../security/permissions.ts'
	);
	const { section_tipo: sectionTipo, section_id: sectionId } = context.row;
	if (!isActorsOwnUserRecord(principal, sectionTipo, sectionId)) return null;
	if ((await getRecordComponentPermission(principal, sectionTipo, context.ddo.tipo, sectionId)) > 1)
		return null;
	const { runWithRequestContext } = await import('../../security/request_context.ts');
	const labelLang = await datalistLabelLang();
	// The derived context drops ONLY the principal: the spread carries every
	// other field, the request's staged machine-name config collector included
	// (`stagedConfig` — created eagerly by dispatchRqo, so the spread shares the
	// SAME object; section_record/staged_config_notices.ts), so nothing noted
	// below reaches a throwaway copy.
	const all = await runWithRequestContext({ ...requestContext, principal: undefined }, () =>
		getEditDatalist(
			context.ddo.tipo,
			properties,
			configOwnerOf(context.row),
			labelLang,
			storedLocators,
		),
	);
	const { isLocatorInArray } = await import('../../concepts/locator.ts');
	return all.filter((option) => {
		const value = (option as { value?: StoredLocator }).value;
		return (
			value !== undefined &&
			isLocatorInArray(value as never, storedLocators as never[], ['section_tipo', 'section_id'])
		);
	});
}

export const selectFamilyResolver: RelationModelResolver = {
	model: 'component_select',

	async emitDdoItems(context: RelationEmitContext): Promise<void> {
		const storedLocators = readStoredLocators(context);
		const properties = (await getNode(context.ddo.tipo))?.properties ?? null;
		const build = context.ddoMode === 'list' ? buildListItem : buildOptionsItem;
		const item = await build(context, storedLocators, properties);
		item.row_section_id = context.row.section_id;
		item.parent_tipo = context.callerTipo;
		context.emission.items.push(item);
		await emitStoredItemFrames(context, storedLocators);
	},
};

/**
 * The dataframe subdatum of a component_select (PHP component_select_json
 * :196-234): when the value is non-empty and the mode is the `edit: default:`
 * arm (never list — labels — nor search — PHP's value is empty there), each
 * component_dataframe child of the select's NODE (its effective config, the
 * caller's injected slots included — the same node the portal resolver and the
 * literal path resolve, never a second config read) emits one frame item per
 * stored item, paired by mainItemPairId, through the ONE frame emitter.
 * The select's own item is NOT bound to the node: its context entry stays as
 * it was. 'solved' resolves a node without children → no frames.
 */
async function emitStoredItemFrames(
	context: RelationEmitContext,
	storedLocators: StoredLocator[],
): Promise<void> {
	if (!pairsStoredItemFrames(context, storedLocators)) return;
	const node = await resolveSelectNode(context);
	const slots = await dataframeSlotsOf(node.children);
	const frameScope: EmitScope = { parentNode: node, path: context.scope?.path ?? [] };
	for (const locator of storedLocators) {
		for (const slot of slots) {
			await emitDataframeItem(
				slot,
				context.record,
				context.ddo.tipo,
				mainItemPairId(locator),
				slot.mode ?? context.ddoMode,
				context.row,
				context.defaultLang,
				context.callerTipo,
				context.emission,
				context.depth,
				context.emitDdo,
				frameScope,
			);
		}
	}
}

/** PHP's guard: component_select, `case 'edit': default:` arm, `!empty($value)`. */
function pairsStoredItemFrames(
	context: RelationEmitContext,
	storedLocators: StoredLocator[],
): boolean {
	return (
		FRAME_PAIRING_SELECT_MODELS.has(context.model) &&
		context.ddoMode !== 'list' &&
		context.ddoMode !== 'search' &&
		storedLocators.length > 0
	);
}

/** The select's node — the ONE emitted-element spelling (element_node.ts), as models/portal.ts resolves it. */
async function resolveSelectNode(context: RelationEmitContext): Promise<ElementNode> {
	const { resolveEmittedElement } = await import('../element_node.ts');
	const { scope } = context;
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
		...(scope !== undefined ? { scope } : {}),
		useOwnConfig: context.allowOwnConfigChildren,
	});
}

/** The component_dataframe children of a node (PHP `$ddo_dataframes`). */
async function dataframeSlotsOf(children: readonly GoverningDdo[]): Promise<GoverningDdo[]> {
	const slots: GoverningDdo[] = [];
	for (const child of children) {
		if ((await getModelByTipo(child.tipo)) === 'component_dataframe') slots.push(child);
	}
	return slots;
}
