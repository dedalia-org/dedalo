/**
 * The SQL-construction chokepoint for the API's table-driven reads, and the home
 * of the identifier allowlist every hand-built query in the codebase borrows.
 *
 * The whole injection story of this read-only API rests on one split:
 *
 * - **Values are never interpolated.** Every value travels as a bound `?`
 *   parameter (the WHERE fragment and its params come from utils/query-params,
 *   LIMIT/OFFSET are bound here), so no user-supplied string is ever handed to
 *   the server as SQL text.
 * - **Identifiers cannot be bound** — the wire protocol has no placeholder for a
 *   table or column name — so identifiers are the ONLY user input that reaches a
 *   statement as text. Each one is matched against IDENTIFIER_RE and only then
 *   back-tick quoted. The regex is an allowlist, not an escape routine: nothing
 *   outside `[A-Za-z0-9_]` survives it, so a back-tick, quote, space, comment
 *   marker or semicolon can never appear inside the quoted identifier.
 *
 * Table names come from the URL path and column names from `fields`, `sort` and
 * the filter keys, so they are all user input. That is why validation happens
 * HERE, immediately before interpolation, even though the services validate too:
 * the check must live at the point of concatenation, not merely upstream of it.
 */

import { COLUMNS } from '../constants';
import { ValidationError } from '../errors';
import { keyedColumns, withheldRowSql } from '../restricted/guard';
import type { Withheld } from '../restricted/passages';
import type { FilterCondition, HidesCell, OrderClause } from '../utils/query-params';
import { buildOrder, buildWhere } from '../utils/query-params';
import { clampLimit, clampOffset } from '../validators';
import { decodeRows } from './column-formats';
import { dbExecute, withheldRecordsOf } from './pool';
import type { DbRow, TableRow } from './types';

// Deliberately narrower than MariaDB's own identifier grammar (which allows
// almost anything inside back-ticks): published tables and columns are generated
// by the diffusion process and always fit this shape, so nothing legitimate is
// lost by refusing the rest.
const IDENTIFIER_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * Both validators are exported because the services that hand-build SQL
 * (resolve.service, search.service, schema.service) interpolate identifiers of
 * their own and must run them through the same allowlist before quoting.
 *
 * A pass proves only that the name is SAFE to interpolate — not that it EXISTS.
 * Existence is a separate schema lookup (schema.service.assertTableExists),
 * which is what turns an unknown-but-well-formed table into a clean 404.
 */
export function validateTableName(table: string): void {
  if (!IDENTIFIER_RE.test(table)) {
    throw new ValidationError(`Invalid table name: ${table}`);
  }
}

export function validateColumnName(column: string): void {
  if (!IDENTIFIER_RE.test(column)) {
    throw new ValidationError(`Invalid column name: ${column}`);
  }
}

/** MariaDB DATA_TYPEs read as their stored text, never as a driver Date (TODO-106). */
const TEMPORAL_TYPES = new Set(['date', 'datetime', 'timestamp']);

/** The columns of `columns` ({name, DATA_TYPE}) that must be projected as text. */
export function temporalColumnsOf(columns: readonly { name: string; type: string }[]): ReadonlySet<string> {
  return new Set(columns.filter(column => TEMPORAL_TYPES.has(column.type.toLowerCase())).map(column => column.name));
}

/**
 * One projected column. A DATE/DATETIME/TIMESTAMP column is read as `CAST(… AS CHAR)` under
 * its own name (TODO-106, WC-2026-12-07-publication-api-v2-dates-as-stored): Dédalo publishes
 * imprecise dates as `1984-00-00` / `1984-05-00`, which the driver turns into an Invalid Date
 * (no instant, no text left to recover) — so the value is served as MariaDB stores it.
 */
export function projectedColumn(column: string, temporal?: ReadonlySet<string>, qualifier?: string): string {
  const quoted = `\`${column.replaceAll('`', '``')}\``;
  const ref = qualifier === undefined ? quoted : `${qualifier}.${quoted}`;
  return temporal?.has(column) ? `CAST(${ref} AS CHAR) AS ${quoted}` : ref;
}

export interface QueryOptions {
  db: string;
  table: string;
  fields?: string[];
  conditions?: FilterCondition[];
  order?: OrderClause[];
  limit?: number;
  offset?: number;
  withTotal?: boolean;
  /**
   * The table's columns, in order — handed in by schema.service withTableProjection: the
   * EXPLICIT projection this builds when `fields` is absent, the very list the pool measures
   * before the read is sent (db/pool.ts ReadDeclaration, W7 review #5 / review 2 #3).
   */
  tableColumns: readonly string[];
  /** Which of them are DATE/DATETIME/TIMESTAMP — projected as their stored text (TODO-106). */
  temporalColumns?: ReadonlySet<string>;
  /** Column → DATA_TYPE: how a filter value is read (utils/filter-operands.ts). */
  columnTypes?: ReadonlyMap<string, string>;
}

/**
 * The order of a PAGED statement: the caller's clauses, then the record key — `section_id`,
 * `lang` — for every part the table has and the caller did not name (RDA-510). MariaDB leaves the
 * order of tied rows undefined and picks a different sort per LIMIT/OFFSET, so a page walk over
 * ties repeated some rows and never returned others. A table without the key keeps its order.
 */
