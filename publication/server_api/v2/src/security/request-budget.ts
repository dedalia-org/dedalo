/**
 * How much database work ONE request may commission — the bound under all the others.
 *
 * The per-parameter caps (MAX_LIMIT, MAX_RESOLVE_DEPTH, MAX_RESOLVE_ROWS,
 * MAX_RESOLVE_KEYS) each bound one dimension of fan-out. What reaches the database is
 * their PRODUCT: relation resolution is an explicit N+1, so a page of rows × the columns
 * asked to expand × the ids in each cell × the nesting depth is a number no single cap
 * sees. Audit 2026-08-26 (PUB-05) put the worst case at 10^5–10^6 statements for one
 * unauthenticated request against the read-only database a public museum site shares.
 * REQUEST_TIMEOUT_MS does not help: it abandons the promise, and the queries already
 * issued keep running.
 *
 * So the budget is charged where statements are actually SPENT — db/pool.ts `dbExecute`,
 * the one chokepoint every query in this service passes through — against a counter
 * carried in an AsyncLocalStorage scope opened once per HTTP request.
 *
 * TWO PROPERTIES THIS SHAPE BUYS, both of which a module-level counter would lose:
 *
 *   - Concurrency safety. Requests interleave in one Bun process; an ALS scope belongs to
 *     one request's async tree, so two callers can never spend each other's budget.
 *   - /batch honesty. router.dispatch re-enters the routing table in-process for each
 *     sub-query, so a batch would otherwise get MAX_BATCH_QUERIES fresh budgets. `run`
 *     REUSES an already-open scope instead of nesting a new one: the whole envelope shares
 *     the budget of the one HTTP request that carried it.
 *
 * The same scope carries the RESULT budget (chargeResult): rows and bytes READ, charged at
 * the same chokepoint after each statement returns (RCX-115/118) — statements bound the
 * work, rows and bytes bound what that work hands back.
 *
 * OUTSIDE a scope (a script, a test calling a service directly) nothing is charged. That is
 * deliberate: the budget is a property of a served request, and a would-be enforcement that
 * fired in contexts with no request would only teach people to disable it.
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import { MAX_QUERIES_PER_REQUEST, MAX_RESULT_BYTES_PER_REQUEST, MAX_ROWS_PER_REQUEST } from '../constants';
import { BudgetExceededError, ResponseTooLargeError } from '../errors';

/** What one request may read back (RCX-115/118); the defaults are the published bounds. */
export interface ResultLimits {
  readonly rows: number;
  readonly bytes: number;
}

const DEFAULT_RESULT_LIMITS: ResultLimits = { rows: MAX_ROWS_PER_REQUEST, bytes: MAX_RESULT_BYTES_PER_REQUEST };

interface RequestBudget {
  spent: number;
  readonly max: number;
  rows: number;
  bytes: number;
  /** What probed reads IN FLIGHT will return (reserveResult) — not yet in rows/bytes. */
  reservedRows: number;
  reservedBytes: number;
  readonly limits: ResultLimits;
}

const budgetStore = new AsyncLocalStorage<RequestBudget>();

/**
 * Run `fn` inside a request budget. If one is already open (a /batch sub-query re-entering
 * the router) the SAME budget is kept — never reset, never stacked.
 */
export function withRequestBudget<T>(
  fn: () => T,
  max: number = MAX_QUERIES_PER_REQUEST,
  limits: ResultLimits = DEFAULT_RESULT_LIMITS,
): T {
  const existing = budgetStore.getStore();
  if (existing) return fn();
  return budgetStore.run({ spent: 0, max, rows: 0, bytes: 0, reservedRows: 0, reservedBytes: 0, limits }, fn);
}

/**
 * Charge one statement. Throws BudgetExceededError (429) when the request has spent its
 * envelope — the caller asked for more work than one request may buy, and the honest
 * remedy is fewer resolve keys, a smaller page, or more requests.
 *
 * A no-op outside a scope (see the header).
 */
export function chargeQuery(cost: number = 1): void {
  const budget = budgetStore.getStore();
  if (!budget) return;

  // A result budget already spent stops the NEXT statement before it is sent (a /batch
  // sibling, a resolve fan-out step): chargeResult can only refuse rows already read.
  if (resultBudgetSpent(budget)) throw resultTooLarge(budget);
  budget.spent += cost;
  if (budget.spent > budget.max) {
    throw new BudgetExceededError(
      `This request exceeded its query budget of ${budget.max} database statements. Reduce the page size (limit), the number of resolve_relations keys, or split the work across requests.`,
    );
  }
}

