/**
 * propagate_component_data mutation core (PHP tool_propagate_component_data::
 * propagate_component_data, the replace/delete/add switch at class.tool_
 * propagate_component_data.php). Pure over a component's current lang-data array:
 * given the action + the client-supplied value, compute the new array and whether
 * it changed (so the caller skips a no-op save). The DB half — search the target
 * set, write each record, TM-batch under a bulk_process_id — is the module's job.
 *
 * Relation-family components (component_relation_*, portal, select, autocomplete,
 * …) match values by LOCATOR identity (section_tipo + section_id) per PHP
 * locator::get_key_in_array_locator; everything else matches by deep value.
 */

import { relationDataModels } from '../../../src/core/components/registry.ts';
import { isJsonObject } from '../../../src/core/concepts/guards.ts';
import {
	adoptStoredItemIds,
	candidateValueKey,
	namesNoItemId,
	sameItemValue,
	storedValueKeys,
} from '../../../src/core/concepts/item_value.ts';

export type PropagateAction = 'replace' | 'delete' | 'add';

/**
 * PHP component_relation_common::get_components_with_relations() — the models
 * whose data items are locators (matched by section_tipo+section_id, not value).
 *
 * DERIVED from the component registry (S2-26): every registered model whose
 * resolved matrix column is 'relation' (including the legacy autocomplete
 * aliases), with the PHP-fidelity deltas the derivation cannot see:
 * + component_relation_struct: excluded-legacy model (PHP $ar_excluded_models)
 *   with no registered descriptor, but present in PHP's relation set;
 * + component_inverse: stores in 'misc' yet its items are locator-shaped
 *   backlinks, and PHP lists it;
 * - component_external: relation-column storage in TS, but PHP's list omits it
 *   (component_common base — its computed read-only items match by deep value);
 * - component_security_tools: an ontology alias name PHP never matches against
 *   (class resolution yields component_check_box before this check runs).
 * Membership vs the PHP 18-name list is pinned by
 * test/unit/descriptor_completeness_tripwire.test.ts.
 */
const PHP_LIST_EXCLUSIONS: ReadonlySet<string> = new Set([
	'component_external',
	'component_security_tools',
]);
export const COMPONENTS_WITH_RELATIONS: ReadonlySet<string> = new Set([
	...relationDataModels().filter((model) => !PHP_LIST_EXCLUSIONS.has(model)),
	'component_relation_struct',
	'component_inverse',
]);

function normalizeToArray(value: unknown): unknown[] {
	if (value === null || value === undefined) return [];
	return Array.isArray(value) ? value : [value];
}

/**
 * The composed value as the run applies it: a list whose items name NO item id.
 *
 * The client composes the value on the open record and sends its entries verbatim,
 * item ids included — and an item id is an address INSIDE one record and component
 * (item_id_law.ts), never of the records the run writes. Kept, it made 'add'
 * collide with the target's own id (refused), 'delete' miss an equal value held
 * under another id (silently), and 'replace' leave a dataframe frame paired to a
 * value it does not describe or release one whose value had not changed
 * (RDA-914, RDA-940). Without it the matching is id-blind, the save door carries
 * the stored id over to an unchanged item, a new one takes the id of its
 * translations (withTranslationIds) or, with none, a fresh one.
 * Copies: the caller's objects are never touched.
 */
export function propagatedItems(value: unknown): unknown[] {
	return normalizeToArray(value).map((item) => {
		if (!isJsonObject(item)) return item;
		const { id: _id, ...rest } = item as Record<string, unknown>;
		return rest;
	});
}

/** Two item sequences hold the same values, position by position (sameItemValue). */
function sameSequence(stored: readonly unknown[], candidate: readonly unknown[]): boolean {
	return (
		stored.length === candidate.length &&
		stored.every((item, index) => sameItemValue(item, candidate[index]))
	);
}

/**
 * A stored item is "the same" as a value item by locator identity (two locators of a
 * relation model) or by value (sameItemValue) — asked through keys, one lookup per
 * item: the pairwise scan was minutes of blocked event loop per record (RDA-862).
 */
function storedKeysOf(item: unknown, withRelations: boolean): string[] {
	return withRelations && isLocator(item) ? [locatorKey(item)] : storedValueKeys(item);
}

function candidateKeyOf(item: unknown, withRelations: boolean): string {
	return withRelations && isLocator(item) ? locatorKey(item) : candidateValueKey(item);
}

function locatorKey(locator: { section_tipo: string; section_id: unknown }): string {
	return `link:${JSON.stringify([locator.section_tipo, String(locator.section_id)])}`;
}

function isLocator(value: unknown): value is { section_tipo: string; section_id: unknown } {
	return (
		typeof value === 'object' && value !== null && 'section_tipo' in value && 'section_id' in value
	);
}

export interface PropagationResult {
	final: unknown[];
	changed: boolean;
}

