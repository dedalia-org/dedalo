/**
 * PER-MODEL IMPORT CONFORM — the parsers that turn a HUMAN-authored CSV cell
 * into a v7 component dato.
 *
 * PHP implements these as `conform_import_data()` overrides on ten component
 * classes. Here they are named-as-DATA facets: a descriptor declares
 * `importConform: 'date'` and the id resolves to an entry in IMPORT_CONFORM
 * below (the same shape as `emitHook` / `resolveData`), so descriptors import no
 * engine module and the import SCC stays at 1.
 *
 * THE DIVISION OF LABOUR (import_data.ts owns the first half):
 *   1. unwrapDedaloData strips the {"dedalo_data": …} export envelope;
 *   2. a cell that IS json (PHP is_json — decode-verified, see isJson) takes the
 *      MODEL-AGNOSTIC round-trip path in most models: the stored dato comes back
 *      exactly as it was exported;
 *   3. a cell that is NOT json is human input, and THAT is what these parsers
 *      are for — '12-03-1998', '1.234,56', '41.38, 2.17', 'lg-spa, lg-eng',
 *      '273,418'. Without a facet such a cell is REFUSED (never written as a
 *      silent clear) — see conformImportData's fallback.
 *
 * Each facet is async because several must consult the ontology (a relation's
 * target section, a number's int/float type) or the DB (a lang code's record).
 *
 * WARNINGS vs ERRORS: an error REJECTS the cell (the component keeps its old
 * value, the row is reported in `failed`); a warning ACCEPTS it and flags it
 * (`warnings`). A value can earn one warning per number, link or language it
 * holds — up to two million in one cell — so a facet COLLECTS them in CappedLines:
 * the first ones are built and listed, all are counted (`warningsOmitted`, RDA-578).
 */

import {
	formatNumberItems,
	type NumberFormat,
	numberFormatOf,
	numberFormatRefusal,
} from '../components/component_number/number_format.ts';
import type { ImportConformId } from '../components/types.ts';
import { hasCoordinate, isCoordinateInRange, toCoordinate } from '../concepts/geo_coordinate.ts';
import { isJsonObject } from '../concepts/guards.ts';
import { trimMatchText } from '../concepts/match_text.ts';
import { canonicalizeStoredSectionId, INT4_MAX, INT4_MIN } from '../concepts/section_id.ts';
import { classifyWireSectionId } from '../concepts/wire_section_id.ts';
import { isErrorInDomain } from '../errors/dedalo_error.ts';
import { ERROR_REGISTRY, type ErrorCode } from '../errors/index.ts';
import { hasDrawnFeatures } from '../geo/drawn_features.ts';
import {
	type EntrySiblings,
	hasEntrySiblings,
	validateEntrySiblings,
} from '../geo/entry_siblings.ts';
import { getElementTargetSectionTipos } from '../relations/request_config/build.ts';
import { getLangSectionIdsByCodes } from '../relations/select_lang.ts';
import { DATE_ITEM_FIELDS, holdsNoneOf } from '../resolve/data_item_emptiness.ts';
import { PHP_NUMERIC } from '../section/record/value_shape.ts';
import { countSeparators, type ImportCeiling, splitImportList } from './import_ceiling.ts';
import { textAsParagraph } from './import_code_lookup.ts';
import type { ConformFailure, ConformResult, IriLabelIntent } from './import_data.ts';
import {
	CappedLines,
	cutData,
	cutText,
	omittedLines,
	REPORT_TEXT_MAX_CHARS,
} from './run_report.ts';

/** Context a facet needs beyond the cell itself (resolved by the caller). */
export interface ImportConformContext {
	model: string;
	componentTipo: string;
	/** The section being imported INTO — a relation's target set is resolved against it. */
	sectionTipo: string;
	sectionId: number;
	/** The FULL csv header cell — carries the suffix (tipo_dmy, tipo_<section_tipo>). */
	columnName: string;
	/** The component's save lang ('lg-nolan' when the component is not translatable). */
	lang: string;
	/** True when the cell arrived inside a {"dedalo_data":…} wrapper (component_json needs it). */
	wrapped: boolean;
	/** The column map's decimal separator (component_number: ',' or '.'). */
	decimal?: string;
	/**
	 * The value is TEXT, not a cell (ConformInput.literal — MARC21): the CSV-cell
	 * grammar guard (isPlainBracketString) does not apply, so a MARC supplied
	 * title '["Cartas"] : selección' is stored as-is, as PHP stored it — and an
	 * HTML component stores it escaped, `<` included (textAsParagraphs).
	 */
	literal?: boolean;
	/**
	 * THE IMPORT CEILING the conform charges a flat value's LIST pieces to
	 * (RCZ-008 — {@link splitList}): the file's for a CSV plan, a per-value one
	 * otherwise (conformImportData opens it).
	 */
	ceiling: ImportCeiling;
	/** The label of the ceiling's refusal (the file's name). */
	ceilingLabel: string;
}

/**
 * Split a flat value into its list pieces THROUGH THE CEILING (RCZ-008): the
 * pieces are counted and charged before the value is split. Every facet that
 * turns one flat value into many splits here — never with a bare `.split`.
 */
function splitList(value: string, separator: string, ctx: ImportConformContext): string[] {
	return splitImportList(value, separator, ctx.ceiling, ctx.ceilingLabel);
}

/**
 * The column name's SUFFIX — the text between its first and second '_'
 * ('test145_dmy' → 'dmy', 'rsc85_rsc197' → 'rsc197'), '' without one. Sliced,
 * never split: a header cell is client text, and `split('_')` of a long one
 * allocates a string per '_' (RCZ-008).
 */
function columnSuffix(columnName: string): string | undefined {
	const first = columnName.indexOf('_');
	if (first === -1) return undefined;
	const second = columnName.indexOf('_', first + 1);
	return columnName.slice(first + 1, second === -1 ? undefined : second);
}

/** A cell pre-decoded once by the caller (PHP is_json + json_handler::decode). */
export interface JsonCell {
	isJson: boolean;
	decoded: unknown;
}

export type ImportConformFn = (
	value: string,
	json: JsonCell,
	ctx: ImportConformContext,
) => Promise<ConformResult>;

// ---------------------------------------------------------------------------
// shared helpers
// ---------------------------------------------------------------------------

/** The warnings of one value: a sample, all counted. */
type CellWarnings = CappedLines<ConformFailure>;

const ok = (result: unknown, warnings: CellWarnings = new CappedLines()): ConformResult => ({
	result,
	errors: [],
	warnings: warnings.lines,
	...(warnings.omitted > 0 ? { warningsOmitted: warnings.omitted } : {}),
	msg: 'OK',
});

/** A TYPED cell refusal: its registry code and the label's details, beside the sentence. */
interface TypedRefusal {
	code: ErrorCode;
	details: Record<string, unknown>;
}

function issue(
	ctx: ImportConformContext,
	msg: string,
	data: unknown,
	typed?: TypedRefusal,
): ConformFailure {
	const failure: ConformFailure = {
		section_id: ctx.sectionId,
		data: cutData(data),
		component_tipo: ctx.componentTipo,
		// The sentence quotes the cell: bounded like `data` (a cell may be 60 MB, RDA-283).
		msg: cutText(msg, REPORT_TEXT_MAX_CHARS),
	};
	if (typed === undefined) return failure;
	// The label the client renders (in the reader's language, filled with details).
	return { ...failure, ...typed, label_key: ERROR_REGISTRY[typed.code].label_key };
}

const fail = (
	ctx: ImportConformContext,
	msg: string,
	data: unknown,
	typed?: TypedRefusal,
): ConformResult => ({
	result: null,
	errors: [issue(ctx, msg, data, typed)],
	warnings: [],
	msg: 'Error. Request failed',
});

/** A record id outside the record range: the sentence and its typed code. */
interface RangeRefusal {
	msg: string;
	typed: TypedRefusal;
}

/**
 * THE record-range bound of an id INSIDE an import cell (CSV-cell, owner ruling
 * 2026-11-27): a decimal integer `digits` beyond int4 — the range the record
 * store's `section_id` holds — is refused HERE, at conform (plan time, so
 * `validate_import` lists it too), under `section_id.out_of_record_range`;
 * never passed on to die in Postgres as "out of range for type integer". The
 * magnitude, never the digit count ('0002147483647' is in range). `subject`
 * opens the sentence ("the section_id '…' in this cell", "label_id '…'").
 * Null = inside the range. The wire classifier is NOT bounded here: the read
 * path shares it.
 */
function outsideRecordRange(digits: string, subject: string): RangeRefusal | null {
	// SEC7-036: compare magnitude in O(n) before calling BigInt() so arbitrary-length
	// digit strings cannot stall the single-process Bun event loop.
	const negative = digits.startsWith('-');
	const unsigned = negative ? digits.slice(1) : digits;
	let start = 0;
	while (start < unsigned.length - 1 && unsigned.charCodeAt(start) === 48) start += 1;
	const trimmed = unsigned.slice(start);
	const boundStr = negative ? '2147483648' : '2147483647';
	if (
		trimmed.length < boundStr.length ||
		(trimmed.length === boundStr.length && trimmed <= boundStr)
	) {
		return null;
	}
	const limit = negative ? INT4_MIN : INT4_MAX;
	const where = negative ? 'below the lowest' : 'above the highest';
	const shortSubject = subject.length > 96 ? `${subject.slice(0, 93)}...` : subject;
	return {
		msg: `IGNORED: ${shortSubject} is ${where} record number (${limit})`,
		typed: {
			code: 'section_id.out_of_record_range',
			details: { value: digits.slice(0, 64), limit },
		},
	};
}

/**
 * {@link outsideRecordRange} for a relation locator's section_id — asked only of
 * an id that is STORED AS A RECORD ADDRESS (an int). A value kept verbatim (an
 * external service's remote id such as '001338683', a padded text) is not a
 * record number and is never bounded here.
 */
function relationIdOutsideRange(stored: unknown): RangeRefusal | null {
	if (typeof stored !== 'number') return null;
	const digits = String(stored);
	return outsideRecordRange(digits, `the section_id '${digits}' in this cell`);
}

/** An UNPADDED digit run: what a record number is written as (no leading zero). */
const UNPADDED_DIGITS = /^-?[1-9][0-9]*$/;

