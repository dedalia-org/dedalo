/**
 * MariaDB access for the Publication API.
 *
 * Driver: Bun-native `Bun.sql` with the 'mariadb' adapter — no third-party
 * client. This is the same driver the Dédalo engine uses for its diffusion
 * targets (src/diffusion/targets/mariadb/db.ts), verified against MariaDB 12:
 * unix-socket auth, utf8mb4, `?` placeholders via `.unsafe(sql, params)`,
 * INFORMATION_SCHEMA reads, FULLTEXT `MATCH … AGAINST`, and MySQLError with a
 * distinct `.errno`.
 *
 * The Publication API is deliberately ISOLATED: it never imports engine code
 * (it may run on a different host entirely, against a published database it
 * only ever reads). The engine module above is the PATTERN, not a dependency.
 *
 * Transport precedence: explicit DB_SOCKET > TCP DB_HOST:DB_PORT.
 */

import type { ReservedSQL } from 'bun';
import { SQL } from 'bun';
import { config, dbNameSet } from '../config';
import { COLUMNS } from '../constants';
import { NotFoundError, TimeoutError } from '../errors';
import { blankRows } from '../restricted/guard';
import type { RawRead, RestrictedPassages, Withheld } from '../restricted/passages';
import { restrictedPassagesOf } from '../restricted/passages';
import { stopWithheldScans, withheldRecords } from '../restricted/withheld';
import {
  chargeQuery,
  chargeResult,
  estimateResultBytes,
  insideRequestBudget,
  reserveResult,
} from '../security/request-budget';
import { outsideRequestDeadline, remainingRequestMs } from '../security/request-deadline';
import { type ProbedResult, probedResultOf, projectionMismatch, repeatedColumn, resultProbeSql } from './result-probe';
import type { DbRow } from './types';

/**
 * One pool per configured database: a MariaDB session binds `database` at
 * connect time and the schema queries rely on DATABASE(). Worst-case open
 * connections are DB_NAMES.length × DB_POOL_MAX, and one more a database while a scan
 * for restricted passages runs (scanRows). Pools hold no request
 * identity — they are process state, cached for the life of the process.
 */
const pools = new Map<string, SQL>();

export function assertKnownDb(db: string): string {
  if (!dbNameSet.has(db)) {
    throw new NotFoundError(`Unknown database: ${db}`);
  }
  return db;
}

/** Connection options for one target database, resolved from config. */
function buildOptions(db: string): ConstructorParameters<typeof SQL>[0] {
  const common = {
    adapter: 'mariadb' as const,
    username: config.DB_USER,
    password: config.DB_PASSWORD,
    // ALWAYS an explicit database — a database-less MariaDB session misbehaves
    // under this adapter, and every query here is database-scoped anyway.
    database: db,
    max: config.DB_POOL_MAX,
  };
  return config.DB_SOCKET
    ? { ...common, path: config.DB_SOCKET }
    : { ...common, hostname: config.DB_HOST, port: config.DB_PORT };
}

export function getPool(db: string): SQL {
  assertKnownDb(db);

  let pool = pools.get(db);
  if (!pool) {
    pool = new SQL(buildOptions(db));
    pools.set(db, pool);
  }
  return pool;
}

/**
 * Row reads never see a Date: every projection reads DATE/DATETIME/TIMESTAMP as its stored text
 * (query-builder projectedColumn, TODO-106 — a partial date is an Invalid Date here, which throws).
 * What remains is a 'bounded' read that selects a temporal column itself.
 *
 * DATE/DATETIME columns come back as JS Date objects. The API's contract is
 * JSON, where a Date would serialize to an ISO-8601 UTC string anyway — do it
 * here, once, so every consumer (services, fragments, the MCP tools) sees the
 * same string shape rather than a Date in some paths and a string in others.
 * Everything else (numbers, strings, null, JSON TEXT) passes through untouched;
 * JSON-in-TEXT parsing is a separate, explicit step (db/column-formats).
 */
