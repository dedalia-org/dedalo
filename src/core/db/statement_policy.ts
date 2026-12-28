/**
 * POSTGRES STATEMENT POLICY — what a pooled or transaction-lane statement may
 * be, and how its failure is typed (split out of postgres.ts, plan Q3.8;
 * only its sibling modules import it, every other module the postgres.ts facade): the
 * session-state and transaction-control refusal, the statement_timeout
 * directive grammar, the non-transactional lock class, SQLSTATE typing
 * (57014 → db.statement_timeout, 22021/22P05 → request.invalid_data, 55P03 →
 * db.lock_timeout), the lock-wait retry and runOnPool. Depends on pool.ts only.
 */

import type { SQL } from 'bun';
import { isRegexWhitespace, trimEndRegexWhitespace } from '../../config/linear_text.ts';
import { DedaloError } from '../errors/dedalo_error.ts';
import { reportDegraded } from '../errors/swallow.ts';
import {
	holdPool,
	MAINTENANCE_LOCK_TIMEOUT,
	type PoolGeneration,
	type PoolLane,
	recyclePoolConnections,
	releasePool,
} from './pool.ts';
import { observeStatement } from './query_tap.ts';
import {
	DO_BLOCK,
	doBodyHoldsSessionState,
	isSessionStateStatement,
	setConfigCalls,
	sqlStatements,
	stripLeadingSqlComments,
	stripSqlLiterals,
} from './sql_lexer.ts';
import { sqlStateOf } from './sql_state.ts';

export { sqlStateOf } from './sql_state.ts';

/** SQLSTATE query_canceled — a statement_timeout, a pg_cancel_backend, … */
const QUERY_CANCELED = '57014';

/** How early the server's wall-clock deadline may fire by our monotonic clock. */
const CLOCK_DRIFT_MS = 5;

/** SQLSTATE lock_not_available — a `lock_timeout` fired. */
const LOCK_NOT_AVAILABLE = '55P03';

/**
 * A statement on `target` failed: a 0A000 (a cached plan whose result type a
 * DDL changed) on a CURRENT generation recycles this process's pools, once — a
 * 0A000 on an already-retired generation is that generation draining.
 */
export function noteStaleStatement(error: unknown, generation: PoolGeneration): void {
	if (generation.retired || !isStaleCachedPlan(error)) return;
	recyclePoolConnections('a cached statement met a changed result type (0A000)');
}

/**
 * Is this the STALE CACHED PLAN failure — 0A000 raised by the plan cache's
 * revalidation — not any feature_not_supported? 0A000 is a whole class (FOR
 * UPDATE on an outer join's nullable side, a locking clause with an
 * aggregate…); a query shape a caller can repeat must never churn every lane's
 * pool. Judged by the server's `routine` (RevalidateCachedQuery, plancache.c),
 * which no `lc_messages` translates; the English text is only the fallback for
 * an error that carries no routine.
 */
export function isStaleCachedPlan(error: unknown): boolean {
	if (sqlStateOf(error) !== '0A000') return false;
	let current: unknown = error;
	for (let depth = 0; depth < 5 && current !== null && typeof current === 'object'; depth++) {
		if (isPlanCacheRevalidation(current as { routine?: unknown; message?: unknown })) return true;
		current = (current as { cause?: unknown }).cause;
	}
	return false;
}

/** One error level: the plan cache's routine, else (no routine) the English message. */
function isPlanCacheRevalidation(level: { routine?: unknown; message?: unknown }): boolean {
	if (typeof level.routine === 'string') return level.routine === 'RevalidateCachedQuery';
	return (
		typeof level.message === 'string' &&
		level.message.includes('cached plan must not change result type')
	);
}

