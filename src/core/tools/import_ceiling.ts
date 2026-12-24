/**
 * THE IMPORT CEILING — one law for every file import (CSV, Zotero, MARC21).
 *
 * WHAT IT BOUNDS. An import is read, parsed and checked whole before its first
 * write (a refused file writes nothing), so what it HOLDS is the memory it
 * costs. The byte ceiling (`CSV_INGEST_MAX_BYTES`, import_csv.ts, shared by the
 * three doors) never bounded that: a byte is not a unit of memory. A 64 MB file
 * of blank lines is 64 M rows; a 64 MB CSL-JSON `[{},{},…]` is 21 M items; a
 * 64 MB MARC file of `\x1fa` is 32 M subfields — each tens of GB once parsed,
 * planned or mapped (RCY-017 Zotero, RCY-018/055 CSV, RCY-051 MARC21).
 *
 * THE LAW. Two counts, charged BEFORE the work they measure:
 *   - RECORDS — CSV rows (blank lines included: each is a row the plan carries),
 *     Zotero items, MARC records;
 *   - UNITS — the values those records carry: CSV cells (rows × columns) and
 *     the values inside a cell, the JSON values of a Zotero export (every field,
 *     name and date part), MARC subfields (and control fields) — and, at every
 *     door, the LIST pieces a conform facet splits a flat value into
 *     (`splitImportList`, RCZ-008: '1,2,3', 'a|b', ' | ').
 * Each format WEIGHS its input with a linear scan that allocates nothing per
 * value (`weighJsonArray` here, the CSV parser's own row/cell tally, the MARC
 * delimiter count, the separator count of `splitImportList`) and charges the
 * tally before the value is materialized; the first charge past a bound throws.
 * A CSV file's plan charges its list pieces to the FILE's ceiling, from where
 * the parse left it (import_csv.ts CsvPlanCeiling); a Zotero / MARC21 value is
 * charged to a ceiling of its own at the installation's bounds (a value never
 * splits into more values than a whole import may hold). What one import holds at once is what is
 * charged against ONE ceiling: a CSV import plans and writes each file before
 * it reads the next (one ceiling per file); a Zotero or MARC21 import resolves
 * the whole batch together (one ceiling per batch).
 *
 * THE REFUSAL is the operator's: `request.invalid` (public disclosure) with a public sentence
 * naming the file, the count and the bound (and the key that raises it) —
 * nothing imported, the file can be split. Refused, never truncated: a cut
 * import would pass for the whole file.
 *
 * The numbers are configuration (`DEDALO_IMPORT_MAX_RECORDS`,
 * `DEDALO_IMPORT_MAX_UNITS`, src/config/catalog/ops.ts).
 *
 * Gate: test/unit/import_ceiling_native.test.ts (every door, at the ceiling,
 * refused with a bounded heap; the weighers linear).
 */

import { config } from '../../config/config.ts';
import { DedaloError } from '../errors/index.ts';

/** The bounds of one import. */
export interface ImportCeilingLimits {
	readonly maxRecords: number;
	readonly maxUnits: number;
}

/** The running tally of one import (one file for CSV, one batch for Zotero / MARC21). */
export interface ImportCeiling {
	records: number;
	units: number;
	readonly limits: ImportCeilingLimits;
}

/** The installation's bounds. */
export function importCeilingLimits(): ImportCeilingLimits {
	return { maxRecords: config.ops.importMaxRecords, maxUnits: config.ops.importMaxUnits };
}

/** A fresh tally (the configured bounds unless a gate passes its own). */
export function openImportCeiling(
	limits: ImportCeilingLimits = importCeilingLimits(),
): ImportCeiling {
	return { records: 0, units: 0, limits };
}

/** The operator sentence of a refusal — exported so a worker-side refusal says the same words. */
export function importCeilingSentence(
	label: string,
	what: 'records' | 'values',
	limit: number,
): string {
	const key = what === 'records' ? 'DEDALO_IMPORT_MAX_RECORDS' : 'DEDALO_IMPORT_MAX_UNITS';
	return `${label}: the import holds more than ${limit} ${what}, the most this server reads in one import (${key}). Nothing was imported — split the file and import the parts.`;
}

