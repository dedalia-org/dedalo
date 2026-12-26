/**
 * Schema introspection over INFORMATION_SCHEMA — the only place this API learns what
 * a published database actually contains.
 *
 * It has two jobs. The first is the `/tables` surface: what exists, with what columns.
 * The second, and the load-bearing one, is to act as the EXISTENCE GUARD for every
 * other service. `assertTableExists` / `tableHasColumn` are called BEFORE any SQL is
 * built (see records/search/fragments services), and that ordering is the point:
 *
 *   - An unknown table becomes a clean 404 from INFORMATION_SCHEMA rather than a
 *     driver error leaking out of a doomed SELECT.
 *   - By the time a table or column name is back-tick interpolated into a statement,
 *     it has both matched the identifier regex AND been proven to exist. Names cannot
 *     be bound as parameters, so this is the substitute for binding them.
 *
 * Reverse the order — build SQL first, check later — and both properties are gone.
 *
 * Everything is cached for 30 s. A published database only changes when the diffusion
 * process republishes it, so re-introspecting per request would put two extra queries
 * in front of every read for data that is effectively static; 30 s is still short
 * enough that a republish shows up on its own.
 */

import { COLUMNS } from '../constants';
import { dbExecute } from '../db/pool';
import { projectedColumn, temporalColumnsOf, validateTableName } from '../db/query-builder';
import { TTLCache } from '../db/schema-cache';
import { NotFoundError } from '../errors';

/** The record key every by-id door addresses rows with. */
const RECORD_KEY = COLUMNS.SECTION_ID;

import type { ColumnInfo, DbRow, TableInfo } from '../db/types';

// Keyed by db (the table list) and by `db:table` (one table) — the pools are per
// database, and two databases may well publish a table of the same name.
const allTablesCache = new TTLCache<TableInfo[]>(30);
const tableCache = new TTLCache<TableInfo>(30);
const columnCache = new TTLCache<ColumnInfo[]>(30);
const keyCache = new TTLCache<string[]>(30);
const fulltextCache = new TTLCache<string[]>(30);

/**
 * The whole schema in two queries, never one per table: the columns of EVERY table are
 * fetched in a single pass and grouped in memory, because the N+1 alternative scales
 * with the size of the publication.
 *
 * `row_count` here is INFORMATION_SCHEMA's TABLE_ROWS, which InnoDB reports as an
 * ESTIMATE. That is the deliberate trade for a listing: an exact count would mean a
 * `COUNT(*)` per table. `getTable` pays for the exact count on the one table asked about.
 */
export async function listTables(db: string): Promise<TableInfo[]> {
  return allTablesCache.getOrFill(db, () => fetchAllTables(db));
}

async function fetchAllTables(db: string): Promise<TableInfo[]> {
  const tables = await dbExecute<DbRow[]>(
    db,
    `SELECT TABLE_NAME, TABLE_ROWS FROM INFORMATION_SCHEMA.TABLES WHERE TABLE_SCHEMA = DATABASE() ORDER BY TABLE_NAME`,
    [],
    'bounded',
  );

  const allColumns = await dbExecute<DbRow[]>(
    db,
    `SELECT TABLE_NAME, COLUMN_NAME, DATA_TYPE FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() ORDER BY TABLE_NAME, ORDINAL_POSITION`,
    [],
    'bounded',
  );

  const columnsByTable = new Map<string, ColumnInfo[]>();
  for (const col of allColumns as Array<{ TABLE_NAME: string; COLUMN_NAME: string; DATA_TYPE: string }>) {
    const list = columnsByTable.get(col.TABLE_NAME) ?? [];
    list.push({ name: col.COLUMN_NAME, type: col.DATA_TYPE });
    columnsByTable.set(col.TABLE_NAME, list);
  }

  const tableInfos: TableInfo[] = (tables as Array<{ TABLE_NAME: string; TABLE_ROWS: number }>).map(row => ({
    name: row.TABLE_NAME,
    columns: columnsByTable.get(row.TABLE_NAME) ?? [],
    row_count: row.TABLE_ROWS ?? 0,
  }));

  return tableInfos;
}

/**
 * One table's columns — the EXISTENCE PROBE for the whole API (RCX-269).
 *
 * INFORMATION_SCHEMA does not error on an unknown table — it simply returns no rows — so
 * "zero columns" IS the not-found signal. Existence is ONLY this lookup: it used to share a
 * cache entry with an exact `COUNT(*)`, so every read path paid a full-table count on each
 * 30 s miss, and a table whose count outran the statement bound answered 504 on its records,
 * search and fragments routes although the read itself was cheap. The count now belongs to
 * getTable alone (GET /tables/:table, the MCP get_schema tool).
 *
 * Single-flight (TTLCache.getOrFill): N concurrent requests on a cold table issue one
 * lookup. An empty answer is not cached, so a table published a moment later is found.
 */
export async function getTableColumns(db: string, table: string): Promise<ColumnInfo[]> {
  validateTableName(table);
  const columns = await columnCache.getOrFill(
    `${db}:${table}`,
    () => fetchTableColumns(db, table),
    (found) => found.length > 0,
  );
  if (columns.length === 0) {
    throw new NotFoundError(`Unknown table: ${table}`);
  }
  return columns;
}

