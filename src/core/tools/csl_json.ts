/**
 * CSL-JSON — the Zotero export format tool_import_zotero reads (Zotero:
 * Export Library… → "CSL JSON"; PHP tool_import_zotero read it with
 * `json_decode(file_get_contents())`). PURE: no database, no ontology. The
 * mapping onto a section's components lives in zotero_map.ts; this module only
 * reads the file and turns each CSL variable into its stored value shape.
 *
 * A CSL-JSON export is an ARRAY of item objects, one per bibliographic record:
 *
 *   [{"id": "http://zotero.org/users/1/items/ABCD1234", "type": "book",
 *     "title": "…", "author": [{"family": "Smith", "given": "Jane"}],
 *     "issued": {"date-parts": [[2014, 12, 30]]}, "ISBN": "…", …}]
 *
 * VARIABLES ARE DISPATCHED BY THEIR CSL KIND (CSL 1.0.2 §Appendix IV), not by
 * the handful of names PHP special-cased: every NAME variable (author, editor,
 * translator, container-author …) is a list of names; every DATE variable
 * (issued, accessed, original-date …) is a date; everything else is a scalar.
 * PHP converted `author` and `issued`/`accessed` only, and wrote every other
 * name or date variable as the raw object.
 *
 * WC-2026-11-12-zotero-csl-json-import names every divergence from PHP.
 */

/** One CSL item, as decoded. */
import { isJsonObject } from '../concepts/guards.ts';

export type CslItem = Record<string, unknown>;

/** The CSL name variables (CSL 1.0.2 Appendix IV, "Name Variables"). */
export const CSL_NAME_VARIABLES: ReadonlySet<string> = new Set([
	'author',
	'chair',
	'collection-editor',
	'compiler',
	'composer',
	'container-author',
	'contributor',
	'curator',
	'director',
	'editor',
	'editorial-director',
	'executive-producer',
	'guest',
	'host',
	'illustrator',
	'interviewer',
	'narrator',
	'organizer',
	'original-author',
	'performer',
	'producer',
	'recipient',
	'reviewed-author',
	'script-writer',
	'series-creator',
	'translator',
]);

/** The CSL date variables (CSL 1.0.2 Appendix IV, "Date Variables"). */
export const CSL_DATE_VARIABLES: ReadonlySet<string> = new Set([
	'accessed',
	'available-date',
	'event-date',
	'issued',
	'original-date',
	'submitted',
]);

/** The parsed export: its items, or why the file is not a CSL-JSON export. */
export type CslParse = { items: CslItem[]; error: null } | { items: []; error: string };

/**
 * Read a CSL-JSON export. The top level must be an ARRAY whose every element is
 * an item OBJECT; anything else is not a Zotero CSL-JSON export and the whole
 * file is refused (one error line — PHP iterated whatever `json_decode` gave and
 * wrote nothing, or wrote the keys of a top-level object as records).
 */
export function parseCslJson(text: string): CslParse {
	const parsed = tryParseCslJson(text);
	if (parsed === null) {
		return { items: [], error: 'not valid JSON — export the library again as "CSL JSON"' };
	}
	const decoded = parsed.value;
	if (!Array.isArray(decoded)) {
		return {
			items: [],
			error:
				'not a CSL-JSON export: the top level must be a list of items (Zotero: Export → "CSL JSON")',
		};
	}
	const bad = decoded.findIndex((item) => !isJsonObject(item));
	if (bad !== -1) {
		return { items: [], error: `not a CSL-JSON export: item #${bad + 1} is not an object` };
	}
	return { items: decoded as CslItem[], error: null };
}

function tryParseCslJson(text: string): { value: unknown } | null {
	try {
		return { value: JSON.parse(text) as unknown };
	} catch (error) {
		// swallow:probe invalid JSON syntax; caller returns parse error
		if (!(error instanceof SyntaxError)) throw error;
		return null;
	}
}

/** A per-value refusal (the field is not written; the stored value is untouched). */
export interface CslRefusal {
	refusal: string;
}

