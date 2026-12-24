/**
 * Reading published records: the listing (`/records`) and the single record
 * (`/records/{id}`).
 *
 * The one thing to internalise about the published schema: a record is keyed by
 * `section_id`, and a multilingual table holds ONE ROW PER LANGUAGE under that same
 * section_id (the PRIMARY KEY is the composite `(section_id, lang)`; there is no
 * surrogate `id`). So "get a record" is not "get a row" — `getRecord` returns an ARRAY,
 * one entry per language variant, and narrows to a single entry only when the caller
 * names a `lang`. Tables without a `lang` column (made outside diffusion) simply yield
 * one row and no language metadata.
 *
 * Both functions assert the table exists before building any SQL (schema.service), and
 * both apply relation resolution as a final post-pass over the rows they fetched (a failed
 * resolution read fails the request — resolve.service.ts contract, TODO-109).
 */

import { COLUMNS } from '../constants';
import { executeQuery } from '../db/query-builder';
import { NotFoundError, ValidationError } from '../errors';
import type { FilterCondition, OrderClause } from '../utils/query-params';
import { condition } from '../utils/query-params';
import type { ResolveNotice } from './resolve.service';
import { normalizeResolveInverseRelations, normalizeResolveRelations, resolveInverseRelations, resolveRelations } from './resolve.service';
import { assertRecordAddressable, assertTableExists, tableColumnNames, tableHasColumn, withTableProjection } from './schema.service';

export interface ResolveOptions {
  resolve_relations?: string;
  resolve_inverse_relations?: string;
  /** Also narrows every resolved relation to this language variant (TODO-101). */
  lang?: string;
}

export interface ListRecordsOptions extends ResolveOptions {
  fields?: string[];
  conditions?: FilterCondition[];
  order?: OrderClause[];
  limit: number;
  offset: number;
  withTotal?: boolean;
}

export interface GetRecordOptions extends ResolveOptions {
  fields?: string[];
}

/**
 * Relation resolution runs AFTER the rows are fetched, never as a JOIN — it is a
 * post-pass that replaces id-carrying cells with the rows they point at. Keeping it
 * here means the listing and the single-record path cannot drift on the semantics.
 *
 * Forward (`resolve_relations`) before inverse (`resolve_inverse_relations`): they touch
 * disjoint columns (arbitrary id columns vs. the `dd_relations` column), so the order is
 * not observable — but it is fixed, so the two callers behave identically.
 */
async function applyResolvers(
  db: string,
  rows: Record<string, unknown>[],
  options: ResolveOptions,
  notices: ResolveNotice[],
): Promise<Record<string, unknown>[]> {
  let resolved = rows;

  const relMap = normalizeResolveRelations(options.resolve_relations);
  const invMap = normalizeResolveInverseRelations(options.resolve_inverse_relations);

  if (relMap) {
    resolved = await resolveRelations(db, resolved, relMap, notices, options.lang);
  }
  if (invMap) {
    resolved = await resolveInverseRelations(db, resolved, invMap, options.lang, notices);
  }

  return resolved;
}

/**
 * Every column the client named must be a REAL column, checked before any SQL is built.
 *
 * The query builder's identifier regex proves a name is safe to interpolate; it does not prove
 * the column exists. Without this, a typo in `sort`, `fields` or `filter[…]` reached MariaDB,
 * came back as an "unknown column" driver error, and was served as `500 Internal Server Error`
 * — the server blaming itself for the client's typo, and saying nothing about which name was
 * wrong. It is a client error, and the docs already promise `400`.
 *
 * The fulltext path always did this (`assertSearchableColumn`); the record path did not. Column
 * lists come from the 30-second schema cache, so in the common case this costs no extra query.
 */
async function assertColumnsExist(
  db: string,
  table: string,
  options: Pick<ListRecordsOptions, 'fields' | 'conditions' | 'order'>,
): Promise<void> {
  const named = [
    ...(options.fields ?? []),
    ...(options.conditions ?? []).map(c => c.field),
    ...(options.order ?? []).map(o => o.field),
  ];

  // ALL unknown names at once, with the real list (TODO-111): a stale client column list is
  // fixed in one round trip, not one name per 400.
  const valid = await tableColumnNames(db, table);
  const unknown = [...new Set(named.filter(column => !valid.includes(column)))];
  if (unknown.length > 0) {
    throw new ValidationError(
      `Unknown column(s) ${unknown.map(column => `"${column}"`).join(', ')} in table "${table}"`,
      { unknown_columns: unknown, valid_columns: valid },
    );
  }
}

/**
 * Whether the table carries `lang`, refusing a `lang` argument when it does not (RCX-270).
 * Asking a table without the column to filter by language is a client mistake, not an empty
 * result — hence the 400 rather than a query that fails in the driver (a logged 500 on REST,
 * the raw MariaDB text on MCP). ONE guard for every records door: the list, the count (the
 * MCP `count_records` tool is a limit-0 list) and the single record.
 */
