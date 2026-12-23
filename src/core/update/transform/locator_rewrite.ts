/**
 * Recursive locator rebasing for move_locator (UPDATE_PROCESS Phase 5).
 * A locator moving from `oldTipo` to `newTipo` also has its section_id
 * OFFSET by `baseCounter` (PHP changes_in_locators: new_id = old_id + counter).
 * Because the id changes per-reference, this cannot be a string replace — it
 * walks the jsonb and rebases every matching locator object in place.
 *
 * A "locator" is any object carrying one of the address pairs of
 * concepts/section_id.ts LOCATOR_ADDRESS_PAIRS — each is rebased by itself, so an
 * indexation whose own section stays still follows its moved top record.
 */

import { LOCATOR_ADDRESS_PAIRS, moveSectionAddressPair } from '../../concepts/section_id.ts';
import { moveMarkAddresses } from './text_marks.ts';

export interface RebaseSpec {
	oldTipo: string;
	newTipo: string;
	baseCounter: number;
}

/**
 * C8 review round 2: the pair rule is concepts/section_id.ts moveSectionAddressPair — only
 * a movable id (an address ≥ 1) is shifted; any other id ('', 0, a negative,
 * '05', 'Q42') leaves the WHOLE pair untouched, tipo included; a null id (a record's
 * own header) follows the tipo and stays null. `Number(null|'')` +
 * base named the destination's newest live record, and a rewritten tipo with a kept
 * id could name a live destination record at that id (-1, 0) — either way a dangling
 * link came alive in a holder no cycle check looks at. NOT locator MATCHING (the
 * compareLocators law) — a bulk-migration id REWRITE.
 */
function rebaseOneLocator(obj: Record<string, unknown>, spec: RebaseSpec): boolean {
	const move = { oldTipo: spec.oldTipo, newTipo: spec.newTipo, offset: spec.baseCounter };
	let changed = false;
	for (const pair of LOCATOR_ADDRESS_PAIRS) {
		if (moveSectionAddressPair(obj, pair, move)) changed = true;
	}
	return changed;
}

/**
 * Walk a decoded jsonb value, rebasing every matching locator. Returns true if
 * anything changed (mutates in place).
 */
export function rebaseLocatorsInValue(value: unknown, spec: RebaseSpec): boolean {
	let changed = false;
	if (Array.isArray(value)) {
		for (const item of value) {
			if (rebaseLocatorsInValue(item, spec)) changed = true;
		}
	} else if (value !== null && typeof value === 'object') {
		const obj = value as Record<string, unknown>;
		if (rebaseOneLocator(obj, spec)) changed = true;
		for (const key of Object.keys(obj)) {
			if (rebaseLocatorsInValue(obj[key], spec)) changed = true;
		}
	}
	return changed;
}

/**
 * The value with the addresses inside its TEXT MARKS rebased too (text_marks.ts,
 * RDA-070): every string is read, whatever component or snapshot holds it.
 */
export function rebaseMarksInValue(
	value: unknown,
	spec: RebaseSpec,
): { value: unknown; unreadable: number } {
	let unreadable = 0;
	const moved = (node: unknown): unknown => {
		if (typeof node === 'string') {
			const marks = moveMarkAddresses(node, spec.oldTipo, (payload) =>
				rebaseLocatorsInValue(payload, spec),
			);
			unreadable += marks.unreadable;
			return marks.text;
		}
		if (Array.isArray(node)) return node.map(moved);
		if (node === null || typeof node !== 'object') return node;
		return Object.fromEntries(Object.entries(node).map(([key, item]) => [key, moved(item)]));
	};
	return { value: moved(value), unreadable };
}