/**
 * A lock wait that ran out MAINTENANCE_LOCK_TIMEOUT (SQLSTATE 55P03, raw) →
 * the typed, retryable 503 `db.lock_timeout`, its SQLSTATE kept as `cause`
 * (sqlStateOf still reads 55P03). Anything else — a DedaloError already typed
 * by its handler included — is returned unchanged. For a door that ran work in
 * `withUnboundedStatements` (the maintenance widget door); the data-update unit
 * retries its own 55P03 (withMaintenanceTransaction) and classifies the rest.
 *
 * WHAT IT MAY CLAIM: only the transaction (or autocommit statement) that WAITED
 * rolled back. A handler is not one transaction — it may have committed earlier
 * units before the wait (a per-file transform, a per-store rebuild) — so the
 * message never says the ACTION changed nothing. A handler whose partial state
 * would be harmful makes its units atomic and reports per unit instead of
 * letting the 55P03 escape (update/transform/engine.ts runDefinitionFile).
 */
export function typedMaintenanceLockWait(error: unknown): unknown {
	if (error instanceof DedaloError || sqlStateOf(error) !== LOCK_NOT_AVAILABLE) return error;
	return new DedaloError('db.lock_timeout', {
		message:
			`postgres: a maintenance statement waited past its ${MAINTENANCE_LOCK_TIMEOUT} lock_timeout ` +
			'for a lock another session holds — the transaction it ran in rolled back; work the ' +
			'action committed before it stands',
		cause: error,
		coordinates: { lane: 'maintenance', lock_timeout: MAINTENANCE_LOCK_TIMEOUT },
	});
}

/**
 * Run `apply`, retrying after each delay while it fails on a lock timeout
 * (SQLSTATE 55P03). Any other failure — and a lock timeout after the last delay
 * — propagates. `apply` must be a WHOLE unit (a transaction): a retry re-runs
 * it from the start. An aborted `signal` stops the retrying.
 */
export async function retryOnLockNotAvailable<T>(
	apply: () => Promise<T>,
	delaysMs: readonly number[],
	onRetry?: (attempt: number, delayMs: number, error: unknown) => void,
	signal?: AbortSignal,
): Promise<T> {
	for (let attempt = 0; ; attempt += 1) {
		try {
			return await apply();
		} catch (error) {
			const delay = delaysMs[attempt];
			if (sqlStateOf(error) !== LOCK_NOT_AVAILABLE || delay === undefined || signal?.aborted) {
				throw error;
			}
			reportDegraded('db', 'lock_timeout_retry', error);
			onRetry?.(attempt + 1, delay, error);
			// The backoff itself is abortable: a stop, deadline or shutdown during
			// it settles NOW (with `signal.reason`), not after up to the longest
			// delay — a run sleeping past the shutdown drain would otherwise meet
			// a closed pool and read as 'unknown' instead of 'aborted'.
			await abortableSleep(delay, signal);
			signal?.throwIfAborted();
		}
	}
}

/** Sleep `delayMs`, resolving early when `signal` aborts (the caller then throws). */
function abortableSleep(delayMs: number, signal: AbortSignal | undefined): Promise<void> {
	if (signal === undefined) return Bun.sleep(delayMs);
	if (signal.aborted) return Promise.resolve();
	return new Promise<void>((resolve) => {
		const wake = () => {
			clearTimeout(timer);
			signal.removeEventListener('abort', wake);
			resolve();
		};
		const timer = setTimeout(wake, delayMs);
		signal.addEventListener('abort', wake, { once: true });
	});
}

/**
 * Text the database cannot hold (RCZ-081, the RCY-416 class at EVERY bind):
 * 22021 (`invalid byte sequence for encoding "UTF8": 0x00` — a NUL in a plain
 * TEXT parameter, e.g. a search `q`) and 22P05 (`unsupported Unicode escape
 * sequence` — `\u0000` reaching jsonb). Only request or file input carries such
 * text, and no row can hold it: the caller's data is refused as the typed 400
 * `request.invalid_data`, never an untyped 500. The value is never echoed (the
 * driver's message is kept only as `cause`, for the log).
 */
const UNSTORABLE_TEXT_STATES: ReadonlySet<string> = new Set(['22021', '22P05']);

/** Exported for the reserved lane (tx_runtime.ts), which types nothing else (RDA-628). */
export function unstorableTextFailure(
	error: unknown,
	lane: 'pooled' | 'transaction' | 'reserved',
): DedaloError | null {
	const state = sqlStateOf(error);
	if (state === undefined || !UNSTORABLE_TEXT_STATES.has(state)) return null;
	return new DedaloError('request.invalid_data', {
		message:
			'postgres: the request carries text the database cannot store (a NUL character U+0000 or an equivalent escape)',
		cause: error,
		coordinates: { lane, sqlstate: state },
	});
}

