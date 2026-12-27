/**
 * WHICH passages of a published database are restricted: the ones a term of RESTRICTED_TERMS
 * indexes (API v1: TERM_ID_RESTRICTED / AR_RESTRICTED_TERMS). A thesaurus row carries its
 * indexation as locators — `{section_tipo, section_id, component_tipo, tag_id}` — and a locator
 * with a `tag_id` names one passage of one record, in every language of it.
 *
 * WHOSE TEXT IS THIS CELL? The marks in a text carry a tag number, not a record: `[index-n-7]` is
 * another passage in every record. So a cell is judged by its table AND column (`ownRecordsOf`):
 *   - the transcription column of the audiovisual table (AV_MEDIA_TABLE, AV_TRANSCRIPTION_COLUMN) is
 *     the indexed text itself: by the tags of ITS record, exactly;
 *   - any other cell — an interview carrying its tapes' transcriptions, a column of the audiovisual
 *     table joined from another record — may hold the text of any record, and does not say which:
 *     every restricted tag number is blanked in it.
 *
 * FAIL CLOSED. A read that fails is the request's failure, and is never cached. A term that no
 * thesaurus table publishes (a typo, a term left out of the publication) or an indexation that
 * does not parse leaves the passages UNKNOWN: then every indexed passage of the database is
 * blanked, and the log says why.
 */

import { avSchema, restrictedTermIds } from '../config';
import { COLUMNS, PUBLICATION_SCHEMA_ID, PUBLICATION_SCHEMA_TABLE } from '../constants';
import { TTLCache } from '../db/schema-cache';
import type { DbRow } from '../db/types';
import { isNoSuchTableError } from '../errors';
import type { TagTest } from './blank';

/** A statement run by the pool itself: neither blanked nor charged to the request that met a cold cache. */
export type RawRead = (sql: string, params: unknown[]) => Promise<DbRow[]>;

/** One restricted passage. */
interface Passage {
	readonly sectionTipo: string;
	readonly recordId: number;
	readonly tagId: number;
}

/** What is restricted in ONE table: by record, or — null — the same tags whatever the record. */
export interface TableRestriction {
	/** record → its restricted tags; null when a row of the table cannot be told by its record. */
	readonly byRecord: ReadonlyMap<number, ReadonlySet<number>> | null;
	/** Every restricted tag number; null = every tag (the passages are unknown). */
	readonly tags: ReadonlySet<number> | null;
}

/** Like the schema caches: a passage newly restricted by a publication is blanked within this time. */
const PASSAGES_TTL_SECONDS = 30;

/** The records whose text in one column answers no question: their section_id, or every record. */
export type Withheld = readonly number[] | 'every';

const EVERY_PASSAGE: TableRestriction = { byRecord: null, tags: null };

export class RestrictedPassages {
	private readonly tables = new Map<string, TableRestriction | null>();
	private readonly tags: ReadonlySet<number>;
	/** The same for the same passages: what was found for them holds while it is (./withheld.ts). */
	readonly state: string;

	/** `passages` null = unknown (see the header). `tableOf`: section_tipo → table, lower case. */
	constructor(
		private readonly passages: readonly Passage[] | null,
		private readonly tableOf: ReadonlyMap<string, string>,
	) {
		this.tags = new Set(passages?.map((passage) => passage.tagId));
		this.state = stateOf(passages, tableOf);
	}

	/** What is restricted in `table`; null when nothing is. */
	of(table: string): TableRestriction | null {
		if (this.passages === null) return EVERY_PASSAGE;
		if (this.passages.length === 0) return null;
		const name = table.toLowerCase();
		let restriction = this.tables.get(name);
		if (restriction === undefined) {
			restriction = { byRecord: this.recordsOf(name, this.passages), tags: this.tags };
			this.tables.set(name, restriction);
		}
		return restriction;
	}

