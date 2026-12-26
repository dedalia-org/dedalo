/**
 * THE CONTENT LAWS OF THE SAVE DOOR: does an item a change writes say anything its
 * model reads? And {@link changedItemsRefusal}, the whole pre-transaction judgement of
 * a change's items, for a caller that must know before it writes. Pure: the answer is a
 * property of the model and the incoming changes alone.
 */

import { isDerivedModel, isLangSlicedModel } from '../../components/registry.ts';
import { getColumnNameByModel } from '../../ontology/resolver.ts';
import {
	DATE_ITEM_FIELDS,
	dataItemEmptinessOf,
	holdsNoneOf,
	isFieldlessValueItem,
} from '../../resolve/data_item_emptiness.ts';
import { itemsOfChange } from './change_items.ts';
import { iriLabelIdRefusal } from './iri_label_guard.ts';
import { clientItemIdRefusal } from './item_id_law.ts';
import type { ChangedDataItem } from './save_component.ts';
import { valueShapeRefusal } from './value_shape.ts';

/** The part of a ChangedDataItem these laws read. */
type ItemChange = Pick<ChangedDataItem, 'action' | 'value'>;

/** Where a geolocation entry holds its content (its descriptor lists them; a half-drawn entry may hold any one). */
const GEO_ITEM_FIELDS = ['lat', 'lon', 'zoom', 'alt', 'lib_data', 'sources', 'legend'] as const;

/**
 * The value fields of the models that declare no emptiness rule: `[{"number":5}]` in a
 * number and `[{"value":"1990"}]` in a date were stored as items that say nothing
 * (RDA-899); a bare JSON document or `{latitude, longitude}` likewise, and both models
 * hold ONE item, so the stored value went with it (RDA-1774).
 */
const UNSLICED_VALUE_FIELDS: ReadonlyMap<string, readonly string[]> = new Map<
	string,
	readonly string[]
>([
	['component_number', ['value']],
	['component_date', DATE_ITEM_FIELDS],
	['component_json', ['value']],
	['component_geolocation', GEO_ITEM_FIELDS],
]);

/** "Does this item hold its content in no field `model` stores?", or null for a model that has no such law. */
function fieldlessTestOf(model: string): ((item: unknown) => boolean) | null {
	if (isLangSlicedModel(model)) {
		const rule = dataItemEmptinessOf(model);
		return (item) => isFieldlessValueItem(rule, item);
	}
	const fields = UNSLICED_VALUE_FIELDS.get(model);
	return fields === undefined ? null : (item) => holdsNoneOf(fields, item);
}

/**
 * THE NO-FIELD REFUSAL (B3 review M2, owner ruling 2026-11-21): a value-carrying
 * change to a literal whose item holds its content in NONE of the model's value
 * fields (fieldlessTestOf) is refused, never collapsed or stored as an item that
 * says nothing.
 */
function fieldlessValueRefusal(
	model: string | null,
	changedData: readonly ItemChange[],
): string | null {
	const isFieldless = model === null ? null : fieldlessTestOf(model);
	if (isFieldless === null) return null;
	for (const [index, change] of changedData.entries()) {
		const position = itemsOfChange(change).findIndex(isFieldless);
		if (position !== -1) {
			return `changed_data[${index}] (${change.action}) item ${position}: holds no field ${model} stores its value in`;
		}
	}
	return null;
}

/** Whether a records-filter entry restricts something: a section, and at least one record id. */
function isAllowListEntry(item: unknown): boolean {
	const { tipo, value } = Object(item) as { tipo?: unknown; value?: unknown };
	if (typeof tipo !== 'string' || tipo === '') return false;
	return (
		Array.isArray(value) && value.length > 0 && value.every((id) => Number.isInteger(id) && id > 0)
	);
}

/**
 * THE ALLOW-LIST REFUSAL (RDA-1379): a component_filter_records entry the row-level
 * ACL would read as "no restriction" (security/filter_records.ts collectEntry) or in
 * part is never stored — the section would open whole and nothing would say so. A
 * restriction is lifted by taking the entry out ('remove', 'clear', an entry absent
 * from a set_data), never by an entry that says nothing.
 */
function allowListRefusal(model: string | null, changedData: readonly ItemChange[]): string | null {
	if (model !== 'component_filter_records') return null;
	for (const [index, change] of changedData.entries()) {
		const position = itemsOfChange(change).findIndex((item) => !isAllowListEntry(item));
		if (position !== -1) {
			return `changed_data[${index}] (${change.action}) item ${position}: a records filter entry is {tipo, value} with a section tipo and a non-empty array of positive integer record ids; use 'remove' to lift the restriction`;
		}
	}
	return null;
}

/** Whether a change stores something: an item it carries, or the locator the engine builds for it. */
function storesAnItem(change: ItemChange): boolean {
	return change.action === 'add_new_element' || itemsOfChange(change).length > 0;
}

/**
 * THE COMPUTED-VALUE REFUSAL (RDA-1715): a model that owns no stored value (descriptor
 * `derived`) takes no item. A link stored in an index field was read by nothing there and
 * counted as a pointer on the record it named. What an older version left behind can still
 * go ('remove', 'clear', an empty set_data). component_relation_children is exempt: its save
 * writes each child's own parent link (relations/children_write.ts).
 */
function computedValueRefusal(
	model: string | null,
	changedData: readonly ItemChange[],
): string | null {
	if (model === null || model === 'component_relation_children' || !isDerivedModel(model)) {
		return null;
	}
	const index = changedData.findIndex(storesAnItem);
	if (index === -1) return null;
	return `changed_data[${index}] (${changedData[index]?.action}): ${model} stores no value, what it shows is computed from other data; change it there`;
}

/** Why an item's CONTENT says nothing its model reads, or null — the laws above, asked by the save door. */
export function contentRefusal(
	model: string | null,
	changedData: readonly ItemChange[],
): string | null {
	return (
		computedValueRefusal(model, changedData) ??
		fieldlessValueRefusal(model, changedData) ??
		allowListRefusal(model, changedData)
	);
}

/**
 * THE PRE-TRANSACTION JUDGEMENT of a change's items: every law of saveComponentData
 * that reads the model and the incoming changes alone, in the door's order. For a
 * caller that must know BEFORE it writes (an assistant plan, confirmed as a whole —
 * ai/mcp/tools/fields_write.ts assertSavedChange).
 */
export function changedItemsRefusal(
	model: string,
	changedData: readonly ItemChange[],
): string | null {
	const column = getColumnNameByModel(model);
	return (
		valueShapeRefusal(column, changedData) ??
		clientItemIdRefusal(changedData) ??
		contentRefusal(model, changedData) ??
		iriLabelIdRefusal(column, changedData)
	);
}
