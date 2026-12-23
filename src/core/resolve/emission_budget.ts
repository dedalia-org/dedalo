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

import { readNumber } from '../../config/readers.ts';
import { chargeRequestBudget, currentRequestBudget } from '../api/request_budget.ts';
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

/**
 * THE EMISSION WEIGHT (RCZ-001/005 remainder, owner ruling 2026-12-17): every
 * emitted item is charged to the request's work budget by its WEIGHT — the bytes
 * of value it puts in the response — at `SERVER_REQUEST_EMIT_BYTES_PER_UNIT`
 * bytes per work unit (at least one unit an item). The item COUNT above bounds
 * the array; it did not bound what each item carries: distinct heavy columns (a
 * 1 MB transcript, a whole select datalist, a 500-locator backlink page)
 * multiplied by rows stayed far under the count while the response grew to
 * gigabytes. With the weight charged as each item enters the response, the data
 * items of one response weigh at most `SERVER_REQUEST_WORK_UNITS ×
 * SERVER_REQUEST_EMIT_BYTES_PER_UNIT` bytes, and an over-heavy read is refused
 * (`request.budget_exceeded`, naming the work key) when it crosses the budget —
 * never built whole first.
 */
const CONFIGURED_EMIT_BYTES_PER_UNIT = readNumber('SERVER_REQUEST_EMIT_BYTES_PER_UNIT');

/** Bytes of emitted response per work unit. A function so a gate can lower it through the binding. */
export function emissionBytesPerUnit(): number {
	return CONFIGURED_EMIT_BYTES_PER_UNIT;
}

/**
 * Charge the items about to enter a response by their weight (see above). Outside
 * a request budget (a diffusion run, a background export, an embedding job) there
 * is nothing to charge and no item is walked. Inside one, an item is weighed only
 * up to what the budget has left: a refused item costs O(the remainder), never
 * O(the item).
 */
export function chargeEmissionWeight(items: readonly unknown[]): void {
	const budget = currentRequestBudget();
	if (budget === undefined) return;
	const perUnit = emissionBytesPerUnit();
	for (const item of items) {
		const remainingBytes = Math.max(0, budget.units - budget.spent) * perUnit;
		const bytes = estimatedJsonBytes(item, remainingBytes + perUnit);
		chargeRequestBudget(Math.max(1, Math.ceil(bytes / perUnit)), 'emission.weight');
	}
}

/** Push one item of a response built OUTSIDE an EmissionContext, charged by its weight first (RDA-044). */
export function pushWeighed<T>(out: T[], item: T): void {
	chargeEmissionWeight([item]);
	out.push(item);
}

/**
 * HYDRATION IS WEIGHED TOO (RDA-042). What a read LOADS stays in memory until it
 * ends, whatever little of it a light column shows; a page of long transcriptions
 * was loaded whole for a response of a few KB. The records a read keeps are charged
 * to the same budget at the same rate as what it emits — there is no second limit.
 *
 * The bytes the budget still buys; undefined outside a request budget (nothing is
 * charged there and nothing is weighed).
 */
export function hydrationBytesLeft(): number | undefined {
	const budget = currentRequestBudget();
	if (budget === undefined) return undefined;
	return Math.max(0, budget.units - budget.spent) * emissionBytesPerUnit();
}

/** Charge `bytes` of loaded records (site `hydration.weight`); refuses past the budget. */
export function chargeHydration(bytes: number): void {
	if (currentRequestBudget() === undefined || bytes <= 0) return;
	chargeRequestBudget(Math.ceil(bytes / emissionBytesPerUnit()), 'hydration.weight');
}

/**
 * The weight of `value` in JSON, ESTIMATED without serializing (no copy of a
 * large string): a string by its UTF-8 bytes (+ quotes), a number by its digits,
 * every key + its punctuation. Iterative (an emitted item nests portals inside
 * portals). JSON escapes (a quote or control character inside a string) are not
 * counted. The walk stops once `stopAt` bytes are counted (the caller's budget
 * is already exceeded there).
 */
export function estimatedJsonBytes(value: unknown, stopAt = Number.POSITIVE_INFINITY): number {
	let bytes = 0;
	const stack: unknown[] = [value];
	while (stack.length > 0 && bytes < stopAt) {
		const current = stack.pop();
		bytes +=
			typeof current === 'object' && current !== null
				? pushChildren(current, stack)
				: scalarBytes(current);
	}
	return bytes;
}

/** A scalar's JSON bytes (null / undefined count as `null`). */
function scalarBytes(value: unknown): number {
	if (typeof value === 'string') return Buffer.byteLength(value, 'utf8') + 2;
	if (typeof value === 'number') return Number.isInteger(value) ? String(value).length : 12;
	if (typeof value === 'boolean') return 5;
	return 4;
}

/** Push a container's children; return its own punctuation + key bytes. */
function pushChildren(container: object, stack: unknown[]): number {
	if (Array.isArray(container)) {
		for (const element of container) stack.push(element);
		return 2 + container.length;
	}
	let bytes = 2;
	for (const [key, child] of Object.entries(container)) {
		if (child === undefined) continue; // JSON drops it
		bytes += Buffer.byteLength(key, 'utf8') + 4;
		stack.push(child);
	}
	return bytes;
}
