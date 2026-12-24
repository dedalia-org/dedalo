/**
 * WHAT THE MEMBERS OF A CLUSTER ALL SHARE on one criterion (RDA-811).
 *
 * Comparing every member with the FIRST one is not that question: with deities A,B / A / B
 * each agrees with the first, while the second and the third share nothing, and the answer
 * changes with the record order. "They all agree" is said only of a value every member
 * holds: the intersection of links or texts, or numbers / dates whose windows (the
 * criterion's own tolerance, `criteria.ts`) all meet at one point — which is exactly every
 * pair agreeing under the matcher's rule.
 */

import { buildLocatorLookupKey, type Locator } from '../../core/concepts/locator.ts';
import { roundToOperands, secondsToYear, toleranceOf } from '../../core/identify/criteria.ts';
import { normalizeText } from '../../core/identify/match.ts';
import { IDENTITY_LOCATOR_PROPERTIES } from '../../core/identify/path_read.ts';
import type { Criterion, CriterionValue, ValueLocator } from '../../core/identify/types.ts';
import { firstCommonPoint, type Interval } from '../../core/identify/value_windows.ts';

/** The shared value as a curator reads it; `locators` lets a panel name the linked records. */
export interface SharedValue {
	value: string;
	locators?: ValueLocator[];
}

type ValueOf<K extends CriterionValue['kind']> = Extract<CriterionValue, { kind: K }>;

/** One member's possible values as windows on a line, with the bounds shown for each. */
interface Window extends Interval {
	low: number;
	high: number;
}

/** The members' values when all are of `kind`, else null (values of two kinds share nothing). */
function allOf<K extends CriterionValue['kind']>(
	kind: K,
	stated: readonly CriterionValue[],
): ValueOf<K>[] | null {
	const same = stated.filter((value): value is ValueOf<K> => value.kind === kind);
	return same.length === stated.length ? same : null;
}

/** The first member's items that every other member also holds, by identity key. */
function intersection<T>(lists: readonly T[][], keyOf: (item: T) => string): T[] {
	const [first = [], ...rest] = lists;
	const others = rest.map((list) => new Set(list.map(keyOf)));
	return first.filter((item) => others.every((keys) => keys.has(keyOf(item))));
}

/**
 * What the windows that meet at one point share, one per member; null when no point has them
 * all. The part ALL of them cover (RDA-1726), or their spread, lowest to highest, when only
 * the tolerance brings them together.
 */
function meeting(members: readonly Window[][]): [low: number, high: number] | null {
	const point = firstCommonPoint(members);
	if (point === null) return null;
	const held = members.flatMap(
		(windows) => windows.find((window) => window.from <= point && point <= window.to) ?? [],
	);
	const lows = held.map((window) => window.low);
	const highs = held.map((window) => window.high);
	const common: [number, number] = [Math.max(...lows), Math.min(...highs)];
	return common[0] <= common[1] ? common : [Math.min(...lows), Math.max(...highs)];
}

/**
 * Members compared with a tolerance: what they share outright comes first. A member may hold
 * several values, and the first point within the tolerance can lie on a pair that is only near
 * while another value is held by all.
 */
function meetingWithin(members: readonly Window[][]): [low: number, high: number] | null {
	const outright = members.map((windows) =>
		windows.map((window) => ({ ...window, from: window.low, to: window.high })),
	);
	return meeting(outright) ?? meeting(members);
}

const spanText = (span: [number, number] | null, dash: string): SharedValue | null =>
	span === null
		? null
		: { value: span[0] === span[1] ? String(span[0]) : `${span[0]}${dash}${span[1]}` };

function sharedNumber(criterion: Criterion, stated: ValueOf<'number'>[]): SharedValue | null {
	const tolerance = toleranceOf(criterion);
	const windows = stated.map((member) =>
		member.values.map((value) => ({
			from: value,
			to: roundToOperands(value + tolerance, value, tolerance),
			low: value,
			high: value,
		})),
	);
	return spanText(meetingWithin(windows), ' – ');
}

/** Dates overlap in time, or — given a tolerance — meet in whole years (match.ts compareDates). */
function sharedDate(criterion: Criterion, stated: ValueOf<'date'>[]): SharedValue | null {
	const years = Math.trunc(toleranceOf(criterion));
	const windows = stated.map((member) =>
		member.ranges.map((range) => {
			const [low, high] = [secondsToYear(range.from), secondsToYear(range.to)];
			return years > 0
				? { from: low, to: high + years, low, high }
				: { from: range.from, to: range.to, low, high };
		}),
	);
	return spanText(years > 0 ? meetingWithin(windows) : meeting(windows), '–');
}

function sharedLocators(stated: ValueOf<'locators'>[]): SharedValue | null {
	const locators = intersection(
		stated.map((member) => member.locators),
		(locator) => buildLocatorLookupKey(locator as Locator, IDENTITY_LOCATOR_PROPERTIES),
	);
	if (locators.length === 0) return null;
	const value = locators.map(({ section_tipo, section_id }) => `${section_tipo}/${section_id}`);
	return { value: value.join(', '), locators };
}

function sharedText(stated: ValueOf<'text'>[]): SharedValue | null {
	const texts = intersection(
		stated.map((member) => member.values.filter((text) => normalizeText(text) !== '')),
		normalizeText,
	);
	return texts.length === 0 ? null : { value: texts.join(', ') };
}

/** The value every one of `stated` holds, or null when there is none. */
export function sharedValue(
	criterion: Criterion,
	stated: readonly CriterionValue[],
): SharedValue | null {
	const kind = stated[0]?.kind;
	if (kind === 'locators') return ifAll(allOf(kind, stated), sharedLocators);
	if (kind === 'text') return ifAll(allOf(kind, stated), sharedText);
	if (kind === 'number') return ifAll(allOf(kind, stated), (all) => sharedNumber(criterion, all));
	if (kind === 'date') return ifAll(allOf(kind, stated), (all) => sharedDate(criterion, all));
	return null;
}

function ifAll<T>(all: T[] | null, shared: (all: T[]) => SharedValue | null): SharedValue | null {
	return all === null ? null : shared(all);
}
