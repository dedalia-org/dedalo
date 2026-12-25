/**
 * Date-family fragment builder — component_date (matrix column 'date').
 *
 * PHP reference: core/component_date/trait.search_component_date.php +
 * trait.search_component_date_tm.php, with
 * component_date::get_final_search_range_seconds and
 * dd_date::convert_date_to_seconds (class.dd_date.php:1004).
 * Data shape: {"<tipo>": [{"start":{"year":…,"time":<abs seconds>}, "end":{…}}]}.
 *
 * TWO q shapes reach here (PHP extract_normalized_date_q):
 *   - OBJECT q — the date search widget sends its structured value as
 *     data.entries, e.g. `[{start:{year,month,day?}, id:1}]` (the synthetic UI
 *     `id` is ignored). PHP passes structured q straight through to the mode
 *     handlers, which read `->start` (or `->period` in 'period' mode). This is
 *     the COMMON case; an early builder only parsed plain text and silently
 *     DROPPED every object q, so every date search returned unfiltered results
 *     (no error). (2026-07-17)
 *   - PLAIN-TEXT q — the autocomplete picker sends the typed string to EVERY
 *     search field: a plain string is parsed as `[op][-]YYYY[-MM[-DD]]`; a
 *     string that is NOT A DATE DROPS the clause (return false), exactly like
 *     the live oracle (probed: date-clause q 'roma' → the clause contributes
 *     nothing to its $and group). With an explicit q_operator it is refused
 *     (search/leaf_law.ts): the caller claimed a date. Without the drop, an $and of [text-field,
 *     date-field] free-text clauses zeroes out and the picker shows nothing. A
 *     string that SPELLS a comparison it cannot be (`>=1936-13`, `=>200`) is
 *     refused, never dropped (P3-8 — parsePlainTextDate).
 *
 * TABLE ROUTING (PHP dispatch_date_mode_sql): the matrix_time_machine and
 * matrix_activity tables carry a dedicated `timestamp` timestamptz column, and
 * PHP routes their date searches to search_component_date_tm — SARGable
 * half-open `"timestamp"` ranges (>= start AND < exclusive_end), NEVER an
 * equality on a computed second. Ordinary sections stay on the JSONB path.
 * matrix_activity rows are stamped to second precision, so the old JSONB
 * `@.start.time == <day-boundary>` equality matched nothing — that is why
 * "When" search in section Activity (dd542) never filtered.
 *
 * MODE ROUTING on ordinary tables (PHP dispatch_date_mode_sql, restored
 * 2026-08-09 — audits/2026-08_oh1_beta §5.5). The ontology node's `date_mode`
 * property selects the handler; the builder receives it as
 * `BuilderContext.dateMode` (conform.ts reads it, PHP get_date_search_context
 * reads the same property). 'date'/'range' → interval overlap (a range
 * reads its typed `end` too, RDA-040), 'period' → a comparison on the `period` container, 'time' → clock window, 'date_time' →
 * start-only window. An UNHANDLED mode THROWS: PHP logged an ERROR and emitted
 * no sentence at all — a silent empty result, the exact failure class this
 * change closes (ledgered: WC-2026-08-09-date-search-uncovered-mode-throws,
 * which also records why the comparison ordinal is always DERIVED here).
 *
 * PARTIAL DATES ARE PERIODS, NOT INSTANTS. A typed `1628` covers the WHOLE of
 * 1628, so equality is an OVERLAP against `[time, final_range]` and the
 * directional operators pick the boundary the question implies (PHP
 * resolve_date_mode_date_range_sql). Before this was ported the ordinary branch
 * emitted a single `start.time == <first second of the period>` predicate, so a
 * year-only search matched only records stamped on 1 January: 0 of 29 matching
 * `oh1` records on the live install, with no error.
 *
 * DERIVED TIMES ONLY. PHP's extract_time_from_q trusts the CLIENT's
 * precomputed `time` field when present; we always recompute it from the
 * y/m/d/h/m/s components. Times are inlined into a jsonpath literal (jsonpath
 * forbids binds), so nothing there may come from raw client input. For a
 * well-formed widget value the two are identical — the widget runs the same
 * dd_date arithmetic. The time-machine range bounds DO travel as bound `_Q_`
 * params (a plain `"timestamp"` column comparison, not jsonpath).
 */

import { type DdDate, ddDateRefusal, ddDateToSeconds } from '../../concepts/dd_date_time.ts';
import { isObjectLike } from '../../concepts/guards.ts';
import { DedaloError } from '../../errors/dedalo_error.ts';
import type { BuilderContext, BuilderResult, Classified } from './types.ts';
import { extractNormalizedQ, fragment, TIME_MACHINE_TABLES, unboxedQ } from './types.ts';

/** PHP get_date_search_context: `$properties->date_mode ?? 'date'`. */
const DEFAULT_DATE_MODE = 'date';

/**
 * A normalized date value: op prefix + the dd_date components that were
 * actually supplied. `null` means ABSENT (PHP dd_date's unset field), which is
 * distinct from 0 — midnight is `hour: 0`, no hour at all is `hour: null`, and
 * get_final_search_range_seconds branches on exactly that distinction.
 */
export interface NormalizedDate {
	op: string;
	year: number | null;
	month: number | null;
	day: number | null;
	hour: number | null;
	minute: number | null;
	second: number | null;
}