async function assertLangSupported(db: string, table: string, lang: string | undefined): Promise<boolean> {
  const hasLang = await tableHasColumn(db, table, COLUMNS.LANG);
  if (lang && !hasLang) {
    throw new ValidationError(`Table "${table}" has no "${COLUMNS.LANG}" column; the lang parameter is not supported`);
  }
  return hasLang;
}

/**
 * The caller's `fields`, with `lang` kept on a multilingual table — at every records door (RDA-821).
 * Without it `fields=title` returns N indistinguishable titles per record, and nothing says which
 * language each one is.
 */
function withLangField(fields: string[] | undefined, hasLang: boolean): string[] | undefined {
  if (!fields?.length || !hasLang || fields.includes(COLUMNS.LANG)) return fields;
  return [...fields, COLUMNS.LANG];
}

/**
 * The listing. `limit: 0` with `withTotal` is the count-only request — `executeQuery`
 * skips the data query entirely and only the COUNT runs (the MCP `count_records` tool
 * and `?limit=0&count=true` both rely on this).
 */
export async function listRecords(
  db: string,
  table: string,
  options: ListRecordsOptions,
): Promise<{ rows: Record<string, unknown>[]; total?: number; notices: ResolveNotice[] }> {
  await assertTableExists(db, table);
  await assertColumnsExist(db, table, options);
  const hasLang = await assertLangSupported(db, table, options.lang);

  // `lang` is just another equality filter — it is a real column, not a dimension of the
  // query language. Copy the caller's conditions rather than pushing into them: the array
  // belongs to the caller.
  const conditions = [...(options.conditions ?? [])];
  if (options.lang) {
    conditions.push(condition(COLUMNS.LANG, 'eq', [options.lang]));
  }

  const { rows, total } = await withTableProjection(db, table, (tableColumns, temporalColumns, columnTypes) =>
    executeQuery({
      db,
      table,
      fields: withLangField(options.fields, hasLang),
      conditions,
      order: options.order,
      limit: options.limit,
      offset: options.offset,
      withTotal: options.withTotal,
      tableColumns,
      temporalColumns,
      columnTypes,
    }),
  );

  const notices: ResolveNotice[] = [];
  const resolved = await applyResolvers(db, rows as Record<string, unknown>[], options, notices);

  return { rows: resolved, total, notices };
}

export interface RecordResult {
  rows: Record<string, unknown>[];
  languages: string[];
  hasLang: boolean;
  /** The alerts relation resolution raised (resolve.service ResolveNotice). */
  notices: ResolveNotice[];
}

// A record is identified by section_id; its language variants are separate
// rows sharing that id. Without `lang` all variants are returned.
//
// `hasLang` decides three things at once, which is why it is resolved up front: whether
// a `lang` argument is even legal, whether `lang` must be forced back into the
// projection, and whether the result is ordered. Asking a table without the column to
// filter by language is a client mistake, not an empty result — hence the 400 rather
// than a query that would fail in the driver.
export async function getRecord(
  db: string,
  table: string,
  id: number,
  options: GetRecordOptions = {},
): Promise<RecordResult> {
  await assertTableExists(db, table);
  // The key this door addresses the row by is proven like any column it interpolates (RCZ-201).
  await assertRecordAddressable(db, table, id);
  // Same guard as the listing: a typo in `fields` is a 400, not a 500 from the driver.
  await assertColumnsExist(db, table, { fields: options.fields });

  const hasLang = await assertLangSupported(db, table, options.lang);

  const fields = withLangField(options.fields, hasLang);

  const conditions: FilterCondition[] = [condition(COLUMNS.SECTION_ID, 'eq', [id])];
  if (options.lang) {
    conditions.push(condition(COLUMNS.LANG, 'eq', [options.lang]));
  }

  // Ordering by lang makes the variant array stable across requests — the row order the
  // storage engine happens to return is not a contract, and clients index into this.
  const order: OrderClause[] = hasLang ? [{ field: COLUMNS.LANG, direction: 'ASC' }] : [];

  const { rows } = await withTableProjection(db, table, (tableColumns, temporalColumns, columnTypes) =>
    executeQuery({ db, table, fields, conditions, order, tableColumns, temporalColumns, columnTypes }),
  );

  // No rows at all means the section_id does not exist (or not in that language) — the
  // 404 lives here rather than in the route, because only this layer knows the keying.
  if (rows.length === 0) {
    const langSuffix = options.lang ? ` (lang: ${options.lang})` : '';
    throw new NotFoundError(`Record not found: ${table}/${id}${langSuffix}`);
  }

  // The variants actually returned, not the variants that exist: with `lang` narrowing
  // the query this is a single entry. Routes surface it as `meta.languages`.
  const languages = hasLang
    ? [...new Set((rows as Record<string, unknown>[]).map(row => row[COLUMNS.LANG]).filter((v): v is string => typeof v === 'string'))]
    : [];

  const notices: ResolveNotice[] = [];
  const resolved = await applyResolvers(db, rows as Record<string, unknown>[], options, notices);

  return { rows: resolved, languages, hasLang, notices };
}