/**
 * {@link outsideRecordRange} for a relation cell's SCALAR id (`'1,2,3'`), on
 * what the cell will store. An int → bounded ({@link relationIdOutsideRange}).
 * A string kept verbatim is bounded too when it is an UNPADDED digit run past
 * the safe-integer range (`'99999999999999999999'` — a record number by every
 * sign but its size, so outside the range by magnitude) and the target is NOT
 * an external-reference section: the locator form's classifier refuses it there
 * as numeric-shaped, and stored it is a pointer no record answers (U08 review).
 * On an external section it is the remote service's id — verbatim, unbounded,
 * as in the locator form. Any other digits ('007') are the address of no record
 * and are refused, as the locator form refuses them (RDA-1248).
 */
async function scalarIdRefusal(
	stored: unknown,
	targetSectionTipo: string,
): Promise<{ msg: string; typed?: TypedRefusal } | null> {
	if (typeof stored === 'number') return relationIdOutsideRange(stored);
	if (typeof stored !== 'string') return null;
	// lazy:boundary core reaches external only through its facade (S3-02)
	const { isExternalReferenceSection } = await import('../../external/api/index.ts');
	if (await isExternalReferenceSection(targetSectionTipo)) return null;
	const preview = stored.length > 64 ? `${stored.slice(0, 61)}...` : stored;
	if (UNPADDED_DIGITS.test(stored)) {
		return outsideRecordRange(stored, `the section_id '${preview}' in this cell`);
	}
	return {
		msg: `IGNORED: the section_id '${preview}' in this cell is not a record number. Write it without zeros in front`,
	};
}

/** PHP's gettype() names, for the messages that embed them. */
function phpType(value: unknown): string {
	if (value === null) return 'NULL';
	if (Array.isArray(value)) return 'array';
	switch (typeof value) {
		case 'string':
			return 'string';
		case 'number':
			return Number.isInteger(value) ? 'integer' : 'double';
		case 'boolean':
			return 'boolean';
		case 'object':
			return 'object';
		default:
			return 'unknown';
	}
}

/** PHP to_string() for message interpolation: scalars raw, structures as JSON. */
function asText(value: unknown): string {
	if (typeof value === 'string') return value;
	if (value === null || value === undefined) return '';
	if (typeof value === 'object') return JSON.stringify(value);
	return String(value);
}