export function pageOrder(order: readonly OrderClause[], tableColumns: readonly string[]): OrderClause[] {
  const named = new Set(order.map(clause => clause.field));
  const key = [COLUMNS.SECTION_ID, COLUMNS.LANG].filter(column => tableColumns.includes(column) && !named.has(column));
  return [...order, ...key.map((field): OrderClause => ({ field, direction: 'ASC' }))];
}

/**
 * Which rows of `table` answer no question about each of `columns` (src/restricted), for every WHERE
 * and ORDER BY over one of them: the SQL condition that names them. undefined = none for any.
 */
export async function hiddenCells(db: string, table: string, columns: readonly string[]): Promise<HidesCell | undefined> {
  const withheld = new Map<string, Withheld>();
  for (const column of new Set(columns)) {
    const records = await withheldRecordsOf(db, table, column);
    if (records !== null) withheld.set(column, records);
  }
  if (withheld.size === 0) return undefined;
  return (column, qualifier) => {
    const records = withheld.get(column);
    return records === undefined ? null : withheldRowSql(records, qualifier);
  };
}

/**
 * Runs one SELECT against a published table, with an optional COUNT(*) twin.
 *
 * Ordering of the bound params matters: MariaDB binds `?` positionally, so the
 * WHERE params must be pushed before the LIMIT and OFFSET values, in the same
 * order the fragments were appended to the statement.
 *
 * `T` is a caller convenience only. The driver returns DbRow (values `unknown`),
 * and the rows are cast — nothing at runtime checks a row against `T`.
 *
 * Hazard: `offset` is only ever meaningful alongside `limit` — MariaDB has no
 * OFFSET-without-LIMIT form — so a caller must pass both or neither.
 */
export async function executeQuery<T extends TableRow = TableRow>(
  options: QueryOptions,
): Promise<{ rows: T[]; total?: number }> {
  const { db, table, fields, conditions = [], order = [], limit, offset, withTotal = false, tableColumns, temporalColumns, columnTypes } = options;

  validateTableName(table);

  // No `fields` means the whole table — as an EXPLICIT list (tableColumns), never `*`: the
  // pool probes this very list before the read is sent, so the two share one projection
  // (W7 review 2 #3). A client that wants a subset supplies it, one validated identifier at a
  // time, each ONCE (`fields=title,title` is one column — a repeated name is a duplicate
  // column of the probe's derived table, errno 1060; W7 review 2 #4).
  const projection = [...new Set(fields && fields.length > 0 ? fields : tableColumns)];
  for (const column of projection) validateColumnName(column);
  const read = keyedColumns(projection, tableColumns);
  const selectFields = read.columns.map(column => projectedColumn(column, temporalColumns)).join(', ');

  const hides = await hiddenCells(db, table, [...conditions, ...order].map(({ field }) => field));
  const { sql: whereSql, params: whereParams } = buildWhere(conditions, columnTypes, hides);
  // Table-qualified: a bare name would bind to the select ALIAS, i.e. the CAST text of a
  // temporal column (same order, but no index) — the stored column orders.
  // A PAGE ends in the record key (pageOrder): without it, rows tied on the caller's sort come
  // back in whatever order each page's own statement leaves them.
  const orderSql = buildOrder(limit === undefined ? order : pageOrder(order, tableColumns), table, hides);

  let sql = `SELECT ${selectFields} FROM \`${table}\``;
  const params: (string | number | null)[] = [];

  if (whereSql) {
    sql += ` WHERE ${whereSql}`;
    params.push(...whereParams);
  }

  if (orderSql) {
    sql += ` ORDER BY ${orderSql}`;
  }

  // The page bounds are CLAMPED here, at the one place a LIMIT is written, and not only
  // refused at the entry schemas — see clampLimit in validators.ts. A caller that reached
  // this function without passing an entry schema (a new service, an internal call) still
  // cannot commission an unbounded page.
  const boundedLimitValue = limit === undefined ? undefined : clampLimit(limit);
  const boundedOffsetValue = offset === undefined ? undefined : clampOffset(offset);

  if (boundedLimitValue !== undefined) {
    sql += ` LIMIT ?`;
    params.push(boundedLimitValue);
  }

  if (boundedOffsetValue !== undefined) {
    sql += ` OFFSET ?`;
    params.push(boundedOffsetValue);
  }

  // limit=0 is a count-only request: skip the data query entirely
  // (`LIMIT 0` would still cost a round trip to fetch nothing). The statement
  // built above is simply discarded — pair this with withTotal to get just the
  // `pagination.total`.
  const rows = boundedLimitValue === 0
    ? []
    : await dbExecute<DbRow[]>(db, sql, params, { columns: read.columns, keyAdded: read.keyAdded, table });

  let total: number | undefined;
  if (withTotal) {
    // The count must see the same WHERE — and ONLY the WHERE. It reuses
    // whereParams rather than params precisely because the LIMIT/OFFSET binds
    // appended above have no placeholder to fill in this statement.
    let countSql = `SELECT COUNT(*) as total FROM \`${table}\``;
    if (whereSql) {
      countSql += ` WHERE ${whereSql}`;
    }
    const countRows = await dbExecute<DbRow[]>(db, countSql, whereParams, 'bounded');
    total = (countRows as Array<{ total: number }>)[0]?.total ?? 0;
  }

  // Published columns hold JSON inside TEXT, which the driver hands back as
  // strings; every read path in the API goes through this one decode step.
  return { rows: await decodeRows(db, table, rows as unknown as T[]), total };
}