/**
 * Did the server's `statement_timeout` cancel this statement? The server says so
 * in the message, and that is the answer: its deadline runs on the WALL clock and
 * `elapsedMs` on a monotonic one, so a nudged wall clock fires the ceiling early
 * by ours. No field but the message tells a timeout from a cancel on request (same
 * SQLSTATE, same routine), and `lc_messages` translates it: any other text is
 * judged by the time it ran, less a small clock drift.
 */
function stoppedByStatementTimeout(error: unknown, ceilingMs: number, elapsedMs: number): boolean {
	const message = error instanceof Error ? error.message : '';
	if (message === 'canceling statement due to statement timeout') return true;
	if (message === 'canceling statement due to user request') return false;
	return elapsedMs >= ceilingMs - CLOCK_DRIFT_MS;
}

/**
 * A 57014 that IS the lane's statement ceiling → the typed 503. Mapped only
 * when all four hold: the SQLSTATE is 57014, the ceiling is KNOWN (not null)
 * and positive, and the server's statement timeout is what fired
 * (stoppedByStatementTimeout). Everything else — an operator's
 * pg_cancel_backend, the OPS-6 abort cancel — is returned raw.
 */
export function typedFailure(
	error: unknown,
	lane: 'pooled' | 'transaction',
	ceilingMs: number | null,
	elapsedMs: number,
): unknown {
	const unstorable = unstorableTextFailure(error, lane);
	if (unstorable !== null) return unstorable;
	if (ceilingMs === null || ceilingMs <= 0) return error;
	if (sqlStateOf(error) !== QUERY_CANCELED) return error;
	if (!stoppedByStatementTimeout(error, ceilingMs, elapsedMs)) return error;
	return new DedaloError('db.statement_timeout', {
		message: `postgres: a ${lane} statement ran past its ${ceilingMs}ms statement ceiling`,
		cause: error,
		coordinates: { lane, ceiling_ms: ceilingMs },
	});
}

/**
 * The text without its leading whitespace and comments, which never change what
 * a statement is. Trimmed at the START too: every rule reading the result is
 * anchored at `^`, and a `/* x *\/ SET …` left as ` SET …` slipped past them.
 */
export function stripLeadingComments(text: string): string {
	// The ONE lexer (db/sql_lexer.ts): a nested `/* a /* b *\/ c *\/` is one
	// comment to Postgres, and a flat stripper that disagreed left `c *\/ SET …`
	// — not `^SET` — so a session SET behind it passed the refusal.
	return stripLeadingSqlComments(text);
}

/**
 * WHAT A POOLED OR TRANSACTION-LANE TEXT MAY NOT DO, refused before it is sent,
 * in ANY statement of the text (a `SELECT 1; SET statement_timeout = 0` leaks
 * exactly like a bare `SET`): a text holding a `;` is split into its statements
 * by the shared lexer (db/sql_lexer.ts — a `;` inside a literal splits nothing).
 *
 * SESSION STATE (the WC-055 class): a plain `SET`/`RESET`/`DISCARD` outlives the
 * caller's span on a pooled connection — the next request handed that
 * connection inherits it. So does one inside a `DO` body (PL/pgSQL executed
 * NOW, read RAW by the shared rule — `DO $$BEGIN SET … END$$`, or
 * `EXECUTE 'SET …'`), and a `set_config` that is not provably
 * transaction-local: only a literal `true` third argument is (a `false`, an
 * expression, a bound `$3` are refused — sql_lexer.setConfigCalls). `SET LOCAL`,
 * `SET TRANSACTION` and `SET CONSTRAINTS` die with the transaction and are
 * allowed.
 *
 * TRANSACTION CONTROL (`BEGIN`, `START TRANSACTION`, `COMMIT`, `END`,
 * `ROLLBACK` — never `ROLLBACK TO`, `ABORT`, `PREPARE TRANSACTION`, and the
 * `… PREPARED` forms): on the transaction lane a `COMMIT` ends the unit
 * mid-way (every statement after it autocommits, and the recorder's ceiling,
 * savepoints and commit-only queue describe a transaction that no longer
 * exists); on the pooled lane a `BEGIN` hands the next caller a connection
 * inside someone else's transaction. `SAVEPOINT` / `RELEASE` / `ROLLBACK TO`
 * stay allowed (the recorder tracks them). A `DO` or procedure cannot COMMIT
 * inside a transaction block (Postgres refuses it), so the statement-leading
 * rule is complete for the transaction lane.
 *
 * The reserved lane is exempt: it is caller-owned (install/db/migrate.ts's
 * online run SETs and RESETs on it). Residual blind spot (ledgered): dynamic SQL
 * a FUNCTION (not a DO body) EXECUTEs is invisible to any lexer.
 */
