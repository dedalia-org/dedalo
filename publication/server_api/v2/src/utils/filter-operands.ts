/**
 * What a comparison filter means on a column of a given TYPE (RDA-440, RDA-559).
 *
 * A filter value arrives as text and MariaDB compares it under its own coercions, which turn
 * three ordinary requests into a wrong 200: `true` on a TINYINT is 0 (the false rows), a numeric
 * range on a text column reads every cell without a number as 0, and a year against a DATE is
 * no date at all (no row ever matches). So the value is interpreted here, from the column's
 * DATA_TYPE (the cached schema lookup), before it is bound:
 *
 *   - NUMERIC column: `true`/`false` are 1/0; any other value that is not a number is a 400.
 *   - DATE/DATETIME/TIMESTAMP column: a range operand may name a PERIOD — `1936`, `1936-05`, and a
 *     day on a DATETIME — and compares by that period's edge: `gte`/`lt` from its start, `lte`/`gt`
 *     from its end, partial dates (`1936-00-00`) inside their year. `eq`/`in` need a whole date.
 *     Any other value is a 400 naming the expected form.
 *   - any other column: a plain number in a range compares as a number, against the cells that
 *     BEGIN with one; every other comparison is text.
 *
 * Pure: the predicate text holds only the quoted identifier its caller validated, constants and
 * `?` — a value is never formatted into it.
 */

import { ValidationError } from '../errors';

export type FilterValue = string | number | null;

export interface Predicate {
	readonly sql: string;
	readonly params: FilterValue[];
}

/** The operators this module renders → their SQL; `in`/`not_in` take a list. */
const COMPARISONS: Readonly<Record<string, string>> = {
	eq: '=',
	ne: '!=',
	gt: '>',
	gte: '>=',
	lt: '<',
	lte: '<=',
	in: 'IN',
	not_in: 'NOT IN',
};
const RANGE_OPERATORS: ReadonlySet<string> = new Set(['gt', 'gte', 'lt', 'lte']);

const NUMERIC_TYPES: ReadonlySet<string> = new Set([
	'tinyint',
	'smallint',
	'mediumint',
	'int',
	'bigint',
	'decimal',
	'float',
	'double',
	'year',
	'bit',
]);
const DATETIME_TYPES: ReadonlySet<string> = new Set(['datetime', 'timestamp']);

/** A cell that begins with a number: what MariaDB would read as one instead of as 0. */
const BEGINS_WITH_NUMBER = "'^[[:space:]]*[-+]?[.]?[0-9]'";

export function comparesValues(operator: string): boolean {
	return Object.hasOwn(COMPARISONS, operator);
}

/** The predicate of one comparison on `field`, whose DATA_TYPE is `type` (undefined: not known, read as text). */
export function comparisonPredicate(
	field: string,
	type: string | undefined,
	operator: string,
	values: readonly FilterValue[],
): Predicate {
	const quoted = `\`${field}\``;
	const kind = type?.toLowerCase() ?? '';
	const isRange = RANGE_OPERATORS.has(operator);
	const params = values.map((value) => operandOf(field, kind, operator, isRange, value));
	const sql =
		operator === 'in' || operator === 'not_in'
			? `${quoted} ${COMPARISONS[operator]} (${params.map(() => '?').join(',')})`
			: `${quoted} ${COMPARISONS[operator]} ?`;
	const guarded = isRange && !isTyped(kind) && typeof params[0] === 'number';
	return { sql: guarded ? `(${quoted} REGEXP ${BEGINS_WITH_NUMBER} AND ${sql})` : sql, params };
}

function isTemporal(kind: string): boolean {
	return kind === 'date' || DATETIME_TYPES.has(kind);
}

function isTyped(kind: string): boolean {
	return NUMERIC_TYPES.has(kind) || isTemporal(kind);
}

function operandOf(
	field: string,
	kind: string,
	operator: string,
	isRange: boolean,
	value: FilterValue,
): FilterValue {
	// A number (or null) was put there by the server, never by a query string.
	if (typeof value !== 'string') return value;
	if (NUMERIC_TYPES.has(kind)) return numericOperand(field, kind, isRange, value);
	if (isTemporal(kind)) return temporalOperand(field, kind, isRange ? operator : null, value);
	return isRange ? rangeOperand(value) : value;
}