	/** The restricted tags of each record of AV_MEDIA_TABLE; null for any other table. */
	private recordsOf(table: string, passages: readonly Passage[]): TableRestriction['byRecord'] {
		if (table !== avSchema.mediaTable.toLowerCase()) return null;
		// It holds the indexed records whatever the map says. Declared there, a passage of a section
		// the map puts elsewhere is not its own; a section the map does not name may be.
		const isDeclared = [...this.tableOf.values()].includes(table);
		const byRecord = new Map<number, Set<number>>();
		for (const { sectionTipo, recordId, tagId } of passages) {
			if (isDeclared && (this.tableOf.get(sectionTipo) ?? table) !== table) continue;
			byRecord.set(recordId, (byRecord.get(recordId) ?? new Set()).add(tagId));
		}
		return byRecord;
	}
}

function stateOf(
	passages: readonly Passage[] | null,
	tableOf: ReadonlyMap<string, string>,
): string {
	if (passages === null) return 'every passage';
	const named = passages.map((passage) => JSON.stringify(Object.values(passage)));
	const declared = [...tableOf].map((pair) => JSON.stringify(pair));
	return new Bun.CryptoHasher('sha256')
		.update([...named.sort(), '', ...declared.sort()].join('\n'))
		.digest('hex');
}

/**
 * THE ONE DECISION of whose text a cell is, for what comes out (guard.ts blankRows) and for what can
 * be asked (restrictedCellSql): the tags restricted in each record, or null — any record, every tag.
 */
export function ownRecordsOf(
	{ byRecord }: TableRestriction,
	column: string,
): TableRestriction['byRecord'] {
	return column.toLowerCase() === avSchema.transcriptionColumn.toLowerCase() ? byRecord : null;
}

/** The tags restricted in one cell; null when none is. */
export function tagTestFor(
	restriction: TableRestriction,
	column: string,
	recordId: unknown,
): TagTest | null {
	const { tags } = restriction;
	const byRecord = ownRecordsOf(restriction, column);
	const id = isBlank(recordId) ? Number.NaN : Number(recordId);
	if (byRecord !== null && Number.isSafeInteger(id)) return ownTagTest(byRecord.get(id));
	return tags === null ? () => true : (tagId) => tags.has(tagId);
}

function ownTagTest(own: ReadonlySet<number> | undefined): TagTest | null {
	return own === undefined ? null : (tagId) => own.has(tagId);
}

let activeTerms: readonly string[] = restrictedTermIds;

/** The configured term_ids; empty = nothing is blanked and nothing of this module runs. */
export function restrictedTerms(): readonly string[] {
	return activeTerms;
}

const passagesCache = new TTLCache<RestrictedPassages>(PASSAGES_TTL_SECONDS);

/** Drops what was read of every publication — for a test that republishes. */
export function invalidateRestrictedPassages(): void {
	passagesCache.invalidate();
}

/** TEST SEAM: the setting is read once at boot, and one test process needs it both ways. null restores it. */
export function __setTestRestrictedTerms(terms: readonly string[] | null): void {
	activeTerms = terms ?? restrictedTermIds;
	invalidateRestrictedPassages();
}

/** The restricted passages of `db`; null when the setting is off. */
export async function restrictedPassagesOf(
	db: string,
	read: RawRead,
): Promise<RestrictedPassages | null> {
	if (activeTerms.length === 0) return null;
	const terms = activeTerms;
	return passagesCache.getOrFill(db, () => loadPassages(db, terms, read));
}

async function loadPassages(
	db: string,
	terms: readonly string[],
	read: RawRead,
): Promise<RestrictedPassages> {
	const rows = await readTermRows(terms, read);
	const published = new Set(rows.map((row) => String(row.term_id).toLowerCase()));
	const absent = terms.filter((term) => !published.has(term.toLowerCase()));
	if (absent.length > 0) {
		return unknownPassages(db, `no thesaurus table publishes ${absent.join(', ')}`);
	}
	const passages = passagesIn(rows);
	if (passages === null) return unknownPassages(db, 'an indexation does not parse');
	return new RestrictedPassages(passages, await readSectionTables(read));
}

function unknownPassages(db: string, reason: string): RestrictedPassages {
	console.warn(`[restricted] ${db}: ${reason}; EVERY indexed passage of the database is blanked`);
	return new RestrictedPassages(null, new Map());
}