async function fetchTableColumns(db: string, table: string): Promise<ColumnInfo[]> {
  const columns = await dbExecute<DbRow[]>(
    db,
    `SELECT COLUMN_NAME, DATA_TYPE FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? ORDER BY ORDINAL_POSITION`,
    [table],
    'bounded',
  );
  return (columns as Array<{ COLUMN_NAME: string; DATA_TYPE: string }>).map(
    row => ({ name: row.COLUMN_NAME, type: row.DATA_TYPE }),
  );
}

/**
 * One table's columns and its EXACT row count — the GET /tables/:table answer, and the only
 * caller that pays for the count. The existence probe runs first, so the name interpolated
 * into the COUNT has matched the identifier regex AND been proven to exist (a table name can
 * never be a bound parameter). Single-flight like the probe.
 */
export async function getTable(db: string, table: string): Promise<TableInfo> {
  const columns = await getTableColumns(db, table);
  return tableCache.getOrFill(`${db}:${table}`, async () => {
    const countRows = await dbExecute<DbRow[]>(db, `SELECT COUNT(*) as total FROM \`${table}\``, [], 'bounded');
    const total = (countRows as Array<{ total: number }>)[0]?.total ?? 0;
    // `fulltext`: the column a `?column=` search may name (TODO-110).
    const fulltext = await fulltextColumns(db, table);
    return { name: table, columns: columns.map(c => ({ ...c, fulltext: fulltext.includes(c.name) })), row_count: total };
  });
}

/**
 * A listing as every door serves it (REST and the MCP get_schema tool, RDA-479): each table's
 * columns reduced to a count. The columns themselves are the single-table answer's.
 */
export function tableListing(tables: readonly TableInfo[]): { name: string; row_count: number; column_count: number }[] {
  return tables.map(({ name, row_count, columns }) => ({ name, row_count, column_count: columns.length }));
}

/**
 * The guard every read path calls first. It is the existence probe under a name that says
 * what it is FOR: the caller wants the 404-or-throw. One cached, single-flight
 * INFORMATION_SCHEMA lookup per table per 30 s — never a row count (RCX-269).
 */
export async function assertTableExists(db: string, table: string): Promise<void> {
  await getTableColumns(db, table);
}

/**
 * The table's column names, in order — the projection of a `SELECT *` row read, which
 * db/pool.ts needs to measure that read before it is sent (W7 review #5). The same cached
 * existence lookup (an unknown table is the NotFoundError).
 */
export async function tableColumnNames(db: string, table: string): Promise<string[]> {
  return (await getTableColumns(db, table)).map(column => column.name);
}

/**
 * A ROW READ of a published table's columns — THE door that gives the read and its result-size
 * probe ONE projection (W7 review 2 #3). `read` builds its statement from `columns` (an
 * EXPLICIT list, never `SELECT *`), and the pool probes exactly that list: what the probe
 * measures is what the read returns, whatever the table became since the lookup was cached.
 *
 * The list is the cached lookup (30 s). A table republished inside that window with a column
 * DROPPED makes the explicit read fail (errno 1054) at its probe, before any row is read: the
 * entry is dropped and the read is built ONCE more from the live list. A column ADDED inside
 * the window is simply not read until the entry expires — never read unmeasured.
 */
export async function withTableProjection<T>(
  db: string,
  table: string,
  read: (columns: readonly string[], temporal: ReadonlySet<string>, types: ReadonlyMap<string, string>) => Promise<T>,
): Promise<T> {
  // `temporal`: the DATE/DATETIME/TIMESTAMP columns, which every projection reads as text
  // (projectedColumn, TODO-106) — the lookup that names the columns also types them.
  // `types`: each column's DATA_TYPE — how a filter value is read (utils/filter-operands.ts).
  const readFrom = (columns: ColumnInfo[]) =>
    read(columns.map(column => column.name), temporalColumnsOf(columns), new Map(columns.map(column => [column.name, column.type])));
  try {
    return await readFrom(await getTableColumns(db, table));
  } catch (error) {
    if ((error as { errno?: unknown } | null)?.errno !== ER_BAD_FIELD) throw error;
    columnCache.invalidate(`${db}:${table}`);
    return readFrom(await getTableColumns(db, table));
  }
}

/** MariaDB ER_BAD_FIELD_ERROR: an unknown column in the statement. */
const ER_BAD_FIELD = 1054;

/**
 * One projection list, back-tick quoted (each name already allowlisted by the caller's
 * lookup); a `temporal` column is read as its stored text (projectedColumn, TODO-106).
 */
export function quotedColumns(columns: readonly string[], qualifier?: string, temporal?: ReadonlySet<string>): string {
  return columns.map(column => projectedColumn(column, temporal, qualifier)).join(', ');
}

/** Whether the table exists — the same cached lookup, answered instead of thrown. */
export async function tableExists(db: string, table: string): Promise<boolean> {
  try {
    await getTableColumns(db, table);
    return true;
  } catch (error) {
    if (error instanceof NotFoundError) return false;
    throw error;
  }
}

