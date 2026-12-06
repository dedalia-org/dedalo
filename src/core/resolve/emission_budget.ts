/**
 * THE EMISSION BUDGET (RCX-021, WC-2026-12-06-emission-budget): the most items
 * ONE response array may hold (resolve/component_data.ts EmissionContext arms
 * every response array with it).
 *
 * The ddo_map is bounded (2048 entries) and the page is bounded
 * (CLIENT_MAX_LIMIT rows / locators), but their PRODUCT was not: rows ×
 * locators × children (a client map may name the same child thousands of times
 * under one portal) multiplied in ONE in-memory array before serialization, so
 * one read-only request could grow the single Bun process to OOM. Sized from
 * the widest legitimate read: CLIENT_MAX_LIMIT (1000) rows × ~200 items a row (a
 * wide list with portal cells). Past it the read is REFUSED, never truncated —
 * a cut page is a wrong answer that looks right.
 */

import { DedaloError } from '../errors/dedalo_error.ts';

export const EMISSION_ITEM_BUDGET = 200_000;

/**
 * The budget a response array is armed with. A function (not the bare
 * constant) so a gate can lower it for its own situation through the module
 * binding; the engine never varies it.
 */
export function emissionItemBudget(): number {
	return EMISSION_ITEM_BUDGET;
}

/** The refusal past the budget: the request asked for more than one response serves. */
export function emissionBudgetRefusal(cap: number): DedaloError {
	return new DedaloError('request.read_too_large', {
		message: `the read would emit more than ${cap} items in one response — refused, never truncated`,
		details: { cap },
	});
}