const TRANSACTION_CONTROL_LEAD =
	/^(BEGIN|START\s+TRANSACTION|COMMIT|END|ABORT|ROLLBACK|PREPARE\s+TRANSACTION)\b/i;

/** `ROLLBACK [WORK|TRANSACTION] TO` — a savepoint rollback, never transaction control. */
const ROLLBACK_TO_LEAD = /^ROLLBACK\s+(?:(?:WORK|TRANSACTION)\s+)?TO\b/i;

/**
 * Whether a stripped statement is transaction control — the retired
 * `ROLLBACK(?!\s+(?:(?:WORK|TRANSACTION)\s+)?TO\b)` lookahead as a proven
 * regex plus a plain refusal of the ROLLBACK TO form (W3 ReDoS lint: the
 * automaton checker cannot prove a lookaround). Only the ROLLBACK alternative
 * can match a text that starts `ROLLBACK`, so subtracting ROLLBACK TO is exact.
 */
export function isTransactionControlStatement(lead: string): boolean {
	return TRANSACTION_CONTROL_LEAD.test(lead) && !ROLLBACK_TO_LEAD.test(lead);
}

const SESSION_STATE_REFUSAL =
	'postgres: a session-level SET/RESET/DISCARD (or a set_config that is not transaction-local) ' +
	'was issued on a pooled or transaction connection — it would outlive this caller on a ' +
	'connection the pool hands to the next request. Use SET LOCAL inside withTransaction, or ' +
	'withUnboundedStatements to lift the statement ceiling.';

const TRANSACTION_CONTROL_REFUSAL =
	'postgres: transaction control (BEGIN/COMMIT/ROLLBACK/END/ABORT/PREPARE TRANSACTION) was ' +
	"issued on a pooled or transaction connection — it would end the caller's transaction " +
	'mid-unit, or leave a pooled connection inside one. Use withTransaction (and SAVEPOINT / ' +
	'ROLLBACK TO SAVEPOINT inside it).';

/** One statement of a text as the refusal reads it: as written, and its stripped lead. */
interface StatementView {
	raw: string;
	lead: string;
}

/** The statements of `text`: one without a `;` (the hot path), else the lexer's split. */
function statementViews(text: string): StatementView[] {
	if (!text.includes(';')) return [{ raw: text, lead: stripLeadingComments(text) }];
	const statements = sqlStatements(text);
	// An unterminated literal: Postgres refuses the text anyway — judge the raw split.
	if (statements === null) return text.split(';').map((part) => ({ raw: part, lead: part.trim() }));
	return statements.map(({ raw, stripped }) => ({ raw, lead: stripped }));
}

/** Why one statement is refused, or null. */
function statementRefusal({ raw, lead }: StatementView): string | null {
	if (isSessionStateStatement(lead)) return SESSION_STATE_REFUSAL;
	if (isTransactionControlStatement(lead)) return TRANSACTION_CONTROL_REFUSAL;
	if (DO_BLOCK.test(lead) && doBodyHoldsSessionState(raw)) return SESSION_STATE_REFUSAL;
	return null;
}

/** Whether `text` calls a set_config that is not provably transaction-local, outside a literal. */
function holdsSessionSetConfig(text: string): boolean {
	if (!/set_config/i.test(text)) return false;
	return setConfigCalls(stripSqlLiterals(text, 'unquote') ?? text).sessionScoped > 0;
}

