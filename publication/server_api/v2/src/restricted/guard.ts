/**
 * THE TWO DOORS every published row and every question about one passes (RESTRICTED_TERMS):
 *
 *   - `blankRows` — what comes OUT. The pool calls it on every row read (db/pool.ts dbExecute),
 *     so a service, a route, a tool or a format added later serves blanked text without knowing.
 *   - `askedOf` — what can be ASKED. The database compares the STORED text, so a filter, a sort, a
 *     search or a count would confirm a hidden word that no answer shows. A record whose column holds
 *     a restricted passage therefore answers no question about that column: the callers that build a
 *     WHERE or an ORDER BY over a published column leave it out of the match (or sort it as NULL),
 *     whatever the word asked for — in the public part of the text too. It is left out BY ITS KEY,
 *     known beforehand (./withheld.ts): its text is not read, so the time says nothing either.
 *
 * Gates: tests/restricted-passages.test.ts (the census of the ways out, and of the statements) and
 * the root suite's publication_api_v2_restricted_native (two publications that differ only in the
 * hidden words must answer every request alike, on a real MariaDB).
 */

import { COLUMNS } from '../constants';
import type { DbRow } from '../db/types';
import { blankPassages, restrictedMarks, type TagTest } from './blank';
import {
	ownRecordsOf,
	quotedName,
	restrictedTerms,
	type TableRestriction,
	tagTestFor,
	type Withheld,
} from './passages';

/** Columns that hold a key, never a text. */
export const KEY_COLUMNS: ReadonlySet<string> = new Set([COLUMNS.SECTION_ID, COLUMNS.LANG]);

/** The DATA_TYPEs that can hold a text. */
const TEXT_TYPE = /char|text|blob|binary|json/i;

/**
 * A projection the CLIENT chose, with the record key it left out: a row that does not say its
 * record is blanked by every restricted tag number, so `fields=rsc36` would hide more than
 * `fields=section_id,rsc36`. The pool drops the added key (db/pool.ts RowReadDeclaration).
 */
export function keyedColumns(
	chosen: readonly string[],
	tableColumns: readonly string[],
): { columns: string[]; keyAdded: boolean } {
	const keyAdded =
		restrictedTerms().length > 0 &&
		!chosen.includes(COLUMNS.SECTION_ID) &&
		tableColumns.includes(COLUMNS.SECTION_ID);
	return { columns: keyAdded ? [...chosen, COLUMNS.SECTION_ID] : [...chosen], keyAdded };
}

/** Blank the rows of a table, IN PLACE (they were just read), before anyone decodes, cuts or serves them. */
export function blankRows(rows: DbRow[], restriction: TableRestriction): void {
	for (const row of rows) {
		const record = row[COLUMNS.SECTION_ID];
		for (const column in row) {
			const isRestricted = tagTestFor(restriction, column, record);
			if (isRestricted !== null) row[column] = blankCell(row[column], isRestricted);
		}
	}
}

/** One cell as it may be served; null for one that cannot be blanked in parts. */
function blankCell(value: unknown, isRestricted: TagTest): unknown {
	if (typeof value === 'string') return blankPassages(value, isRestricted);
	if (typeof value !== 'object' || value === null) return value;
	// A BLOB column: one byte, one character, so the bytes around the passages come back as they were.
	if (value instanceof Uint8Array) {
		return Buffer.from(
			blankPassages(Buffer.from(value).toString('latin1'), isRestricted),
			'latin1',
		);
	}
	// A JSON column, which the driver answers parsed.
	const strings = stringsOf(value);
	return strings === null || isSplit(strings, isRestricted) ? null : blankJson(value, isRestricted);
}

const isPlainObject = (value: object): value is Record<string, unknown> =>
	[Object.prototype, null].includes(Object.getPrototypeOf(value));

/** The children of a JSON value, names included, in text order; null for what is not JSON. */
function childrenOf(value: object): unknown[] | null {
	if (Array.isArray(value)) return value;
	return isPlainObject(value) ? Object.entries(value).flat() : null;
}