/** A scalar CSL value as text: a string, or a finite number as its digits. */
export function cslScalar(value: unknown): string | null {
	if (typeof value === 'string') return value;
	if (typeof value === 'number' && Number.isFinite(value)) return String(value);
	return null;
}

/** The text parts of a CSL name, in display order (CSL 1.0.2, names). */
const CSL_NAME_PARTS = [
	'given',
	'dropping-particle',
	'non-dropping-particle',
	'family',
	'suffix',
] as const;
/** Every key of a CSL name the reader knows: its texts, and how they are formatted or sorted. */
const CSL_NAME_KEYS: ReadonlySet<string> = new Set([
	...CSL_NAME_PARTS,
	'literal',
	'comma-suffix',
	'static-ordering',
	'parse-names',
]);

/** One more part of a name: "d'" and "al-" touch what follows, every other part takes a space. */
function appendNamePart(name: string, part: string): string {
	if (name === '' || part === '') return name + part;
	return /['’-]$/.test(name) ? name + part : `${name} ${part}`;
}

/**
 * ONE CSL name as display text: `literal` (an institution), else its parts in
 * order — "Vincent van Gogh", "Martin Luther King Jr." (", Jr." when the source
 * says `comma-suffix`). Zotero writes a particle and a suffix apart from the
 * family name; PHP's zotero_name_to_name read `given` and `family` alone and
 * stored another name (RDA-910). Each part is trimmed, so a name with one part
 * keeps no stray space. A name with none is null (nothing to store).
 */
function cslName(name: unknown): string | null {
	if (!isJsonObject(name)) return null;
	const literal = namePart(name.literal);
	if (literal !== '') return literal;
	const suffix = namePart(name.suffix);
	const main = CSL_NAME_PARTS.filter((part) => part !== 'suffix')
		.map((part) => namePart(name[part]))
		.reduce(appendNamePart, '');
	if (main === '') return null;
	if (suffix === '') return main;
	return name['comma-suffix'] === true ? `${main}, ${suffix}` : `${main} ${suffix}`;
}

/** The keys of a name list that hold a text the reader does not know: reported, never lost in silence. */
export function cslUnreadNameParts(value: unknown): string[] {
	const names = Array.isArray(value) ? value.filter(isJsonObject) : [];
	const unread = names.flatMap((name) =>
		Object.keys(name).filter((key) => !CSL_NAME_KEYS.has(key) && namePart(name[key]) !== ''),
	);
	return [...new Set(unread)];
}

/** One name part as trimmed text ('' when absent or not a scalar). */
function namePart(value: unknown): string {
	return cslScalar(value)?.trim() ?? '';
}

/** A CSL name variable (a list of name objects) → one display text per name. */
export function cslNames(value: unknown): string[] | CslRefusal {
	if (!Array.isArray(value)) {
		return { refusal: 'a name variable must be a list of names' };
	}
	const names = value.map(cslName);
	if (names.some((name) => name === null)) {
		return { refusal: 'a name carries neither "literal" nor "given"/"family"' };
	}
	return names as string[];
}

/** A dd_date bound (component_date's stored `start` / `end`). */
export interface CslDdDate {
	year: number;
	month?: number;
	day?: number;
	hour?: number;
	minute?: number;
	second?: number;
}

/** A converted date: the stored item and, when part of the source was dropped, why. */
export interface CslDateOutcome {
	item: { start: CslDdDate; end?: CslDdDate };
	notices: string[];
}

/** An integer date part (CSL allows a number or its digit string). */
function datePart(value: unknown): number | null {
	const text = cslScalar(value);
	if (text === null || !/^-?\d+$/.test(text.trim())) return null;
	return Number.parseInt(text.trim(), 10);
}

/** Whether a date part says nothing (absent, null or blank) — not a part that cannot be read. */
function isAbsentPart(value: unknown): boolean {
	return value === undefined || value === null || cslScalar(value)?.trim() === '';
}

/**
 * `[year, month?, day?]` → a dd_date bound, or why not. A month or day that is WRITTEN but is no
 * integer ("June"), or a day with no month, refuses the date: storing the rest would report a less
 * exact date as imported.
 */
function boundOf(parts: unknown, which: string): CslDdDate | CslRefusal {
	const [rawYear, rawMonth, rawDay] = Array.isArray(parts) ? parts : [];
	const year = datePart(rawYear);
	if (year === null) return { refusal: `${which} has no integer year` };
	const rest = monthAndDay(rawMonth, rawDay);
	return rest === null
		? { refusal: `${which} has a month or a day that is not a number` }
		: { year, ...rest };
}

/** The written month and day (absent ones left out), or null when one cannot be read. */
function monthAndDay(rawMonth: unknown, rawDay: unknown): Omit<CslDdDate, 'year'> | null {
	if (isAbsentPart(rawDay) && isAbsentPart(rawMonth)) return {};
	const month = datePart(rawMonth);
	if (month === null) return null;
	if (isAbsentPart(rawDay)) return { month };
	const day = datePart(rawDay);
	return day === null ? null : { month, day };
}

/** A clock time `H:MM` / `H:MM:SS` (Zotero's time-of-day re-use of `season`). */
const TIME = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/;

/**
 * `season` → the bound's time, ONLY when it is a clock time. A CSL season (1-4,
 * "Spring") is not a time of day: PHP's regex read "1" as hour 1. Answers the
 * notice when a season is dropped, else null.
 */
function applySeason(bound: CslDdDate, season: unknown): string | null {
	const text = cslScalar(season);
	if (text === null || text.trim() === '') return null;
	const match = TIME.exec(text.trim());
	if (match === null) return `the season '${text}' is not a time of day — it was not imported`;
	bound.hour = Number.parseInt(match[1] as string, 10);
	bound.minute = Number.parseInt(match[2] as string, 10);
	if (match[3] !== undefined) bound.second = Number.parseInt(match[3], 10);
	return null;
}

/** The `end` bound of a two-part `date-parts`, honoured only by a range component. */
function applyEnd(
	outcome: CslDateOutcome,
	parts: readonly unknown[],
	rangeAllowed: boolean,
): CslRefusal | null {
	if (parts.length < 2) return null;
	const end = boundOf(parts[1], 'the date range end');
	if ('refusal' in end) return end;
	if (rangeAllowed) outcome.item.end = end;
	else outcome.notices.push('the date range end was not imported — the target date is not a range');
	return null;
}

/**
 * A CSL date variable → component_date's stored item (PHP zotero_date_to_dd_date):
 * `date-parts[0]` is the start, `date-parts[1]` the end (kept only when the
 * target component is a RANGE date — `rangeAllowed`), `season` a time of day
 * when it is one. A bare number / digit string is a year.
 *
 * REFUSED instead of PHP's empty `{start:{}}`: a date with no `date-parts` (a
 * `raw` / `literal` text date — "circa 1900") or no integer year. PHP saved the
 * empty date, which CLEARED the stored value on a re-import.
 */
export function cslDate(value: unknown, rangeAllowed: boolean): CslDateOutcome | CslRefusal {
	const year = datePart(value);
	if (year !== null) return { item: { start: { year } }, notices: [] };
	if (!isJsonObject(value) || !Array.isArray(value['date-parts'])) return textDateRefusal(value);
	return datePartsDate(value, rangeAllowed);
}

/** A date without `date-parts`: refused, naming its text when it has one. */
function textDateRefusal(value: unknown): CslRefusal {
	const text = isJsonObject(value) ? cslScalar(value.raw ?? value.literal) : null;
	const named = text === null ? '' : `'${text}' `;
	return {
		refusal: `the date ${named}has no "date-parts" — a text date cannot be stored as a date`,
	};
}

/** The keys of a date object that are read; any other says something about the date. */
const DATE_KEYS_READ: ReadonlySet<string> = new Set(['date-parts', 'season']);

/** Whether a date key says something: `circa: false`, 0 and blanks say nothing. */
function saysSomething(value: unknown): boolean {
	if (value === undefined || value === null || value === false) return false;
	const text = cslScalar(value)?.trim().toLowerCase();
	return text === undefined || !['', '0', 'false'].includes(text);
}

/**
 * One notice per qualifier the date component cannot hold (RDA-1436): `circa` makes the
 * date approximate, `literal` / `raw` give it in words. The date is stored without it.
 */
function unreadDateNotices(value: Record<string, unknown>): string[] {
	const keys = Object.keys(value).filter(
		(key) => !DATE_KEYS_READ.has(key) && saysSomething(value[key]),
	);
	return keys.map((key) => {
		if (key === 'circa') {
			return "the date is approximate ('circa') — it was imported as an exact date";
		}
		const text = cslScalar(value[key]);
		return `the date's '${key}'${text === null ? '' : ` ('${text}')`} was not imported`;
	});
}

/** A `date-parts` date: start, season-as-time, end. */
function datePartsDate(
	value: Record<string, unknown>,
	rangeAllowed: boolean,
): CslDateOutcome | CslRefusal {
	const parts = value['date-parts'] as unknown[];
	const start = boundOf(parts[0], 'the date');
	if ('refusal' in start) return start;
	const outcome: CslDateOutcome = { item: { start }, notices: unreadDateNotices(value) };
	const seasonNotice = applySeason(start, value.season);
	if (seasonNotice !== null) outcome.notices.push(seasonNotice);
	return applyEnd(outcome, parts, rangeAllowed) ?? outcome;
}

/**
 * The Zotero item KEY: the last path segment of the item's `id` URI
 * ("http://zotero.org/users/1/items/ABCD1234" → "ABCD1234"; PHP
 * `end(explode('/', $id))`). An id without '/' is its own key.
 */
export function cslZoteroKey(id: string): string {
	const trimmed = id.trim();
	return trimmed.slice(trimmed.lastIndexOf('/') + 1);
}

/**
 * A Zotero item URI: `http(s)://(www.)zotero.org/<users|groups>/<id>/items/<key>`
 * (an unsynced local library: `users/local/<hash>`). Group 1 = the library,
 * group 2 = the key.
 */
const ZOTERO_ITEM_URI =
	/^https?:\/\/(?:www\.)?zotero\.org\/((?:users|groups)\/(?:local\/)?[^/\s]+)\/items\/([^/\s]+)$/i;

/** A CSL item's Zotero IDENTITY (T1-7 library, owner ruling 2026-11-27). */
export interface CslZoteroIdentity {
	/** The bare item key — display only (report lines, `refused[].item`). */
	key: string;
	/** `users/<id>` / `groups/<id>` — null when the id carries no Zotero library. */
	library: string | null;
	/**
	 * The identity the code component STORES and is matched on: the CANONICAL
	 * `http://zotero.org/<library>/items/<key>` for a Zotero item URI, else the
	 * trimmed id as written (a bare key stays bare).
	 */
	code: string;
	/** The as-written trimmed id, when it is not `code` (an earlier import may hold it). */
	spellings: string[];
	/**
	 * The LEGACY spelling — the bare key a PHP-era / earlier import stored without
	 * its library — or null when the code IS the bare key. Asked only when no
	 * record holds `code` or a spelling; a record found by it is rebound (first
	 * claim binds).
	 */
	legacyKey: string | null;
}

/**
 * The Zotero identity is LIBRARY-SCOPED: `users/1/items/K` and
 * `groups/9/items/K` are two references. The CANONICAL URI (http, no www) is
 * what is stored, so a re-export over https or www matches the same record.
 */
export function cslZoteroIdentity(id: string): CslZoteroIdentity {
	const trimmed = id.trim();
	const key = cslZoteroKey(trimmed);
	const match = ZOTERO_ITEM_URI.exec(trimmed);
	const library = match === null ? null : (match[1] as string);
	const code = library === null ? trimmed : `http://zotero.org/${library}/items/${key}`;
	return {
		key,
		library,
		code,
		spellings: trimmed === code ? [] : [trimmed],
		legacyKey: code === key ? null : key,
	};
}

/**
 * A DOI as an IRI: the resolver prefix PHP stored (`https://www.doi.org/`, kept
 * for continuity with records it imported), unless the DOI is already a URL.
 */
export function cslDoiIri(doi: string): string {
	const trimmed = doi.trim();
	return /^https?:\/\//i.test(trimmed) ? trimmed : `https://www.doi.org/${trimmed}`;
}