/**
 * Charge what ONE statement returned — its rows and their estimated size — against the
 * request's result budget (RCX-115/118). Called by db/pool.ts dbExecute on every result set,
 * so no service can read data the budget does not see. Throws ResponseTooLargeError (413)
 * once either total passes its limit: the request is stopped BEFORE its body is serialised,
 * hashed, compressed — or, for a resolve fan-out, before the next statement is sent.
 *
 * A no-op outside a scope, like chargeQuery.
 */
export function chargeResult(rows: readonly Record<string, unknown>[]): void {
  chargeResultCost(rows.length, estimateResultBytes(rows));
}

/**
 * Charge rows/bytes the response will carry that no statement returned: a resolved row
 * placed under several cells is read once but serialised once per cell (resolve.service
 * placeRows, TODO-107). Same totals, same 413 as chargeResult. A no-op outside a scope.
 */
export function chargeResultCost(rows: number, bytes: number): void {
  const budget = budgetStore.getStore();
  if (!budget) return;

  budget.rows += rows;
  budget.bytes += bytes;
  if (resultBudgetSpent(budget)) throw resultTooLarge(budget);
}

/**
 * Charge what a service ADDS to a response after its read — result previews, fragment
 * excerpts, highlight marks (RCY-274): bytes only (no statement returned them, so no row),
 * at the same content weight as everything else (estimateResultBytes). Called as each piece
 * is built, so a decoration past the budget stops at the piece that crossed it, not after the
 * page. Same totals, same 413 as chargeResult. A no-op outside a scope.
 */
export function chargeAddedBytes(value: object): void {
  chargeResultCost(0, structureBytes(value));
}

/**
 * Charge the FRAMING a door wraps around data whose content was already charged (RCY-276):
 * `serialised` is the length the door actually emits for `data`; what exceeds the data's
 * content weight (estimateResultBytes' rule) — punctuation, escapes, a second encoding — is
 * charged. The MCP door emits a tool result as a JSON text inside a JSON-RPC string, so every
 * quote of the data costs 4 characters on the wire against 1 read: uncharged, a result passed
 * the budget and was sent several times larger. Never a refund (a content estimate above the
 * emitted length charges nothing). A no-op outside a scope.
 */
export function chargeSerialisedFraming(data: object, serialised: number): void {
  const framing = serialised - structureBytes(data);
  if (framing > 0) chargeResultCost(0, framing);
}

/** Whether a request budget is open (a served request; nothing is charged outside one). */
export function insideRequestBudget(): boolean {
  return budgetStore.getStore() !== undefined;
}

/**
 * Refuse a read BEFORE it is sent when what it would return — measured by the database
 * (db/result-probe.ts) — would carry the request past its result budget (W7 review #5), and
 * otherwise RESERVE it until the read is charged (RCY-272). The same 413 chargeResult raises,
 * without reading a row.
 *
 * Why a reservation: /batch sub-queries run concurrently, and the read totals only grow when a
 * read RETURNS (chargeResult). Compared against those alone, N sibling probes all saw an empty
 * budget and all N reads were sent — up to the pool size of reads past the bound the probe
 * exists to hold. Checked against reads charged PLUS reads in flight, and reserved in the same
 * synchronous step, the sibling that would not fit beside an in-flight read is never sent.
 *
 * Returns the release: call it once the read is over (charged or failed) — db/pool.ts does, in
 * a `finally`, immediately before chargeResult with no await between. Idempotent. A no-op
 * outside a scope.
 */
export function reserveResult(probed: { rows: number; bytes: number }): () => void {
  const budget = budgetStore.getStore();
  if (!budget) return () => {};
  const rows = budget.rows + budget.reservedRows + probed.rows;
  const bytes = budget.bytes + budget.reservedBytes + probed.bytes;
  if (rows > budget.limits.rows || bytes > budget.limits.bytes) throw resultTooLarge(budget);
  budget.reservedRows += probed.rows;
  budget.reservedBytes += probed.bytes;
  let held = true;
  return () => {
    if (!held) return;
    held = false;
    budget.reservedRows -= probed.rows;
    budget.reservedBytes -= probed.bytes;
  };
}

function resultBudgetSpent(budget: RequestBudget): boolean {
  return budget.rows > budget.limits.rows || budget.bytes > budget.limits.bytes;
}

