/**
 * THE ACTIONS OF A SAVE AND THE ITEMS EACH ONE CARRIES (RDA-022).
 *
 * The item laws of the save door (item_id_law.ts, iri_label_guard.ts, the
 * no-field refusal, item_lanes.ts) judge the items a change WRITES. Each kept
 * its own list of the actions that carry some, with "any other action: none" as
 * the fallback, so an action that did write a client item (`sort_data` overlaid
 * the client's locator on the stored one) passed every law by omission.
 *
 * One declaration, exhaustive over the closed action set: a new action does not
 * compile until it says what its `value` is. `none` is a promise of the
 * action's handler (save_delta.ts): nothing of `value` reaches storage as an
 * item. Pure, no imports: a DAG leaf.
 */

/** Every action the save door applies (save_delta.ts ACTION_HANDLERS). */
export type SaveAction =
	| 'update'
	| 'insert'
	| 'remove'
	| 'clear'
	| 'set_data'
	| 'sort_data'
	| 'sort_by_column'
	| 'add_new_element';

/** What a change's `value` is: ONE item, an ARRAY of items, or no item at all. */
type CarriedValue = 'item' | 'items' | 'none';

const CARRIED_VALUE: Readonly<Record<SaveAction, CarriedValue>> = {
	insert: 'item',
	update: 'item',
	set_data: 'items',
	remove: 'none',
	clear: 'none',
	// The value only IDENTIFIES the stored item to move (relations/save.ts applySortData).
	sort_data: 'none',
	sort_by_column: 'none',
	// The value is the target section's tipo; the engine builds the locator.
	add_new_element: 'none',
};

/** Is `action` one the save door applies? */
export function isSaveAction(action: string): action is SaveAction {
	return Object.hasOwn(CARRIED_VALUE, action);
}

/** The items `change` carries into storage ([] for an unknown action: the loop refuses it). */
export function itemsOfChange(change: { action?: string; value?: unknown }): readonly unknown[] {
	const action = change.action ?? '';
	const carried = isSaveAction(action) ? CARRIED_VALUE[action] : 'none';
	if (carried === 'item') return [change.value];
	return carried === 'items' && Array.isArray(change.value) ? change.value : [];
}
