/**
 * Which published TEXT columns hold JSON — as DECLARED by the engine that published them
 * (RDA-439), never guessed from a cell. Diffusion writes `column_formats`
 * (`{table: {column: 'json' | 'text'}}`) into the `publication_schema` row on every run, next
 * to the `dd_relations` map resolve.service reads.
 *
 * Every row read decodes through `decodeRows`:
 *   - 'json'  → the cell is parsed, a list of bare numbers (`[12]`) included;
 *   - 'text'  → the cell is served as stored, whatever it looks like;
 *   - undeclared (a table published before the engine wrote the declarations, or by hand; a
 *     field whose ontology gives a structured value no `output_format`) → the value-shape
 *     rule of utils/parse-json.
 *
 * The declarations are read only when a cell COULD be JSON (isJsonLike): plain rows cost no
 * extra statement. Cached 30 s per database like the schema lookups, absence included.
 */

import { PUBLICATION_SCHEMA_ID, PUBLICATION_SCHEMA_TABLE } from '../constants';
import { isNoSuchTableError } from '../errors';
import { type ColumnFormats, isJsonLike, parseJsonStrings } from '../utils/parse-json';
import { dbExecute } from './pool';
import { TTLCache } from './schema-cache';
import type { DbRow } from './types';

/** table → column → format, names in lower case (the engine writes them so); null = declared by nothing. */
type DatabaseFormats = Record<string, ColumnFormats>;

const formatsCache = new TTLCache<DatabaseFormats>(30);

/** Drops the cached declarations — for a test that republishes. */
export function invalidateColumnFormats(): void {
	formatsCache.invalidate();
}

/** The raw `data` of the publication's schema row; null when the row is absent. */
export async function readPublicationSchemaData(db: string): Promise<unknown> {
	// A ROW READ (W7 review 2 #13): one row by id, but its `data` is as large as the
	// publication's maps — probed like every row read.
	const rows = await dbExecute<DbRow[]>(
		db,
		`SELECT data FROM \`${PUBLICATION_SCHEMA_TABLE}\` WHERE id = ?`,
		[PUBLICATION_SCHEMA_ID],
		{ columns: ['data'], table: PUBLICATION_SCHEMA_TABLE },
	);
	return (rows as Record<string, unknown>[])[0]?.data ?? null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The stored declarations; none for a row that is absent, unreadable or older than them. */
function declaredIn(data: unknown): DatabaseFormats {
	let schema = data;
	if (typeof data === 'string') {
		try {
			schema = JSON.parse(data);
		} catch {
			return {}; // an unreadable row declares nothing; the engine replaces it on its next run
		}
	}
	const formats = isRecord(schema) ? schema.column_formats : undefined;
	return isRecord(formats) ? (formats as DatabaseFormats) : {};
}

async function fetchFormats(db: string): Promise<DatabaseFormats> {
	try {
		return declaredIn(await readPublicationSchemaData(db));
	} catch (error) {
		if (isNoSuchTableError(error)) return {}; // published before diffusion wrote the table
		throw error;
	}
}

/** Own-key lookups only: a table or column may be named like an Object.prototype member. */
function tableFormats(formats: DatabaseFormats, table: string): ColumnFormats {
	const key = table.toLowerCase();
	const declared = Object.hasOwn(formats, key) ? formats[key] : undefined;
	return isRecord(declared) ? declared : {};
}

function mayHoldJson(rows: readonly Record<string, unknown>[]): boolean {
	return rows.some((row) =>
		Object.values(row).some((value) => typeof value === 'string' && isJsonLike(value)),
	);
}

/** Decode freshly read rows of `table`, IN PLACE (utils/parse-json), by the declared formats. */
export async function decodeRows<T extends object>(
	db: string,
	table: string,
	rows: T[],
): Promise<T[]> {
	if (!mayHoldJson(rows as Record<string, unknown>[])) return rows;
	const formats = await formatsCache.getOrFill(db, () => fetchFormats(db));
	return parseJsonStrings(rows, tableFormats(formats, table));
}