/** One half-open boundary comparison against a date column (`col cmp bound`). */
export interface DateBoundary {
	cmp: '>=' | '<';
	/** A `YYYY-MM-DD` date, or with a typed clock a `YYYY-MM-DD HH:MM:SS` moment. */
	bound: string;
	/** The SQL type the caller casts the bound to. */
	cast: 'date' | 'timestamp';
}

/** The comparison operators the date family accepts (PHP's own switch arms). */
const COMPARISON_OPERATORS: ReadonlySet<string> = new Set(['', '=', '<', '>', '<=', '>=']);

/**
 * The searched value on the scale the save door stamps as `time`
 * (concepts/dd_date_time.ts ddDateToSeconds — the ONE formula, RDA-038): an
 * ordinal of the virtual calendar, NOT a unix timestamp. Absent fields count as 0.
 */
function convertDateToSeconds(date: NormalizedDate): number {
	return ddDateToSeconds({
		year: date.year ?? 0,
		month: date.month ?? 0,
		day: date.day ?? 0,
		hour: date.hour ?? 0,
		minute: date.minute ?? 0,
		second: date.second ?? 0,
	});
}

/** The end of the clock period a value names; null when it names none, or beside a date with no day. */
function clockRangeEnd(date: NormalizedDate): number | null {
	if (date.year !== null && date.day === null) return null;
	if (date.second !== null) return convertDateToSeconds(date);
	if (date.minute !== null) return convertDateToSeconds({ ...date, second: 59 });
	if (date.hour !== null) return convertDateToSeconds({ ...date, minute: 59, second: 59 });
	return null;
}

/**
 * The INCLUSIVE upper bound of the period a partial date covers, by its finest SET
 * field (RDA-658: PHP let the calendar block overwrite the clock's, so `14:30` of a
 * day ran to 14:29:59 of the next).
 *
 * Clock: the finest UNSET field is filled with its maximum (minute set, second
 * unset → :59; hour set, minute unset → :59:59); a set second is already exact.
 * Calendar: advance the least-significant SET field by one and subtract a
 * second, so `1628` → last second of 1628, `1628-06` → last second of June.
 *
 * The virtual calendar makes the rollovers fall out for free: month 12 + 1 = 13
 * decrements to index 12 = 372 days = exactly one virtual year.
 */
function finalSearchRangeSeconds(date: NormalizedDate): number {
	const clock = clockRangeEnd(date);
	if (clock !== null) return clock;
	if (date.day !== null) return convertDateToSeconds({ ...date, day: date.day + 1 }) - 1;
	if (date.month !== null) return convertDateToSeconds({ ...date, month: date.month + 1 }) - 1;
	if (date.year !== null) return convertDateToSeconds({ ...date, year: date.year + 1 }) - 1;
	return 0;
}

/** Coerce an arbitrary q field to a finite integer, or null when unusable. */
function toInt(value: unknown): number | null {
	if (typeof value === 'number') return Number.isSafeInteger(value) ? value : null;
	if (typeof value === 'string' && /^-?[0-9]+$/.test(value.trim())) {
		// A 400-digit string parses to Infinity (RCX-280): not an integer at all.
		const parsed = Number.parseInt(value, 10);
		return Number.isSafeInteger(parsed) ? parsed : null;
	}
	return null;
}

/**
 * The reach of a searched year — the plain-text spelling's own (10 digits,
 * parsePlainTextDate), signed. The year is INLINED into a jsonpath literal
 * (jsonpathFragment), so it must stay a plain finite number: past this it is
 * refused (search.invalid_sqo), never rendered as `Infinity` (RCX-280).
 */
const MAX_SEARCH_YEAR = 9_999_999_999;

/** An object-q year: absent → null; outside ±MAX_SEARCH_YEAR or not an integer → refused. */
function searchYear(value: unknown): number | null {
	if (value === undefined || value === null || value === '') return null;
	const year = toInt(value);
	if (year === null || Math.abs(year) > MAX_SEARCH_YEAR) {
		throw new DedaloError('search.invalid_sqo', {
			message: `date search: year ${JSON.stringify(value)?.slice(0, 40)} is not an integer within ±${MAX_SEARCH_YEAR}`,
			publicMessage: `A date search year must be an integer within ±${MAX_SEARCH_YEAR}`,
		});
	}
	return year;
}

/** Accept an integer only inside `[min, max]`; anything else is ABSENT (null). */
function bounded(value: unknown, min: number, max: number): number | null {
	const parsed = toInt(value);
	if (parsed === null || parsed < min || parsed > max) return null;
	return parsed;
}

const EMPTY_DATE: NormalizedDate = {
	op: '',
	year: null,
	month: null,
	day: null,
	hour: null,
	minute: null,
	second: null,
};

/**
 * The plain-text date grammar, parsed EXPLICITLY in three parts (P3-8):
 *
 *   [op] [sign] YYYY [-MM [-DD]]
 *
 * - `op`   — a run of operator characters (`<>=!`), whitespace after it
 *            tolerated; only one of COMPARISON_OPERATORS makes a date
 *            comparison (`==`, `!=`, `!!`… are TEXT operators, builder_string).
 * - `sign` — a '-' right before the digits is the year's SIGN (dd_date years
 *            are signed: '-200' is 200 BCE, '>=-200' from it on).
 * - date   — up to 10 year digits, then an optional 1-2 digit month and, only
 *            inside a month, a 1-2 digit day (PHP nests the day in the month:
 *            '1936--05' is no date). A trailing '-' after a component is
 *            tolerated, and so is a lone '0' month or day (the picker searches on
 *            every keystroke while the operator types '1936-05').
 *
 * The old single regex took the op and the sign as ONE `\W{1,2}` capture, so a
 * two-character operator followed by a sign (`>=-200`, `<=-200`) did not match
 * and the BCE filter was dropped silently.
 */
