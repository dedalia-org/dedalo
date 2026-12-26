/**
 * Relation resolution: turning the ids a published row CARRIES into the rows they POINT AT.
 *
 * The diffusion process flattens Dédalo's relational graph into standalone tables, and a
 * relation survives as a JSON array of `section_id`s sitting inside a TEXT column. A
 * client that wants the related rows would otherwise have to read that array and issue a
 * second request per column. These two functions do that server-side, in one round trip.
 *
 * TWO DIRECTIONS, and they are not symmetric:
 *
 *   - FORWARD (`resolveRelations`, `?resolve_relations`) — outbound. The caller names the
 *     columns to expand and the table each one points at, because nothing in the cell
 *     itself says where its ids live. Any column, any table.
 *
 *   - INVERSE (`resolveInverseRelations`, `?resolve_inverse_relations`) — inbound. Always
 *     and only the `dd_relations` column, which diffusion fills with LOCATORS of the
 *     records that point AT this one: `{section_tipo, section_id}`. `section_tipo` is an
 *     ontology type ("rsc170"), not a table, so a map is still needed to land it — but
 *     that map is a property of the publication, not of the request, so `true` loads it
 *     from the `publication_schema` table and the caller supplies nothing.
 *
 * CONTRACT — LOUD OR DROPPED, never silent-raw (TODO-109):
 *
 *   1. The CALLER names a target table that does not exist (a forward target, the implicit
 *      dotted prefix `eventos → eventos`, a nested target, an explicit inverse map value)
 *      → 400 validation-error, before any RESOLUTION read. Resolution runs after the
 *      primary read, so a request that answers first (a 404 record, a `limit=0` search)
 *      never checks the map.
 *   2. DATA names a table that does not exist (an `auto` link's table, a
 *      `publication_schema` value under `true`) → that target was not published: the link
 *      or locator is DROPPED, like a missing id.
 *   3. A missing related row is dropped in place, order kept (TODO-107); all missing → `[]`.
 *   4. Any statement failure on an EXISTING table fails the whole request: 500
 *      `relation-resolution-failed` (RelationResolutionError), `relation:{path,target}` —
 *      forward, nested (`a.b`), auto (`auto:<table>`), inverse (`dd_relations`). The driver
 *      error is the `cause`, logged, never on the wire.
 *   5. A request stop (isRequestStop: 413/429/504) passes through unchanged.
 *   6. SHAPE is not failure: a holder without the column, a cell that is not a JSON array or
 *      holds no ids of the match type, a malformed locator/link, an `auto` link whose stored
 *      table name is not an identifier, an inverse tipo absent from the map — left as is
 *      (or skipped), no error.
 *   7. Invariant: a 200 never carries a cell left raw because its READ failed.
 *
 * Every `catch` in this file is a PARSE site (shape) or rethrows; the list is ratcheted by
 * tests/resolve-failures.test.ts.
 *
 * BOUNDS — resolution is client-directed fan-out, so it is capped in every dimension it
 * has: MAX_RESOLVE_DEPTH (3) on nesting, MAX_RESOLVE_ROWS (50) on ids per cell, and
 * MAX_RESOLVE_KEYS (10) on how many columns one request may name. The first two used to be
 * the whole story and were claimed to keep a cheap request from turning into thousands of
 * queries; they bound one CELL, while the cost of a request is rows × keys × ids × depth
 * (audit 2026-08-26, PUB-05). The product is bounded in turn by the per-request query
 * budget charged in db/pool.ts (security/request-budget.ts) — the backstop that holds
 * however these caps are combined.
 *
 * ALERTS — a resolution that went through but had to CHOOSE is answered, never refused,
 * and reported: the caller passes a `notices` sink (ResolveNotice) and every door serves
 * what it collected as the response's `notices` key. The choice there is to report: a
 * `table.column` target over a NON-UNIQUE column where one id matched several records
 * (owner ruling 2026-12-06: the LAST match wins — highest `section_id` — and the
 * publication is never stopped for it). Each one is also logged as a warning. What a bound
 * left out is reported the same way: `resolve.truncated`, `resolve.inverse_truncated`.
 *
 * MUTATION — the row objects are written IN PLACE (the arrays are shallow-copied, the rows
 * inside them are not). Rows here are freshly fetched per request and owned by the caller
 * that just built them, so this is safe; it is the same bargain utils/parse-json makes.
 */

import { COLUMNS, MAX_NOTICE_VALUE_CHARS, MAX_RESOLVE_DEPTH, MAX_RESOLVE_KEYS, MAX_RESOLVE_NOTICES, MAX_RESOLVE_ROWS, MAX_RESOLVE_ROWS_PER_ID } from '../constants';
import { decodeRows, invalidateColumnFormats, readPublicationSchemaData } from '../db/column-formats';
import { dbExecute } from '../db/pool';
import { hiddenCells, validateColumnName, validateTableName } from '../db/query-builder';
import { TTLCache } from '../db/schema-cache';
import type { DbRow } from '../db/types';
import { isNoSuchTableError, isRequestStop, RelationResolutionError, ValidationError } from '../errors';
import { askedOf } from '../restricted/guard';
import { chargeResult, chargeResultCost, estimateResultBytes } from '../security/request-budget';
import { columnIsRecordKey, quotedColumns, tableExists, tableHasColumn, tableHasRecordKey, withTableProjection } from './schema.service';

/** column → target table (forward). */
export type RelationMap = Record<string, string>;
/** section_tipo → target table (inverse). */
export type InverseRelationMap = Record<string, string>;

/** Fragments: the text of these records was not searched to its end (search.service, RDA-459). */
export interface ScanTruncatedNotice {
  readonly code: 'fragments.scan_truncated';
  readonly section_ids: number[];
  readonly message: string;
}

/** Everything an answer's `notices` may carry. */
export type ResolveNotice = NonUniqueMatchNotice | SuppressedNotice | InverseTruncatedNotice | TruncatedNotice | ScanTruncatedNotice;

/**
 * An alert a resolution raised WITHOUT failing (owner ruling 2026-12-06). Served under the
 * response's `notices` key by every door that resolves (REST list / record / search, MCP
 * search_records / get_record / fulltext_search), and logged as a warning.
 *
 * `resolve.non_unique_match`: a `table.column` target whose column is not a single-column
 * unique key, where `value` matched `matches` distinct records of `table`; the record with the
 * highest `section_id` (the last in primary-key order) was resolved — `kept_section_id` — and
 * the others were not. ONE entry per distinct (table, column, value) per response, however
 * many rows, columns or nesting levels met it; `value` is cut at MAX_NOTICE_VALUE_CHARS.
 *
 * `resolve.notices_suppressed`: past MAX_RESOLVE_NOTICES distinct alerts, the rest are only
 * counted — `suppressed` distinct (table, column, value) — in this one trailing entry.
 *
 * `resolve.inverse_truncated`: a `dd_relations` cell named more than MAX_RESOLVE_ROWS distinct
 * mapped records; the first of them, in stored order, were resolved. ONE entry per response:
 * `records` cells were cut, `omitted` relations were left out in all.
 */
export interface InverseTruncatedNotice {
  readonly code: 'resolve.inverse_truncated';
  readonly records: number;
  readonly omitted: number;
  readonly message: string;
}

/**
 * `resolve.truncated` (RDA-788): the same cut on a relation the caller named. ONE entry per
 * `column`: a `resolve_relations` path (`a.b` when nested), or `speakers` in the AV indexation
 * fragment. `records` cells named more than MAX_RESOLVE_ROWS distinct ids, `omitted` ids were left out.
 */