export function normalizeValues(rows: DbRow[]): DbRow[] {
  for (const row of rows) {
    for (const key in row) {
      const value = row[key];
      if (value instanceof Date) {
        row[key] = value.toISOString();
      }
    }
  }
  return rows;
}

/**
 * THE STATEMENT TIME LIMIT (RCD-26). The request deadline (middleware/timeout.ts) can only
 * abandon a handler, never cancel it, so without a bound the DATABASE enforces, a slow read
 * (FULLTEXT, an unindexed LIKE, a CAST range) or an MCP tool call — whose stream the
 * response race exempts — held its pooled connection for as long as MariaDB cared to run it: anonymous
 * slow reads, repeated, exhaust the pool.
 *
 * Every statement is therefore sent with a MariaDB `max_statement_time` of the SMALLER of
 *   - DB_STATEMENT_TIMEOUT_MS (0 = no per-statement limit), and
 *   - what is left of the current request's deadline (security/request-deadline.ts),
 * so the server kills it no later than the moment its client was told 504. null = no limit.
 */
export function statementBoundMs(
  remaining: number | null = remainingRequestMs(),
  perStatement: number = config.DB_STATEMENT_TIMEOUT_MS,
): number | null {
  const limits = [remaining, perStatement > 0 ? perStatement : null].filter(
    (limit): limit is number => limit !== null,
  );
  return limits.length === 0 ? null : Math.min(...limits);
}

/**
 * The statement as sent: `SET STATEMENT max_statement_time=<s> FOR <sql>` — a per-statement
 * override, so no session state survives on the pooled connection. Seconds with millisecond
 * resolution, rounded UP: a positive limit never becomes 0, which MariaDB reads as "no limit"
 * (dbExecute refuses a non-positive one before it gets here).
 */
export function boundStatementSql(sql: string, limitMs: number | null): string {
  if (limitMs === null) return sql;
  const seconds = (Math.ceil(limitMs) / 1000).toFixed(3);
  return `SET STATEMENT max_statement_time=${seconds} FOR ${sql}`;
}

/** MariaDB ER_STATEMENT_TIMEOUT: "Query execution was interrupted (max_statement_time exceeded)". */
const ER_STATEMENT_TIMEOUT = 1969;

/** A statement MariaDB killed at its time limit is a timeout (504), not an internal error. */
export function mapStatementError(error: unknown): unknown {
  const errno = (error as { errno?: unknown } | null)?.errno;
  return errno === ER_STATEMENT_TIMEOUT
    ? new TimeoutError('A database statement exceeded its time limit')
    : error;
}

/**
 * The one function a test may stand in for: SQL text in, canned rows out. `limitMs` is the
 * time limit the real path would have sent the statement with (null = none).
 */
type DbExecuteFn = (db: string, sql: string, params: unknown[], limitMs: number | null) => Promise<DbRow[]>;

let testExecute: DbExecuteFn | null = null;
/** Whether the seam receives the result-size probes itself (else they are measured from its rows). */
let testProbes = false;

/**
 * TEST SEAM — the ONLY supported way to run the routes/services without MariaDB.
 *
 * Why a seam and not `mock.module('../src/db/pool')`: bun runs every test file in ONE
 * process and a module mock is process-wide, so mocking this module replaced it for
 * tests/pool.test.ts too — which exists to test the REAL pool. That file died at load on
 * the Linux CI runner (missing export) and, once that was fixed, its memoization test
 * asserted against the stub instead of the code it is meant to gate (2026-08-14). A seam
 * is scoped, explicit, and restored in an afterAll; a module mock is neither.
 *
 * Pass null to restore. Same shape as the site_builder daemon's `__setTestDriver`.
 *
 * Result-size probes (db/result-probe.ts): by default the seam plays the database and the
 * probe of a row read is MEASURED from the rows the seam answers for the read itself — a
 * stub answers what it always answered. `{ probes: true }` sends the probe statement to the
 * seam instead, so a gate can answer it and see exactly which statements were sent.
 * `scanWaitMs` shortens the time a scan is waited for (scanRows), with or without a stand-in.
 */
