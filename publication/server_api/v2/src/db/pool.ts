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

import { SQL } from 'bun';
import type { ReservedSQL } from 'bun';
import { config, dbNameSet } from '../config';
import { NotFoundError, TimeoutError } from '../errors';
import {
  chargeQuery,
  chargeResult,
  estimateResultBytes,
  insideRequestBudget,
  reserveResult,
} from '../security/request-budget';
import { remainingRequestMs } from '../security/request-deadline';
import { type ProbedResult, probedResultOf, projectionMismatch, repeatedColumn, resultProbeSql } from './result-probe';
import type { DbRow } from './types';

/**
 * One pool per configured database: a MariaDB session binds `database` at
 * connect time and the schema queries rely on DATABASE(). Worst-case open
 * connections are DB_NAMES.length × DB_POOL_MAX. Pools hold no request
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
 */
export function __setTestDbExecute(fn: DbExecuteFn | null, options: { probes?: boolean } = {}): void {
  testExecute = fn;
  testProbes = fn !== null && options.probes === true;
}

/**
 * WHAT A STATEMENT READS BACK — declared at EVERY call (W7 review #5), so no row read can
 * reach the database unmeasured:
 *   - `{ columns }` — a ROW READ of a published table. Inside a served request it is first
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
export type ReadDeclaration = { readonly columns: readonly string[] } | 'bounded';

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
  } finally {
    release?.();
  }
  // What came BACK is charged here too, for the same reason the statement is: this is the one
  // function every result set passes through, the test seam included (RCX-115/118). Released
  // and charged with no await between: no sibling sees the read counted twice or not at all.
  chargeResult(rows);
  return rows as T;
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
  const open = [...pools.values()];
  pools.clear();
  await Promise.all(open.map(pool => pool.close().catch(() => {})));
}