export function refuseSessionState(text: string): void {
	const refusal = holdsSessionSetConfig(text)
		? SESSION_STATE_REFUSAL
		: (statementViews(text)
				.map(statementRefusal)
				.find((reason) => reason !== null) ?? null);
	if (refusal === null) return;
	throw new DedaloError('internal.invariant', { message: refusal });
}

/**
 * `SET LOCAL statement_timeout {=|TO} ` — the head of the one directive the
 * recorder parses; the value is the rest, its leading whitespace and its
 * `\s*;?\s*` tail cut off (withoutStatementTerminator). The retired one-piece
 * regex (`…\s*(?:=|\s+TO\s+)\s*([\s\S]*?)\s*;?\s*$`) backtracked
 * quadratically over a whitespace run (W3 ReDoS lint, the G2 class).
 */
const SET_LOCAL_STATEMENT_TIMEOUT_HEAD = /^SET\s+LOCAL\s+statement_timeout(?:\s*=|\s+TO\s)/i;

/** A SET/RESET word, then (anywhere after it) a statement_timeout word — see changesStatementTimeout. */
const SET_OR_RESET_WORD = /\b(SET|RESET)\b/i;

const STATEMENT_TIMEOUT_WORD = /\bstatement_timeout\b/gi;

/**
 * Anything else that may change statement_timeout — the ceiling becomes UNKNOWN
 * (set_config: always). The retired `\b(SET|RESET)\b[\s\S]*\bstatement_timeout\b`
 * as two proven scans: the FIRST SET/RESET word ends earliest, so "a
 * statement_timeout word starts at or after it" is the same question, and the
 * `\b` before it reads the same preceding character via lastIndex.
 */
function changesStatementTimeout(body: string): boolean {
	const setWord = SET_OR_RESET_WORD.exec(body);
	if (setWord === null) return false;
	STATEMENT_TIMEOUT_WORD.lastIndex = setWord.index + setWord[0].length;
	const found = STATEMENT_TIMEOUT_WORD.test(body);
	STATEMENT_TIMEOUT_WORD.lastIndex = 0;
	return found;
}

/**
 * `text` without its `\s*;?\s*$` tail (trailing whitespace, ONE `;`, the
 * whitespace before it) — what the retired `\s*;?\s*$` suffixes left to the
 * lazy/anchored part, in one linear pass instead of an ambiguous backtrack.
 */
export function withoutStatementTerminator(text: string): string {
	const trimmed = trimEndRegexWhitespace(text);
	return trimmed.endsWith(';') ? trimEndRegexWhitespace(trimmed.slice(0, -1)) : trimmed;
}

const TIMEOUT_UNIT_MS: Readonly<Record<string, number>> = {
	us: 0.001,
	ms: 1,
	s: 1000,
	min: 60_000,
	h: 3_600_000,
	d: 86_400_000,
};

/**
 * THE RECORDER: what a transaction-lane statement did to the transaction's
 * statement ceiling. `undefined` = nothing; a number = the new ceiling (ms);
 * `null` = changed in a way we cannot parse (unknown — never mapped). Exported
 * for its own gate (the truth table in statement_ceiling_scope_native).
 */
export function parseStatementTimeoutDirective(
	text: string,
	poolCeilingMs: number,
): number | null | undefined {
	const directive = readStatementTimeoutDirective(text);
	return directive === 'default' ? poolCeilingMs : directive;
}

/**
 * The directive as written: `undefined` = none, `null` = unknown, `'default'` =
 * `SET LOCAL statement_timeout = DEFAULT` (the lane's own ceiling), else ms.
 */
export function readStatementTimeoutDirective(text: string): number | null | 'default' | undefined {
	// ANY set_config (only a transaction-local one gets this far): the setting it
	// names may be an expression (`lower('Statement_Timeout')`, a concatenation),
	// so the ceiling is UNKNOWN — never a guess that types the next 57014.
	if (/set_config/i.test(text)) return null;
	if (!/statement_timeout/i.test(text)) return undefined;
	const body = stripLeadingComments(text);
	const head = SET_LOCAL_STATEMENT_TIMEOUT_HEAD.exec(body);
	if (head === null) return changesStatementTimeout(body) ? null : undefined;
	return parseTimeoutValue(withoutStatementTerminator(body.slice(head[0].length)).trim());
}