const PLAIN_NUMBER = /^-?\d+(\.\d+)?$/;

/**
 * A range operand that is a plain number binds AS a number, so the comparison is
 * numeric even on a text column: publication columns often hold numbers as text
 * (`date_in` = '-150'), and compared as strings '-150' >= '-100' and '9' > '10'.
 * Anything else (an ISO date, a code) stays text and compares as text. Integers
 * past 2^53 stay text: a double would round them.
 */
function rangeOperand(value: string): string | number {
	if (!PLAIN_NUMBER.test(value)) return value;
	const number = Number(value);
	// SEC7-182: guard against +/-Infinity on 309+ digit numeric strings.
	if (!Number.isFinite(number)) return value;
	return Number.isInteger(number) && !Number.isSafeInteger(number) ? value : number;
}

const NUMBER_TEXT = /^\s*[-+]?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?\s*$/i;

function numericOperand(
	field: string,
	kind: string,
	isRange: boolean,
	value: string,
): string | number {
	const word = value.trim().toLowerCase();
	if (word === 'true') return 1;
	if (word === 'false') return 0;
	if (!NUMBER_TEXT.test(value)) {
		throw new ValidationError(
			`Filter on "${field}": the column is numeric (${kind}) and the value is not a number`,
		);
	}
	return isRange ? rangeOperand(value) : value;
}

/** `1936`, `1936-05`, `1936-05-01`, and a time after a whole date. */
const DATE_TEXT =
	/^(\d{1,4})(?:-(\d{2})(?:-(\d{2})(?:[ T](\d{2}:\d{2}(?::\d{2}(?:\.\d{1,6})?)?))?)?)?$/;

/** What a temporal operand names; an absent part is null. */
interface Period {
	readonly year: string;
	readonly month: string | null;
	readonly day: string | null;
	readonly time: string | null;
}

/** `rangeOperator` null: an equality, which needs a whole date. */
function temporalOperand(
	field: string,
	kind: string,
	rangeOperator: string | null,
	value: string,
): string {
	const period = periodOf(value.trim());
	if (period === null || (rangeOperator === null && period.day === null)) {
		const form = rangeOperator === null ? 'YYYY-MM-DD' : 'YYYY, YYYY-MM or YYYY-MM-DD';
		throw new ValidationError(
			`Filter on "${field}": the column is a ${kind} and the value is not one; expected ${form}, optionally with a time after a whole date`,
		);
	}
	const fromEnd = rangeOperator === 'gt' || rangeOperator === 'lte';
	return fromEnd ? periodEnd(period, DATETIME_TYPES.has(kind)) : periodStart(period);
}

function periodOf(text: string): Period | null {
	const match = DATE_TEXT.exec(text);
	if (match === null) return null;
	const [, year, month = null, day = null, time = null] = match as unknown as (
		| string
		| undefined
	)[] as [string, string, string?, string?, string?];
	const valid =
		Number(month ?? 0) <= 12 &&
		Number(day ?? 0) <= lastDay(Number(year), Number(month ?? 0)) &&
		isClock(time);
	return valid ? { year: year.padStart(4, '0'), month, day, time } : null;
}

function isClock(time: string | null): boolean {
	if (time === null) return true;
	const [hours, minutes, seconds = '0'] = time.split(':');
	return Number(hours) < 24 && Number(minutes) < 60 && Number(seconds) < 60;
}

/** The last day of a month; 31 for month 0 (a partial date's unknown month). */
function lastDay(year: number, month: number): number {
	if (month === 0) return 31;
	const date = new Date(0);
	date.setUTCFullYear(year, month, 0); // day 0 of the next month; setUTCFullYear takes years < 100 as is
	return date.getUTCDate();
}

/** Partial dates (`1936-00-00`) sort before every whole date of their year, so a period starts there. */
function periodStart({ year, month, day, time }: Period): string {
	return `${year}-${month ?? '00'}-${day ?? '00'}${time === null ? '' : ` ${time}`}`;
}

function periodEnd({ year, month, day, time }: Period, isDatetime: boolean): string {
	const endMonth = month ?? '12';
	const endDay = day ?? String(lastDay(Number(year), Number(endMonth)));
	const endTime = time ?? (isDatetime ? '23:59:59.999999' : null);
	return `${year}-${endMonth}-${endDay}${endTime === null ? '' : ` ${endTime}`}`;
}