/** THE refusal. */
export function importCeilingExceeded(
	label: string,
	what: 'records' | 'values',
	limit: number,
): DedaloError {
	const sentence = importCeilingSentence(label, what, limit);
	return new DedaloError('request.invalid', {
		message: sentence,
		publicMessage: sentence,
		coordinates: { bound: what, limit },
	});
}

/** Charge `records` and `units` BEFORE the work they measure; throws past either bound. */
export function chargeImport(
	ceiling: ImportCeiling,
	label: string,
	records: number,
	units: number,
): void {
	ceiling.records += records;
	ceiling.units += units;
	if (ceiling.records > ceiling.limits.maxRecords) {
		throw importCeilingExceeded(label, 'records', ceiling.limits.maxRecords);
	}
	if (ceiling.units > ceiling.limits.maxUnits) {
		throw importCeilingExceeded(label, 'values', ceiling.limits.maxUnits);
	}
}

// ---------------------------------------------------------------------------
// JSON — the weigher of a JSON array document (the CSL-JSON door)
// ---------------------------------------------------------------------------

/** The scan state of {@link weighJsonArray}. */
interface JsonScan {
	readonly text: string;
	readonly ceiling: ImportCeiling;
	readonly label: string;
	depth: number;
}

/** What a character starts, for the scan (an ASCII table; everything else is OTHER). */
const JsonChar = {
	Other: 0,
	Open: 1,
	Close: 2,
	Quote: 3,
	Bare: 4,
	/** Ends a bare scalar: `,` or a blank (a closing bracket ends it too). */
	Delimiter: 5,
} as const;

const JSON_CHAR_CLASS: Uint8Array = (() => {
	const table = new Uint8Array(128);
	for (const ch of '[{') table[ch.charCodeAt(0)] = JsonChar.Open;
	for (const ch of ']}') table[ch.charCodeAt(0)] = JsonChar.Close;
	table[0x22] = JsonChar.Quote;
	for (const ch of '-0123456789tfn') table[ch.charCodeAt(0)] = JsonChar.Bare;
	table[0x2c] = JsonChar.Delimiter;
	for (let code = 0; code <= 0x20; code++) table[code] = JsonChar.Delimiter;
	return table;
})();

/** The class of the character at `at` (non-ASCII is OTHER). */
function charClass(text: string, at: number): number {
	return JSON_CHAR_CLASS[text.charCodeAt(at)] ?? JsonChar.Other;
}

/** One value starts at the scan's current depth (before it is entered): count it. */
function noteValue(scan: JsonScan): void {
	chargeImport(scan.ceiling, scan.label, scan.depth === 1 ? 1 : 0, 1);
}

/** Index just past the string opening at `from` (a `"`); text.length when unterminated. */
function skipString(text: string, from: number): number {
	let at = from + 1;
	while (at < text.length) {
		const code = text.charCodeAt(at);
		if (code === 0x22) return at + 1;
		at += code === 0x5c ? 2 : 1;
	}
	return text.length;
}

/** Is the string that ended at `end` an object KEY (the next non-blank character is ':')? */
function isObjectKey(text: string, end: number): boolean {
	let at = end;
	while (at < text.length && text.charCodeAt(at) <= 0x20) at += 1;
	return text.charCodeAt(at) === 0x3a;
}

/** Index just past the bare scalar (number, true, false, null) starting at `from`. */
function skipBareScalar(text: string, from: number): number {
	let at = from + 1;
	while (at < text.length && !isScalarEnd(charClass(text, at))) at += 1;
	return at;
}

/** Maximum JSON nesting depth accepted before JSON.parse (SEC7-150; as SERVER_REQUEST_MAX_DEPTH). */
const JSON_MAX_NESTING_DEPTH = 64;

/** The refusal of a too deep document: names the file and the bound (as importCeilingExceeded). */
function importTooDeep(label: string): DedaloError {
	const sentence = `${label}: its JSON is nested more than ${JSON_MAX_NESTING_DEPTH} levels deep`;
	return new DedaloError('request.invalid', { message: sentence, publicMessage: sentence });
}