/** Every string of a JSON value, names included, in text order; null when it holds something else. */
function stringsOf(value: unknown): string[] | null {
	if (typeof value === 'string') return [value];
	if (typeof value !== 'object' || value === null) return [];
	const strings: string[] = [];
	for (const child of childrenOf(value) ?? [undefined]) {
		const inner = child === undefined ? null : stringsOf(child);
		if (inner === null) return null;
		for (const text of inner) strings.push(text);
	}
	return strings;
}

/**
 * Whether a restricted passage may run from one string into another: a string that does not close
 * what it opens, or a mark that only the strings put together spell.
 */
function isSplit(strings: readonly string[], isRestricted: TagTest): boolean {
	let marks = 0;
	for (const text of strings) {
		const { count, paired } = restrictedMarks(text, isRestricted);
		if (!paired) return true;
		marks += count;
	}
	return restrictedMarks(strings.join(''), isRestricted).count !== marks;
}

function blankJson(value: unknown, isRestricted: TagTest): unknown {
	if (typeof value === 'string') return blankPassages(value, isRestricted);
	if (typeof value !== 'object' || value === null) return value;
	if (Array.isArray(value)) return value.map((item) => blankJson(item, isRestricted));
	return Object.fromEntries(
		Object.entries(value).map(([name, item]) => [
			blankPassages(name, isRestricted),
			blankJson(item, isRestricted),
		]),
	);
}

/** The records whose text may hold a restricted passage, as SQL; '' when any record may. */
function recordClause(byRecord: TableRestriction['byRecord']): string {
	if (byRecord === null) return '';
	const ids = [...byRecord.keys()];
	// Integers by construction (passages.ts passageOf), never text.
	return ids.length === 0 ? 'FALSE' : `\`${COLUMNS.SECTION_ID}\` IN (${ids.join(', ')})`;
}

/** Whether a column can hold a passage at all. */
export function mayHoldText(name: string, type: string): boolean {
	return !KEY_COLUMNS.has(name) && TEXT_TYPE.test(type);
}

/**
 * The tag numbers as a REGEXP; any number when they are unknown, or too many for one pattern
 * (PCRE's 64 KB): more records then leave a search, none is told.
 */
const MAX_PATTERN_TAGS = 2000;
function tagPattern(tags: ReadonlySet<number> | null): string {
	return tags === null || tags.size > MAX_PATTERN_TAGS ? '[0-9]+' : `0*(${[...tags].join('|')})`;
}

/**
 * The SQL condition "this cell holds a restricted passage" — never NULL, no bound parameter. It reads
 * the mark's words alone (`index-n-7`), whatever its brackets are stored as: a cell it names in
 * excess only leaves a search. It READS THE TEXT, so it is asked once per column and never beside a
 * searched word (./withheld.ts).
 */
export function restrictedCellSql(restriction: TableRestriction, column: string): string {
	const marked = `COALESCE(${quotedName(column)} REGEXP '(?i)index-[a-z]-${tagPattern(restriction.tags)}([^0-9]|$)', FALSE)`;
	const records = recordClause(ownRecordsOf(restriction, column));
	return records === '' ? marked : `(${records} AND ${marked})`;
}

/** The SQL condition "this row answers no question about the column" — by its key, never NULL. */
export function withheldRowSql(withheld: Withheld, qualifier?: string): string {
	if (withheld === 'every') return 'TRUE';
	const prefix = qualifier === undefined ? '' : `${qualifier}.`;
	// Integers by construction (withheld.ts); a row without a key is withheld.
	return `COALESCE(${prefix}\`${COLUMNS.SECTION_ID}\` IN (${withheld.join(', ')}), TRUE)`;
}

/**
 * `predicate`, never met by a withheld row (`hidden`: withheldRowSql; null = the predicate as it is).
 * A CASE, not an AND: the database may read an index with the searched word first and drop the
 * withheld rows after, and the time that takes tells that they hold it.
 */
export function askedOf(hidden: string | null, predicate: string): string {
	return hidden === null ? predicate : `CASE WHEN ${hidden} THEN FALSE ELSE ${predicate} END`;
}