export interface TruncatedNotice {
  readonly code: 'resolve.truncated';
  readonly column: string;
  readonly records: number;
  readonly omitted: number;
  readonly message: string;
}

export interface NonUniqueMatchNotice {
  readonly code: 'resolve.non_unique_match';
  readonly table: string;
  readonly column: string;
  readonly value: string | number;
  matches: number;
  readonly kept_section_id: number;
  message: string;
}

export interface SuppressedNotice {
  readonly code: 'resolve.notices_suppressed';
  suppressed: number;
  message: string;
}

/** The dedupe identity of an alert (table, column, FULL value) — a symbol: never serialized. */
const ALERT_KEY = Symbol('resolve.alert_key');
type Keyed<T> = T & { [ALERT_KEY]?: string; [SUPPRESSED_KEYS]?: Set<string> };
/** The distinct identities a suppressed entry counted. */
const SUPPRESSED_KEYS = Symbol('resolve.suppressed_keys');

const schemaCache = new TTLCache<InverseRelationMap>(30);

/**
 * Contract rule 4/5: a failed read becomes RelationResolutionError naming the caller's
 * path and target — except a request stop (its own status) and an already-wrapped failure
 * (the innermost path wins). Everything else is wrapped, a NotFoundError included: a table
 * vanishing mid-request must not answer 404 as if the URL's resource were missing.
 */
function asResolutionFailure(error: unknown, path: string, target: string): unknown {
  if (isRequestStop(error) || error instanceof RelationResolutionError) return error;
  return new RelationResolutionError(path, target, error);
}

/** Contract rule 1: a table the CALLER named must exist — a 400 before any resolution read. */
async function assertCallerTable(db: string, table: string, parameter: string): Promise<void> {
  validateTableName(table);
  if (!(await tableExists(db, table))) {
    throw new ValidationError(`${parameter} target table "${table}" does not exist`);
  }
}

/**
 * The publication's own `section_tipo` → table map, written by diffusion into
 * `publication_schema` row 1 as JSON under a `dd_relations` key. This is what makes
 * `?resolve_inverse_relations=true` possible: the mapping is a fact about how this
 * database was published, so the server can look it up instead of asking the client to
 * know the ontology.
 *
 * A missing table/row/key is a 400, not a 500: it means this publication was not written
 * with a schema row, so `true` is a request the client cannot make here — it must pass an
 * explicit map. Cached 30 s, like the schema introspection, because it changes only on
 * republication.
 */
/** Drops the cached publication maps — for a test whose seam publishes its own `publication_schema`. */
export function invalidatePublicationSchemaCache(): void {
  schemaCache.invalidate();
  invalidateColumnFormats();
}

export async function getPublicationSchema(db: string): Promise<InverseRelationMap> {
  const cacheKey = `${db}:dd_relations`;
  const cached = schemaCache.get(cacheKey);
  if (cached) return cached;

  let stored: unknown;
  try {
    stored = await readPublicationSchemaData(db);
  } catch (error) {
    // errno 1146 (no such table): a publication written without a schema table (one
    // published before diffusion wrote it) is the same client-side 400 as an empty one.
    if (isNoSuchTableError(error)) {
      throw new ValidationError('publication_schema table not found or empty');
    }
    throw error;
  }

  if (!stored) {
    throw new ValidationError('publication_schema table not found or empty');
  }

  const data = typeof stored === 'string' ? JSON.parse(stored) : stored as { dd_relations?: unknown };
  const ddRelations = data?.dd_relations as InverseRelationMap | undefined;
  if (!ddRelations || typeof ddRelations !== 'object') {
    throw new ValidationError('dd_relations mapping not found in publication_schema');
  }

  schemaCache.set(cacheKey, ddRelations);
  return ddRelations;
}

/**
 * DoS bound #3 — the CARDINALITY of the request map, the dimension the original two caps
 * did not cover (audit 2026-08-26, PUB-05). Depth bounds nesting and MAX_RESOLVE_ROWS
 * bounds one cell, but the number of COLUMNS to expand was whatever the caller sent, and
 * the cost of a request is rows × keys × rows-per-cell × depth. A map with a hundred keys
 * multiplied the other two caps by a hundred.
 *
 * Refused, not truncated: unlike a cell's id list (data we did not write, silently capped),
 * the map is the caller's own question, and answering half of it without saying so would be
 * a wrong answer rather than a partial one.
 */
function assertResolveCardinality(map: Record<string, string>, parameter: string): void {
  const keys = Object.keys(map).length;
  if (keys > MAX_RESOLVE_KEYS) {
    throw new ValidationError(
      `${parameter} names ${keys} columns; at most ${MAX_RESOLVE_KEYS} may be resolved in one request`,
    );
  }
}

/**
 * The same cap over the map WITH its implied levels (SEC7-180): `a.b.c` resolves three columns,
 * so it counts as three. The refusal names the levels the caller did not write (RDA-477) —
 * "names 12 columns" to a client that named 4 explained nothing.
 */
function assertExpandedCardinality(named: RelationMap, expanded: RelationMap): void {
  const total = Object.keys(expanded).length;
  if (total <= MAX_RESOLVE_KEYS) return;
  const implied = Object.keys(expanded).filter(key => !(key in named));
  throw new ValidationError(
    `resolve_relations resolves ${total} columns: the ${Object.keys(named).length} named and the levels their paths pass through (${implied.join(', ')}); at most ${MAX_RESOLVE_KEYS} may be resolved in one request`,
  );
}

// The relation map arrives as a JSON string in a query parameter, so it is UNTRUSTED
// input twice over: it must be valid JSON, and it must be a flat object of strings —
// every value ends up naming a table (and possibly a column), which is then interpolated
// into SQL after identifier validation. Rejecting the shape here means resolveCells only
// ever deals with strings.
//
// The re-throw guard matters: JSON.parse and our own ValidationErrors both land in the
// same catch, and without it a precise "value must be a string" message would be
// flattened into a misleading "must be valid JSON".
function parseRelationMap(value: string): RelationMap {
  try {
    const parsed = JSON.parse(value);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      throw new ValidationError('resolve_relations must be a JSON object like {"image":"image"}');
    }
    for (const [key, val] of Object.entries(parsed)) {
      if (typeof val !== 'string') {
        throw new ValidationError(`resolve_relations value for "${key}" must be a string, got ${typeof val}`);
      }
    }
    assertResolveCardinality(parsed as RelationMap, 'resolve_relations');
    return parsed as RelationMap;
  } catch (err) {
    if (err instanceof ValidationError) throw err;
    throw new ValidationError('resolve_relations must be valid JSON');
  }
}

function parseInverseRelationMap(value: string): InverseRelationMap {
  try {
    const parsed = JSON.parse(value);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      throw new ValidationError('resolve_inverse_relations must be a JSON object like {"rsc170":"images"}');
    }
    for (const [key, val] of Object.entries(parsed)) {
      if (typeof val !== 'string') {
        throw new ValidationError(`resolve_inverse_relations value for "${key}" must be a string, got ${typeof val}`);
      }
    }
    assertResolveCardinality(parsed as InverseRelationMap, 'resolve_inverse_relations');
    return parsed as InverseRelationMap;
  } catch (err) {
    if (err instanceof ValidationError) throw err;
    throw new ValidationError('resolve_inverse_relations must be valid JSON');
  }
}