/** A `statement_timeout` value in ms: an integer (ms), a quoted `'<n><unit>'`, or DEFAULT; null = unparseable. */
function parseTimeoutValue(value: string): number | null | 'default' {
	if (/^DEFAULT$/i.test(value)) return 'default';
	// `\s*(unit)?\s*` was ambiguous with no unit (W3 ReDoS lint) — the unit now owns its trailing run.
	const parsed = /^'?\s*(\d+(?:\.\d+)?)\s*(?:(us|ms|s|min|h|d)\s*)?'?$/i.exec(value);
	if (parsed === null) return null;
	const unit = TIMEOUT_UNIT_MS[(parsed[2] ?? 'ms').toLowerCase()] ?? 1;
	return Math.round(Number(parsed[1]) * unit);
}

/**
 * Run one statement on a POOL: the acquire gate, then the query tap (timing +
 * the DEDALO_SLOW_QUERY_MS log + the statement count, S2-37/OPS-13), then the
 * 57014 typing. The gate is what this adds over the transaction lane — that
 * lane holds its slot for the transaction's span. `describeQuery` is lazy.
 */
export async function runOnPool<T>(
	lane: PoolLane,
	execute: (target: SQL) => Promise<T>,
	describeQuery: () => string,
): Promise<T> {
	await lane.gate.acquire();
	const target = holdPool(lane);
	try {
		const startedAt = performance.now();
		try {
			return await observeStatement('pooled', describeQuery, () => execute(target.pool));
		} catch (error) {
			noteStaleStatement(error, target);
			throw typedFailure(error, 'pooled', lane.ceilingMs, performance.now() - startedAt);
		}
	} finally {
		releasePool(lane, target);
		lane.gate.release();
	}
}

/**
 * Which lock class a runWithoutStatementTimeout text is (OPS-6/PERF-11 review).
 *
 * 'weak' — EVERY statement is one whose locks are at most SHARE UPDATE EXCLUSIVE
 * (no reader's ACCESS SHARE nor writer's ROW EXCLUSIVE conflicts with it, queued
 * or granted, so its wait stalls nobody): `REINDEX … CONCURRENTLY`, `CREATE
 * [UNIQUE] INDEX CONCURRENTLY`, `DROP INDEX CONCURRENTLY`, `ANALYZE`, and a
 * `VACUUM` without FULL. These run UNBOUNDED on the non-transactional lane —
 * a lock_timeout firing mid-CONCURRENTLY leaves an INVALID index behind.
 *
 * 'strong' — anything else: `REINDEX TABLE`/`INDEX` (SHARE — blocks writers),
 * `VACUUM FULL` (ACCESS EXCLUSIVE — blocks everything), a CLUSTER, a text the
 * lexer cannot split. Queued behind a long reader (a pg_dump holds ACCESS SHARE
 * on every table for hours) such a statement holds every LATER conflicting
 * request queued behind it — PostgreSQL grants locks in queue order — so it
 * waits under MAINTENANCE_LOCK_TIMEOUT. The rule is an ALLOWLIST of the weak
 * forms: an unrecognised statement is bounded, never the reverse. Literals,
 * comments and quoted identifiers are blanked first (a table called "full" is
 * no FULL option). A `FULL` anywhere in a VACUUM (even `(FULL false)`) bounds it.
 */
export function nonTransactionalLockClass(text: string): 'weak' | 'strong' {
	const statements = sqlStatements(text, 'blank');
	if (statements === null || statements.length === 0) return 'strong';
	return statements.every(({ stripped }) => isWeakLockStatement(stripped)) ? 'weak' : 'strong';
}

/** The weak-lock forms (see nonTransactionalLockClass), on a STRIPPED statement. */
const WEAK_LOCK_STATEMENTS: readonly RegExp[] = [
	/^ANALY[SZ]E\b/i,
	/^REINDEX\b(?:\s*\([^)]*\))?\s*(?:TABLE|INDEX|SCHEMA|DATABASE|SYSTEM)\s+CONCURRENTLY\b/i,
	/^CREATE\s+(?:UNIQUE\s+)?INDEX\s+CONCURRENTLY\b/i,
	/^DROP\s+INDEX\s+CONCURRENTLY\b/i,
];

