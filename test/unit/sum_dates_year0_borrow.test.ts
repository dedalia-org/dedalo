/**
 * RCZ-106 (RCX-179 residue): sum_dates dateDiff's day BORROW takes the length
 * of the month before the end date. It was built with `Date.UTC`, which maps
 * years 0-99 to 1900-1999: a borrow in March of year 0 (a leap year in the
 * proleptic Gregorian calendar) took 1900's 28-day February. The borrow now
 * builds its date with setUTCFullYear, like toUtcDate.
 *
 * Mutant: the old `Date.UTC` borrow → leg 1 red (14 days, not 15).
 */

import { describe, expect, test } from 'bun:test';
import { dateDiff } from '../../src/core/components/component_info/widgets/mdcat/sum_dates.ts';

function at(year: number, month: number, day: number): Date {
	const moment = new Date(0);
	moment.setUTCFullYear(year, month - 1, day);
	return moment;
}

describe('RCZ-106: dateDiff borrows the real previous month in years 0-99', () => {
	test('1. year 0 is a leap year: 0-02-15 → 0-03-01 is 15 days', () => {
		const interval = dateDiff(at(0, 2, 15), at(0, 3, 1));
		expect(interval).toMatchObject({ y: 0, m: 0, d: 15, invert: 0, days: 15 });
	});

	test('2. CONTROL: 1900 is not — 1900-02-15 → 1900-03-01 is 14 days', () => {
		expect(dateDiff(at(1900, 2, 15), at(1900, 3, 1))).toMatchObject({ m: 0, d: 14, days: 14 });
	});

	test('3. the calendar fields agree with the whole-day total across years 0-99', () => {
		for (const year of [0, 1, 4, 50, 99]) {
			const interval = dateDiff(at(year, 1, 20), at(year, 3, 5));
			const sum = at(year, 1, 20);
			sum.setUTCMonth(sum.getUTCMonth() + interval.m);
			sum.setUTCDate(sum.getUTCDate() + interval.d);
			expect(sum.getTime()).toBe(at(year, 3, 5).getTime());
		}
	});
});