export function quotedName(name: string): string {
	return `\`${name.replaceAll('`', '``')}\``;
}

/**
 * The rows of the restricted terms, from every table with `term_id` and `indexation` — read from
 * the schema, never from AV_THESAURUS_TABLES: a table left out of the term LISTING still restricts.
 */
async function readTermRows(terms: readonly string[], read: RawRead): Promise<DbRow[]> {
	const columns = await read(
		'SELECT TABLE_NAME, COUNT(*) AS found FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND COLUMN_NAME IN (?, ?) GROUP BY TABLE_NAME',
		[COLUMNS.TERM_ID, COLUMNS.INDEXATION],
	);
	const rows: DbRow[] = [];
	for (const { TABLE_NAME, found } of columns) {
		if (Number(found) !== 2) continue;
		const placeholders = terms.map(() => '?').join(', ');
		const sql = `SELECT ${COLUMNS.TERM_ID}, ${COLUMNS.INDEXATION} FROM ${quotedName(String(TABLE_NAME))} WHERE ${COLUMNS.TERM_ID} IN (${placeholders})`;
		rows.push(...(await read(sql, [...terms])));
	}
	return rows;
}

/** The passages the rows' indexations name; null when one of them cannot be read. */
function passagesIn(rows: readonly DbRow[]): Passage[] | null {
	const passages: Passage[] = [];
	for (const { indexation } of rows) {
		const locators = locatorsOf(indexation);
		if (locators === null) return null;
		for (const locator of locators) {
			// A term that indexes a whole record names no passage (v1 blanks nothing for it).
			if (isBlank(locator.tag_id)) continue;
			const passage = passageOf(locator);
			if (passage === null) return null;
			passages.push(passage);
		}
	}
	return passages;
}

function isBlank(value: unknown): boolean {
	return value === null || value === undefined || value === '';
}

/** A JSON cell's value; undefined when it does not parse. */
function parsedCell(cell: unknown): unknown {
	if (typeof cell !== 'string') return cell;
	try {
		return JSON.parse(cell);
	} catch {
		return undefined;
	}
}

/** The locators of one indexation cell; none for an empty one, null for one that is not a list of them. */
function locatorsOf(cell: unknown): Record<string, unknown>[] | null {
	if (isBlank(cell)) return [];
	const list = parsedCell(cell);
	if (list === null) return [];
	if (!Array.isArray(list)) return null;
	const isLocator = (item: unknown) => typeof item === 'object' && item !== null;
	return list.every(isLocator) ? (list as Record<string, unknown>[]) : null;
}

function passageOf(locator: Record<string, unknown>): Passage | null {
	const recordId = Number(locator.section_id);
	const tagId = Number(locator.tag_id);
	if (isBlank(locator.section_id) || !Number.isSafeInteger(recordId)) return null;
	if (!Number.isSafeInteger(tagId) || tagId < 0) return null;
	return { sectionTipo: String(locator.section_tipo ?? ''), recordId, tagId };
}

/** section_tipo → table, as the publication declares it; empty for one that does not. */
async function readSectionTables(read: RawRead): Promise<Map<string, string>> {
	let rows: DbRow[];
	try {
		rows = await read(`SELECT data FROM \`${PUBLICATION_SCHEMA_TABLE}\` WHERE id = ?`, [
			PUBLICATION_SCHEMA_ID,
		]);
	} catch (error) {
		if (isNoSuchTableError(error)) return new Map();
		throw error;
	}
	return new Map(declaredTables(rows[0]?.data).map(([tipo, table]) => [tipo, table.toLowerCase()]));
}

/** The `dd_relations` pairs of the schema row; none for a row that is absent or unreadable. */
function declaredTables(data: unknown): [string, string][] {
	const relations = (parsedCell(data) as { dd_relations?: unknown } | null | undefined)
		?.dd_relations;
	if (typeof relations !== 'object' || relations === null) return [];
	return Object.entries(relations).filter(
		(pair): pair is [string, string] => typeof pair[1] === 'string',
	);
}