export const __test = { JSON_MAX_NESTING_DEPTH };

function isScalarEnd(kind: number): boolean {
	return kind === JsonChar.Delimiter || kind === JsonChar.Close;
}

/** One step per character class; each returns the index the scan resumes at. */
const JSON_STEPS: readonly ((scan: JsonScan, at: number) => number)[] = [
	(_scan, at) => at + 1,
	(scan, at) => {
		noteValue(scan);
		scan.depth += 1;
		if (scan.depth > JSON_MAX_NESTING_DEPTH) {
			throw importTooDeep(scan.label);
		}
		return at + 1;
	},
	(scan, at) => {
		scan.depth -= 1;
		return at + 1;
	},
	(scan, at) => {
		const end = skipString(scan.text, at);
		if (!isObjectKey(scan.text, end)) noteValue(scan);
		return end;
	},
	(scan, at) => {
		noteValue(scan);
		return skipBareScalar(scan.text, at);
	},
	(_scan, at) => at + 1,
];

/**
 * Charge a JSON document's top-level array ITEMS (records) and VALUES (units)
 * against `ceiling` WITHOUT parsing it: one pass over the text, no allocation
 * per value, stopping at the first bound broken. Run it BEFORE `JSON.parse`.
 * The count is EXACT for well-formed JSON whose root is an array (an object key
 * is a string but not a value: it is told apart by the ':' that follows it);
 * malformed text is left to JSON.parse to refuse.
 */
export function weighJsonArray(text: string, ceiling: ImportCeiling, label: string): void {
	const scan: JsonScan = { text, ceiling, label, depth: 0 };
	let at = 0;
	while (at < text.length) {
		at = (JSON_STEPS[charClass(text, at)] as (scan: JsonScan, at: number) => number)(scan, at);
	}
}

// ---------------------------------------------------------------------------
// LIST VALUES — the values inside one flat value (RCZ-008)
// ---------------------------------------------------------------------------

/**
 * How many times `separator` occurs in `text` (non-overlapping, left to right —
 * exactly the pieces `text.split(separator)` makes, minus one). An `indexOf`
 * walk: no allocation per hit. An empty separator splits per character.
 */
export function countSeparators(text: string, separator: string): number {
	if (separator === '') return Math.max(0, text.length - 1);
	let count = 0;
	let at = text.indexOf(separator);
	while (at !== -1) {
		count += 1;
		at = text.indexOf(separator, at + separator.length);
	}
	return count;
}

/**
 * THE ONE SPLIT of an imported flat value into a list (RCZ-008). A conform facet
 * turns a FLAT value into many values by splitting it — relation ids '1,2,3',
 * dates 'a|b', date ranges 'a<>b', iri records ' | ' and their fields, emails,
 * lang codes. The parser charges such a cell as ONE unit (it does not know the
 * column's model), but the facet builds an object per piece: a 64 MB '1,1,…'
 * cell is 32 M locators, ~4.8 GB, from one read-level preflight. So every
 * splitting facet splits HERE: the pieces are counted first (no allocation),
 * charged to the import's ceiling as UNITS, and only then is the value split —
 * the first charge past the bound throws the import's own refusal, before a
 * single piece exists. The twin of the JSON-cell weigh (import_csv.ts
 * chargeJsonCell): a value's inner values are units, whatever their syntax.
 *
 * WHAT IS CHARGED: the pieces BEYOND the one the value already is — its
 * separator count. The value itself was counted where it entered (the parser's
 * unit for a CSV cell; conformImportData's per-value ceiling otherwise), and a
 * piece split again ('a<>b' inside 'a<>b|c', an IRI record's fields) adds only
 * ITS extra pieces: a value is charged exactly its leaves, never a piece twice.
 */
export function splitImportList(
	text: string,
	separator: string,
	ceiling: ImportCeiling,
	label: string,
): string[] {
	chargeImport(ceiling, label, 0, countSeparators(text, separator));
	return text.split(separator);
}
