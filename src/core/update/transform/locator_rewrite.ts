/**
 * Recursive locator rebasing for move_locator (UPDATE_PROCESS Phase 5).
 * A locator moving from `oldTipo` to `newTipo` also has its section_id
 * OFFSET by `baseCounter` (PHP changes_in_locators: new_id = old_id + counter).
 * Because the id changes per-reference, this cannot be a string replace — it
 * walks the jsonb and rebases every matching locator object in place.
 *
 * A "locator" is any object carrying section_tipo + section_id (the
 * concepts/locator shape). Dataframe locators additionally carry
 * section_tipo_key/section_id_key which are rebased the same way (PHP
 * process_locators_in_section_data).
 */

import { moveSectionAddressPair } from '../../concepts/section_id.ts';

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
	const main = moveSectionAddressPair(obj, { tipo: 'section_tipo', id: 'section_id' }, move);
	// dataframe key pair (PHP section_tipo_key/section_id_key)
	const key = moveSectionAddressPair(obj, { tipo: 'section_tipo_key', id: 'section_id_key' }, move);
	return main || key;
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
		if (typeof obj.section_tipo === 'string' || typeof obj.section_tipo_key === 'string') {
			if (rebaseOneLocator(obj, spec)) changed = true;
		}
		for (const key of Object.keys(obj)) {
			if (rebaseLocatorsInValue(obj[key], spec)) changed = true;
		}
	}
	return changed;
}