/**
 * Forward resolution over a page of rows.
 *
 * READ THE DOT CAREFULLY — it means two different things on the two sides of a mapping,
 * and this is the single most confusing thing in the file:
 *
 *   {"eventos.documentos": "image"}   dot in the KEY   → a PATH: resolve `eventos`, then
 *                                                        resolve `documentos` INSIDE each
 *                                                        resolved eventos row.
 *   {"birthplace_id": "location.term_id"} dot in the VALUE → a TARGET: match against
 *                                                        `location`.`term_id` instead of
 *                                                        the usual `section_id`.
 *
 * A dotted key therefore also implies its own prefix must be resolved: `eventos.documentos`
 * silently adds `eventos → eventos` (resolve the column against the same-named table) so
 * that there are rows to descend into. Naming both explicitly is allowed — an explicit
 * `{"eventos": "events_table", "eventos.documentos": "image"}` wins, because the explicit
 * key is set in `topLevelKeys` and the implicit default only fills a gap.
 */
export async function resolveRelations(
  db: string,
  rows: Record<string, unknown>[],
  relationMapRaw: string,
  /** Where the alerts of this resolution go (ResolveNotice) — the caller serves them. */
  notices: ResolveNotice[],
  /** The request language (TODO-101): narrows every level to that variant; absent/empty = all. */
  lang?: string,
): Promise<Record<string, unknown>[]> {
  const named = parseRelationMap(relationMapRaw);
  const relationMap = withImpliedPrefixes(named);
  assertExpandedCardinality(named, relationMap);

  // Split the flat request map into "what to expand on THIS row" and "what to expand on
  // the rows that come back", keyed by full path so resolveCells can re-derive its own
  // children.
  const topLevelKeys: RelationMap = {};
  const deepKeys: Record<string, string> = {};
  for (const [key, target] of Object.entries(relationMap)) {
    if (key.includes('.')) deepKeys[key] = target;
    else topLevelKeys[key] = target;
  }
  // Every target, the implicit prefix defaults included, is proven before the first read.
  await assertResolveTargets(db, { ...topLevelKeys, ...deepKeys });

  const result = [...rows];

  // One resolution per COLUMN, not per (row, column) — TODO-107. Every row's cell for a
  // column is resolved in one batch (resolveCells): the ids are unioned into IN() reads of
  // at most MAX_RESOLVE_ROWS ids each, then split back out per row in each cell's own order.
  // A column the caller asked to expand but that this table does not have is not an
  // error: the same map is often applied across a heterogeneous set of tables.
  const context: ResolveContext = { notices, lang, costs: new WeakMap() };
  for (const [column, target] of Object.entries(topLevelKeys)) {
    if (column === '_resolved_from') continue;
    try {
      await resolveCells(db, result.filter(row => column in row), column, target, deepKeys, 0, context);
    } catch (error) {
      throw asResolutionFailure(error, column, target);
    }
  }

  return result;
}

/**
 * The request map with every PATH checked and its middle levels filled in (RCY-279).
 *
 * A key is a path of columns, one per nesting level: `a.b.c` resolves `a`, then `b` inside each
 * resolved `a` row, then `c` inside each resolved `b` row. Every proper prefix must itself be
 * resolved for the next level to have rows to descend into, so a missing one is added against
 * the same-named table (`a → a`, `a.b → b`); a prefix the caller named keeps the caller's target.
 * A path deeper than MAX_RESOLVE_DEPTH levels, or with an empty segment, is the caller's 400 —
 * refused, never silently cut: the third segment of `a.b.c` was once dropped and the middle
 * cell served raw under a 200.
 */
function withImpliedPrefixes(map: RelationMap): RelationMap {
  const filled: RelationMap = { ...map };
  for (const key of Object.keys(map)) {
    const segments = resolvePathSegments(key);
    for (let level = 1; level < segments.length; level++) {
      const prefix = segments.slice(0, level).join('.');
      if (!(prefix in filled)) filled[prefix] = segments[level - 1] as string;
    }
  }
  return filled;
}

/** The columns of a resolve path, one per level — or the caller's 400. */
function resolvePathSegments(key: string): string[] {
  const segments = key.split('.');
  if (segments.some(segment => segment === '')) {
    throw new ValidationError(`resolve_relations key "${key}" has an empty path segment`);
  }
  if (segments.length > MAX_RESOLVE_DEPTH) {
    throw new ValidationError(
      `resolve_relations key "${key}" nests ${segments.length} levels; at most ${MAX_RESOLVE_DEPTH} (MAX_RESOLVE_DEPTH) may be resolved`,
    );
  }
  return segments;
}

/**
 * The keys one level down from `field`: `children` (a column of the fetched rows → its target)
 * and `descendants` (the deeper paths, relative to the fetched rows: `b.c` under `a` for
 * `a.b.c`), which the child level splits again in turn.
 */
function childKeysOf(
  deepKeys: Record<string, string>,
  field: string,
): { children: Record<string, string>; descendants: Record<string, string> } {
  const children: Record<string, string> = {};
  const descendants: Record<string, string> = {};
  const prefix = `${field}.`;
  for (const [deepKey, deepTarget] of Object.entries(deepKeys)) {
    if (!deepKey.startsWith(prefix)) continue;
    const relative = deepKey.slice(prefix.length);
    if (relative.includes('.')) descendants[relative] = deepTarget;
    else children[relative] = deepTarget;
  }
  return { children, descendants };
}

/**
 * The response key the alerts are served under — absent, not empty, when nothing was raised
 * (a client reads its presence as "something to look at"). ONE helper for every door.
 */
export function servedNotices(notices: readonly ResolveNotice[]): { notices?: ResolveNotice[] } {
  return notices.length > 0 ? { notices: [...notices] } : {};
}

/**
 * Every target of the map is proven before the first statement is built — the nested
 * (`a.b`) keys' and the implicit prefix defaults too: its identifiers are valid and its
 * TABLE exists (contract rule 1: a misspelled target is a 400, not a silent no-op).
 *
 * A `table.column` target need NOT be a unique key (owner ruling 2026-12-06, replacing the
 * RCX-115 interim 400): a relation over a non-unique column is answered with the LAST match
 * per id and an alert (fetchLastMatches). What the 400 bounded — a low-cardinality column (a
 * published boolean, a year) answering most of the table per id — stays bounded there: one
 * record per id, under the same row LIMIT. The column's TYPE is no refusal either: diffusion
 * publishes a text field as TEXT, so a TEXT target is the ordinary case (RDA-418); a scan of an
 * unindexed one is cut by the statement time limit like any other.
 */
async function assertResolveTargets(db: string, map: RelationMap): Promise<void> {
  for (const target of new Set(Object.values(map))) {
    if (target === 'auto') continue;
    const [table, column] = target.split('.', 2);
    await assertCallerTable(db, table, 'resolve_relations');
    if (column !== undefined) await assertCallerColumnExists(db, table, column);
    // Every read but a match on a key column addresses the target's rows by section_id
    // (fetchRowsByIds, fetchLastMatches).
    if (column === undefined || !(await columnIsRecordKey(db, table, column))) {
      await assertCallerRecordKey(db, table, 'resolve_relations');
    }
  }
}

/** Rule 1 for the record key a caller-named target is read by (RCZ-201): a 400, never a 1054. */
async function assertCallerRecordKey(db: string, table: string, parameter: string): Promise<void> {
  if (!(await tableHasRecordKey(db, table))) {
    throw new ValidationError(`${parameter} target table "${table}" has no section_id: its records are not addressable by id`);
  }
}

/**
 * Contract rule 1 for a `table.column` target's COLUMN (RCY-273): its grammar AND its existence.
 * A grammar-only check let `informant.nosuch` reach the tally, where MariaDB's 1054 became a
 * logged 500 relation-resolution-failed — a client typo any anonymous caller could mint.
 */
