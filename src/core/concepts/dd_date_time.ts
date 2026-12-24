/**
 * DD_DATE TIME — the derived `time` key of a stored component_date item (PHP
 * dd_date::convert_date_to_seconds + component_date::add_time).
 *
 * `time` is DERIVED: the save door recomputes it from the date fields on every
 * component_date write and never trusts an incoming value. Pure (no I/O), so
 * the concepts layer (item_value.ts — "is this incoming item the stored one?")
 * can compare two items as they would be PERSISTED without importing the media
 * reader that used to host these functions (media/file_date.ts re-exports them).
 */

/** Sparse dd_date fields (PHP core/common/class.dd_date.php — nulls omitted). */
import { isObjectLike } from './guards.ts';

export interface DdDate {
	year?: number;
	month?: number;
	day?: number;
	hour?: number;
	minute?: number;
	second?: number;
	ms?: number;
	/** Virtual-calendar sort seconds — injected by {@link withDedaloTime} on save. */
	time?: number;
}

/**
 * PHP dd_date::convert_date_to_seconds (:1027): virtual 372-day years and
 * 31-day months (31*12, symmetric partial-date arithmetic; NOT Unix time).
 * Twins: search/builders/builder_date.ts convertDateToSeconds (search ranges),
 * section/record/create_record.ts virtualDateNow (audit dates).
 */
export function ddDateToSeconds(date: DdDate): number {
	const year = date.year ?? 0;
	const month = oneBasedOffset(date.month);
	const day = oneBasedOffset(date.day);
	const hour = nonNegative(date.hour);
	const minute = nonNegative(date.minute);
	const second = nonNegative(date.second);
	return year * 372 * 86400 + month * 31 * 86400 + day * 86400 + hour * 3600 + minute * 60 + second;
}

/**
 * PHP "Rectified 25-11-2017": a month/day is 1-based when present — its
 * 0-based offset, clamped at 0 (absent, 0, negative or NaN all count as 0).
 */
function nonNegative(value: number | undefined): number {
	return Math.max(value ?? 0, 0);
}

function oneBasedOffset(value: number | undefined): number {
	const offset = (value ?? 0) - 1;
	// biome-ignore lint/complexity/useMathMinMax: NaN-absorbing clamp: Math.max(NaN, x) is NaN, this ternary yields the floor.
	return offset > 0 ? offset : 0;
}

/**
 * The persisted-shape stamp (PHP component_date::save → add_time →
 * build_dd_date_with_time): recompute 'time' server-side and attach it. The
 * media-import path stamps explicitly; interactive saves go through
 * {@link addTimeToDateItem} on the component_date save path.
 */
export function withDedaloTime(date: DdDate): DdDate {
	return { ...date, time: ddDateToSeconds(date) };
}

/**
 * PHP component_date::add_time (class.component_date.php:634) — (re)compute the
 * absolute-seconds `time` on EVERY dd_date container of ONE stored date item,
 * mutating in place, and always overriding any client-supplied value (the
 * server never trusts the client's `time`): `period`, `start`, `end` and — when
 * the item carries a date field at its root — the item itself, each stamped whenever
 * it is present (RCZ-281); a root `time` beside no root date field is dropped (RDA-1545). PHP's modes were mutually exclusive (period, else
 * start[/end], else root), so a `start.time` / `end.time` beside a `period`, or
 * an `end` without a `start`, was stored as SENT — and the date sort key
 * (`$[*].start.time`) and the range clause read it whatever the item's mode:
 * a forged item sorted first and matched every range search. `time` is
 * derived, so a container the read ignores is still stamped right.
 * Unknown/empty shapes are left untouched. This is the sort/range-search key —
 * without it a stored date can't be ordered or range-filtered.
 */
export function addTimeToDateItem(item: unknown): void {
	if (!isObjectLike(item)) return;
	const container = item as { period?: DdDate | null; start?: DdDate | null; end?: DdDate | null };
	for (const date of [container.period, container.start, container.end]) {
		if (isDate(date) && isObjectLike(date)) stampTime(date);
	}
	if (isRootDate(item)) stampTime(item as DdDate);
	else Reflect.deleteProperty(item, 'time');
}