/** How Dédalo data opens: an object with a key, a list of items or of quoted texts. */
const DATA_OPENING = /^\s*(?:\{\s*"|\[\s*["{])/;

/**
 * Is a cell that is NOT json a text? '[Ac]', '[1987?]' and '{sic}' are. One that opens like
 * Dédalo data, or ends like a list of texts, is data that lost a brace or a quote: refused,
 * never stored over the value as its own source (RDA-1346; PHP asked for '["' and '"]' only).
 */
function isPlainBracketString(value: string): boolean {
	return !DATA_OPENING.test(value) && !value.endsWith('"]');
}

/** The first key of an object, or ''. */
function firstKey(value: Record<string, unknown>): string {
	return Object.keys(value)[0] ?? '';
}

/** Whether an object is lang-keyed ({"lg-eng":[…], …}). */
function isLangKeyed(value: unknown): value is Record<string, unknown> {
	return isJsonObject(value) && firstKey(value).startsWith('lg-');
}

/** A lang group that says nothing: absent, or a list of blanks (v6 exports `[null]` and `[""]`). */
function isEmptyGroup(group: unknown): boolean {
	const entries = Array.isArray(group) ? group : [group];
	return entries.every((entry) => entry === null || entry === undefined || entry === '');
}

/** Why a component that stores one language refuses values in `langs`. */
export function severalLangsSentence(langs: readonly string[]): string {
	return `IGNORED: malformed data, values in several languages (${langs.join(', ')}) for a component that has none`;
}

/**
 * The items of a lang-keyed cell of a NON-TRANSLATABLE model (number, email, date,
 * map): such a component stores one list, so the cell may fill one group only. PHP
 * read the first group (or the component's own) and dropped the others in silence
 * (RDA-061); two filled groups are refused, unless they say the same (v6 repeated a
 * value of these models under more than one language).
 */
function onlyLangGroup(decoded: Record<string, unknown>): { group: unknown } | { failure: string } {
	const filled = Object.entries(decoded).filter(([, group]) => !isEmptyGroup(group));
	if (new Set(filled.map(([, group]) => JSON.stringify(group))).size > 1) {
		return { failure: severalLangsSentence(filled.map(([lang]) => lang)) };
	}
	return { group: filled[0]?.[1] ?? null };
}

/** PHP empty(): '' and '0' are both empty — callers add the '0' exception where PHP does. */
function isEmptyString(value: string): boolean {
	return value === '';
}

// ---------------------------------------------------------------------------
// component_date (PHP core/component_date :983-1250)
// ---------------------------------------------------------------------------

interface DdDate {
	year?: number;
	month?: number;
	day?: number;
	hour?: number;
	minute?: number;
	second?: number;
}

/** One part of a date token: a whole signed integer, nothing before or after it but spaces. */
const DATE_PART = /^ *-?\d+ *$/;

/**
 * Parse ONE date token into a dd_date. The token's field ORDER comes from the
 * column-name suffix — 'tipo_dmy' / 'tipo_mdy' / anything else = ymd (PHP :1004,
 * the ONLY source of the order: there is no locale sniffing).
 *
 * Separators '-' and '.' normalize to '/'; a leading '/' after that means the
 * year was negative ('-205/05/21'), and '//' restores a negative trailing year
 * ('2000//200' → '2000/-200').
 *
 * EVERY PART IS READ WHOLE OR THE TOKEN IS REFUSED (G2-R10-tools-core-maint-1).
 * `parseInt` stops at the first non-digit, so '200 BC' stored the year 200 AD,
 * '1990 to 2000' the year 1990 and '1998/05/21 10:30:00' lost its time, each
 * reported as a clean update. The same defect as DATA-22 on the key column.
 */
function parseDateToken(token: string, order: string): { date: DdDate; error: string | null } {
	let text = token.replace(/[-.]/g, '/');
	if (text.startsWith('/')) text = `-${text.slice(1)}`;
	text = text.replace(/\/\//g, '/-');

	// >3 parts is refused below: count before splitting, so a long token never
	// becomes a string per '/' (RCZ-008).
	if (countSeparators(text, '/') > 2) {
		return { date: {}, error: `IGNORED: malformed data ${token}` };
	}
	const parts = text.split('/');
	if (!parts.every((part) => DATE_PART.test(part))) {
		return { date: {}, error: `IGNORED: malformed data ${token}` };
	}
	const int = (raw: string | undefined): number => Number(raw);
	// Past 2^53 a double is another number than the one written.
	if (!parts.every((part) => Number.isSafeInteger(int(part)))) {
		return { date: {}, error: `IGNORED: malformed data ${token}` };
	}
	const date: DdDate = {};

	if (parts.length === 1) {
		date.year = int(parts[0]);
		return { date, error: null };
	}
	if (parts.length === 2) {
		if (order === 'dmy') {
			date.month = int(parts[0]);
			date.year = int(parts[1]);
			return { date, error: null };
		}
		if (order === 'mdy') {
			// PHP :1102 — an mdy pair is ambiguous (month/day? month/year?) and is refused.
			return { date, error: `IGNORED: Invalid mdy date format for current_date: ${token}` };
		}
		date.year = int(parts[0]);
		date.month = int(parts[1]);
		return { date, error: null };
	}
	if (parts.length === 3) {
		if (order === 'dmy') {
			date.day = int(parts[0]);
			date.month = int(parts[1]);
			date.year = int(parts[2]);
		} else if (order === 'mdy') {
			date.month = int(parts[0]);
			date.day = int(parts[1]);
			date.year = int(parts[2]);
		} else {
			date.year = int(parts[0]);
			date.month = int(parts[1]);
			date.day = int(parts[2]);
		}
		return { date, error: null };
	}
	// >3 parts: PHP builds nothing and stores an EMPTY dd_date. Refuse instead —
	// storing an empty date silently destroys the cell's meaning.
	return { date, error: `IGNORED: malformed data ${token}` };
}

/** dd_date range validation (PHP dd_date::get_errors, validation mode). */
function ddDateErrors(date: DdDate): string[] {
	const errors: string[] = [];
	const range = (name: keyof DdDate, min: number, max: number): void => {
		const value = date[name];
		if (value === undefined) return;
		if (!Number.isFinite(value)) errors.push(`${name} is not a number`);
		else if (value < min || value > max) errors.push(`${name} out of range: ${value}`);
	};
	if (date.year !== undefined && !Number.isFinite(date.year)) errors.push('year is not a number');
	range('month', 1, 12);
	range('day', 1, 31);
	range('hour', 0, 23);
	range('minute', 0, 59);
	range('second', 0, 59);
	return errors;
}

const conformDate: ImportConformFn = async (value, json, ctx) => {
	// JSON: the stored dato round-trips, out of its one lang group when it is lang-keyed.
	if (json.isJson) {
		if (!isLangKeyed(json.decoded)) return validateDateItems(json.decoded, ctx, value);
		const only = onlyLangGroup(json.decoded);
		if ('failure' in only) return fail(ctx, only.failure, value);
		return validateDateItems(only.group, ctx, value);
	}

	if (isEmptyString(value)) return ok(null);

	// The suffix is the date ORDER: 'test145_dmy' → dmy.
	const order = columnSuffix(ctx.columnName) ?? 'ymd';

	const items: Record<string, DdDate>[] = [];
	for (const row of splitList(value, '|', ctx)) {
		const bounds = splitList(row, '<>', ctx);
		// A range has a start and an end: a third bound used to replace the second.
		if (bounds.length > 2) return fail(ctx, `IGNORED: malformed data ${row}`, value);
		const item: Record<string, DdDate> = {};
		for (const [index, rawBound] of bounds.entries()) {
			const token = rawBound.trim();
			if (token === '') continue;
			const mode = index === 0 ? 'start' : 'end';
			const { date, error } = parseDateToken(token, order);
			if (error !== null) return fail(ctx, error, value);
			item[mode] = date;
		}
		if (Object.keys(item).length > 0) items.push(item);
	}
	if (items.length === 0) return ok(null);
	return validateDateItems(items, ctx, value);
};

const DATE_PARTS = ['year', 'month', 'day', 'hour', 'minute', 'second'] as const;

/** A date bound that is there and says no date: another type, or an object of unknown keys. */
function isUnreadableBound(bound: unknown): boolean {
	if (bound === null || bound === undefined) return false;
	return !isJsonObject(bound) || holdsNoneOf(DATE_PARTS, bound);
}

/**
 * An item that says something in no field the component reads: stored, it would
 * replace the value with nothing and count as an update (RDA-899).
 */
function isDatelessItem(item: Record<string, unknown>): boolean {
	return (
		holdsNoneOf(DATE_ITEM_FIELDS, item) ||
		isUnreadableBound(item.start) ||
		isUnreadableBound(item.end)
	);
}

/** The shared validation pass (PHP :1158-1233) — runs on both branches. */
function validateDateItems(value: unknown, ctx: ImportConformContext, raw: string): ConformResult {
	if (value === null || value === undefined) return ok(null);
	const items = Array.isArray(value) ? value : [value];
	if (items.length === 0) return ok(null);

	const ddErrors = new CappedLines();
	for (const item of items) {
		if (!isJsonObject(item)) {
			return fail(
				ctx,
				`IGNORED: malformed data, expected date object and get: ${phpType(item)}`,
				raw,
			);
		}
		if (isDatelessItem(item)) {
			return fail(ctx, `IGNORED: malformed data, no date in ${asText(item)}`, raw);
		}
		for (const bound of ['start', 'end'] as const) {
			const date = item[bound];
			if (isJsonObject(date)) ddErrors.add(...ddDateErrors(date as DdDate));
		}
	}
	if (ddErrors.total > 0) {
		const failure = issue(ctx, `IGNORED: malformed data ${asText(raw)}`, raw);
		// PHP :1227 attaches the dd_date error list as a FIFTH property.
		(failure as ConformFailure & { errors: string[] }).errors = [
			...ddErrors.lines,
			...omittedLines(ddErrors.omitted, ddErrors.lines.length, 'date errors'),
		];
		return { result: null, errors: [failure], warnings: [], msg: 'Error. Request failed' };
	}
	return ok(items);
}

// ---------------------------------------------------------------------------
// component_number (PHP core/component_number :543-649)
// ---------------------------------------------------------------------------

/** The characters that may separate thousands: one of them throughout ('1,234,567', '1 234'). */
const THOUSANDS_SEPARATORS = ",. \u00a0\u202f'’";
const COMMA_GROUPED = /^[1-9]\d{0,2}(?:,\d{3})+$/;
const DIGITS = /^\d+$/;
/** What may stand around the number: a currency symbol or a unit ('€', 'kg', 'cm²', '%', '°', 'approx.'). */
const NUMBER_AFFIX = /^[\p{L}\p{M}\p{Sc}\s%‰°²³'"′″./()#:*·]*$/u;

function isDigit(char: string): boolean {
	return char >= '0' && char <= '9';
}

/** The whole part of a number cell: plain digits, or digits in groups of three. */
function wholeDigits(text: string): string | null {
	if (DIGITS.test(text)) return text;
	const separator = text.charAt(text.search(/\D/));
	const mixed = separator !== ',' && text.includes(',');
	if (mixed || !THOUSANDS_SEPARATORS.includes(separator)) return null;
	const grouped = text.replaceAll(separator, ',');
	return COMMA_GROUPED.test(grouped) ? grouped.replaceAll(',', '') : null;
}

/** The text from the first digit to the last as ONE unsigned number, or null when it is not one. */
function unsignedNumber(body: string, decimal: ',' | '.'): number | null {
	const cut = body.indexOf(decimal);
	const digits = wholeDigits(cut < 0 ? body : body.slice(0, cut));
	if (digits === null) return null;
	// Past 2^53 a double is another number than the one written: refused, not approximated.
	if (!Number.isSafeInteger(Number(digits))) return null;
	if (cut < 0) return Number(digits);
	const fraction = body.slice(cut + 1); // a second decimal mark is not a digit: refused
	return DIGITS.test(fraction) ? Number(`${digits}.${fraction}`) : null;
}

/** A cell's one minus, first or right before the digits ('-€5', '€ -5'), taken off its head. */
function takeSign(head: string): { sign: 1 | -1; rest: string } {
	if (head.startsWith('-')) return { sign: -1, rest: head.slice(1) };
	if (head.endsWith('-')) return { sign: -1, rest: head.slice(0, -1) };
	return { sign: 1, rest: head };
}

/**
 * What stands before the digits: the sign, and '0.' when the decimal separator touches them
 * ('.5', '-.5' — but 'Rs.5' says neither 5 nor 0.5). Null when it is not a sign and an affix.
 */
function numberHead(head: string, decimal: ',' | '.'): { sign: 1 | -1; lead: string } | null {
	if (head.endsWith(decimal)) {
		const { sign, rest } = takeSign(head.slice(0, -1).trim());
		return rest === '' ? { sign, lead: `0${decimal}` } : null;
	}
	const { sign, rest } = takeSign(head.trim());
	return NUMBER_AFFIX.test(rest) ? { sign, lead: '' } : null;
}

/** A number cell cut at its first and last digit, or null when it has none. */
function cutNumberCell(raw: string): { head: string; body: string; tail: string } | null {
	const first = raw.search(/\d/);
	if (first === -1) return null;
	let end = raw.length;
	while (!isDigit(raw.charAt(end - 1))) end -= 1;
	return { head: raw.slice(0, first), body: raw.slice(first, end), tail: raw.slice(end) };
}

/**
 * PHP component_number::string_to_number (:395-443). The DECIMAL separator comes
 * from the column map (the "Decimal" dropdown in the mapper UI), NOT from a
 * locale: ',' means '1.234,56' (thousands '.'), anything else means '1,234.56'.
 * Currency symbols and units are stripped. The node's type/precision (an 'int'
 * truncation, a float rounding) is the format law's job, applied after
 * (T1-40 — `formatNumberItems`), exactly as PHP's set_data applied it.
 *
 * THE CELL HOLDS ONE NUMBER OR IT IS REFUSED (G2-R10-tools-core-maint-1). PHP dropped
 * every other character and joined what was left, so '12 x 15' stored 1215, '3 de 4' 34
 * and '12-15' 12, each reported as a clean update. Only an affix is stripped, and a
 * thousands separator only where it separates thousands ('3,5' is not 35).
 */
function stringToNumber(raw: string, decimalOption: string | undefined): number | null {
	const decimal = decimalOption === ',' ? ',' : '.';
	const cell = cutNumberCell(raw);
	if (cell === null || !NUMBER_AFFIX.test(cell.tail)) return null;
	const head = numberHead(cell.head, decimal);
	if (head === null) return null;
	const parsed = unsignedNumber(`${head.lead}${cell.body}`, decimal);
	return Number.isFinite(parsed) ? head.sign * (parsed as number) : null;
}

/** Marks a number value no cast can read. */
const UNREADABLE = Symbol('unreadable number');

/** One number item's `value`, cast: a numeric string → its number, '' → null. */
function castNumberValue(current: unknown): unknown {
	if (typeof current === 'string') return castNumericString(current.trim());
	if (current === null || current === undefined) return current;
	return Number.isFinite(current) ? current : UNREADABLE;
}

/** PHP `is_numeric` → the number; '' → null (an empty value, as PHP kept it). */
function castNumericString(text: string): unknown {
	if (text === '') return null;
	if (!PHP_NUMERIC.test(text)) return UNREADABLE;
	// a whole number written in digits a double cannot hold
	if (/^[+-]?\d+$/.test(text) && !Number.isSafeInteger(Number(text))) return UNREADABLE;
	return Number(text);
}

/**
 * A JSON cell's number items, in the shape the save door stores (value_shape.ts:
 * `value` is a finite number). PHP's component_number::set_data cast a numeric
 * string (`is_numeric` → set_format_form_type) and dropped a non-numeric one;
 * the save door now REFUSES any string, so the cast lives HERE, at the door that
 * legitimately holds strings — a PHP-era export, a hand-written cell. A value no
 * cast can read is refused for the cell (null when it refuses nothing), and so is
 * an item that says something and no `value` (RDA-899).
 */
function numberItems(items: unknown[]): { items: unknown[]; bad: unknown } {
	const out: unknown[] = [];
	for (const raw of items) {
		const item = isJsonObject(raw) ? { ...raw } : { value: raw };
		if (holdsNoneOf(['value'], item)) return { items: [], bad: raw };
		const cast = castNumberValue(item.value);
		if (cast === UNREADABLE) return { items: [], bad: item.value };
		if (cast !== undefined) item.value = cast;
		out.push(item);
	}
	return { items: out, bad: null };
}

/**
 * The number node's format (T1-40), or the cell failure naming the node when
 * its ontology declares a precision the law refuses — the import reports it per
 * cell instead of aborting the run (the save door would throw
 * `ontology.invalid_node` on the same node).
 */
async function numberFormatFor(
	ctx: ImportConformContext,
): Promise<{ format: NumberFormat } | { failure: string }> {
	const { getPropertiesByTipo } = await import('../ontology/resolver.ts');
	const properties = await getPropertiesByTipo(ctx.componentTipo);
	const refusal = numberFormatRefusal(properties, ctx.componentTipo);
	if (refusal !== null) return { failure: `IGNORED: ${refusal}` };
	return { format: numberFormatOf(properties, ctx.componentTipo) };
}

/** Does any item carry a finite number `value` (one the format law must shape)? */
function hasFiniteNumber(items: unknown[]): boolean {
	return items.some((item) => isJsonObject(item) && Number.isFinite(item.value));
}

/**
 * One warning per number the node's format changed ('3.7' in a whole-number
 * component is stored as 3): it is written, as the save door would write it, and
 * the operator is told (RDA-061).
 */
function formatWarnings(
	before: readonly unknown[],
	after: readonly unknown[],
	ctx: ImportConformContext,
): CellWarnings {
	const numberOf = (item: unknown): unknown => (isJsonObject(item) ? item.value : undefined);
	const warnings: CellWarnings = new CappedLines();
	for (const [index, item] of before.entries()) {
		const given = numberOf(item);
		const stored = numberOf(after[index]);
		if (given === stored) continue;
		warnings.addBuilt(() =>
			issue(ctx, `WARNING: ${given} was stored as ${stored} (the field's format)`, given),
		);
	}
	return warnings;
}

const conformNumber: ImportConformFn = async (value, json, ctx) => {
	if (!json.isJson && isEmptyString(value)) return ok(null);

	// The preview is what will be stored: every item formatted as the node
	// declares (the save door re-applies the same law, idempotently). The node's
	// format is resolved only for a cell with a number to shape (T1-40 review):
	// an all-empty JSON cell on a malformed node conforms, as the save door
	// accepts the same clear.
	const conformed = async (items: unknown[]): Promise<ConformResult> => {
		const { items: out, bad } = numberItems(items);
		if (bad !== null) return fail(ctx, `IGNORED: malformed data ${asText(bad)}`, value);
		if (!hasFiniteNumber(out)) return ok(out);
		const resolved = await numberFormatFor(ctx);
		if ('failure' in resolved) return fail(ctx, resolved.failure, value);
		const formatted = formatNumberItems(out, resolved.format);
		return ok(formatted, formatWarnings(out, formatted, ctx));
	};

	if (json.isJson) {
		const decoded = json.decoded;
		if (Array.isArray(decoded)) return conformed(decoded);
		if (isLangKeyed(decoded)) {
			const only = onlyLangGroup(decoded);
			if ('failure' in only) return fail(ctx, only.failure, value);
			const { group } = only;
			return conformed(Array.isArray(group) ? group : [group]);
		}
		if (isJsonObject(decoded)) {
			if ('value' in decoded) return conformed([decoded]);
			return fail(ctx, `IGNORED: object without value property ${asText(value)}`, value);
		}
		return ok(null);
	}

	// '0' is a legitimate number — the ONE value PHP's empty() would swallow
	// (the empty-string check above lets it through).
	const parsed = stringToNumber(value, ctx.decimal);
	if (parsed === null) return fail(ctx, `IGNORED: malformed data ${asText(value)}`, value);
	return conformed([{ value: parsed }]);
};

// ---------------------------------------------------------------------------
// component_email (PHP core/component_email :278-376)
// ---------------------------------------------------------------------------

/**
 * A JSON cell's text item with a NUMBER value carries it as its string — the
 * shape the save door stores for the string family (value_shape.ts: `value` is a
 * string). A numeral in a text cell is text; the cast is lossless and lives at
 * this door, which legitimately holds JSON numbers, not at the save door, which
 * refuses them.
 */
function textItem(item: Record<string, unknown>): Record<string, unknown> {
	const current = item.value;
	return typeof current === 'number' && Number.isFinite(current)
		? { ...item, value: String(current) }
		: item;
}

/** The items of an address list: each keeps its fields, a bare text becomes the value. */
function emailItems(items: unknown[]): unknown[] {
	return items.map((item) =>
		textItem(isJsonObject(item) && 'value' in item ? item : { value: item }),
	);
}

/** A list per language, of a model that keeps none: the one filled group. */
function emailFromLangs(
	decoded: Record<string, unknown>,
	value: string,
	ctx: ImportConformContext,
): ConformResult {
	const only = onlyLangGroup(decoded);
	if ('failure' in only) return fail(ctx, only.failure, value);
	const { group } = only;
	if (group === null) return ok(null);
	return ok(emailItems(Array.isArray(group) ? group : [group]));
}

/** The JSON forms of an address cell: a list, a list per language, or one item. */
function emailFromJson(decoded: unknown, value: string, ctx: ImportConformContext): ConformResult {
	if (Array.isArray(decoded)) return ok(emailItems(decoded));
	if (!isJsonObject(decoded)) return ok(null);
	if (isLangKeyed(decoded)) return emailFromLangs(decoded, value, ctx);
	if ('value' in decoded) return ok([decoded]);
	return fail(ctx, `IGNORED: object without value property ${asText(value)}`, value);
}

const conformEmail: ImportConformFn = async (value, json, ctx) => {
	if (json.isJson) return emailFromJson(json.decoded, value, ctx);

	if (isEmptyString(value)) return ok(null);
	if (ctx.literal !== true && !isPlainBracketString(value)) {
		return fail(ctx, `IGNORED: malformed data ${asText(value)}`, value);
	}

	// The multi-value separator is ' | ' (space-pipe-space), not a bare pipe: an
	// address may legitimately contain '|' in its local part.
	const items = splitList(value, ' | ', ctx)
		.map((part) => part.trim())
		.filter((part) => part !== '')
		.map((part) => ({ value: part }));
	return ok(items.length > 0 ? items : null);
};

// ---------------------------------------------------------------------------
// component_geolocation (PHP core/component_geolocation :495-702)
// ---------------------------------------------------------------------------

interface GeoItem extends EntrySiblings {
	/** Absent when the source carried NO coordinate — absence is structural. */
	lat?: number;
	lon?: number;
	zoom?: number;
	alt?: number;
	lib_data?: unknown[];
	// `sources` / `legend` (EntrySiblings) ride beside lib_data, validated by the
	// SAME validators the save gate runs (src/core/geo/). lib_data itself stays
	// pure GeoJSON: conformGeoLibData below never sees them.
}

/**
 * A coordinate is ABSENT when it is null/undefined/'' — and only then. 0 is a
 * legal coordinate (Greenwich, the equator), never an absence: no falsy test
 * anywhere on lat/lon.
 */
function isAbsentCoordinate(value: unknown): boolean {
	return (
		value === undefined || value === null || (typeof value === 'string' && value.trim() === '')
	);
}

/**
 * zoom / alt are FRAMING, not coordinates: they get no comma-decimal
 * normalization and no range law. Keep them out of the coordinate predicate.
 */
function isNumericFraming(value: unknown): boolean {
	return (
		(typeof value === 'number' && Number.isFinite(value)) ||
		(typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value)))
	);
}

/** Why a stated zoom/alt cannot be read, or '' (absent is fine: the framing is optional). */
function framingError(source: Record<string, unknown>): string {
	const bad = (['zoom', 'alt'] as const).find(
		(key) => !isAbsentCoordinate(source[key]) && !isNumericFraming(source[key]),
	);
	return bad === undefined ? '' : `${bad} must be a number`;
}

/**
 * Whether the SOURCE explicitly states "this record has no location" — the only
 * shape allowed to conform to nothing SILENTLY: both coordinate keys present
 * and blank, or an item that carries a lib_data key. Anything else with no
 * usable coordinate (a typo'd header, `{}`, `{latitude,longitude}`, `{zoom:12}`)
 * is malformed and must be REFUSED: the executor saves set_data [] for a field
 * whose every value failed, so a silent null here would DELETE the record's
 * stored coordinate while the run report said OK.
 */
function statesNoLocation(source: Record<string, unknown>): boolean {
	return ('lat' in source && 'lon' in source) || 'lib_data' in source;
}

/** The drawn-layer validator (shared by both coordinate branches). */
function conformGeoLibData(source: Record<string, unknown>): {
	lib_data: unknown[] | null;
	error: string;
} {
	if (source.lib_data === undefined || source.lib_data === null)
		return { lib_data: null, error: '' };
	if (!Array.isArray(source.lib_data)) {
		return { lib_data: null, error: 'lib_data must be an array of layers' };
	}
	for (const layer of source.lib_data) {
		const data = isJsonObject(layer) ? (layer.layer_data as Record<string, unknown>) : null;
		if (
			!isJsonObject(layer) ||
			layer.layer_id === undefined ||
			!isJsonObject(data) ||
			data.type !== 'FeatureCollection' ||
			!Array.isArray(data.features)
		) {
			return {
				lib_data: null,
				error: 'lib_data layers must define layer_id and layer_data as GeoJSON FeatureCollection',
			};
		}
	}
	return { lib_data: source.lib_data, error: '' };
}

/**
 * The coordinate + layer validator (PHP $conform_item :517-553, diverged).
 *
 * Absence is structural: the import NEVER fabricates a coordinate (no magic
 * centre, no default framing). A source with neither lat nor lon stores no
 * coordinate; it survives only to carry content — drawn geometry and/or the
 * `sources` / `legend` siblings (WC-2026-11-06-geolocation-map-sources-legend),
 * which are validated here by the same validators the save gate runs, so a bad
 * source is a reported import failure and not a late exception. A source id the
 * file names is kept when it is a valid integer; the save gate decides whether
 * the record stores it (and mints a fresh one when it does not).
 * ONE coordinate without the other is a malformed pair and is refused.
 *
 * The three outcomes, and the line between the last two is the whole point:
 *   item        — something to store;
 *   null, ''    — NOTHING to store, and the source SAID SO (statesNoLocation);
 *   null, error — refused. Everything else with no usable coordinate lands
 *                 here, because a null with no error DELETES the stored coordinate.
 *
 * 0 passes every check unharmed. The coordinate parse + range law is the shared
 * leaf src/core/concepts/geo_coordinate.ts — this door is where the range is
 * enforced, by refusing loudly.
 */
function conformGeoItem(source: Record<string, unknown>): { item: GeoItem | null; error: string } {
	const lat = source.lat;
	const lon = source.lon;

	const { lib_data, error: libError } = conformGeoLibData(source);
	if (libError !== '') return { item: null, error: libError };
	const siblings = validateEntrySiblings(source);
	if (!siblings.ok) return { item: null, error: siblings.reason };
	const framing = framingError(source);
	if (framing !== '') return { item: null, error: framing };

	if (isAbsentCoordinate(lat) && isAbsentCoordinate(lon)) {
		// Content without a view: drawn geometry and/or sources/legend. Each is a
		// value in its own right (a map definition needs no coordinate).
		if (hasDrawnFeatures(lib_data) || hasEntrySiblings(siblings.value)) {
			const contentOnly: GeoItem = { ...siblings.value };
			if (hasDrawnFeatures(lib_data)) contentOnly.lib_data = lib_data as unknown[];
			// Framing is view-only; keep it only when the source stated it.
			if (isNumericFraming(source.zoom)) contentOnly.zoom = Math.trunc(Number(source.zoom));
			if (isNumericFraming(source.alt)) contentOnly.alt = Math.trunc(Number(source.alt));
			return { item: contentOnly, error: '' };
		}
		// No coordinate and no feature: a layer list with no features is not
		// content, so an empty lib_data is not stored as a coordinate-less husk.
		if (statesNoLocation(source)) return { item: null, error: '' };
		return { item: null, error: 'lat and lon properties are mandatory' };
	}
	if (isAbsentCoordinate(lat) || isAbsentCoordinate(lon)) {
		return { item: null, error: 'lat and lon must be given together' };
	}
	if (!hasCoordinate(lat) || !hasCoordinate(lon)) {
		return { item: null, error: 'lat and lon numeric properties are mandatory' };
	}
	if (!isCoordinateInRange(lat, 'lat') || !isCoordinateInRange(lon, 'lon')) {
		return { item: null, error: 'lat or lon values are out of range' };
	}
	const item: GeoItem = {
		lat: toCoordinate(lat),
		lon: toCoordinate(lon),
		// PHP always sets both, defaulting a missing value (a non-numeric one is refused above).
		zoom: isNumericFraming(source.zoom) ? Math.trunc(Number(source.zoom)) : 16,
		alt: isNumericFraming(source.alt) ? Math.trunc(Number(source.alt)) : 0,
	};
	if (lib_data !== null) item.lib_data = lib_data;
	return { item: { ...item, ...siblings.value }, error: '' };
}

/** The [lon, lat] of the first Point feature, as given (Number(null) is 0, a place on the equator). */
function firstPoint(features: readonly unknown[]): [unknown, unknown] | null {
	for (const feature of features) {
		if (!isJsonObject(feature)) continue;
		const geometry = feature.geometry as Record<string, unknown> | undefined;
		const coords = geometry?.coordinates;
		if (geometry?.type === 'Point' && Array.isArray(coords) && coords.length >= 2) {
			return [coords[0], coords[1]];
		}
	}
	return null;
}

/**
 * Whether the commas of a flat coordinate cell say two things: some with a blank beside them, some
 * without, and no decimal point anywhere. '41,38, 2,17' is the position 41.38 / 2.17 to whoever
 * wrote it and four values to the grammar: it was stored as 41 / 38, another place (RDA-1739).
 */
function hasDecimalCommas(value: string): boolean {
	if (value.includes('.')) return false;
	return /,\s|\s,/.test(value) && /[^\s,],[^\s,]/.test(value);
}

/** The flat human form: 'lat, lon[, zoom[, alt]]' — LAT FIRST (the opposite of GeoJSON). */
function flatCoordinates(value: string, ctx: ImportConformContext): ConformResult {
	if (hasDecimalCommas(value.trim())) {
		return fail(
			ctx,
			`IGNORED: malformed coordinates. Write the decimals with a point, as in '41.38, 2.17' ('lat, lon[, zoom[, alt]]'), and get: ${asText(value)}`,
			value,
		);
	}
	const parts = splitList(value, ',', ctx).map((part) => part.trim());
	if (parts.length < 2 || parts.length > 4) {
		return fail(
			ctx,
			`IGNORED: malformed coordinates. Expected 'lat, lon[, zoom[, alt]]' and get: ${asText(value)}`,
			value,
		);
	}
	const wrong = parts.find((part) => part === '' || !Number.isFinite(Number(part)));
	if (wrong !== undefined) {
		return fail(ctx, `IGNORED: malformed coordinates. Non numeric value: ${wrong}`, value);
	}
	const { item, error } = conformGeoItem({
		lat: parts[0],
		lon: parts[1],
		zoom: parts[2],
		alt: parts[3],
	});
	if (item === null) return fail(ctx, `IGNORED: malformed coordinates. ${error}`, value);
	return ok([item]);
}

const conformGeolocation: ImportConformFn = async (value, json, ctx) => {
	if (json.isJson) {
		let decoded = json.decoded;
		if (isLangKeyed(decoded)) {
			const only = onlyLangGroup(decoded);
			if ('failure' in only) return fail(ctx, only.failure, value);
			decoded = only.group;
			if (decoded === null || decoded === undefined) return ok(null);
		}

		// A bare GeoJSON FeatureCollection: the map centre is the first Point.
		if (isJsonObject(decoded) && decoded.type === 'FeatureCollection') {
			const features = decoded.features;
			if (!Array.isArray(features)) {
				return fail(ctx, 'IGNORED: FeatureCollection without features array', value);
			}
			const centre = firstPoint(features);
			if (centre === null) {
				return fail(
					ctx,
					'IGNORED: FeatureCollection without any Point feature to set the map center',
					value,
				);
			}
			for (const feature of features) {
				if (!isJsonObject(feature)) continue;
				const properties = isJsonObject(feature.properties) ? feature.properties : {};
				if (properties.layer_id === undefined) properties.layer_id = 1;
				feature.properties = properties;
			}
			// GeoJSON is [lon, lat] — the stored dato is lat/lon. Do not swap this back.
			const { item, error } = conformGeoItem({
				lat: centre[1],
				lon: centre[0],
				lib_data: [{ layer_id: 1, layer_data: decoded }],
			});
			if (item === null) return fail(ctx, `IGNORED: malformed data. ${error}`, value);
			return ok([item]);
		}

		const items = Array.isArray(decoded) ? decoded : isJsonObject(decoded) ? [decoded] : null;
		if (items === null) return fail(ctx, 'IGNORED: unrecognized geolocation data', value);
		const conformed: GeoItem[] = [];
		for (const source of items) {
			if (!isJsonObject(source)) {
				return fail(
					ctx,
					`IGNORED: malformed data. Expected object item and get: ${phpType(source)}`,
					value,
				);
			}
			const { item, error } = conformGeoItem(source);
			// error '' with no item: the source EXPLICITLY stated no location and
			// carried no geometry. Not a failure; the item simply does not exist.
			// A malformed source never reaches here — it carries an error.
			if (item === null && error === '') continue;
			if (item === null) return fail(ctx, `IGNORED: malformed data. ${error}`, value);
			conformed.push(item);
		}
		return ok(conformed.length > 0 ? conformed : null);
	}

	if (isEmptyString(value)) return ok(null);

	return flatCoordinates(value, ctx);
};

// ---------------------------------------------------------------------------
// component_input_text (PHP core/component_input_text :239-334)
// ---------------------------------------------------------------------------

/**
 * input_text's normalizer. A scalar wraps into {value} (it is a value-property
 * model); an OBJECT wraps only if it is neither a value item nor a locator —
 * which is what lets a locator ride through an input_text column untouched.
 */
function normalizeInputTextItems(items: unknown[]): unknown[] {
	return items.map((item) => {
		if (!isJsonObject(item)) return textItem({ value: item });
		if (!('value' in item) && !('section_id' in item)) return { value: item };
		return textItem(item);
	});
}

/** A cell that is TEXT, whatever it decodes to. */
const TEXT_CELL: JsonCell = Object.freeze({ isJson: false, decoded: null });

/**
 * How a TEXT component reads a cell. '[1987]' and '[12, 14]' are a cataloguer's supplied date
 * and unnumbered leaves, not lists: a text export quotes its strings ('["1987"]'), so an
 * unwrapped list of bare numbers is the literal text, brackets kept (owner ruling RDA-907).
 */
function textCellOf(json: JsonCell, ctx: ImportConformContext): JsonCell {
	if (ctx.wrapped || !Array.isArray(json.decoded) || json.decoded.length === 0) return json;
	return json.decoded.every((item) => typeof item === 'number') ? TEXT_CELL : json;
}

const conformInputText: ImportConformFn = async (value, cell, ctx) => {
	const json = textCellOf(cell, ctx);
	if (json.isJson) {
		const decoded = json.decoded;
		if (Array.isArray(decoded)) return ok(normalizeInputTextItems(decoded));
		if (isLangKeyed(decoded)) {
			// Stays an OBJECT: the executor saves each lang separately (set_data_lang).
			const out: Record<string, unknown> = {};
			for (const [lang, langValue] of Object.entries(decoded)) {
				out[lang] = normalizeInputTextItems(Array.isArray(langValue) ? langValue : [langValue]);
			}
			return ok(out);
		}
		if (isJsonObject(decoded)) return ok(normalizeInputTextItems([decoded]));
		return ok(null);
	}

	if (ctx.literal !== true && !isPlainBracketString(value)) {
		return fail(ctx, `IGNORED: malformed data ${asText(value)}`, value);
	}
	// '0' is a legitimate text value.
	if (value === '') return ok(null);
	return ok([{ value }]);
};

// ---------------------------------------------------------------------------
// component_text_area (PHP core/component_text_area :2097-2253)
// ---------------------------------------------------------------------------

/**
 * PHP $normalize_value (:2109-2148): text_area stores HTML, so a plain-text cell
 * is paragraph-wrapped and its line breaks become paragraph breaks.
 */
function normalizeTextAreaValue(raw: unknown): string | null {
	let text: string;
	if (typeof raw === 'number') text = String(raw);
	else if (typeof raw === 'string') text = raw;
	else return null; // non-string: PHP drops it
	if (text === '') return null;
	if (!text.startsWith('<p>')) text = `<p>${text}`;
	if (!text.endsWith('</p>')) text = `${text}</p>`;
	text = text.replace(/(<\/? ?br>)/gi, '</p><p>');
	text = text.replace(/(\r\n|\r|\n)/g, '</p><p>');
	return text;
}

/** A paragraph or line break: a newline, or the break a mapping's separator writes ('</p><p>', '<br>'). */
const LITERAL_BREAK = /\r\n|\r|\n|<\/p>\s*<p>|<br\s*\/?>/gi;

/**
 * TEXT (ctx.literal) as the markup text_area stores: escaped, one paragraph per
 * line. Unescaped, '<title page>' was cut out by the save's sanitizer with
 * everything after it, and '<http://…>' was stored and never shown (RDA-942).
 */
function textAsParagraphs(text: string): string {
	return textAsParagraph(text.replace(LITERAL_BREAK, '\n')).replaceAll('\n', '</p><p>');
}

function normalizeTextAreaItems(items: unknown[]): unknown[] {
	const out: unknown[] = [];
	for (const item of items) {
		const normalized = normalizeTextAreaValue(item);
		if (normalized === null) continue;
		out.push({ value: normalized });
	}
	return out;
}

/** An already-shaped item {id, value, lang}: normalize `value` IN PLACE, keep the rest. */
function normalizeTextAreaItem(item: Record<string, unknown>): Record<string, unknown> {
	if (!('value' in item)) return item;
	const normalized = normalizeTextAreaValue(item.value);
	// PHP falls back to the ORIGINAL when normalize drops the value (e.g. value:'').
	return { ...item, value: normalized ?? item.value };
}

/** A list entry that is no text (true, a nested list): it has no form here, and was dropped in silence. */
function isUnreadableText(item: unknown): boolean {
	if (item === null || isJsonObject(item)) return false;
	return typeof item !== 'string' && typeof item !== 'number';
}

/** The first unreadable entry's refusal, over a flat or a lang-keyed list, or null. */
function unreadableTextRefusal(decoded: unknown): string | null {
	const lists = isLangKeyed(decoded) ? Object.values(decoded) : [decoded];
	const bad = lists.flat().find(isUnreadableText);
	return bad === undefined ? null : `IGNORED: malformed data, not a text: ${asText(bad)}`;
}

const conformTextArea: ImportConformFn = async (value, cell, ctx) => {
	const json = textCellOf(cell, ctx);
	const normalizeMixed = (items: unknown[]): unknown[] => {
		const out: unknown[] = [];
		for (const item of items) {
			if (isJsonObject(item)) out.push(normalizeTextAreaItem(item));
			else out.push(...normalizeTextAreaItems([item]));
		}
		return out;
	};

	if (json.isJson) {
		const decoded = json.decoded;
		const unreadable = unreadableTextRefusal(decoded);
		if (unreadable !== null) return fail(ctx, unreadable, value);
		if (Array.isArray(decoded)) return ok(normalizeMixed(decoded));
		if (isLangKeyed(decoded)) {
			const out: Record<string, unknown> = {};
			for (const [lang, langValue] of Object.entries(decoded)) {
				out[lang] = normalizeMixed(Array.isArray(langValue) ? langValue : [langValue]);
			}
			return ok(out);
		}
		if (isJsonObject(decoded)) return ok([normalizeTextAreaItem(decoded)]);
		return ok(null);
	}

	if (ctx.literal !== true && !isPlainBracketString(value)) {
		return fail(ctx, `IGNORED: malformed data ${asText(value)}`, value);
	}
	if (value === '') return ok(null);
	if (ctx.literal === true) return ok([{ value: textAsParagraphs(value) }]);
	return ok(normalizeTextAreaItems([value]));
};

// ---------------------------------------------------------------------------
// component_json (PHP core/component_json :615-742)
// ---------------------------------------------------------------------------

/**
 * The items of a legacy lang-keyed export — exactly one lg-* key holding a non-empty
 * list — or null. SAID (RDA-1344): the same text is legal arbitrary JSON, and here its
 * key is dropped and its list becomes the items.
 */
function legacyLangItems(
	decoded: unknown,
	value: string,
	ctx: ImportConformContext,
): ConformResult | null {
	if (!isJsonObject(decoded)) return null;
	const [only, ...others] = Object.keys(decoded);
	if (only === undefined || others.length > 0 || !only.startsWith('lg-')) return null;
	const group = decoded[only];
	if (!Array.isArray(group) || group.length === 0) return null;
	const warnings: CellWarnings = new CappedLines();
	warnings.addBuilt(() =>
		issue(
			ctx,
			`The cell was read as an old export by language: '${only}' was dropped and its list became ${group.length} item(s). To store the object whole, write it as {"dedalo_data":[{"value":<the object>}]}`,
			value,
		),
	);
	return ok(
		group.map((item) => (isJsonObject(item) && 'value' in item ? item : { value: item })),
		warnings,
	);
}

const conformJson: ImportConformFn = async (value, json, ctx) => {
	if (value === '') return ok(null);

	// The cell came out of a {"dedalo_data": …} wrapper: it IS the stored dato and
	// must round-trip verbatim. This is the ONLY reason `wrapped` exists — an
	// unwrapped '[{"value":1}]' is a literal JSON VALUE for this component, not a
	// dato, and must be stored as one (see below).
	if (ctx.wrapped) {
		if (!Array.isArray(json.decoded)) {
			return fail(ctx, 'IGNORED: dedalo_data wrapper must contain an array of items', value);
		}
		for (const item of json.decoded) {
			if (!isJsonObject(item) || !('value' in item)) {
				return fail(ctx, 'IGNORED: dedalo_data items must be objects with a value property', value);
			}
		}
		return ok(json.decoded);
	}

	if (json.isJson) {
		// The whole decoded structure is ONE json value, but for the legacy form.
		return legacyLangItems(json.decoded, value, ctx) ?? ok([{ value: json.decoded }]);
	}

	// Not json: a bare scalar ('42', 'true') decodes to its native type; anything
	// else stays the raw string. Either way it is one monovalue.
	return ok([{ value: bareScalarOf(value, ctx.literal === true) }]);
};

/**
 * A non-json cell's value: a bare JSON scalar ('42', 'true', 'null') decodes to
 * its native type, anything else stays the string. A cell that OPENS like an
 * array or object and still was not json (decodeCell) already failed that very
 * parse — it is not parsed a second time (a 60 MB malformed cell cost a full
 * failed parse each time, RCY-018 follow-up). A LITERAL value (MARC21) was never
 * decoded, so it keeps the one parse it always had.
 */
function bareScalarOf(value: string, literal: boolean): unknown {
	// A LITERAL value was never offered to decodeCell, so it keeps its one parse.
	const start = value.trimStart();
	if (!literal && (start.startsWith('[') || start.startsWith('{'))) return value;
	try {
		return JSON.parse(value) as unknown;
	} catch (error) {
		// swallow:probe non-JSON scalar syntax stays verbatim string
		if (!(error instanceof SyntaxError)) throw error;
		return value;
	}
}

// ---------------------------------------------------------------------------
// component_relation_common (PHP core/component_relation_common :3550-3736)
// ---------------------------------------------------------------------------

/** PHP safe_section_id: an integer, optionally negative. No surrounding space. */
const SAFE_SECTION_ID = /^-?[0-9]+$/;
/** PHP safe_tipo. */
const SAFE_TIPO = /^[a-z]{2,}[0-9]+$/;

/** Scalar relation ids conformed between two event-loop turns (RCZ-008). */
const RELATION_IDS_PER_TURN = 4096;

/** Resolve on a macrotask — the event loop's turn (import_csv.ts yieldEventLoop's twin; no import cycle). */
function nextMacrotask(): Promise<void> {
	return new Promise((resolve) => setImmediate(resolve));
}

/**
 * conformRelation's SCALAR form: a list of section_ids, '273,418'. The target
 * section comes from the column-name suffix ('rsc85_rsc197' → rsc197) — the CSV
 * is otherwise ambiguous whenever a component can point at more than one section.
 */
async function conformScalarRelation(
	decoded: string | number,
	value: string,
	relationType: string,
	ctx: ImportConformContext,
): Promise<ConformResult> {
	const target = await scalarTargetSectionTipo(value, ctx);
	if (typeof target !== 'string') return target;
	const locators: Record<string, unknown>[] = [];
	const ids = splitList(String(decoded), ',', ctx);
	for (const [index, rawId] of ids.entries()) {
		// An await of a numeric id resolves as a MICROTASK: a long list (bounded by the
		// ceiling, still up to its room) would keep the event loop from turning.
		if (index > 0 && index % RELATION_IDS_PER_TURN === 0) await nextMacrotask();
		const built = await scalarRelationLocator(rawId, target, value, relationType, ctx);
		if ('refusal' in built) return built.refusal;
		locators.push(built.locator);
	}
	return ok(locators);
}

/**
 * The scalar form's target section: the column-name suffix, else the
 * component's ONE target section (several = ambiguous, refused; an unsafe tipo
 * refused). A string is the target; a ConformResult is the refusal.
 */
async function scalarTargetSectionTipo(
	value: string,
	ctx: ImportConformContext,
): Promise<string | ConformResult> {
	const suffix = columnSuffix(ctx.columnName) ?? '';
	if (suffix !== '') {
		// SEC7-147: the header is the file's text — only its SHAPE is judged here. Whether the
		// component may link to that section is the SAVE DOOR's answer (isTargetAllowed: the
		// virtual / real section rule, the targets a tool declares, a link already stored), as
		// for the locator form of the same cell. A second, narrower list here refused links the
		// door accepts (RDA-328).
		return SAFE_TIPO.test(suffix)
			? suffix
			: fail(ctx, 'IGNORED: Trying to import invalid target_section_tipo', value);
	}
	const targets = await getElementTargetSectionTipos(ctx.componentTipo, ctx.sectionTipo);
	if (targets.length > 1) {
		return fail(
			ctx,
			'IGNORED: Trying to import multiple section_tipo without clear target ',
			value,
		);
	}
	const targetSectionTipo = targets[0] ?? '';
	if (!SAFE_TIPO.test(targetSectionTipo)) {
		return fail(ctx, 'IGNORED: Trying to import invalid target_section_tipo', value);
	}
	return targetSectionTipo;
}

/** One scalar id's locator, or the refusal (unsafe id, padded id, id outside the target's range). */
async function scalarRelationLocator(
	rawId: string,
	targetSectionTipo: string,
	value: string,
	relationType: string,
	ctx: ImportConformContext,
): Promise<{ locator: Record<string, unknown> } | { refusal: ConformResult }> {
	if (!SAFE_SECTION_ID.test(rawId)) {
		return { refusal: fail(ctx, 'IGNORED: Trying to import invalid section_id', value) };
	}
	// WC-2026-08-10-section-id-int-canonical: the CSV cell is text, the
	// stored address is an int. A padded id ('007') is NOT convertible: verbatim on an
	// external target, refused on any other — never silently renumbered.
	const sectionId = canonicalizeStoredSectionId(rawId);
	const refused = await scalarIdRefusal(sectionId, targetSectionTipo);
	if (refused !== null) return { refusal: fail(ctx, refused.msg, value, refused.typed) };
	const locator: Record<string, unknown> = {
		section_tipo: targetSectionTipo,
		section_id: sectionId,
		from_component_tipo: ctx.componentTipo,
	};
	// component_relation_parent carries no type.
	if (relationType !== '') locator.type = relationType;
	return { locator };
}

const conformRelation: ImportConformFn = async (value, json, ctx) => {
	const decoded = json.isJson ? json.decoded : value;

	if (
		decoded === null ||
		decoded === undefined ||
		decoded === '' ||
		(Array.isArray(decoded) && decoded.length === 0)
	) {
		return ok(null); // a valid CLEAR
	}

	const { getRelationTypeByTipo } = await import('../relations/save.ts');
	const relationType = await getRelationTypeByTipo(ctx.componentTipo);

	// The SCALAR form: a list of section_ids, '273,418'. The target section comes
	// from the column-name suffix ('rsc85_rsc197' → rsc197) — the CSV is otherwise
	// ambiguous whenever a component can point at more than one section.
	if (typeof decoded === 'string' || typeof decoded === 'number') {
		return conformScalarRelation(decoded, value, relationType, ctx);
	}

	// The LOCATOR form: the exported dato.
	const items = Array.isArray(decoded) ? decoded : [decoded];
	const locators: Record<string, unknown>[] = [];
	for (const item of items) {
		if (
			!isJsonObject(item) ||
			item.section_tipo === undefined ||
			item.section_tipo === null ||
			item.section_tipo === '' ||
			item.section_id === undefined ||
			item.section_id === null ||
			item.section_id === ''
		) {
			return fail(ctx, 'IGNORED: Trying to import invalid locator', value);
		}
		const locator: Record<string, unknown> = { ...item };
		// WC-2026-08-10-section-id-int-canonical: the exported dato is the ONE
		// import door that used to persist whatever section_id shape the file
		// carried. Classify it against the TARGET section instead: a record address
		// (int or convertible text) is stored as an int; an external-service remote
		// id ('001338683', 'Q42') stays verbatim because it is a different concept;
		// anything else — a synthetic wire token, a padded/out-of-range numeric
		// string on a matrix tipo — is data the engine cannot address and is a
		// conform ERROR, not a silently stored value.
		const classified = await classifyWireSectionId(
			item.section_id,
			String(item.section_tipo),
			'import_conform.relation_locator',
		).catch((error: unknown) => {
			// Only the classifier's own "this is not an address" refusal
			// (section_id.* — SectionIdRefused) is import data being wrong; anything
			// else (a malformed api_config, a DB failure) is an ENGINE fault and must
			// not be laundered into a per-cell error.
			// swallow:probe section_id refusal maps to per-cell invalid locator error
			if (isErrorInDomain(error, 'section_id')) return null;
			throw error;
		});
		if (classified === null || classified.kind === 'synthetic' || classified.kind === 'absent') {
			return fail(ctx, 'IGNORED: Trying to import invalid section_id in locator', value);
		}
		const outside = classified.kind === 'record' ? relationIdOutsideRange(classified.id) : null;
		if (outside !== null) return fail(ctx, outside.msg, value, outside.typed);
		locator.section_id = classified.kind === 'record' ? classified.id : classified.remoteId;
		if (locator.type === undefined && relationType !== '') locator.type = relationType;
		if (locator.from_component_tipo === undefined) locator.from_component_tipo = ctx.componentTipo;
		locators.push(locator);
	}
	return ok(locators);
};

// ---------------------------------------------------------------------------
// component_select_lang (PHP core/component_select_lang :485-581)
// ---------------------------------------------------------------------------

/** The langs section (DEDALO_LANGS_SECTION_TIPO). */
const LANGS_SECTION_TIPO = 'lg1';
const LANG_CODE = /^lg-[a-z0-9]+$/;

/** A code as the lists hold it: the JSON form may leave the 'lg-' out ("fra"). */
function prefixedLangCode(code: string): string {
	const bare = code.trim();
	return bare.startsWith('lg-') ? bare : `lg-${bare}`;
}

const conformSelectLang: ImportConformFn = async (value, json, ctx) => {
	// Collect the lang CODES, if this cell is in code form at all.
	let codes: string[] | null = null;
	if (json.isJson) {
		const decoded = json.decoded;
		if (
			Array.isArray(decoded) &&
			decoded.length > 0 &&
			decoded.every((item) => typeof item === 'string')
		) {
			codes = (decoded as string[]).map(prefixedLangCode);
		}
	} else if (value !== '') {
		const tokens = splitList(value, ',', ctx)
			.map((token) => token.trim())
			.filter((token) => token !== '');
		if (tokens.length > 0 && tokens.every((token) => LANG_CODE.test(token))) codes = tokens;
	}

	// Not code form (a locator array, or a bare section_id list): the generic
	// relation conform owns it.
	if (codes === null) return conformRelation(value, json, ctx);

	const { config } = await import('../../config/config.ts');
	const projectLangs = config.menu.projectsDefaultLangs;

	const { getRelationTypeByTipo } = await import('../relations/save.ts');
	const relationType = await getRelationTypeByTipo(ctx.componentTipo);

	const locators: Record<string, unknown>[] = [];
	const warnings: CellWarnings = new CappedLines();
	// A language is linked once, however often the cell names it; the codes are read as a set.
	const distinct = new Set(codes);
	const { ids, unknown } = await getLangSectionIdsByCodes(distinct);
	if (unknown !== null) {
		return fail(ctx, `IGNORED: invalid lang code ${asText(unknown)}`, value);
	}
	for (const code of distinct) {
		// The lang EXISTS but is not one of the project's languages: import it (the
		// data is not wrong), but say so — nobody will be able to see it until the
		// project's lang list includes it.
		if (!projectLangs.includes(code)) {
			warnings.addBuilt(() =>
				issue(
					ctx,
					`WARNING: lang ${code} was imported, but it will not be accessible until the project languages include it`,
					// SEC7-143: echo only the offending code, never the full raw CSV cell.
					code,
				),
			);
		}
		const locator: Record<string, unknown> = {
			section_tipo: LANGS_SECTION_TIPO,
			// WC-2026-08-10-section-id-int-canonical: getLangSectionIdsByCodes already
			// resolves the int address of the lg1 record.
			section_id: ids.get(code),
			from_component_tipo: ctx.componentTipo,
		};
		if (relationType !== '') locator.type = relationType;
		locators.push(locator);
	}
	return ok(locators, warnings);
};

// ---------------------------------------------------------------------------
// component_iri (PHP core/component_iri :566-1036)
// ---------------------------------------------------------------------------

function hasProtocol(value: string): boolean {
	return value.startsWith('http://') || value.startsWith('https://');
}

/** The label an imported iri item carries (T0-12): a dd1706 record id, or a text to find-or-create. */
type IriLabelTarget = IriLabelIntent['target'];

/** One conformed iri item, the label it carries (if any), or why it was refused. */
interface ConformedIriItem {
	item: Record<string, unknown> | null;
	label: IriLabelTarget | null;
	error: string | null;
	/** The refusal's registry code, when it is a typed one (a label_id out of range). */
	typed?: TypedRefusal;
	/** Something of the record that is not stored, though the item is. */
	warning?: string;
}

/**
 * A label token as a dd1706 record id — TRI-STATE: a run of decimal digits
 * naming an integer from 1 to the highest record number is the id; digits
 * beyond it are a REFUSAL (CSV-cell, ruling 2026-11-27 — never reinterpreted as
 * label TEXT, never passed on to Postgres); anything else is null (not an id).
 */
function labelRecordId(token: unknown): number | RangeRefusal | null {
	const text = typeof token === 'number' ? toPlainDigits(token) : token;
	if (typeof text !== 'string' || !/^[0-9]+$/.test(text.trim())) return null;
	const digits = text.trim();
	const preview = digits.length > 64 ? `${digits.slice(0, 61)}...` : digits;
	const outside = outsideRecordRange(digits, `label_id '${preview}'`);
	if (outside !== null) return outside;
	const id = Number(digits);
	return id >= 1 ? id : null;
}

/** A JSON number as its integer digits ('1e+21' → the digits), or its text when not an integer. */
function toPlainDigits(value: number): string {
	return Number.isInteger(value) && value >= 0 ? BigInt(value).toString() : String(value);
}

/**
 * A label with nothing to label is refused (T0-12): the label is the dd560
 * FRAME of an item, so an item that is neither an iri nor a (deprecated)
 * title would store an empty literal item only to hang the frame on it.
 */
const LABEL_NEEDS_IRI = 'IGNORED: a label needs an iri — the record carries a label and no iri';

/**
 * One iri record: 'https://…' | '<label>, https://…' | '<label_id>, https://…' |
 * 'https://…, <label>' — the last is what the text export of a link writes, v6 and v7
 * (its label is always text there: a number is no record id).
 *
 * The LABEL never lands on the item (T0-12): conform is pure (it runs at
 * plan/preview time, outside any transaction), so it returns the clean item
 * plus the label TARGET — a NUMERIC token is a dd1706 record id, a TEXT token a
 * label value to find-or-create — and the executor resolves and writes it as
 * the item's dd560 frame inside the row transaction (import_iri_label.ts).
 */
function conformIriRecord(
	record: string,
	fieldsSeparator: string,
	ctx: ImportConformContext,
): ConformedIriItem {
	// THE match trim (concepts/match_text.ts) — the rule the Postgres label
	// match fold strips with, so a padded label folds like its stored twin.
	const fields = splitList(record, fieldsSeparator, ctx).map(trimMatchText);
	const first = fields[0] ?? '';
	const item: Record<string, unknown> = {};
	let label: IriLabelTarget | null = null;

	if (hasProtocol(first)) {
		item.iri = first;
	} else if (first !== '') {
		const sectionId = labelRecordId(first);
		if (sectionId !== null && typeof sectionId === 'object') {
			return refusedIriItem(sectionId.msg, sectionId.typed);
		}
		label = sectionId !== null ? { section_id: sectionId } : { label: first };
	}
	const second = fields[1] ?? '';
	if (hasProtocol(first) && second !== '' && !hasProtocol(second)) {
		return { item, label: { label: fields.slice(1).join(fieldsSeparator) }, error: null };
	}
	const unread = fields.slice(2).find((field) => field !== '') ?? '';
	if (unread !== '') {
		return refusedIriItem(
			`IGNORED: malformed data, '${unread}' after the iri in ${asText(record)}`,
		);
	}
	if (hasProtocol(second)) item.iri = second;

	if (item.iri === undefined) {
		const error = label === null ? `IGNORED: malformed data ${asText(record)}` : LABEL_NEEDS_IRI;
		return { item: null, label: null, error };
	}
	const conformed: ConformedIriItem = { item, label, error: null };
	// 'url, url': the second is the link; the first is no label and is not stored.
	if (hasProtocol(first) && item.iri !== first) {
		conformed.warning = `WARNING: only ${item.iri} was stored, not ${first} before it`;
	}
	return conformed;
}

/**
 * The keys a json iri ITEM may carry (T2-IMP-2): the stored item shape (`id`,
 * `iri`, `lang`, deprecated `title` — so a raw export re-imports) plus
 * `label_id`, which never lands on the item (T0-12). Any other key refuses the
 * cell naming it: kept verbatim it would be stored on every row, read by
 * nothing, forever. (PHP copied a whitelist and DROPPED the rest silently.)
 */
const IRI_ITEM_KEYS: ReadonlySet<string> = new Set(['iri', 'id', 'title', 'lang', 'label_id']);

/** A refused item: no item, no label, the reason (and its code, when typed). */
function refusedIriItem(error: string, typed?: TypedRefusal): ConformedIriItem {
	return typed === undefined
		? { item: null, label: null, error }
		: { item: null, label: null, error, typed };
}

/** One whitelisted field read: its conformed value (undefined = absent) or why it was refused. */
type IriFieldOutcome = { value: unknown } | { error: string };

/**
 * `iri`, when present: a string with an http(s) protocol, TRIMMED. A BLANK iri
 * (null, "", whitespace) is ABSENT, like the other fields and PHP's `!empty`:
 * the edit UI stores a title-only row as `{iri:"",title:"…"}`, so refusing it
 * would break a raw export's re-import.
 */
function iriFieldOf(raw: unknown, value: string): IriFieldOutcome {
	if (isBlankIriField(raw)) return { value: undefined };
	if (typeof raw !== 'string') {
		return { error: `IGNORED: malformed data, iri must be a string ${asText(value)}` };
	}
	const iri = raw.trim();
	return hasProtocol(iri) ? { value: iri } : { error: `IGNORED: malformed data ${asText(value)}` };
}

function isPositiveSafeInteger(raw: unknown): raw is number {
	return typeof raw === 'number' && Number.isSafeInteger(raw) && raw >= 1;
}

/** `id`, when present (null = absent): a positive integer — the item id a frame pairs with. */
function idFieldOf(raw: unknown, value: string): IriFieldOutcome {
	if (raw === undefined || raw === null) return { value: undefined };
	return isPositiveSafeInteger(raw)
		? { value: raw }
		: { error: `IGNORED: malformed data, iri item id must be a positive integer ${asText(value)}` };
}

/** A text field (`title`, `lang`), when present (null = absent): a string. */
function textFieldOf(key: string): (raw: unknown, value: string) => IriFieldOutcome {
	return (raw, value) => {
		if (raw === undefined || raw === null) return { value: undefined };
		return typeof raw === 'string'
			? { value: raw }
			: { error: `IGNORED: malformed data, iri item ${key} must be a string ${asText(value)}` };
	};
}

/** The stored fields of an iri item and the rule each is conformed by (`label_id` is split apart). */
const IRI_FIELD_RULES: readonly (readonly [
	string,
	(raw: unknown, value: string) => IriFieldOutcome,
])[] = [
	['iri', iriFieldOf],
	['id', idFieldOf],
	['title', textFieldOf('title')],
	['lang', textFieldOf('lang')],
];

/**
 * THE conformer of one json object iri item, flat and lang-keyed alike
 * (T2-IMP-2): an unknown key refused naming it; each stored field by its rule
 * (IRI_FIELD_RULES); then the `label_id` split (withJsonLabel), which also
 * refuses an item with neither an iri nor a title (`{}` never stores `[{}]`).
 */
function conformIriObject(raw: Record<string, unknown>, value: string): ConformedIriItem {
	const unknownKey = Object.keys(raw).find((key) => !IRI_ITEM_KEYS.has(key));
	if (unknownKey !== undefined) {
		return refusedIriItem(`IGNORED: unknown key "${unknownKey}" in an iri item ${asText(value)}`);
	}
	const item: Record<string, unknown> = {};
	for (const [key, rule] of IRI_FIELD_RULES) {
		const outcome = rule(raw[key], value);
		if ('error' in outcome) return refusedIriItem(outcome.error);
		if (outcome.value !== undefined) item[key] = outcome.value;
	}
	return withJsonLabel(item, raw.label_id, value);
}

/** An item with neither an iri nor a (deprecated) title: nothing to store, nothing to label. */
function hasNothingToLabel(item: Record<string, unknown>): boolean {
	return isBlankIriField(item.iri) && isBlankIriField(item.title);
}

/** An item that names no label: kept, unless it is empty. */
function unlabelledIriItem(item: Record<string, unknown>, value: string): ConformedIriItem {
	return hasNothingToLabel(item)
		? refusedIriItem(`IGNORED: an iri item needs an iri or a title ${asText(value)}`)
		: { item, label: null, error: null };
}

/**
 * The item's `label_id` as its label target (T0-12). A `label_id` that is not a
 * dd1706 record id is refused; so is a label on an item with neither an iri nor
 * a title ("a label needs an iri").
 */
function withJsonLabel(
	item: Record<string, unknown>,
	labelId: unknown,
	value: string,
): ConformedIriItem {
	if (isAbsentLabelId(labelId)) return unlabelledIriItem(item, value);
	const sectionId = labelRecordId(labelId);
	if (sectionId === null) {
		return refusedIriItem(`IGNORED: label_id ${asText(labelId)} is not a label record id (dd1706)`);
	}
	if (typeof sectionId === 'object') return refusedIriItem(sectionId.msg, sectionId.typed);
	if (hasNothingToLabel(item)) return refusedIriItem(LABEL_NEEDS_IRI);
	return { item, label: { section_id: sectionId }, error: null };
}

/** A `label_id` key that names no label at all (missing, null or empty). */
function isAbsentLabelId(labelId: unknown): boolean {
	return labelId === undefined || labelId === null || labelId === '';
}

function isBlankIriField(value: unknown): boolean {
	return (
		value === undefined || value === null || (typeof value === 'string' && value.trim() === '')
	);
}

/** Collects the conformed items of one array plus the label intents that index into it. */
class IriItemCollector {
	readonly items: unknown[] = [];
	readonly intents: IriLabelIntent[] = [];
	constructor(
		private readonly lang: string | null,
		/** One warning of the cell, built when it is listed. */
		private readonly warn: (msg: string) => void,
	) {}

	add(conformed: ConformedIriItem): void {
		if (conformed.item === null) return;
		if (conformed.warning !== undefined) this.warn(conformed.warning);
		if (conformed.label !== null) {
			this.intents.push({
				slot: IRI_LABEL_SLOT,
				lang: this.lang,
				item: this.items.length,
				target: conformed.label,
			});
		}
		this.items.push(conformed.item);
	}
}

/** The warnings of one iri cell, whatever its languages, and the door its collectors add them by. */
function iriWarnings(
	value: string,
	ctx: ImportConformContext,
): { warnings: CellWarnings; warn: (msg: string) => void } {
	const warnings: CellWarnings = new CappedLines();
	return { warnings, warn: (msg) => warnings.addBuilt(() => issue(ctx, msg, value)) };
}

/** The fixed label slot of component_iri. */
const IRI_LABEL_SLOT = 'dd560';

/** ok(), carrying the label intents and the warnings when there are any. */
function okWithLabels(
	result: unknown,
	intents: IriLabelIntent[],
	warnings: CellWarnings,
): ConformResult {
	const conformed = ok(result, warnings);
	if (intents.length > 0) conformed.derivedFrames = intents;
	return conformed;
}

/** One json item (object or string record), both branches alike; any other scalar is refused. */
function conformJsonIriItem(
	item: unknown,
	value: string,
	fieldsSeparator: string,
	ctx: ImportConformContext,
): ConformedIriItem {
	if (isJsonObject(item)) return conformIriObject(item, value);
	if (typeof item === 'string') return conformIriRecord(item, fieldsSeparator, ctx);
	if (item === null) return { item: null, label: null, error: null };
	return refusedIriItem(`IGNORED: object without iri data ${asText(value)}`);
}

/** The lang-keyed json branch ({"lg-eng":[…], …}). */
function conformIriLangKeyed(
	decoded: Record<string, unknown>,
	value: string,
	fieldsSeparator: string,
	ctx: ImportConformContext,
): ConformResult {
	const out: Record<string, unknown> = {};
	const intents: IriLabelIntent[] = [];
	const { warnings, warn } = iriWarnings(value, ctx);
	for (const [lang, langValue] of Object.entries(decoded)) {
		const collector = new IriItemCollector(lang, warn);
		for (const item of Array.isArray(langValue) ? langValue : [langValue]) {
			const conformed = conformJsonIriItem(item, value, fieldsSeparator, ctx);
			if (conformed.error !== null) return fail(ctx, conformed.error, value, conformed.typed);
			collector.add(conformed);
		}
		out[lang] = collector.items;
		intents.push(...collector.intents);
	}
	return okWithLabels(out, intents, warnings);
}

/** The flat json branch (an array, or one object). */
function conformIriFlatJson(
	decoded: unknown,
	value: string,
	fieldsSeparator: string,
	ctx: ImportConformContext,
): ConformResult {
	// decodeCell (import_data.ts:67) is the ONLY producer of a JsonCell, and it
	// sets isJson ONLY when the string starts with '[' or '{' AND decodes to a
	// NON-NULL object — so inside this branch `decoded` is an array or an
	// object, never a scalar. D21 (2026-08-09): the `items === null` →
	// "IGNORED: expected array and get: …" arm that stood here was unreachable
	// by construction; it is DELETED rather than kept as false comfort in a
	// coverage report ("invariants are tripwired or deleted").
	const { warnings, warn } = iriWarnings(value, ctx);
	const collector = new IriItemCollector(null, warn);
	for (const item of Array.isArray(decoded) ? decoded : [decoded]) {
		const conformed = conformJsonIriItem(item, value, fieldsSeparator, ctx);
		if (conformed.error !== null) return fail(ctx, conformed.error, value, conformed.typed);
		collector.add(conformed);
	}
	if (collector.items.length === 0) {
		return fail(ctx, `IGNORED: object without iri data ${asText(value)}`, value);
	}
	return okWithLabels(collector.items, collector.intents, warnings);
}

/**
 * Whether a non-empty plain string has any IRI shape: a records separator, a
 * fields separator or a protocol. Anything else is malformed data.
 */
function looksLikeIriPlain(
	value: string,
	recordsSeparator: string,
	fieldsSeparator: string,
): boolean {
	return value.includes(recordsSeparator) || value.includes(fieldsSeparator) || hasProtocol(value);
}

/** The plain-string branch ('<record> | <record>', each '<label>, <iri>'). */
function conformIriPlain(
	value: string,
	recordsSeparator: string,
	fieldsSeparator: string,
	ctx: ImportConformContext,
): ConformResult {
	if (!isPlainBracketString(value)) {
		return fail(ctx, `IGNORED: malformed data ${asText(value)}`, value);
	}
	if (value === '') return ok(null);

	if (!looksLikeIriPlain(value, recordsSeparator, fieldsSeparator)) {
		return fail(ctx, `IGNORED: malformed data ${asText(value)}`, value);
	}
	const { warnings, warn } = iriWarnings(value, ctx);
	const collector = new IriItemCollector(null, warn);
	for (const record of splitList(value, recordsSeparator, ctx)) {
		const conformed = conformIriRecord(record.trim(), fieldsSeparator, ctx);
		if (conformed.error !== null) return fail(ctx, conformed.error, value, conformed.typed);
		collector.add(conformed);
	}
	return okWithLabels(collector.items, collector.intents, warnings);
}

const conformIri: ImportConformFn = async (value, json, ctx) => {
	const { getPropertiesByTipo } = await import('../ontology/resolver.ts');
	const properties = (await getPropertiesByTipo(ctx.componentTipo)) as {
		records_separator?: unknown;
		fields_separator?: unknown;
	} | null;
	const recordsSeparator =
		typeof properties?.records_separator === 'string' ? properties.records_separator : ' | ';
	const fieldsSeparator =
		typeof properties?.fields_separator === 'string' ? properties.fields_separator : ', ';

	if (!json.isJson) return conformIriPlain(value, recordsSeparator, fieldsSeparator, ctx);
	if (isLangKeyed(json.decoded)) {
		return conformIriLangKeyed(json.decoded, value, fieldsSeparator, ctx);
	}
	return conformIriFlatJson(json.decoded, value, fieldsSeparator, ctx);
};

// ---------------------------------------------------------------------------

/** id → implementation (the descriptor names the id; nothing imports a model module). */
export const IMPORT_CONFORM: Record<ImportConformId, ImportConformFn> = {
	date: conformDate,
	email: conformEmail,
	geolocation: conformGeolocation,
	input_text: conformInputText,
	iri: conformIri,
	json: conformJson,
	number: conformNumber,
	relation: conformRelation,
	select_lang: conformSelectLang,
	text_area: conformTextArea,
};