async function assertCallerColumnExists(
  db: string,
  table: string,
  column: string,
): Promise<void> {
  validateColumnName(column);
  if (!(await tableHasColumn(db, table, column))) {
    throw new ValidationError(`resolve_relations target column "${table}.${column}" does not exist`);
  }
}

/**
 * The entries of a relation cell — a JSON array, as raw TEXT from the driver or already
 * parsed (utils/parse-json) — or null when the cell is not an array at all (then it is
 * not a relation and stays as it is).
 */
function relationEntriesOf(cellValue: unknown): unknown[] | null {
  if (Array.isArray(cellValue)) return cellValue;
  if (typeof cellValue !== 'string') return null;
  try {
    const parsed: unknown = JSON.parse(cellValue);
    return Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * The ids a relation cell names, TYPED BY THE COLUMN they are matched against.
 *
 * `section_id` is an integer key: an entry is kept only when it IS one (a number, or the
 * decimal text of one), never coerced into NaN (negative ids included: the root user is -1). Any other match column (a `table.column`
 * target such as a thesaurus `term_id` — "es1_23") is TEXT: an id is kept as its string.
 * Before this split every entry went through Number(), so a textual id became NaN and was
 * dropped — a term_id relation never resolved at all. An entry may be a bare id or an
 * object carrying `section_id` (diffusion writes both).
 */
export function relationIdsOf(entries: readonly unknown[], matchColumn: string): (number | string)[] {
  const raw = entries.map(relationEntryId);
  if (matchColumn === COLUMNS.SECTION_ID) return raw.filter(isIntegerId).map(Number);
  return raw.filter(isTextId).map(String);
}

function relationEntryId(item: unknown): unknown {
  if (typeof item === 'object' && item !== null && 'section_id' in item) {
    return (item as Record<string, unknown>).section_id;
  }
  return item;
}

function isIntegerId(value: unknown): boolean {
  if (typeof value === 'number') return Number.isSafeInteger(value);
  return typeof value === 'string' && /^-?\d+$/.test(value) && Number.isSafeInteger(Number(value));
}

function isTextId(value: unknown): boolean {
  if (typeof value === 'string') return value !== '';
  return typeof value === 'number' && Number.isFinite(value);
}

/**
 * Expand ONE column across every row that carries it (`holders`), IN PLACE, then recurse
 * into the fetched rows if the request asked for a nested step.
 *
 * ORDER IS DATA (TODO-107). A relation cell is an editorial sequence — a case timeline, a
 * document order — so each cell is rebuilt by walking ITS OWN ids and emitting the fetched
 * rows that match, in that order. The database's order (effectively `section_id` ascending)
 * never reaches the client. A DUPLICATE id resolves once, at its FIRST position (a relation
 * is a set of locators; `5`, `"5"` and `{section_id:5}` are one); a MISSING id
 * (unpublished, other table) is dropped without moving the rest. Without a
 * request lang every variant of an id is emitted at that id's position.
 *
 * A cell that turns out not to be a relation at all (unparseable, no ids) is left exactly
 * as it was (contract rule 6, shape). A failed read propagates; the caller wraps it with
 * its own path (rule 4) — the same table and projection would fail every cell alike.
 */
async function resolveCells(
  db: string,
  holders: Record<string, unknown>[],
  field: string,
  target: string,
  deepKeys: Record<string, string>,
  depth: number,
  context: ResolveContext,
  path: string = field, // full caller path (`a.b` when nested) — what a failure names
): Promise<void> {
  const { costs } = context;
  // auto case: each cell names its own target table.
  //
  // A "link" column does not point at a fixed table — the cell itself says where it
  // lands: {"table":"interview","section_id":1}. So the table name comes from the
  // DATABASE CONTENT rather than from the client, which is precisely why it still has to
  // clear validateTableName before being interpolated: "published" is not "trusted", and
  // this is the one place in the API where an identifier originates in stored data.
  // Links are grouped by table, so each table is still read once.
  if (target === 'auto') {
    const byTable = new Map<string, { holder: Record<string, unknown>; id: number }[]>();
    for (const holder of holders) {
      const link = autoLinkOf(holder[field]);
      if (!link) continue;
      const group = byTable.get(link.table) ?? [];
      group.push({ holder, id: link.id });
      byTable.set(link.table, group);
    }
    const placements: { holder: Record<string, unknown>; rows: Record<string, unknown>[] }[] = [];
    const fetched: Record<string, unknown>[] = [];
    for (const [table, links] of byTable) {
      // Rule 2: a table the DATA names but that was not published — or whose records have no
      // id to be linked by (RCZ-201) — its links resolve to nothing, like a missing id.
      if (!(await tableExists(db, table)) || !(await tableHasRecordKey(db, table))) {
        placements.push(...links.map(({ holder }) => ({ holder, rows: [] })));
        continue;
      }
      try {
        const index = await fetchIndexedRows(db, table, COLUMNS.SECTION_ID, links.map(link => link.id), context);
        fetched.push(...index.rows);
        placements.push(...links.map(({ holder, id }) => ({ holder, rows: index.rowsFor(id) })));
      } catch (error) {
        throw asResolutionFailure(error, path, `auto:${table}`);
      }
    }
    // An auto level descends like any other (RCZ-173): the deeper keys run over the rows of
    // EVERY linked table, before they are placed.
    await resolveDeeper(db, fetched, deepKeys, field, depth, context, path);
    placeRows(placements, field, costs);
    return;
  }

  // standard case: cell value is a JSON array of section_ids.
  //
  // Two input shapes, and BOTH are real: the cell may still be the raw TEXT the driver
  // returned, or it may already be an array because utils/parse-json got to it first
  // (executeQuery parses JSON-looking columns before this ever runs, but the auto path and
  // some cells do not go through it). Handling both is what keeps resolution independent of
  // where its rows came from.
  //
  // Within the array, an entry may be a bare id or an object carrying `section_id` —
  // diffusion writes both, depending on the component that produced the relation.
  //
  // Dot notation: "table.column" means match against a non-section_id column.
  // Needed because not every relation is expressed as a section_id — a cell may carry
  // thesaurus term_ids, say, in which case the join column is `term_id`, not the key.
  // The match column decides what an id IS (relationIdsOf), so it is read first.
  let matchColumn: string = COLUMNS.SECTION_ID;
  let table = target;

  if (target.includes('.')) {
    const [tbl, col] = target.split('.', 2);
    table = tbl;
    matchColumn = col;
    validateColumnName(matchColumn);
  }

  const cells = boundedCells(holders, field, matchColumn, context.notices, path);
  if (cells.length === 0) return;

  validateTableName(table);

  const index = await fetchIndexedRows(db, table, matchColumn, cells.flatMap(cell => cell.ids), context);

  await resolveDeeper(db, index.rows, deepKeys, field, depth, context, path);

  // A cell resolves each ROW once, at its first position: ids that are equal for the
  // collation ("abc"/"ABC" on a case-insensitive key) land on the same row.
  placeRows(cells.map(({ holder, ids }) => ({ holder, rows: [...new Set(ids.flatMap(id => index.rowsFor(id)))] })), field, costs);
}

/**
 * The cells of `field` that name ids, each cut at MAX_RESOLVE_ROWS distinct ones.
 *
 * DoS bound #1 — the WIDTH of the fan-out. A single cell decides how many ids it contributes,
 * and cells are data we did not write; a record with thousands of relations must not turn one
 * request into a thousand-way lookup (multiplied by every row on the page, and again by every
 * nested level). The cut still serves the request, and is SAID (RDA-788): the resolved rows
 * replace the ids, so without the notice a client could not know that some are missing.
 */
function boundedCells(
  holders: Record<string, unknown>[],
  field: string,
  matchColumn: string,
  notices: ResolveNotice[],
  path: string,
): { holder: Record<string, unknown>; ids: (number | string)[] }[] {
  const cells: { holder: Record<string, unknown>; ids: (number | string)[] }[] = [];
  const cut = { records: 0, omitted: 0 };
  for (const holder of holders) {
    const ids = [...new Set(relationIdsOf(relationEntriesOf(holder[field]) ?? [], matchColumn))];
    if (ids.length > 0) cells.push({ holder, ids: ids.slice(0, MAX_RESOLVE_ROWS) });
    if (ids.length > MAX_RESOLVE_ROWS) {
      cut.records++;
      cut.omitted += ids.length - MAX_RESOLVE_ROWS;
    }
  }
  if (cut.omitted > 0) raiseTruncated(notices, path, cut);
  return cells;
}

/** The one `resolve.truncated` alert of a column, charged like every notice. */
export function raiseTruncated(notices: ResolveNotice[], column: string, cut: { records: number; omitted: number }): void {
  const notice: TruncatedNotice = {
    code: 'resolve.truncated',
    column,
    ...cut,
    message: `"${column}": ${cut.records} record(s) have more than ${MAX_RESOLVE_ROWS} related records; the first ${MAX_RESOLVE_ROWS} of each were resolved, ${cut.omitted} omitted`,
  };
  chargeResult([{ ...notice }]);
  notices.push(notice);
  console.warn(`[resolve] ${notice.message}`);
}

/**
 * Deep resolution: the nested resolve keys under `field`, run over the rows its level just
 * fetched — the ONE descent every level takes, a fixed target's and an `auto` one's alike
 * (RCZ-173: the auto branch returned before it). `deepKeys` is keyed by path RELATIVE to the
 * rows this level holds ("eventos.documentos.image" at the top); strip our own prefix to learn
 * what to expand on the fetched rows ("documentos") and what to hand down to them
 * ("documentos.image") — each level splits the rest of the path again.
 *
 * DoS bound #2 — the DEPTH of the fan-out, which is the dangerous one: each level multiplies
 * the queries of the level above, so an uncapped chain is exponential. MAX_RESOLVE_DEPTH
 * bounds it: a deeper path is refused up front (withImpliedPrefixes, a 400), and this guard is
 * the backstop that holds whatever reaches it.
 *
 * Each fetched row is expanded ONCE, before it is placed: a row two parent rows share is the
 * same object, never resolved twice.
 */
async function resolveDeeper(
  db: string,
  fetched: Record<string, unknown>[],
  deepKeys: RelationMap,
  field: string,
  depth: number,
  context: ResolveContext,
  path: string,
): Promise<void> {
  const { children, descendants } = childKeysOf(deepKeys, field);
  if (Object.keys(children).length === 0 || depth >= MAX_RESOLVE_DEPTH - 1) return;
  for (const [childField, childTarget] of Object.entries(children)) {
    const childPath = `${path}.${childField}`;
    try {
      await resolveCells(db, fetched.filter(row => childField in row), childField, childTarget, descendants, depth + 1, context, childPath);
    } catch (error) {
      throw asResolutionFailure(error, childPath, childTarget);
    }
  }
}

/**
 * What one fetched row weighs once serialised, ITS RESOLVED CHILDREN INCLUDED. A read charges
 * each fetched row once (db/pool.ts → chargeResult), but one row placed under k cells is
 * serialised k times — a page whose rows all name the same ids would answer 200 with a body
 * k times past the result budget (RCX-115/118). So placement charges the copies.
 */
type RowCosts = WeakMap<object, { rows: number; bytes: number }>;

/** What every level of one forward resolution shares: the alert sink, the request lang, the copy costs. */
interface ResolveContext {
  readonly notices: ResolveNotice[];
  readonly lang: string | undefined;
  readonly costs: RowCosts;
}

/**
 * Assign each holder its rows, then charge every copy beyond a row's first placement at
 * the row's DEEP cost, and add what was placed into a fetched row to that row's cost (its
 * own extra copies, charged by the level above, then carry its children). Total charged =
 * total serialised: reads pay first copies, this pays the rest.
 */
function placeRows(
  placements: { holder: Record<string, unknown>; rows: Record<string, unknown>[] }[],
  field: string,
  costs: RowCosts,
): void {
  const seen = new Set<object>();
  let rows = 0;
  let bytes = 0;
  for (const { holder, rows: placed } of placements) {
    holder[field] = placed;
    const parent = costs.get(holder);
    for (const row of placed) {
      const cost = costs.get(row) ?? { rows: 1, bytes: 0 };
      if (seen.has(row)) {
        rows += cost.rows;
        bytes += cost.bytes;
      }
      seen.add(row);
      if (parent) {
        parent.rows += cost.rows;
        parent.bytes += cost.bytes;
      }
    }
  }
  if (rows > 0) chargeResultCost(rows, bytes);
}

/**
 * An `auto` cell's link — `{"table":…, "section_id":<integer>}`, as JSON text or already
 * parsed (decodeRows has decoded every row the API read before resolution sees it) —
 * or null.
 */
function autoLinkOf(cellValue: unknown): { table: string; id: number } | null {
  let parsed: unknown = cellValue;
  if (typeof cellValue === 'string') {
    try {
      parsed = JSON.parse(cellValue);
    } catch {
      return null;
    }
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;
  const obj = parsed as Record<string, unknown>;
  // A link's section_id is an integer key; anything else is not a link (never NaN bound).
  if (!obj.table || !isIntegerId(obj.section_id)) return null;
  // The table name comes from stored data — "published" is not "trusted": a name that is
  // not an identifier makes this not a link (shape, rule 6), never an interpolated name.
  const table = String(obj.table);
  try {
    validateTableName(table);
  } catch {
    return null;
  }
  return { table, id: Number(obj.section_id) };
}

/**
 * The key a fetched row and a requested id meet on: the integer for `section_id`, the exact
 * text otherwise.
 */
function idKey(id: unknown, matchColumn: string): string {
  return matchColumn === COLUMNS.SECTION_ID ? String(Number(id)) : String(id);
}

/**
 * A text id folded the way MariaDB's default collations compare (case, accents, trailing
 * spaces): the fallback when no fetched row carries the id EXACTLY — `IN()` matched by the
 * column's collation, so a row may come back spelled differently ("Café_1" for "cafe_1").
 * shortcut: the collation is assumed, not read — under a binary key an id with no row of its
 * own can borrow a fetched case/accent variant, and an exotic collation can leave a row
 * unplaced; read COLLATION_NAME (schema.service) if either shows up.
 */
function foldKey(id: string): string {
  return id.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().trimEnd();
}

/**
 * The rows the ids name (`rows`, each once) and `rowsFor(id)`: every lang variant under the
 * id, in fetch order. Read in chunks of MAX_RESOLVE_ROWS distinct ids, so no statement is
 * wider than the per-cell bound it replaced — batching cuts the statement COUNT, never
 * widens one. Each row's own weight is recorded in `costs` for placeRows — by fetchRowsByIds,
 * from the RAW row, before it is decoded (decodeWeighed, RCY-020).
 */
async function fetchIndexedRows(
  db: string,
  table: string,
  matchColumn: string,
  ids: (number | string)[],
  context: ResolveContext,
): Promise<{ rows: Record<string, unknown>[]; rowsFor: (id: number | string) => Record<string, unknown>[] }> {
  const { notices, lang, costs } = context;
  const distinct = [...new Map(ids.map(id => [idKey(id, matchColumn), id])).values()];
  const rows: Record<string, unknown>[] = [];
  for (let i = 0; i < distinct.length; i += MAX_RESOLVE_ROWS) {
    rows.push(...await fetchRowsByIds(db, table, matchColumn, distinct.slice(i, i + MAX_RESOLVE_ROWS), lang, notices, costs));
  }
  const exact = groupBy(rows, row => idKey(row[matchColumn], matchColumn));
  if (matchColumn === COLUMNS.SECTION_ID) return { rows, rowsFor: id => exact.get(idKey(id, matchColumn)) ?? [] };

  const folded = groupBy(rows, row => foldKey(String(row[matchColumn])));
  return { rows, rowsFor: id => exact.get(idKey(id, matchColumn)) ?? folded.get(foldKey(String(id))) ?? [] };
}

function groupBy<T>(items: T[], key: (item: T) => string): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const item of items) {
    const k = key(item);
    const group = groups.get(k);
    if (group) group.push(item);
    else groups.set(k, [item]);
  }
  return groups;
}

/**
 * The one statement every resolution path ends in. `table` and `matchColumn` are already
 * identifier-validated by the callers (they cannot be bound); the ids are bound, always,
 * one placeholder each — never joined into the string.
 *
 * The ids are coerced to the type the column expects: numeric for the `section_id` key,
 * string otherwise, since a "table.column" target typically matches a textual id (a
 * thesaurus `term_id`), and a numeric bind against a text column would not match.
 *
 * Rows come back through decodeRows, so a resolved row is as fully interpreted as a
 * top-level one — including the nested id arrays that a deep resolution then descends into.
 *
 * LANGUAGE (TODO-101): a request `lang` narrows the read to that variant when the target
 * carries a `lang` column — one row per id, at every nesting level. Without it every
 * variant comes back (the request asked for none). A target without the column (a
 * table made outside diffusion) is monolingual: the lang does not apply and is not an error there,
 * because the client validated it against the TOP-LEVEL table, not this one.
 */
async function fetchRowsByIds(
  db: string,
  table: string,
  matchColumn: string,
  ids: (number | string)[],
  lang: string | undefined,
  notices: ResolveNotice[],
  /** Where each fetched row's weight is recorded for placeRows (absent: no copies are placed). */
  costs?: RowCosts,
): Promise<Record<string, unknown>[]> {
  const coerced: (number | string)[] = matchColumn === COLUMNS.SECTION_ID
    ? ids.map(id => Number(id))
    : ids.map(id => String(id));
  const params = [...new Set(coerced)];

  // A column that is not a record key may match several records per id: the last one wins,
  // with an alert (owner ruling 2026-12-06). `section_id` is the key by definition.
  if (matchColumn !== COLUMNS.SECTION_ID && !(await columnIsRecordKey(db, table, matchColumn))) {
    return fetchLastMatches(db, table, matchColumn, params, notices, lang, costs);
  }
  const placeholders = params.map(() => '?').join(',');

  // The row bound of the statement itself (RCX-115): the target is a record key, so an id
  // matches at most one row per language variant. The database stops at the bound; the
  // result is then charged, rows and bytes, against the request's budget like every other
  // (db/pool.ts → request-budget chargeResult).
  const rowLimit = params.length * MAX_RESOLVE_ROWS_PER_ID;
  const asked = await askableCell(db, table, matchColumn);
  // An EXPLICIT projection the pool probes as is (W7 review 2 #3): one list for both.
  const rows = await withTableProjection(db, table, (columns, temporal) => {
    // Truthy, like the top-level doors: an empty lang (MCP has no pattern) means none.
    const byLang = !!lang && columns.includes(COLUMNS.LANG);
    return dbExecute<DbRow[]>(
      db,
      `SELECT ${quotedColumns(columns, undefined, temporal)} FROM \`${table}\` WHERE ${asked(`\`${matchColumn}\` IN (${placeholders})`)}${byLang ? ` AND \`${COLUMNS.LANG}\` = ?` : ''} LIMIT ${rowLimit}`,
      byLang ? [...params, lang] : params,
      { columns, table },
    );
  });
  return decodeWeighed(db, table, rows as Record<string, unknown>[], costs);
}

/** A match on a target column (`resolve_relations=f:table.column`), never met by a record with a restricted passage there. */
async function askableCell(db: string, table: string, column: string): Promise<(match: string) => string> {
  const hidden = (await hiddenCells(db, table, [column]))?.(column) ?? null;
  return match => askedOf(hidden, match);
}

/**
 * Decode fetched rows (db/column-formats), recording each row's weight FIRST (RCY-020): the RAW
 * row — JSON-in-TEXT still a string, by length — is the shape db/pool.ts chargeResult charged
 * for the row's first copy, so every further copy placeRows charges weighs the same. Weighed
 * after decode, a multi-megabyte relation array was one non-string value at the scalar cost,
 * and a popular row placed under a thousand holders serialised gigabytes past the budget.
 * decodeRows decodes IN PLACE, so the recorded row is the very object placed.
 */
async function decodeWeighed(
  db: string,
  table: string,
  rows: Record<string, unknown>[],
  costs: RowCosts | undefined,
): Promise<Record<string, unknown>[]> {
  if (costs !== undefined) {
    for (const row of rows) costs.set(row, { rows: 1, bytes: estimateResultBytes([row]) });
  }
  return decodeRows(db, table, rows);
}

/**
 * A relation over a NON-UNIQUE column (owner ruling 2026-12-06): an id that matches several
 * records resolves to the LAST of them — the highest `section_id`, the last in primary-key
 * order, so the answer is the same on every request — and the choice is an ALERT: a
 * `resolve.non_unique_match` notice for the response plus a logged warning naming the table,
 * column, value and match count. Never a refusal: one ambiguous relation must not stop the
 * page (nor a publication reading it).
 *
 * TWO statements, both bounded:
 *  1. per id, how many records match and which one is last — an aggregate, one short row per
 *     DISTINCT bound id (≤ MAX_RESOLVE_ROWS), whatever the column's cardinality;
 *  2. the winning records' rows only — at most one record per id, all its language rows (only
 *     the request `lang` variant when given and the table has the column, TODO-101), under
 *     the RCX-115 row LIMIT (ids × MAX_RESOLVE_ROWS_PER_ID) and probed like every row read.
 * The winner is chosen over the RECORD (all languages): a winner without the requested
 * variant yields no row for that id — the same "no fallback language" rule as the key path.
 * The pairing "this row answers THIS id's winner" is made IN SQL (a join to the per-value
 * MAX), under the column's own collation — the equality the tally grouped by. A JS byte
 * comparison dropped a winner whose stored spelling differed from the group's representative
 * only in case or accent (`Abc`/`abc` under `_ci`; review S2-2). A winner's language row whose
 * own value is ANOTHER id's is not this id's answer. Ordered by section_id, then lang.
 */
async function fetchLastMatches(
  db: string,
  table: string,
  matchColumn: string,
  params: (number | string)[],
  notices: ResolveNotice[],
  lang: string | undefined,
  costs?: RowCosts,
): Promise<Record<string, unknown>[]> {
  const placeholders = params.map(() => '?').join(',');
  const asked = await askableCell(db, table, matchColumn);
  const match = `\`${matchColumn}\``;
  const key = `\`${COLUMNS.SECTION_ID}\``;
  // `match_key` names the GROUP, not a spelling (review 2 #4): the digest of the value's
  // collation weight, so `abc` met in one statement and `ABC` in another are ONE alert, under
  // the same equality that grouped them here. A non-string column has no weight (NULL) and
  // keys on its value.
  // 'bounded': one aggregate row per distinct bound id (≤ MAX_RESOLVE_ROWS) — listed, with
  // its reason, in tests/read-declaration-census.test.ts.
  // `match_value` is the column as STORED (projectedColumn): a DATE column holding a Dédalo
  // partial date is an Invalid Date to the driver, which threw (TODO-106, RCY-273).
  const tallies = (await withTableProjection(db, table, (_columns, temporal) => dbExecute<DbRow[]>(
    db,
    `SELECT ${projectedValue(matchColumn, temporal)} AS match_value, MD5(WEIGHT_STRING(${match})) AS match_key, COUNT(DISTINCT ${key}) AS matches, MAX(${key}) AS kept_section_id FROM \`${table}\` WHERE ${asked(`${match} IN (${placeholders})`)} GROUP BY ${match}`,
    params,
    'bounded',
  ))) as {
    match_value: string | number;
    match_key: string | null;
    matches: number | bigint;
    kept_section_id: number | bigint;
  }[];

  for (const tally of tallies) {
    const matches = Number(tally.matches);
    if (matches > 1) {
      const alert = { value: tally.match_value, matches, kept: Number(tally.kept_section_id) };
      raiseNonUniqueMatch(notices, table, matchColumn, alert, tally.match_key ?? undefined);
    }
  }
  if (tallies.length === 0) return [];

  const rowLimit = params.length * MAX_RESOLVE_ROWS_PER_ID;
  const rows = await withTableProjection(db, table, (columns, temporal) => {
    const order = columns.includes(COLUMNS.LANG) ? `t.${key}, t.\`${COLUMNS.LANG}\`` : `t.${key}`;
    // Truthy, like fetchRowsByIds: an empty lang (MCP has no pattern) means none.
    const byLang = !!lang && columns.includes(COLUMNS.LANG);
    return dbExecute<DbRow[]>(
      db,
      `SELECT ${quotedColumns(columns, 't', temporal)} FROM \`${table}\` t JOIN (SELECT ${match} AS match_value, MAX(${key}) AS kept_section_id FROM \`${table}\` WHERE ${asked(`${match} IN (${placeholders})`)} GROUP BY ${match}) w ON t.${key} = w.kept_section_id AND t.${match} = w.match_value${byLang ? ` WHERE t.\`${COLUMNS.LANG}\` = ?` : ''} ORDER BY ${order} LIMIT ${rowLimit}`,
      byLang ? [...params, lang] : params,
      { columns, table },
    );
  });
  return decodeWeighed(db, table, rows as Record<string, unknown>[], costs);
}

/** A column's value expression, a temporal one as its stored text (TODO-106) — no alias. */
function projectedValue(column: string, temporal: ReadonlySet<string>): string {
  const quoted = `\`${column}\``;
  return temporal.has(column) ? `CAST(${quoted} AS CHAR)` : quoted;
}

/**
 * One `resolve.non_unique_match` alert, BOUNDED per response (review S2-1): deduplicated on
 * (table, column, value) — a repeat only merges its count, never a second entry or log line.
 * "Value" is the GROUP the database matched: `equalityKey` (the tally's collation-weight
 * digest) when given, so spellings equal under the column's collation are one alert (review 2
 * #4); otherwise the FULL value — never the cut one, or two long values sharing a prefix would
 * merge (review 2 #3);
 * the value cut at MAX_NOTICE_VALUE_CHARS in notice and log; each new entry charged to the
 * request's result budget like a row; past MAX_RESOLVE_NOTICES distinct alerts the rest are
 * counted in ONE `resolve.notices_suppressed` entry with ONE log line. So a response carries,
 * and the log receives, at most MAX_RESOLVE_NOTICES + 1 alerts, whatever the fan-out.
 * Exported for the bounds gate (tests/response-bounds.test.ts) — fetchLastMatches is its caller.
 */
export function raiseNonUniqueMatch(
  notices: ResolveNotice[],
  table: string,
  column: string,
  alert: { value: string | number; matches: number; kept: number },
  equalityKey?: string,
): void {
  const { value, matches, kept } = alert;
  const group = equalityKey === undefined ? `v:${String(value)}` : `k:${equalityKey}`;
  const identity = `${table}\u0000${column}\u0000${group}`;
  const known = (notices as Keyed<ResolveNotice>[]).find(notice => notice[ALERT_KEY] === identity) as
    | Keyed<NonUniqueMatchNotice>
    | undefined;
  if (known !== undefined) {
    if (matches > known.matches) {
      known.matches = matches;
      known.message = nonUniqueMessage(table, column, known.value, matches, known.kept_section_id);
    }
    return;
  }
  const raised = notices.filter(notice => notice.code === 'resolve.non_unique_match').length;
  if (raised >= MAX_RESOLVE_NOTICES) {
    suppressAlert(notices, identity);
    return;
  }
  const shown = shownValue(value);
  const notice: Keyed<NonUniqueMatchNotice> = {
    code: 'resolve.non_unique_match',
    table,
    column,
    value: shown,
    matches,
    kept_section_id: kept,
    message: nonUniqueMessage(table, column, shown, matches, kept),
  };
  notice[ALERT_KEY] = identity;
  chargeResult([notice as unknown as Record<string, unknown>]);
  notices.push(notice);
  console.warn(`[resolve] ${notice.message}`);
}

function nonUniqueMessage(table: string, column: string, value: string | number, matches: number, kept: number): string {
  return `resolve_relations: "${table}.${column}" is not unique — value ${JSON.stringify(value)} matched ${matches} records; resolved the last (section_id ${kept})`;
}

/** A value as an alert repeats it: a string past MAX_NOTICE_VALUE_CHARS is cut, with `…`. */
function shownValue(value: string | number): string | number {
  if (typeof value !== 'string' || [...value].length <= MAX_NOTICE_VALUE_CHARS) return value;
  return `${[...value].slice(0, MAX_NOTICE_VALUE_CHARS).join('')}…`;
}

/** Count one more suppressed alert: the trailing entry, created (and logged) once. */
function suppressAlert(notices: ResolveNotice[], identity: string): void {
  let summary = (notices as Keyed<ResolveNotice>[]).find(
    notice => notice.code === 'resolve.notices_suppressed',
  ) as Keyed<SuppressedNotice> | undefined;
  if (summary === undefined) {
    summary = { code: 'resolve.notices_suppressed', suppressed: 0, message: '' };
    summary[SUPPRESSED_KEYS] = new Set();
    chargeResult([summary as unknown as Record<string, unknown>]);
    notices.push(summary);
    console.warn(
      `[resolve] resolve_relations: more than ${MAX_RESOLVE_NOTICES} non-unique matches in one response; the rest are counted in its notices, not logged`,
    );
  }
  const keys = summary[SUPPRESSED_KEYS] as Set<string>;
  keys.add(identity);
  summary.suppressed = keys.size;
  summary.message = `${keys.size} further non-unique match(es) suppressed (more than ${MAX_RESOLVE_NOTICES} in one response)`;
}

/** One inbound locator the map lands on a table: the record to read. */
interface InverseTarget {
  readonly table: string;
  readonly id: number;
}

/**
 * Inverse resolution: expand the `dd_relations` column — who points AT this record.
 *
 * The column holds LOCATORS, Dédalo's universal cross-reference: `{section_tipo,
 * section_id}`, where `section_tipo` is an ontology type ("rsc170") rather than a table
 * name. Resolving one therefore takes two steps — map the tipo to the table it was
 * published as, then read the row. Only the mapping is negotiable, which is why this
 * function takes a map (explicit, or `true` to load the publication's own).
 *
 * The column is REPLACED by the resolved rows, so `dd_relations` changes type under the
 * client: an array of locators becomes an array of records. A locator whose tipo is absent
 * from the map, whose `true`-map table was not published, or whose row is missing is
 * dropped — an inverse relation to a section the publisher chose not to publish is normal,
 * not an error. An explicit map naming a table that does not exist is the caller's 400; a
 * failed read is the request's 500 (contract rules 1-4).
 *
 * PAGE-WIDE, like the forward path (RDA-476): the locators of every row are unioned per target
 * table and read in chunks of MAX_RESOLVE_ROWS ids, never one statement per locator. A cell
 * keeps its MAPPED locators, each record ONCE at its first position (diffusion publishes an
 * owner citing the record twice as two locators), and only then is cut at MAX_RESOLVE_ROWS
 * (RDA-558) — a cut that drops a mapped relation is reported in `notices`.
 */
export async function resolveInverseRelations(
  db: string,
  rows: Record<string, unknown>[],
  inverseMapRaw: string | true,
  lang?: string,
  notices: ResolveNotice[] = [],
): Promise<Record<string, unknown>[]> {
  const inverseMap = await inverseMapOf(db, inverseMapRaw);
  const landing = publishedTables(db, inverseMap);

  const cells: { holder: Record<string, unknown>; targets: InverseTarget[] }[] = [];
  const cut = { records: 0, omitted: 0 };
  for (const holder of rows) {
    // Absent column: this table simply has no inverse relations. Not an error — the map
    // is routinely applied to a mixed set of tables. Nor is a cell that is no array (rule 6).
    const entries = relationEntriesOf(holder[COLUMNS.DD_RELATIONS]);
    if (entries === null) continue;
    const mapped = await mappedTargets(entries, landing);
    if (mapped.length > MAX_RESOLVE_ROWS) {
      cut.records++;
      cut.omitted += mapped.length - MAX_RESOLVE_ROWS;
    }
    cells.push({ holder, targets: mapped.slice(0, MAX_RESOLVE_ROWS) });
  }

  const context: ResolveContext = { notices, lang, costs: new WeakMap() };
  const indexes = await readInverseTables(db, cells.flatMap(cell => cell.targets), context);
  placeRows(
    cells.map(({ holder, targets }) => ({ holder, rows: targets.flatMap(({ table, id }) => indexes.get(table)?.(id) ?? []) })),
    COLUMNS.DD_RELATIONS,
    context.costs,
  );
  if (cut.omitted > 0) raiseInverseTruncated(notices, cut);
  return [...rows];
}

/** The tipo → table map of the request: the publication's own (`true`), or the caller's, proven (rule 1). */
async function inverseMapOf(db: string, raw: string | true): Promise<InverseRelationMap> {
  if (raw === true) return getPublicationSchema(db);
  const map = parseInverseRelationMap(raw);
  for (const table of new Set(Object.values(map))) {
    await assertCallerTable(db, table, 'resolve_inverse_relations');
    await assertCallerRecordKey(db, table, 'resolve_inverse_relations');
  }
  return map;
}

/**
 * tipo → the published table its records are read from, or null (unmapped, not published, or no
 * record key: rule 2, RCZ-201). Asked once per request per tipo.
 */
function publishedTables(db: string, map: InverseRelationMap): (sectionTipo: string) => Promise<string | null> {
  const known = new Map<string, Promise<string | null>>();
  return sectionTipo => {
    let landing = known.get(sectionTipo);
    if (landing === undefined) {
      landing = publishedTableOf(db, map, sectionTipo);
      known.set(sectionTipo, landing);
    }
    return landing;
  };
}

async function publishedTableOf(db: string, map: InverseRelationMap, sectionTipo: string): Promise<string | null> {
  // An unmapped tipo is the normal case: the map covers the sections this publication exposes.
  const table = Object.hasOwn(map, sectionTipo) ? map[sectionTipo] : undefined;
  if (!table) return null;
  try {
    // For `true` the name came out of the DATABASE — validated for the same reason the `auto`
    // path validates: stored ≠ trusted. A non-identifier is a corrupt publication: rule 4.
    validateTableName(table);
    return (await tableExists(db, table)) && (await tableHasRecordKey(db, table)) ? table : null;
  } catch (error) {
    throw asResolutionFailure(error, COLUMNS.DD_RELATIONS, table);
  }
}

/** The records a cell's locators land on, each once, in stored order. A malformed one is skipped. */
async function mappedTargets(
  entries: readonly unknown[],
  landing: (sectionTipo: string) => Promise<string | null>,
): Promise<InverseTarget[]> {
  const targets = new Map<string, InverseTarget>();
  for (const entry of entries) {
    const locator = inverseLocatorOf(entry);
    if (locator === null) continue;
    const table = await landing(locator.tipo);
    // A Map keeps a repeated key at its FIRST position.
    if (table !== null) targets.set(`${table}:${locator.id}`, { table, id: locator.id });
  }
  return [...targets.values()];
}

/**
 * One `{section_tipo, section_id}` locator — possibly stored as a JSON string inside the array —
 * or null when it is malformed: skipped, never thrown (rule 6). A section_id of 0 names nothing.
 */
function inverseLocatorOf(entry: unknown): { tipo: string; id: number } | null {
  let parsed: unknown = entry;
  if (typeof entry === 'string') {
    try {
      parsed = JSON.parse(entry);
    } catch {
      return null;
    }
  }
  if (typeof parsed !== 'object' || parsed === null) return null;
  const { section_tipo: tipo, section_id: id } = parsed as Record<string, unknown>;
  return tipo && isIntegerId(id) && Number(id) !== 0 ? { tipo: String(tipo), id: Number(id) } : null;
}

/** The rows of every target, one batched read per table: table → rows of an id (all its variants). */
async function readInverseTables(
  db: string,
  targets: readonly InverseTarget[],
  context: ResolveContext,
): Promise<Map<string, (id: number) => Record<string, unknown>[]>> {
  const indexes = new Map<string, (id: number) => Record<string, unknown>[]>();
  for (const [table, named] of groupBy([...targets], target => target.table)) {
    try {
      indexes.set(table, (await fetchIndexedRows(db, table, COLUMNS.SECTION_ID, named.map(target => target.id), context)).rowsFor);
    } catch (error) {
      throw asResolutionFailure(error, COLUMNS.DD_RELATIONS, table);
    }
  }
  return indexes;
}

/** The one `resolve.inverse_truncated` alert of a response, charged like every notice. */
function raiseInverseTruncated(notices: ResolveNotice[], cut: { records: number; omitted: number }): void {
  const notice: InverseTruncatedNotice = {
    code: 'resolve.inverse_truncated',
    ...cut,
    message: `resolve_inverse_relations: ${cut.records} record(s) have more than ${MAX_RESOLVE_ROWS} mapped inbound relations; the first ${MAX_RESOLVE_ROWS} of each were resolved, ${cut.omitted} omitted`,
  };
  chargeResult([{ ...notice }]);
  notices.push(notice);
  console.warn(`[resolve] ${notice.message}`);
}

// The query-string forms of the two parameters. `resolve_relations` needs nothing but an
// empty-to-undefined guard, so it is a passthrough that exists to keep both parameters
// going through one normalisation step at every call site.
export function normalizeResolveRelations(value: string | undefined | null): string | undefined {
  if (!value) return undefined;
  return value;
}

// The asymmetric one: `resolve_inverse_relations` accepts a JSON map OR the literal
// "true"/"1", meaning "load the map from publication_schema". This is where that string
// becomes the boolean the resolver branches on — a JSON map is passed through untouched.
export function normalizeResolveInverseRelations(value: string | undefined | null): string | true | undefined {
  if (!value) return undefined;
  if (value === 'true' || value === '1') return true;
  return value;
}

export { parseInverseRelationMap, parseRelationMap };