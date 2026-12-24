/**
 * COMPARING MANY VALUES WITH MANY, WITHOUT EVERY PAIR (RDA-935).
 *
 * A record may hold thousands of measurements or dates in one field, and one
 * identification compares hundreds of records: a loop over every pair held the
 * single process for minutes. Each question here sorts once and then walks, so its
 * cost grows with the number of values, not with its square; what is compared is
 * charged to the request (E2) by the number of values.
 */

import { chargeRequestBudget } from '../api/request_budget.ts';
import type { CriterionValue } from './types.ts';

/** A closed interval on a line (seconds, years, or a measurement with its tolerance). */
export interface Interval {
	readonly from: number;
	readonly to: number;
}

function valueCount(value: CriterionValue | null): number {
	if (value === null) return 0;
	if (value.kind === 'locators') return value.locators.length;
	return value.kind === 'date' ? value.ranges.length : value.values.length;
}

/**
 * Values compared per request work unit. Loading them was already charged by their
 * bytes; this is the comparing alone, a sort and a walk (under a tenth of a unit's
 * usual work per value). A pair of ordinary records, a value or two each, costs nothing.
 */
const COMPARED_VALUES_PER_UNIT = 16;

/** Charge the values one comparison reads, BEFORE it runs. */
export function chargeComparison(...values: (CriterionValue | null)[]): void {
	const count = values.reduce((total, value) => total + valueCount(value), 0);
	chargeRequestBudget(Math.floor(count / COMPARED_VALUES_PER_UNIT), 'identify.compare');
}

/** How many of the ascending `sorted` are at or below `limit`. */
function countUpTo(sorted: readonly number[], limit: number): number {
	let low = 0;
	let high = sorted.length;
	while (low < high) {
		const middle = (low + high) >>> 1;
		if ((sorted[middle] as number) <= limit) low = middle + 1;
		else high = middle;
	}
	return low;
}

/**
 * For each of `values`, its nearest neighbours in `others` (at most one on each
 * side): the only pairs that can be the closest one.
 */
export function* nearestPairs(
	values: readonly number[],
	others: readonly number[],
): Generator<readonly [value: number, other: number]> {
	const sorted = [...others].sort((a, b) => a - b);
	for (const value of values) {
		const after = countUpTo(sorted, value);
		for (const other of sorted.slice(Math.max(0, after - 1), after + 1)) yield [value, other];
	}
}

/** Does any interval of `some` share a point with any of `others`? */
export function anyOverlap(some: readonly Interval[], others: readonly Interval[]): boolean {
	const sorted = [...others].sort((a, b) => a.from - b.from);
	const starts = sorted.map((interval) => interval.from);
	// reach[i]: how far the first i+1 intervals get, whichever of them gets there
	const reach: number[] = [];
	for (const { to } of sorted) reach.push(Math.max(to, reach.at(-1) ?? to));
	return some.some(({ from, to }) => {
		const started = countUpTo(starts, to);
		return started > 0 && (reach[started - 1] as number) >= from;
	});
}

/**
 * The first point at which every member has an interval open, or null: a sweep over
 * the interval ends, counting the members open at each (an interval includes both
 * its ends, so at one point the openings come before the closings).
 */
export function firstCommonPoint(members: readonly (readonly Interval[])[]): number | null {
	const ends = members.flatMap((intervals, member) =>
		intervals.flatMap(({ from, to }) => [
			{ at: from, member, step: 1 },
			{ at: to, member, step: -1 },
		]),
	);
	ends.sort((a, b) => a.at - b.at || b.step - a.step);
	const open = members.map(() => 0);
	let present = 0;
	for (const { at, member, step } of ends) {
		const before = open[member] as number;
		open[member] = before + step;
		// only a member's first opening and its last closing change who is present
		if (Math.min(before, before + step) === 0) present += step;
		if (present === members.length) return at;
	}
	return null;
}