const PLAIN_TEXT_DATE =
	/^([<>=!]+)?\s*(-)?([0-9]{1,10})(?:-(?:([0-9]{1,2})(?:-([0-9]{1,2})?)?)?)?$/;

/**
 * Text that CLAIMS a date comparison: an ORDERING operator (`<`, `>`, `<=`, `>=`),
 * then nothing but a (signed) run of date characters. Text operators — `=` (the
 * string builder's 'equal'), `==`, `!=` — and operator-then-words text
 * (`>5 items`) claim nothing: they are aimed at the picker's OTHER fields
 * (RCZ-100), so `=2004-15-3` (an exact inventory number) drops here.
 */
const COMPARISON_CLAIM = /^[<>]=?\s*-?[0-9][0-9-]*$/;

/**
 * PHP extract_normalized_date_q plain-text branch (trait.search_component_date.php:147-163),
 * parsed explicitly (PLAIN_TEXT_DATE). Returns op + coarse components; null when
 * the text is NOT A DATE; THROWS when the text claims a comparison it cannot be.
 *
 * Two kinds of text, decided by whether the text CLAIMS a date comparison
 * (COMPARISON_CLAIM):
 *
 * - NO CLAIM, not a date → null, the clause drops (RCZ-100, owner ruling
 *   2026-12-17): the picker sends its typed text to every field, so 'roma',
 *   '#12' (an inventory number), "'98", '(1936', '--200', '==2004' and
 *   '=2004-15-3' (text operators), '>5 items' and '2004-15-3' (an inventory
 *   number, not a month 15)
 *   are free text aimed at OTHER fields and contribute nothing here. A digits-only
 *   text whose month/day is out of range is not a date either — it no longer
 *   narrows to its year.
 * - A CLAIM it cannot honour → `search.invalid_sqo`, loudly, never dropped: a
 *   month/day out of range (`>=1936-13`), a day without a month (`>=1936--05`),
 *   a range (`>=1936-1940`). The operator typed a date comparison; dropping it
 *   would answer an unfiltered result as if it were filtered.
 *
 * An explicit q_operator is checked by buildDateFragment, after this parse.
 */
function parsePlainTextDate(q: string): NormalizedDate | null {
	const text = q.trim();
	const match = PLAIN_TEXT_DATE.exec(text);
	if (match === null) return notADate(text, 'it is not [op][-]YYYY[-MM[-DD]]');
	const op = match[1] ?? '';
	if (!COMPARISON_OPERATORS.has(op)) return null;
	const monthDay = monthAndDay(match[4], match[5]);
	if (monthDay === null) return notADate(text, 'its month must be 1-12 and its day 1-31');
	const year = Number.parseInt(match[3] as string, 10);
	return { ...EMPTY_DATE, op, year: match[2] === '-' ? -year : year, ...monthDay };
}

/** Text that is no date: null (the clause drops) — unless it CLAIMED a comparison: refused. */
function notADate(text: string, why: string): null {
	if (COMPARISON_CLAIM.test(text)) refusePlainTextDate(text, why);
	return null;
}

/**
 * The month and day captures, each absent (null) or in range — null when either
 * is present but out of range, or when a day stands without a month (a lone '0'
 * month is a month still being typed: absent, so it carries no day either).
 */
function monthAndDay(
	rawMonth: string | undefined,
	rawDay: string | undefined,
): { month: number | null; day: number | null } | null {
	const month = optionalComponent(rawMonth, 1, 12);
	const day = optionalComponent(rawDay, 1, 31);
	if (month === undefined || day === undefined) return null;
	if (month === null && day !== null) return null;
	return { month, day };
}

/**
 * An optional numeric capture: absent or a lone '0' (still being typed) → null;
 * inside `[min, max]` → the number; else undefined.
 */
function optionalComponent(
	raw: string | undefined,
	min: number,
	max: number,
): number | null | undefined {
	if (raw === undefined || raw === '0') return null;
	return bounded(raw, min, max) ?? undefined;
}

/** A plain-text date that claims a comparison it cannot be: refused (P3-8). */
function refusePlainTextDate(text: string, why: string): never {
	throw new DedaloError('search.invalid_sqo', {
		message: `date search: ${JSON.stringify(text.slice(0, 40))} claims a date comparison but ${why}`,
		publicMessage: 'A date comparison must read [op][-]YYYY[-MM[-DD]], e.g. >=-200 or <=1936-05',
	});
}

/** The dd_date containers a structured q may carry. */
const DATE_CONTAINERS = ['start', 'end', 'period'] as const;

/** Refuse a structured date value the active mode cannot apply — never dropped. */
function refuseStructuredDate(why: string): never {
	throw new DedaloError('search.invalid_sqo', {
		message: `date search: ${why}`,
		publicMessage: `The date search value cannot be applied: ${why}`,
	});
}

/** An optional structured field: absent (null, '') → null; an integer in range → it; else refused. */
function dateField(name: string, value: unknown, min: number, max: number): number | null {
	if (value === undefined || value === null || value === '') return null;
	const parsed = bounded(value, min, max);
	if (parsed === null) refuseStructuredDate(`its ${name} must be an integer from ${min} to ${max}`);
	return parsed;
}