export function __setTestDbExecute(fn: DbExecuteFn | null, options: { probes?: boolean; scanWaitMs?: number } = {}): void {
  testExecute = fn;
  testProbes = fn !== null && options.probes === true;
  scanWaitMs = options.scanWaitMs ?? SCAN_WAIT_MS;
}

/**
 * WHAT A STATEMENT READS BACK — declared at EVERY call (W7 review #5), so no row read can
 * reach the database unmeasured:
 *   - `{ columns, table }` — a ROW READ of a published table. `table` is whose rows they are: what
 *     tells which of their passages are restricted (RESTRICTED_TERMS), blanked here before any
 *     caller sees them. `keyAdded`: the statement also reads `section_id`, which the caller did
 *     not ask for, only to tell that (keyedColumns); it is dropped with the blanking.
 *     Inside a served request it is first
 *     PROBED (db/result-probe.ts) and refused with the result budget's 413 BEFORE it is sent
 *     when what it would return does not fit; `columns` is the statement's own projection
 *     — an EXPLICIT column list (schema.service withTableProjection), never `*`, each name
 *     once; the rows that come back must carry exactly these columns (W7 review 2 #3).
 *   - `'bounded'` — an answer bounded IN BYTES by the statement's own shape: an aggregate,
 *     schema metadata, `SELECT 1`, a capped list of short columns. A `LIMIT 1` read of a
 *     published row is NOT bounded — one row can be a 50 MB transcription — it is a row read
 *     (W7 review 2 #13). Every 'bounded' site is enumerated, with its reason, by
 *     tests/read-declaration-census.test.ts. Charged after the read like every result set.
 */
export type ReadDeclaration = RowReadDeclaration | 'bounded';

export interface RowReadDeclaration {
  readonly columns: readonly string[];
  readonly table: string;
  readonly keyAdded?: boolean;
}

/**
 * The passages and the withheld keys (src/restricted) are read by the pool itself: that read serves
 * nobody, so it is neither blanked nor charged to the request that happened to meet a cold cache. It
 * fails, the request fails.
 */
async function restrictionsOf(db: string): Promise<RestrictedPassages | null> {
  assertKnownDb(db);
  return restrictedPassagesOf(db, (sql, params) => readRows(db, sql, params, 'bounded'));
}

/**
 * The records that answer no question about `column` (RESTRICTED_TERMS), for whoever builds a WHERE
 * or an ORDER BY over it; null: none, or the setting is off.
 */
export async function withheldRecordsOf(db: string, table: string, column: string): Promise<Withheld | null> {
  const passages = await restrictionsOf(db);
  const read: RawRead = (sql, params) => outsideRequestDeadline(() => scanRows(db, sql, params));
  return passages && withheldRecords({ db, table, passages, read }, column);
}

/** The most a statement of a scan may take: a whole table is read. */
const SCAN_LIMIT_MS = 10 * 60_000;
/** The longest its answer is waited for: the server ended it before, unless nobody is there any more. */
const SCAN_WAIT_MS = SCAN_LIMIT_MS + 30_000;
let scanWaitMs = SCAN_WAIT_MS;
/** The scans running (one a database): the server's id of their connection → database. */
const runningScans = new Map<number, string>();

/**
 * A statement of a scan, on a connection of its own: with DB_POOL_MAX=1 it would stop every request.
 * Exported for its gate (a database that never answers); production reaches it through withheldRecordsOf.
 */
export async function scanRows(db: string, sql: string, params: unknown[]): Promise<DbRow[]> {
  if (testExecute !== null) return inScanTime(db, testExecute(db, sql, params, SCAN_LIMIT_MS), () => {});
  const connection = new SQL({ ...buildOptions(db), max: 1 });
  // Not waited for: over a dead network it may not end either.
  return inScanTime(db, sendScan(connection, db, sql, params), () => void connection.close({ timeout: 0 }).catch(() => {}));
}