/**
 * Apply one propagation action to a component's current lang-data array.
 * - replace: the whole slice becomes `value` (null/scalar normalized to an array).
 * - delete:  remove every current item matching any value item.
 * - add:     append each value item not already present.
 */
export function applyPropagation(
	current: readonly unknown[],
	action: PropagateAction,
	value: unknown,
	withRelations: boolean,
): PropagationResult {
	const items = normalizeToArray(value);
	switch (action) {
		case 'replace':
			return replacedBy(current, items, withRelations);
		case 'delete':
			return withoutItems(current, items, withRelations);
		case 'add':
			return withItems(current, items, withRelations);
	}
}

/**
 * `items` in place of `current`: a value the record already holds keeps the id it is
 * held under WHEREVER it now sits, so its dataframe frame stays with it — the save door
 * adopts a literal's stored id at the same position only. (The save door finds a moved
 * LINK itself: relations/save.ts adoptStoredLocatorIds.)
 */
function replacedBy(
	current: readonly unknown[],
	items: unknown[],
	withRelations: boolean,
): PropagationResult {
	if (sameSequence(current, items)) return { final: items, changed: false };
	return { final: withRelations ? items : withStoredIds(current, items), changed: true };
}

/** Each item with the id of its stored twin: the one at its position (left to the save door), else the first unclaimed. */
function withStoredIds(current: readonly unknown[], items: readonly unknown[]): unknown[] {
	const inPlace = items.map((item, index) => sameItemValue(current[index], item));
	const unclaimed = new Map<string, unknown[]>();
	for (const [index, stored] of current.entries()) {
		if (inPlace[index] === true || !holdsItemId(stored)) continue;
		const key = candidateValueKey(propagatedItems(stored)[0]);
		const ids = unclaimed.get(key);
		if (ids === undefined) unclaimed.set(key, [stored.id]);
		else ids.push(stored.id);
	}
	const twins = new Map([...unclaimed].map(([key, ids]) => [key, ids.values()]));
	return items.map((item, index) => {
		if (inPlace[index] === true || !isJsonObject(item)) return item;
		const twin = twins.get(candidateValueKey(item))?.next();
		return twin === undefined || twin.done ? item : { ...item, id: twin.value };
	});
}

/**
 * `final` with the ids its items share with the other languages (a translatable text: an item
 * and its translations are ONE item, one id — the frames paired to it included). An item keeps
 * the id it is stored under; a new one takes the id another language holds at its position,
 * unless an item of this language has it. The save door's law for an `insert`
 * (save_component.ts siblingIdsByPosition), which its `set_data` does not apply.
 */
export function withTranslationIds(
	final: readonly unknown[],
	region: readonly unknown[],
	otherLangs: readonly unknown[],
): unknown[] {
	const items = adoptStoredItemIds(final, region);
	const taken = new Set(items.filter(holdsItemId).map((item) => String(item.id)));
	const siblingIds = idsByPosition(otherLangs);
	return items.map((item, position) => {
		const id = siblingIds.get(position);
		if (id === undefined || taken.has(String(id))) return item;
		if (!isJsonObject(item) || !namesNoItemId(item)) return item;
		taken.add(String(id));
		return { ...item, id };
	});
}

/** The id each position of a language list holds: the first language that has one there. */
function idsByPosition(items: readonly unknown[]): Map<number, unknown> {
	const seen = new Map<unknown, number>();
	const ids = new Map<number, unknown>();
	for (const item of items.filter(isJsonObject)) {
		const { lang, id } = item as Record<string, unknown>;
		const position = seen.get(lang) ?? 0;
		seen.set(lang, position + 1);
		if (Number(id) > 0 && !ids.has(position)) ids.set(position, Number(id));
	}
	return ids;
}

function holdsItemId(stored: unknown): stored is Record<string, unknown> {
	return isJsonObject(stored) && !namesNoItemId(stored);
}

/** `current` minus every item one of `toRemove` names. */
function withoutItems(
	current: readonly unknown[],
	toRemove: readonly unknown[],
	withRelations: boolean,
): PropagationResult {
	const removed = new Set(toRemove.map((item) => candidateKeyOf(item, withRelations)));
	const final = current.filter(
		(item) => !storedKeysOf(item, withRelations).some((key) => removed.has(key)),
	);
	return { final, changed: final.length !== current.length };
}

/** `current` plus each item of `toAdd` not already there (nor added before it). */
function withItems(
	current: readonly unknown[],
	toAdd: readonly unknown[],
	withRelations: boolean,
): PropagationResult {
	const held = new Set(current.flatMap((item) => storedKeysOf(item, withRelations)));
	const final = [...current];
	for (const candidate of toAdd) {
		if (held.has(candidateKeyOf(candidate, withRelations))) continue;
		final.push(candidate);
		for (const key of storedKeysOf(candidate, withRelations)) held.add(key);
	}
	return { final, changed: final.length !== current.length };
}