function resultTooLarge(budget: RequestBudget): ResponseTooLargeError {
  return new ResponseTooLargeError(
    `This request would return more than one response may carry (${budget.limits.rows} rows / ${budget.limits.bytes} bytes). Select fewer columns (fields), reduce the page size (limit) or the resolve_relations keys, or split the work across requests.`,
  );
}

/** What the current request has spent, or null outside a scope. Reporting only. */
export function currentBudgetSpent(): number | null {
  return budgetStore.getStore()?.spent ?? null;
}

/** What the current request has read so far, or null outside a scope. Reporting only. */
export function currentResultSpent(): { rows: number; bytes: number } | null {
  const budget = budgetStore.getStore();
  return budget ? { rows: budget.rows, bytes: budget.bytes } : null;
}

// A fixed cost for an ABSENT value (SQL NULL): the size probe (db/result-probe.ts) charges a
// NULL the same, so the two stay one rule.
const NULL_BYTES = 8;

/**
 * The size a result set will at least occupy once serialised: every key and every string
 * value by length, binary by byteLength, a number or boolean by its text form (as the size
 * probe measures one — and as it is serialised), an absent value at a fixed cost. An ESTIMATE (UTF-16
 * length, not UTF-8 bytes; no JSON punctuation), never an over-count of plain text — a
 * bound that errs low can only admit a little more, never refuse an honest small answer.
 *
 * ONE RULE FOR EVERY SHAPE (RCY-020): an object or array value — a JSON-in-TEXT cell after
 * utils/parse-json decoded it, a fragments list a service added — is weighed by its CONTENT
 * (its keys, strings and scalars, by the same rule), never at the scalar cost. Weighing a
 * decoded multi-megabyte relation array at 8 bytes is how shared resolved-row copies once
 * serialised gigabytes past the budget. A raw driver row (flat: text, numbers, binary, null)
 * weighs exactly what it always did, so the size probe (db/result-probe.ts) still mirrors it.
 * The input is JSON-shaped — what the driver or JSON.parse produced, so acyclic; a value
 * reached twice is counted twice, as it is serialised twice.
 */
export function estimateResultBytes(rows: readonly Record<string, unknown>[]): number {
  let total = 0;
  for (const row of rows) total += structureBytes(row);
  return total;
}

/**
 * Every key and every leaf of `root`, iteratively. An array is walked by its ELEMENTS only:
 * its indices are not serialised, and a driver's result array carries enumerable extras
 * (`count`, `command`) JSON never emits.
 */
function structureBytes(root: object): number {
  let total = 0;
  const pending: object[] = [root];
  for (let node = pending.pop(); node !== undefined; node = pending.pop()) {
    if (Array.isArray(node)) {
      for (const element of node) total += leafBytes(element, pending);
      continue;
    }
    for (const key in node) total += key.length + leafBytes((node as Record<string, unknown>)[key], pending);
  }
  return total;
}

/**
 * Conservative UTF-8 + JSON-escape byte weight of a string (SEC7-047): counts UTF-8
 * bytes plus escape overhead (`"` / `\` add 1 byte; C0 control chars `< 0x20` add 5
 * bytes for `\u00xx`) so `estimateResultBytes` never undercounts 3-byte CJK, 4-byte
 * emoji, or control-char strings.
 */
function jsonEscapedUtf8Bytes(text: string): number {
  let bytes = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code < 0x80) {
      if (code === 0x22 || code === 0x5c) bytes += 2;
      else if (code < 0x20) bytes += 6;
      else bytes += 1;
    } else if (code < 0x800) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff) {
      // Surrogate pair (4-byte UTF-8 sequence)
      const next = i + 1 < text.length ? text.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        i++;
      } else {
        bytes += 3;
      }
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

/** A leaf's weight; a nested object or array is queued (weighed by its content) instead. */
function leafBytes(value: unknown, pending: object[]): number {
  if (typeof value === 'string') return jsonEscapedUtf8Bytes(value);
  if (value instanceof Uint8Array) return value.byteLength;
  if (typeof value === 'object' && value !== null) {
    pending.push(value);
    return 0;
  }
  return scalarBytes(value);
}

/** A non-text scalar: a number, bigint or boolean by its text form; null/undefined at NULL_BYTES. */
function scalarBytes(value: unknown): number {
  const kind = typeof value;
  if (kind === 'number' || kind === 'bigint' || kind === 'boolean') return String(value).length;
  return NULL_BYTES;
}