function isWeakLockStatement(stripped: string): boolean {
	if (/^VACUUM\b/i.test(stripped)) return !/\bFULL\b/i.test(stripped);
	return (
		WEAK_LOCK_STATEMENTS.some((rule) => rule.test(stripped)) ||
		isConcurrentReindexOptionList(stripped)
	);
}

/** `REINDEX (<options>)` — the option list up to its first `)`. */
const REINDEX_OPTION_LIST = /^REINDEX\s*\(([^)]*)\)/i;

const CONCURRENTLY_WORD = /\bCONCURRENTLY\b/gi;

/** A boolean option value that turns CONCURRENTLY off; read on a short window (longest word + 1). */
const OFF_OPTION_VALUE = /^(?:false|off|0)\b/i;

const OFF_OPTION_WINDOW = 'false'.length + 1;

/**
 * `REINDEX (… CONCURRENTLY …)` with a CONCURRENTLY not switched off — the
 * retired `^REINDEX\s*\([^)]*\bCONCURRENTLY\b(?!\s+(?:false|off|0)\b)[^)]*\)`
 * as a proven regex plus plain checks (W3 ReDoS lint: no lookaround). Every
 * CONCURRENTLY word of the option list is tried, as the regex's backtracking
 * did; the option list cannot hold a `)`, so the lookahead never left it.
 */
function isConcurrentReindexOptionList(stripped: string): boolean {
	const options = REINDEX_OPTION_LIST.exec(stripped)?.[1];
	if (options === undefined) return false;
	CONCURRENTLY_WORD.lastIndex = 0;
	let found = false;
	for (
		let hit = CONCURRENTLY_WORD.exec(options);
		hit !== null && !found;
		hit = CONCURRENTLY_WORD.exec(options)
	) {
		found = !isSwitchedOff(options, hit.index + hit[0].length);
	}
	CONCURRENTLY_WORD.lastIndex = 0;
	return found;
}

/** Whether `text` at `index` holds ≥1 whitespace and then an OFF_OPTION_VALUE word. */
function isSwitchedOff(text: string, index: number): boolean {
	let cursor = index;
	while (cursor < text.length && isRegexWhitespace(text.charAt(cursor))) cursor += 1;
	return cursor > index && OFF_OPTION_VALUE.test(text.slice(cursor, cursor + OFF_OPTION_WINDOW));
}

/** The default lock-retry schedule of a strong-lock statement (withMaintenanceTransaction's). */
export const STRONG_LOCK_RETRY_DELAYS_MS: readonly number[] = [1000, 2000, 4000, 8000];

/** The first literal chunk of a tagged-template call ('' for a non-template call). */
export function templateText(argumentsList: unknown[]): string {
	return String(
		(argumentsList[0] as { raw?: readonly string[] } | undefined)?.raw?.join('?') ?? '',
	);
}

/**
 * Slow-query log cap. Generous so a real filter reads whole (the old 300-char
 * cut hid every join), bounded so an id-list/UNION statement cannot emit MBs.
 */
const SLOW_QUERY_LOG_MAX_CHARS = 16_384;

/** Collapse whitespace; a cut is always announced, never silent. */
export function capQueryText(text: string): string {
	const oneLine = text.replace(/\s+/g, ' ');
	return oneLine.length <= SLOW_QUERY_LOG_MAX_CHARS
		? oneLine
		: `${oneLine.slice(0, SLOW_QUERY_LOG_MAX_CHARS)}… (+${oneLine.length - SLOW_QUERY_LOG_MAX_CHARS} chars)`;
}

/** Lazy one-line description of a tagged-template call, for the slow-query log. */
export function describeTemplate(argumentsList: unknown[]): () => string {
	return () => capQueryText(templateText(argumentsList));
}

/** Lazy one-line description of an `.unsafe` statement, for the slow-query log. */
export function describeText(query: string): () => string {
	return () => capQueryText(query);
}