/**
 * `answer`, or a failure when it does not come (a network that drops the connection without a word):
 * no later scan of the database begins before this one ends. `drop` runs either way.
 */
async function inScanTime(db: string, answer: Promise<DbRow[]>, drop: () => void): Promise<DbRow[]> {
  const { promise: expired, reject } = Promise.withResolvers<never>();
  const timer = setTimeout(() => reject(new Error(`a scan of ${db} had no answer in ${scanWaitMs} ms`)), scanWaitMs);
  try {
    return await Promise.race([answer, expired]);
  } finally {
    clearTimeout(timer);
    drop();
  }
}

async function sendScan(connection: SQL, db: string, sql: string, params: unknown[]): Promise<DbRow[]> {
  let id = 0;
  try {
    id = Number(((await connection.unsafe('SELECT CONNECTION_ID() AS id')) as DbRow[])[0]?.id);
    runningScans.set(id, db);
    return (await connection.unsafe(boundStatementSql(sql, SCAN_LIMIT_MS), params)) as DbRow[];
  } finally {
    runningScans.delete(id);
  }
}

export async function dbExecute<T extends DbRow[] = DbRow[]>(
  db: string,
  sql: string,
  params: unknown[],
  read: ReadDeclaration,
): Promise<T> {
  // The allowlist runs FIRST and is never stubbed: it is the security boundary, so a test
  // double must not be able to reach a database name the operator did not publish.
  assertKnownDb(db);
  // Charged BEFORE the statement runs, and here rather than in any service, because this
  // is the one function every query in the API passes through — including the test seam
  // below, so a gate can count exactly what production would spend. See
  // security/request-budget.ts for why the budget is per REQUEST and not per service call.
  chargeQuery();
  // The declaration must BE a projection (W7 review 2 #3/#4): a repeated name is refused
  // before anything is sent.
  if (read !== 'bounded') assertProjection(read.columns);
  // A row read that would not fit the request's result budget is refused BEFORE it is sent
  // (W7 review #5): the probe is the statement's own WHERE / ORDER BY / LIMIT, measured — and
  // what it measured is RESERVED while the read is in flight (RCY-272), so a concurrent
  // sibling (/batch) is judged against it too.
  const release =
    read !== 'bounded' && insideRequestBudget()
      ? reserveResult(await probeResult(db, sql, params, read.columns))
      : null;
  let rows: DbRow[];
  try {
    rows = await readRows(db, sql, params, read);
    if (read !== 'bounded') await withholdRestricted(db, rows, read);
  } finally {
    release?.();
  }
  // What came BACK is charged here too, for the same reason the statement is: this is the one
  // function every result set passes through, the test seam included (RCX-115/118). Released
  // and charged with no await between: no sibling sees the read counted twice or not at all.
  chargeResult(rows);
  return rows as T;
}

/** THE BLANKING DOOR (RESTRICTED_TERMS): no row leaves this module with a restricted passage in it. */
async function withholdRestricted(db: string, rows: DbRow[], read: RowReadDeclaration): Promise<void> {
  if (rows.length === 0) return;
  const restriction = (await restrictionsOf(db))?.of(read.table) ?? null;
  if (restriction !== null) blankRows(rows, restriction);
  if (read.keyAdded === true) for (const row of rows) delete row[COLUMNS.SECTION_ID];
}

/** Send the read (or the seam) and hold it to its declaration. */
async function readRows(db: string, sql: string, params: unknown[], read: ReadDeclaration): Promise<DbRow[]> {
  const limitMs = liveStatementBound();
  // Normalized like the real path, so a fake cannot hand tests a shape production never
  // produces (a Date where every real caller sees an ISO string).
  const rows = normalizeValues(
    testExecute !== null
      ? await testExecute(db, sql, params, limitMs)
      : await runBounded(getPool(db), sql, params),
  );
  // What came back is what the probe measured, or the read fails closed (W7 review 2 #3): a
  // declaration that drifted from its statement would make every later probe a guess. The
  // seam's canned rows are held to it only when it plays the probes too.
  if (read !== 'bounded' && (testExecute === null || testProbes)) assertReadMatchesProbe(rows, read.columns);
  return rows;
}