/** {@link dateField} for a 1-based field, where 0 is dd_date's "not set". */
function calendarField(name: string, value: unknown, max: number): number | null {
	return toInt(value) === 0 ? null : dateField(name, value, 1, max);
}

/** Does any field of a normalized date carry a value (a clock-only one is usable)? */
function isUsable(date: NormalizedDate): boolean {
	return [date.year, date.month, date.day, date.hour, date.minute, date.second].some(
		(field) => field !== null,
	);
}

/** One CALENDAR container (`start` / `end`): month 1-12, day 1-31 inside a month. */
function calendarDate(container: Record<string, unknown>): NormalizedDate {
	const month = calendarField('month', container.month, 12);
	const day = calendarField('day', container.day, 31);
	if (month === null && day !== null) refuseStructuredDate('a day needs its month');
	return {
		op: typeof container.op === 'string' ? container.op.trim() : '',
		year: searchYear(container.year),
		month,
		day,
		hour: dateField('hour', container.hour, 0, 23),
		minute: dateField('minute', container.minute, 0, 59),
		second: dateField('second', container.second, 0, 59),
	};
}

/**
 * The `period` container: a DURATION, so its fields are independent integers with
 * no calendar bound (18 months; 10 days alone) — exactly what the save door stores
 * and stamps (concepts/dd_date_time.ts ddDateRefusal / ddDateToSeconds, RDA-038).
 */
function durationDate(container: Record<string, unknown>): NormalizedDate {
	const field = (name: keyof DdDate): number | null => {
		const value = container[name];
		if (value === undefined || value === null || value === '') return null;
		const parsed = toInt(value);
		if (parsed === null) refuseStructuredDate(`its ${name} must be an integer`);
		return parsed;
	};
	const date: NormalizedDate = {
		op: typeof container.op === 'string' ? container.op.trim() : '',
		year: field('year'),
		month: field('month'),
		day: field('day'),
		hour: field('hour'),
		minute: field('minute'),
		second: field('second'),
	};
	const why = ddDateRefusal({ ...date });
	return why === null ? date : refuseStructuredDate(why);
}

/** The value one container of a structured q carries, or null when it carries none. */
function containerDate(q: Record<string, unknown>, field: string): NormalizedDate | null {
	const container = q[field];
	if (!isObjectLike(container)) return null;
	const read = field === 'period' ? durationDate : calendarDate;
	const date = read(container as Record<string, unknown>);
	return isUsable(date) ? date : null;
}

/**
 * PHP extract_normalized_date_q object branch: the structured widget value, read
 * from the ONE container the mode compares ('start', or 'period'); a bare
 * `{year,month,day}` object is accepted too for robustness. A value in a container
 * the mode does not read is refused (RDA-040), and so is an object that holds
 * something this cannot read as a date (a locator, a text in `start`). Null when it
 * holds nothing — a clock-only value (`{hour:14}`, date_mode 'time') is one.
 */
function parseObjectDate(q: Record<string, unknown>, field: string): NormalizedDate | null {
	const stray = DATE_CONTAINERS.find((name) => name !== field && containerDate(q, name) !== null);
	if (stray !== undefined) {
		refuseStructuredDate(`this field has no '${stray}' date`);
	}
	const bare = field === 'start' && !isObjectLike(q[field]);
	const date = bare ? containerDate({ start: q }, 'start') : containerDate(q, field);
	if (date === null && holdsContent(q))
		refuseStructuredDate('it holds no date this field can read');
	return date;
}

/** Keys of a stored or widget date that say nothing by themselves. */
const SILENT_DATE_KEYS: ReadonlySet<string> = new Set(['id', 'op', 'lang']);

/** Does a structured value hold anything but blanks, zeros and its housekeeping keys? */
function holdsContent(value: unknown): boolean {
	if (isObjectLike(value)) {
		return Object.entries(value).some(
			([key, entry]) => !SILENT_DATE_KEYS.has(key) && holdsContent(entry),
		);
	}
	return !['', '0', 'false', 'null', 'undefined'].includes(String(value).trim());
}

/**
 * Normalize the raw q payload to a coarse date (PHP extract_normalized_date_q):
 * unwrap a single-element array, then dispatch on object vs plain-text. Returns
 * null when q is absent or not date-shaped (the caller then drops the clause).
 * `field` names the container the active date_mode reads ('start' everywhere
 * except 'period').
 */
export function normalizeDateQ(rawQ: unknown, field = 'start'): NormalizedDate | null {
	const value = unboxedQ(rawQ);
	if (value === undefined || value === null) return null;
	if (typeof value === 'object') {
		return parseObjectDate(value as Record<string, unknown>, field);
	}
	// A plain string only ever spells a CALENDAR date; a duration has no
	// plain-text spelling (the 'period' widget is a numeric year/month/day
	// triple). PHP parsed the text into `->start` anyway, then read the absent
	// `->period` and emitted `period.time == 0` — a clause matching nothing,
	// which zeroes out the picker's $and over [text-field, period-field]. We
	// DROP it instead, the same contract as any other unparseable date q
	// (probed on the live oracle: 'roma' contributes nothing to its $and).
	return field === 'start' ? parsePlainTextDate(String(value)) : null;
}

/** Map a Dédalo comparison operator to its jsonpath twin. */
function toJsonpathOperator(operator: string): string {
	return operator === '=' || operator === '' ? '==' : operator;
}

/** Two-digit zero-pad for a month/day component. */
function pad2(value: number): string {
	return String(value).padStart(2, '0');
}