/** Does the item itself carry a date (any dd_date field at its root)? */
function isRootDate(item: object): boolean {
	return DD_DATE_FIELDS.some((field) => (item as DdDate)[field] !== undefined);
}

function isDate(value: DdDate | null | undefined): value is DdDate {
	return value !== undefined && value !== null;
}

function stampTime(date: DdDate): void {
	date.time = ddDateToSeconds(date);
}

/** The dd_date fields `time` is computed from (`time` itself is DERIVED — never judged, always restamped). */
const DD_DATE_FIELDS = ['year', 'month', 'day', 'hour', 'minute', 'second', 'ms'] as const;

/**
 * THE STORABLE-DATE LAW (RCY-038, save half): why ONE dd_date cannot be stored,
 * or null. Every present field is an INTEGER (absent and null pass: a partial
 * date is legal), and the derived `time` is a SAFE integer — so it fits the int8
 * the date sort/range key is read as and survives JSON without rounding
 * (|year| up to ~280 million). A fractional `second: 0.5` or a `year: 1e20`
 * used to be stored and its `time` failed every list sorted by the column.
 */
export function ddDateRefusal(date: Readonly<Record<string, unknown>>): string | null {
	for (const field of DD_DATE_FIELDS) {
		const value = date[field];
		if (value !== undefined && value !== null && !Number.isSafeInteger(value)) {
			return `'${field}' must be an integer`;
		}
	}
	if (Number.isSafeInteger(ddDateToSeconds(date as DdDate))) return null;
	return 'the date is beyond the storable range';
}

/**
 * The storable-date law over ONE stored date item: every dd_date container
 * {@link addTimeToDateItem} stamps (`period`, `start`, `end`, or a date at the
 * item's root). Non-object containers are the value-shape law's (value_shape.ts).
 */
export function ddDateItemRefusal(item: Readonly<Record<string, unknown>>): string | null {
	for (const key of ['period', 'start', 'end'] as const) {
		const container = item[key];
		if (!isObjectLike(container)) continue;
		const why = ddDateRefusal(container as Record<string, unknown>);
		if (why !== null) return `'${key}': ${why}`;
	}
	return isRootDate(item) ? ddDateRefusal(item) : null;
}

/**
 * dd_date → Unix epoch seconds, UTC (PHP dd_date::get_unix_timestamp, and the
 * diffusion `parser_date::unix_timestamp` — ONE home for both). Absent fields
 * fall back to the epoch's own (month/day 1, time 0); absent year is 1970.
 *
 * Years 0–99 are REAL years (`setUTCFullYear`), never 1900+year: `Date.UTC`
 * maps a two-digit year into the 20th century, which turned year 50 into 1950
 * (WC-2026-11-12-calculation-widget-port).
 */
export function ddDateToUnixSeconds(date: DdDate): number {
	const { year = 1970, month = 1, day = 1, hour = 0, minute = 0, second = 0 } = date;
	const moment = new Date(0);
	moment.setUTCFullYear(year, month - 1, day);
	moment.setUTCHours(hour, minute, second, 0);
	return Math.floor(moment.getTime() / 1000);
}

/**
 * Unix epoch seconds → a FULL dd_date (year…second), UTC (PHP
 * dd_date::get_dd_date_from_unix_timestamp, which read the server time zone —
 * here the instant is the same everywhere).
 */
export function ddDateFromUnixSeconds(
	seconds: number,
): Required<Pick<DdDate, 'year' | 'month' | 'day' | 'hour' | 'minute' | 'second'>> {
	const moment = new Date(seconds * 1000);
	return {
		year: moment.getUTCFullYear(),
		month: moment.getUTCMonth() + 1,
		day: moment.getUTCDate(),
		hour: moment.getUTCHours(),
		minute: moment.getUTCMinutes(),
		second: moment.getUTCSeconds(),
	};
}