/** A declared projection that repeats a column is no projection: refused, nothing sent. */
function assertProjection(columns: readonly string[]): void {
  const repeated = repeatedColumn(columns);
  if (repeated !== null) {
    throw new Error(`a row read declared the column "${repeated}" twice — its probe would not measure it`);
  }
}

/** The read returned the columns its probe measured — else an internal error, never a silent pass. */
function assertReadMatchesProbe(rows: DbRow[], columns: readonly string[]): void {
  const mismatch = projectionMismatch(rows, columns);
  if (mismatch !== null) {
    throw new Error(`a row read returned other columns than its probe measured: ${mismatch}`);
  }
}

/**
 * The statement time limit of the next statement. Past the request's deadline the client
 * already has its 504: an abandoned handler stops here, at its next statement, instead of
 * spending the database on an unread answer.
 */
function liveStatementBound(): number | null {
  const limitMs = statementBoundMs();
  if (limitMs !== null && limitMs <= 0) throw new TimeoutError();
  return limitMs;
}

/** What `sql` would return, measured by the database (or, under the seam, from its rows). */
async function probeResult(
  db: string,
  sql: string,
  params: unknown[],
  columns: readonly string[],
): Promise<ProbedResult> {
  // The probe is a statement the database runs (the read's own WHERE / ORDER BY / LIMIT):
  // charged like one, so the query budget still bounds every statement sent.
  chargeQuery();
  const limitMs = liveStatementBound();
  if (testExecute !== null && !testProbes) {
    const rows = normalizeValues(await testExecute(db, sql, params, limitMs));
    return { rows: rows.length, bytes: estimateResultBytes(rows) };
  }
  const probeSql = resultProbeSql(sql, columns);
  return probedResultOf(
    testExecute !== null
      ? await testExecute(db, probeSql, params, limitMs)
      : await runBounded(getPool(db), probeSql, params),
  );
}

/**
 * A pooled connection, waited for no longer than the request has left (RDA-541). With the database
 * host unreachable the connect hangs, up to the driver's own 30 s: MCP tool calls, which no
 * response race cuts, outlived REQUEST_TIMEOUT_MS. An aborted wait takes no connection.
 */
async function reserveInTime(pool: SQL): Promise<ReservedSQL> {
  const remaining = remainingRequestMs();
  if (remaining === null) return pool.reserve();
  const signal = AbortSignal.timeout(Math.max(1, Math.ceil(remaining)));
  try {
    return await pool.reserve({ signal });
  } catch (error) {
    throw signal.aborted ? new TimeoutError() : error;
  }
}

/** Exported for its gate (a real pool on a host that never answers); production reaches it through dbExecute. */
export async function runBounded(pool: SQL, sql: string, params: unknown[]): Promise<DbRow[]> {
  // SEC7-048/013: reserve the pooled connection FIRST, then compute remaining
  // max_statement_time so queued statements never run past the request deadline.
  const conn = await reserveInTime(pool);
  try {
    const limitMs = liveStatementBound();
    return (await conn.unsafe(boundStatementSql(sql, limitMs), params)) as DbRow[];
  } catch (error) {
    throw mapStatementError(error);
  } finally {
    conn.release();
  }
}

export async function closePools(): Promise<void> {
  stopWithheldScans();
  // Ended, not waited for: a scan may take minutes, and closing its connection leaves the server at it.
  await Promise.all([...runningScans].map(([id, db]) => getPool(db).unsafe(`KILL QUERY ${id}`).catch(() => {})));
  const open = [...pools.values()];
  pools.clear();
  await Promise.all(open.map(pool => pool.close().catch(() => {})));
}