/** The proleptic Gregorian leap rule (Postgres' `date` calendar). */
function isLeapYear(year: number): boolean {
	return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

const THIRTY_DAY_MONTHS: ReadonlySet<number> = new Set([4, 6, 9, 11]);

/** Days in `month` (1-12) of `year`. */
function daysInMonth(year: number, month: number): number {
	if (month === 2) return isLeapYear(year) ? 29 : 28;
	return THIRTY_DAY_MONTHS.has(month) ? 30 : 31;
}

/**
 * The day after a VALID Y/M/D date, by INTEGER calendar arithmetic (RCY-153):
 * a JS Date ends at year 275760, so a day-precision year past it rendered
 * '0NaN-NaN-NaN'; the timestamp domain runs to 5874896. (And never Date.UTC:
 * it maps years 0-99 to 1900-1999 — RCX-283.)
 */
function nextDay(year: number, month: number, day: number): string {
	if (day < daysInMonth(year, month)) return `${pad4(year)}-${pad2(month)}-${pad2(day + 1)}`;
	if (month < 12) return `${pad4(year)}-${pad2(month + 1)}-01`;
	return `${pad4(year + 1)}-01-01`;
}

/**
 * A day the month does not have (2025-02-30, 2025-04-31) names no date: refused
 * (RCY-129) — rendered, its `::date` literal 22008'd the whole list.
 */
function assertDayInMonth(year: number, month: number, day: number): void {
	if (day <= daysInMonth(year, month)) return;
	throw new DedaloError('search.invalid_sqo', {
		message: `date search: ${pad4(year)}-${pad2(month)} has no day ${day}`,
		publicMessage: 'A Time Machine / Activity date must name a day its month has',
	});
}

/**
 * A `::date` literal's year, zero-padded to 4 digits: Postgres reads a
 * 1-2 digit year as 19xx/20xx ('25-03-01' → 2025).
 */
function pad4(year: number): string {
	return String(year).padStart(4, '0');
}

/**
 * The years a `timestamp`-column bound may name (RCX-283): Postgres' date
 * domain ends at 5874897 AD (the period's upper bound is year + 1), and a
 * Time Machine / Activity row is never stamped before year 1 — a year outside
 * is refused (search.invalid_sqo), never rendered into a literal that 22008s /
 * 22007s the whole list.
 */
const TIMESTAMP_MIN_YEAR = 1;
const TIMESTAMP_MAX_YEAR = 5_874_896;

function assertTimestampYear(year: number): void {
	if (year >= TIMESTAMP_MIN_YEAR && year <= TIMESTAMP_MAX_YEAR) return;
	throw new DedaloError('search.invalid_sqo', {
		message: `date search: year ${year} is outside the timestamp domain ${TIMESTAMP_MIN_YEAR}..${TIMESTAMP_MAX_YEAR}`,
		publicMessage: `A Time Machine / Activity date year must be within ${TIMESTAMP_MIN_YEAR}..${TIMESTAMP_MAX_YEAR}`,
	});
}

/**
 * The `[lower, upper)` date boundaries the typed value covers — a whole year,
 * month, or single day (PHP resolve_date_mode_date_sql_tm builds exactly these).
 * The year is a REQUIRED parameter, not read off NormalizedDate: a yearless q
 * has no `timestamp`-column expression at all, and taking `year: number` makes
 * that impossible to forget at a call site (the only caller is
 * timeMachineDatePredicates, which decides the yearless case once, for both
 * consumers).
 */
function periodBounds(
	year: number,
	month: number | null,
	day: number | null,
): { lower: string; upper: string } {
	assertTimestampYear(year);
	const y = pad4(year);
	const next = pad4(year + 1);
	if (month === null) {
		// Year only: [YYYY-01-01, (YYYY+1)-01-01)
		return { lower: `${y}-01-01`, upper: `${next}-01-01` };
	}
	if (day === null) {
		// Year+month: [YYYY-MM-01, next-month-01)
		return {
			lower: `${y}-${pad2(month)}-01`,
			upper: month === 12 ? `${next}-01-01` : `${y}-${pad2(month + 1)}-01`,
		};
	}
	// Full date: [YYYY-MM-DD, +1 day)
	assertDayInMonth(year, month, day);
	return {
		lower: `${y}-${pad2(month)}-${pad2(day)}`,
		upper: nextDay(year, month, day),
	};
}

/** One bound pair of a period, and what it is cast to. */
interface PeriodBounds {
	lower: string;
	upper: string;
	cast: DateBoundary['cast'];
}

/**
 * The bounds of the clock period a full date names (`14:30` is that minute, `14` that
 * hour — RDA-658's rule, RDA-1608), or null when it names none. The whole-day bounds are
 * asked first: they validate the date and give the day after it.
 */
function clockBounds(
	date: NormalizedDate,
	day: { lower: string; upper: string },
): PeriodBounds | null {
	if (date.day === null || clockRangeEnd(date) === null) return null;
	const start = (date.hour ?? 0) * 3600 + (date.minute ?? 0) * 60 + (date.second ?? 0);
	const end = start + clockPeriodSeconds(date);
	return {
		lower: `${day.lower} ${clockText(start)}`,
		upper: end >= 86_400 ? `${day.upper} 00:00:00` : `${day.lower} ${clockText(end)}`,
		cast: 'timestamp',
	};
}

/** The length of the clock period: a second, a minute or an hour, by the finest typed field. */
function clockPeriodSeconds(date: NormalizedDate): number {
	if (date.second !== null) return 1;
	return date.minute !== null ? 60 : 3600;
}

/** `HH:MM:SS` of a second of the day. */
function clockText(seconds: number): string {
	return [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60]
		.map(pad2)
		.join(':');
}

/** The `[lower, upper)` bounds of the period the typed value covers, clock included. */
function typedBounds(year: number, date: NormalizedDate): PeriodBounds {
	const day = periodBounds(year, date.month, date.day);
	return clockBounds(date, day) ?? { ...day, cast: 'date' };
}

/**
 * The SARGable `timestamp`-column comparison(s) a `(date, operator)` implies —
 * the SINGLE source of truth shared by the standard date builder (matrix_activity
 * / matrix_time_machine, `_Q_`-token fragments) and the Time Machine read path
 * (resolve/tm_filter.ts, `$N` params). A partial date compares as a WHOLE span:
 *
 *   '=' / ''  →  >= lower AND < upper   (inside the period)
 *   '>'       →  >= upper               (strictly after the whole period)
 *   '>='      →  >= lower               (at or after the period start)
 *   '<'       →  <  lower               (before the period starts)
 *   '<='      →  <  upper               (at or before the period end)
 *
 * FUNCTIONALITY-OVER-PARITY (2026-07-17): PHP's `_tm` handler left directional
 * operators unimplemented — its switch collapsed every operator to the '=' range,
 * so `>`/`<` silently behaved like `=`. We implement them (WC-036).
 *
 * YEARLESS q → `null` (DROP THE CLAUSE), the ONE place that decision is taken.
 * A clock-only value (`{hour:14}`, date_mode 'time') has no expression on a
 * timestamptz column: there is no calendar span to bound. PHP fell through to
 * its "full date" branch and built `get_dd_timestamp("Y-m-d")` off an unset
 * year — the literal `'0000-06-00'`, which Postgres rejects, so the whole
 * search 500'd. Dropping the clause is the date family's established contract
 * for a q this column cannot express (the same contract as an unparseable
 * plain-text q), and returning null rather than throwing keeps BOTH consumers
 * — this file's TM branch and resolve/tm_filter.ts — on it by construction.
 * The caller must not substitute a bound of its own.
 */
export function timeMachineDatePredicates(
	date: NormalizedDate,
	operator: string,
): DateBoundary[] | null {
	if (date.year === null) return null;
	const { lower, upper, cast } = typedBounds(date.year, date);
	switch (operator) {
		case '>':
			return [{ cmp: '>=', bound: upper, cast }];
		case '>=':
			return [{ cmp: '>=', bound: lower, cast }];
		case '<':
			return [{ cmp: '<', bound: lower, cast }];
		case '<=':
			return [{ cmp: '<', bound: upper, cast }];
		default:
			// '=' / '' — inside the period.
			return [
				{ cmp: '>=', bound: lower, cast },
				{ cmp: '<', bound: upper, cast },
			];
	}
}

function buildTimeMachineDateFragment(
	date: NormalizedDate,
	operator: string,
	context: BuilderContext,
): BuilderResult {
	const column = `${context.alias}."timestamp"`;
	const predicates = timeMachineDatePredicates(date, operator);
	// Yearless q: not addressable on a timestamp column — drop the clause.
	if (predicates === null) return false;
	const tokens: Record<string, unknown> = {};
	const parts = predicates.map((predicate, index) => {
		const token = `_Q${index + 1}_`;
		tokens[token] = predicate.bound;
		return `${column} ${predicate.cmp} ${token}::${predicate.cast}`;
	});
	const sentence = parts.length > 1 ? `(${parts.join(' AND ')})` : (parts[0] as string);
	return fragment(sentence, tokens);
}

/** `<alias>.<column> @? '$.<tipo>[*] ? (<predicate>)'` — the PHP sentence shape. */
function jsonpathFragment(context: BuilderContext, predicate: string): BuilderResult {
	return fragment(`${context.alias}.${context.column} @? '$.${context.tipo}[*] ? (${predicate})'`);
}

/**
 * PHP resolve_date_mode_date_range_sql — date_mode 'date' and 'range'.
 *
 *   '<' / '>='  → threshold on the period START (the typed moment).
 *   '>' / '<='  → threshold on the period END, so `> 1930` excludes records
 *                 that started DURING 1930.
 *   '=' / other → INTERVAL OVERLAP: a stored span whose [start, end] brackets
 *                 the typed moment, OR a start falling anywhere inside the
 *                 typed period (the branch that carries single-container
 *                 'date' records, which have no `end`).
 */
function buildDateRangeFragment(
	date: NormalizedDate,
	operator: string,
	context: BuilderContext,
): BuilderResult {
	const time = convertDateToSeconds(date);
	if (operator === '<' || operator === '>=') {
		return jsonpathFragment(context, `@.start.time ${operator} ${time}`);
	}
	if (operator === '>' || operator === '<=') {
		return jsonpathFragment(context, `@.start.time ${operator} ${finalSearchRangeSeconds(date)}`);
	}
	const final = finalSearchRangeSeconds(date);
	return jsonpathFragment(
		context,
		`(@.start.time <= ${time} && @.end.time >= ${time})` +
			` || (@.start.time >= ${time} && @.start.time <= ${final})`,
	);
}

/** The `end` value a structured date_mode 'range' q carries, or null. */
function typedRangeEnd(rawQ: unknown): NormalizedDate | null {
	const value = unboxedQ(rawQ);
	return isObjectLike(value) ? containerDate(value, 'end') : null;
}

/**
 * date_mode 'range' with a typed END (RDA-040; the widget draws two inputs). It was
 * ignored beside a start, and alone it dropped the leaf.
 *
 *   start + end → the stored span OVERLAPS [typed start, last second of typed end];
 *   end alone   → an upper bound: the span starts no later than that second;
 *   end alone + `<` `<=` `>` `>=` → that comparison on the stored END.
 *
 * A stored item with no `end` is the instant it starts; one with only an `end`, the
 * instant it ends. One comparison operator over TWO dates has no reading: refused.
 */
function buildRangeEndFragment(
	start: NormalizedDate | null,
	end: NormalizedDate,
	operator: string,
	context: BuilderContext,
): BuilderResult {
	const until = finalSearchRangeSeconds(end);
	const equality = operator === '==';
	if (start !== null) {
		if (!equality) refuseStructuredDate(`'${operator}' compares with one date, not with a range`);
		const from = convertDateToSeconds(start);
		return jsonpathFragment(
			context,
			`(@.start.time <= ${until} && (@.start.time >= ${from} || @.end.time >= ${from}))` +
				` || (!(exists (@.start.time)) && @.end.time >= ${from} && @.end.time <= ${until})`,
		);
	}
	if (equality) {
		return jsonpathFragment(
			context,
			`@.start.time <= ${until} || (!(exists (@.start.time)) && @.end.time <= ${until})`,
		);
	}
	const bound = operator === '<' || operator === '>=' ? convertDateToSeconds(end) : until;
	return jsonpathFragment(context, `@.end.time ${operator} ${bound}`);
}

/**
 * date_mode 'period' (durations: "2 years, 3 months"), in the `period` container.
 * A duration is one number of seconds, so every operator the box offers compares it
 * (PHP answered equality whatever the operator — a `>` silently read as `=`).
 */
function buildPeriodFragment(
	date: NormalizedDate,
	operator: string,
	context: BuilderContext,
): BuilderResult {
	return jsonpathFragment(context, `@.period.time ${operator} ${convertDateToSeconds(date)}`);
}

/**
 * PHP resolve_date_mode_time_sql — date_mode 'time' (clock-only values).
 * '=' is a window over the typed precision ('14' covers 14:00:00–14:59:59);
 * every other operator compares the exact typed second.
 */
function buildTimeFragment(
	date: NormalizedDate,
	operator: string,
	context: BuilderContext,
): BuilderResult {
	const time = convertDateToSeconds(date);
	if (operator === '==') {
		return jsonpathFragment(
			context,
			`@.start.time >= ${time} && @.start.time <= ${finalSearchRangeSeconds(date)}`,
		);
	}
	return jsonpathFragment(context, `@.start.time ${operator} ${time}`);
}

/**
 * PHP resolve_date_mode_date_time_sql — date_mode 'date_time'. Same boundary
 * choice as 'date'/'range', but the '=' case is a plain window on start.time:
 * a date_time value has no `end` container, so there is no overlap to test.
 */
function buildDateTimeFragment(
	date: NormalizedDate,
	operator: string,
	context: BuilderContext,
): BuilderResult {
	const time = convertDateToSeconds(date);
	const final = finalSearchRangeSeconds(date);
	if (operator === '<' || operator === '>=') {
		return jsonpathFragment(context, `@.start.time ${operator} ${time}`);
	}
	if (operator === '>' || operator === '<=') {
		return jsonpathFragment(context, `@.start.time ${operator} ${final}`);
	}
	return jsonpathFragment(context, `@.start.time >= ${time} && @.start.time <= ${final}`);
}

/** The dd_date fields a stored date is written at, coarse to fine. */
const DATE_FIELDS = ['year', 'month', 'day', 'hour', 'minute', 'second'] as const;

/**
 * `==` — the SAME date at the SAME precision: every field asked is stored with that
 * value and no field left out is stored (0 is dd_date's "not set"), nor an `end`. `=`
 * asks what falls inside the period, so `= 1936` finds 1936-05-03; `== 1936` does not.
 * The find-or-create door needs it: a year is not a day of that year.
 */
function buildSameDateFragment(
	date: NormalizedDate,
	container: string,
	context: BuilderContext,
): BuilderResult {
	if (date.op !== '' && date.op !== '==') {
		refuseStructuredDate(`'${date.op}' cannot stand beside '=='`);
	}
	const clauses = DATE_FIELDS.map((field) => {
		const stored = `@.${container}.${field}`;
		const asked = date[field];
		return asked === null || asked === 0
			? `!(exists (${stored} ? (@ != 0 && @ != null)))`
			: `${stored} == ${asked}`;
	});
	if (container === 'start') clauses.push('!(exists (@.end.year ? (@ != null)))');
	return jsonpathFragment(context, clauses.join(' && '));
}

/** The one parsed operator of a date leaf (the value's own op is read later). */
export type DateOp = 'empty' | 'notEmpty' | 'value';

/** The existence operator a q IS (`*`, `!*`), else ''. */
function gluedExistence(rawQ: unknown): string {
	const text = extractNormalizedQ(rawQ)?.trim();
	return text === '*' || text === '!*' ? text : '';
}

/**
 * THE date-family classifier (see builder_string classifyString — same law).
 * Polarity: '!*' neg(twin '*'); everything else pos (a '!=' date is refused
 * by the builder as uncovered scope, on either depth).
 */
export function classifyDate(rawQ: unknown, qOperator: string | null): Classified<DateOp> {
	// `*` / `!*` ask the same question typed in the value box (every text family
	// reads them there): never "text that is no date", which drops (RDA-031).
	const operator = (qOperator ?? '') === '' ? gluedExistence(rawQ) : qOperator;
	if (operator === '!*') return { kind: 'neg', op: 'empty', twin: { q: null, qOperator: '*' } };
	if (operator === '*') return { kind: 'pos', op: 'notEmpty' };
	return { kind: 'pos', op: 'value' };
}

/** The comparison a date leaf asks: its own op prefix or q_operator, never two different ones; an operator no date compares with is refused. */
export function dateComparison(date: NormalizedDate, operator: string): string {
	if (date.op !== '' && operator !== '' && date.op !== operator) {
		refuseStructuredDate(`it holds two operators, '${operator}' and '${date.op}'`);
	}
	const effective = date.op !== '' ? date.op : operator;
	if (COMPARISON_OPERATORS.has(effective)) return effective;
	throw new DedaloError('engine.uncovered_scope', {
		message: `search builder_date: operator '${effective}' not implemented yet (uncovered scope)`,
		coordinates: { operator: effective },
	});
}

/**
 * `*` / `!*` (PHP resolve_common_date_operators / _tm). The time-machine variant
 * tests the dedicated `timestamp` column; a record with no date at all (a NULL
 * column) is empty too.
 */
function buildExistenceFragment(
	op: 'empty' | 'notEmpty',
	isTimeMachine: boolean,
	context: BuilderContext,
): BuilderResult {
	if (isTimeMachine) {
		return fragment(`${context.alias}."timestamp" IS ${op === 'empty' ? '' : 'NOT '}NULL`);
	}
	const column = `${context.alias}.${context.column}`;
	const holdsOne = `(${column} @? '$.${context.tipo}[*]')`;
	return fragment(op === 'empty' ? `(${column} IS NULL OR NOT ${holdsOne})` : holdsOne);
}

/** A 'range' q that carries an `end`: its start (if any), its comparison, its clause. */
function buildTypedRangeFragment(
	rawQ: unknown,
	end: NormalizedDate,
	operator: string,
	context: BuilderContext,
): BuilderResult {
	const { end: _read, ...rest } = unboxedQ(rawQ) as { end: unknown };
	const start = parseObjectDate(rest, 'start');
	const comparison = toJsonpathOperator(dateComparison(start ?? end, operator));
	return buildRangeEndFragment(start, end, comparison, context);
}

export function buildDateFragment(
	rawQ: unknown,
	qOperator: string | null,
	context: BuilderContext,
): BuilderResult {
	const operator = qOperator ?? '';
	const isTimeMachine = TIME_MACHINE_TABLES.has(context.table);
	const { op } = classifyDate(rawQ, qOperator);

	// Existence operators, resolved BEFORE the mode dispatch: mode-agnostic.
	if (op !== 'value') return buildExistenceFragment(op, isTimeMachine, context);

	const dateMode = context.dateMode ?? DEFAULT_DATE_MODE;

	// Which container the active mode reads (PHP extract_time_from_q $field).
	const container = dateMode === 'period' ? 'period' : 'start';

	const typedEnd = dateMode === 'range' && !isTimeMachine ? typedRangeEnd(rawQ) : null;
	if (typedEnd !== null) return buildTypedRangeFragment(rawQ, typedEnd, operator, context);

	// Normalize q (object widget value OR plain text). Absent / not-a-date q
	// DROPS the clause — PHP parity; the autocomplete's $and over [text, date]
	// fields relies on it (the typed word only has to match the text field). A
	// spelled comparison that cannot be parsed has already thrown (P3-8).
	const date = normalizeDateQ(rawQ, container);
	if (date === null) return false;
	if (operator === '==' && !isTimeMachine) return buildSameDateFragment(date, container, context);

	// The value's own op prefix or the sqo q_operator: two different ones are refused.
	const effectiveOperator = dateComparison(date, operator);

	// Time-machine tables: SARGable `timestamp` predicates (precision + operator
	// aware). A yearless q there cannot be expressed and drops the clause —
	// decided once inside timeMachineDatePredicates, shared with tm_filter.ts.
	if (isTimeMachine) {
		return buildTimeMachineDateFragment(date, effectiveOperator, context);
	}

	// Ordinary sections: the JSONB per-mode handlers (PHP dispatch_date_mode_sql).
	const jsonpathOperator = toJsonpathOperator(effectiveOperator);
	switch (dateMode) {
		case 'date':
		case 'range':
			return buildDateRangeFragment(date, jsonpathOperator, context);
		case 'period':
			return buildPeriodFragment(date, jsonpathOperator, context);
		case 'time':
			return buildTimeFragment(date, jsonpathOperator, context);
		case 'datetime': // PHP logs the misspelling and falls through
		case 'date_time':
			return buildDateTimeFragment(date, jsonpathOperator, context);
		default:
			// PHP resolve_date_mode_unknown_sql logs an ERROR and emits NO
			// sentence — a silent empty result. Uncovered scope fails loudly.
			throw new DedaloError('engine.uncovered_scope', {
				message: `search builder_date: date_mode '${dateMode}' is not implemented (uncovered scope; PHP emitted no sentence at all here)`,
				coordinates: { date_mode: String(dateMode) },
			});
	}
}