/**
 * Whether a table carries a given column — in practice `lang`, since a table's being
 * multilingual is not knowable in advance (diffusion gives every section table a `lang`
 * column, thesauri included; `publication_schema` and tables made by other tools have none). Callers branch on this to decide whether a `lang` parameter is
 * even meaningful, and to keep `lang` in the projection.
 */
export async function tableHasColumn(db: string, table: string, column: string): Promise<boolean> {
  const columns = await getTableColumns(db, table);
  return columns.some(col => col.name === column);
}

/**
 * Whether a table's records are ADDRESSABLE BY ID — it carries the `section_id` record key
 * (RCZ-201). Every door that reads rows by section_id on a table the CLIENT (or the data)
 * names asks this first, like any other column it interpolates: a published table without it
 * (`publication_schema`: `id`, `data`) made each such read a MariaDB 1054 — a logged 500 any
 * anonymous caller could mint, and a column-cache drop on every try.
 */
export async function tableHasRecordKey(db: string, table: string): Promise<boolean> {
  return tableHasColumn(db, table, RECORD_KEY);
}

/** The record doors' answer for a table whose records have no id (tableHasRecordKey): a 404. */
export async function assertRecordAddressable(db: string, table: string, id: number): Promise<void> {
  if (!(await tableHasRecordKey(db, table))) {
    throw new NotFoundError(`Record not found: ${table}/${id} (the table has no section_id: its records are not addressable by id)`);
  }
}

/**
 * Whether `column` is a RECORD KEY of `table`: the SOLE column of a UNIQUE index — one value,
 * one row, so one record. A UNIQUE (column, lang) index is NOT one (W7 last-match review #3):
 * it lets each language row carry the value for a DIFFERENT record, so an id can name several
 * records; such a column is resolved like any non-key one (last match wins, with an alert).
 * `section_id` never asks: it is the record key by definition.
 *
 * A resolve target names the column ids are matched against, and the caller chooses it. A
 * non-key column (a TINYINT flag, a year) matches most of the table per id; that is the
 * question this answers before any such statement is built. Read from
 * INFORMATION_SCHEMA.STATISTICS, cached and single-flight like the column lookup.
 */
export async function columnIsRecordKey(db: string, table: string, column: string): Promise<boolean> {
  // Existence first: the key cache then only ever holds tables that EXIST, so a caller
  // naming random tables cannot grow it (the column lookup never caches an empty answer).
  await getTableColumns(db, table);
  const keys = await keyCache.getOrFill(`${db}:${table}`, () => fetchRecordKeys(db, table));
  return keys.includes(column);
}

/** The columns that ALONE make up a UNIQUE index of the table. */
async function fetchRecordKeys(db: string, table: string): Promise<string[]> {
  const rows = await dbExecute<DbRow[]>(
    db,
    `SELECT INDEX_NAME, COLUMN_NAME FROM INFORMATION_SCHEMA.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND NON_UNIQUE = 0`,
    [table],
    'bounded',
  );
  const columnsByIndex = new Map<string, string[]>();
  for (const row of rows as Array<{ INDEX_NAME: string; COLUMN_NAME: string }>) {
    columnsByIndex.set(row.INDEX_NAME, [...(columnsByIndex.get(row.INDEX_NAME) ?? []), row.COLUMN_NAME]);
  }
  return [...columnsByIndex.values()]
    .filter(columns => columns.length === 1)
    .map(([column]) => column);
}

/**
 * The columns `MATCH(col)` can search ALONE (TODO-110): each the sole column of a FULLTEXT
 * index (MATCH must name an index's exact column list — a composite index is 1191 for one
 * of its columns). In table column order. Existence first, as columnIsRecordKey.
 */
export async function fulltextColumns(db: string, table: string): Promise<string[]> {
  const columns = await getTableColumns(db, table);
  const indexed = await fulltextCache.getOrFill(`${db}:${table}`, () => fetchFulltextColumns(db, table));
  return columns.map(column => column.name).filter(name => indexed.includes(name));
}

async function fetchFulltextColumns(db: string, table: string): Promise<string[]> {
  const rows = await dbExecute<DbRow[]>(
    db,
    `SELECT INDEX_NAME, COLUMN_NAME FROM INFORMATION_SCHEMA.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND INDEX_TYPE = 'FULLTEXT'`,
    [table],
    'bounded',
  );
  const columnsByIndex = new Map<string, string[]>();
  for (const row of rows as Array<{ INDEX_NAME: string; COLUMN_NAME: string }>) {
    columnsByIndex.set(row.INDEX_NAME, [...(columnsByIndex.get(row.INDEX_NAME) ?? []), row.COLUMN_NAME]);
  }
  return [...columnsByIndex.values()].filter(columns => columns.length === 1).map(([column]) => column);
}

export function invalidateSchemaCache(): void {
  allTablesCache.invalidate();
  tableCache.invalidate();
  columnCache.invalidate();
  keyCache.invalidate();
  fulltextCache.invalidate();
}
