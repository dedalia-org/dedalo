/**
 * PENDING TASKS — the ONE writer of section dd1604 (table `matrix_pending_task`,
 * install/db/migrations/0016_matrix_pending_task.sql; RCD-24).
 *
 * A pending task is engine-owed work that must survive a restart: written in
 * the transaction that creates the obligation (a rollback leaves none), deleted
 * once the work is done, replayed by the next boot when the process died in
 * between. The section is the standard Dédalo shape — one record per task, its
 * values in ordinary component slots (all read-only in the UI) — never a
 * bespoke table:
 *
 *   string.dd1607  Kind          ('observer_obligation' — obligation_ledger.ts)
 *   string.dd1608  State         pending | running | failed
 *   string.dd1609  section_tipo  of the record the task is about
 *   number.dd1610  section_id    of that record
 *   misc.dd1611    Payload       the kind's own JSON (opaque here)
 *   number.dd1612  Attempts      failed drains so far
 *   date.dd1613    Created
 *   date.dd1614    Last attempt
 *   string.dd1616  Last error
 *   relation.dd1615 Who          the actor (dd128 user locator)
 *
 * THE DOOR IS INTERNAL. No TM row, no Activity row: a task is bookkeeping of
 * the engine, not a curator's write (dd1604 is consultation-only — every user
 * door refuses it). Its section_id comes from the table's OWN sequence
 * (matrix_write.ts insertMatrixRowSequenceId / insertMatrixRowsSequenceId — the activity shape): a
 * matrix_counter allocation would hold the dd1604 counter row lock until the
 * CALLER's transaction commits, so every observed save of the instance would
 * queue behind any long import (owner ruling 2026-11-28; the counter doors
 * refuse this table outright — matrix_write.ts assertCounterLaneTable — and EVERY
 * door refuses it without this module's capability: matrix_write.ts
 * assertWritableTable).
 *
 * TRANSACTION. Every function runs on the `sql` proxy: inside a caller's
 * transaction the INSERT is part of it (its fate is the caller's COMMIT), and
 * outside one each statement autocommits.
 */

import { ddDateToSeconds } from '../concepts/dd_date_time.ts';
import { isJsonObject } from '../concepts/guards.ts';
import { PENDING_TASK_SECTION_TIPO } from '../concepts/section.ts';
import { int4RowIds, movableSectionIdOf, moveSectionAddressPair } from '../concepts/section_id.ts';
import { encodeForJsonb } from '../db/json_codec.ts';
import {
	deleteMatrixRecord,
	insertMatrixRowSequenceId,
	insertMatrixRowsSequenceId,
	type MatrixKeyWrite,
	type MatrixWriteValues,
	registerTableWriteCapability,
	updateMatrixKeysData,
} from '../db/matrix_write.ts';
import {
	holdProcessLiveness,
	isProcessAlive,
	processBootId,
	sql,
	sqlStateOf,
	withTransaction,
} from '../db/postgres.ts';
import { DedaloError } from '../errors/dedalo_error.ts';

/** The table behind dd1604 (dd1618's machine name). */
export const PENDING_TASK_TABLE = 'matrix_pending_task';

/**
 * THE ONE-WRITER LAW, at run time (RCD-24 fourth review): every matrix_write door
 * refuses matrix_pending_task unless the call carries this Symbol, registered
 * once below. It is NEVER exported (the static half of the gate:
 * migration_shared_row_tripwire) — a module that is not this one cannot hold it,
 * and a forged `Symbol('…')` of the same description is a different value.
 */
const PENDING_TASK_WRITE_CAPABILITY = Symbol('matrix_pending_task write capability');
registerTableWriteCapability(PENDING_TASK_TABLE, PENDING_TASK_WRITE_CAPABILITY);

/** The dd1604 component tipos (see the header). */
export const PENDING_TASK_TIPOS = {
	kind: 'dd1607',
	state: 'dd1608',
	sectionTipo: 'dd1609',
	sectionId: 'dd1610',
	payload: 'dd1611',
	attempts: 'dd1612',
	created: 'dd1613',
	lastAttempt: 'dd1614',
	who: 'dd1615',
	lastError: 'dd1616',
} as const;

/** A task's lifecycle state (dd1608). */
export type PendingTaskState = 'pending' | 'running' | 'failed';

/**
 * Failed drains after which a task stops being replayed (state `failed`): a
 * task that failed this often fails for a reason a restart does not cure, and
 * is left — visible in dd1604 — for the operator's reconcile.
 */
export const PENDING_TASK_MAX_ATTEMPTS = 5;

/**
 * THE OWNER STAMP (RCY-144): the `data` key naming the process (its boot id —
 * db/postgres.ts processBootId) whose drain owns the row. Written by the
 * insert (the writing process drains its own rows on its commit lane) and by
 * every replay CLAIM. A replay takes a row only when that owner is dead
 * (isProcessAlive — its liveness lease is free) or is this very process: a
 * peer engine on the same database (a rolling restart, a second instance)
 * never re-drains the obligations another LIVE process is draining. A row
 * with no stamp (written before RCY-144) is judged by the high-water mark
 * alone, as before.
 */
export const PENDING_TASK_OWNER_KEY = 'owner_boot';

/** The longest last-error text stored (a stack is not an answer). */
const LAST_ERROR_MAX_CHARS = 2000;

/** One task as a replay reads it back. */
export interface PendingTaskRow {
	sectionId: number;
	kind: string;
	state: PendingTaskState;
	attempts: number;
	payload: unknown;
}

/** SQLSTATE undefined_table — the table of a database migration 0016 never reached. */
const UNDEFINED_TABLE = '42P01';

/** A dd_date `start` for `now` (the audit-date shape, virtual-calendar seconds). */
function dateItem(now: Date): Record<string, unknown> {
	const start = {
		year: now.getFullYear(),
		month: now.getMonth() + 1,
		day: now.getDate(),
		hour: now.getHours(),
		minute: now.getMinutes(),
		second: now.getSeconds(),
	};
	return { id: 1, lang: 'lg-nolan', start: { ...start, time: ddDateToSeconds(start) } };
}

/** A one-item non-translatable string slot. */
function textItems(value: string): unknown[] {
	return [{ id: 1, lang: 'lg-nolan', value }];
}

/** A one-item number slot. */
function numberItems(value: number): unknown[] {
	return [{ id: 1, value }];
}

/** The `meta` item counters of a freshly written record (one item per slot). */
function itemCounters(tipos: readonly string[]): Record<string, unknown> {
	return Object.fromEntries(tipos.map((tipo) => [tipo, [{ count: 1 }]]));
}

/** What a new task names. */
export interface NewPendingTask {
	kind: string;
	/** The record the task is about. */
	target: { sectionTipo: string; sectionId: number };
	payload: unknown;
	actor: number;
	now: Date;
}

/**
 * WRITE a new task (state `pending`, 0 attempts) and return its section_id.
 * Inside a transaction it is part of it. A database without the table
 * (migration 0016 not applied) refuses loudly, ALWAYS — what the refusal
 * means is the caller's: inside a transaction it aborts the write with it (no
 * committed write without its obligation); an inline caller, whose record
 * write already autocommitted, cannot refuse that write and drains in memory,
 * counted (obligation_ledger.ts persistInline).
 */
export async function insertPendingTask(task: NewPendingTask): Promise<number> {
	// The stamp names THIS process only while its liveness lease is held — a
	// peer probing it then sees it alive (held once per process, detached).
	await holdProcessLiveness();
	try {
		return await insertMatrixRowSequenceId(
			PENDING_TASK_TABLE,
			PENDING_TASK_SECTION_TIPO,
			taskValues(task),
			PENDING_TASK_WRITE_CAPABILITY,
		);
	} catch (error) {
		throw missingTableRefusal(error, task.kind);
	}
}

/**
 * WRITE many new tasks in ONE statement (insertPendingTask's contract, one
 * round trip — the obligation ledger's deferred recomputes, RCZ-012) and return
 * their section_ids ASCENDING (not paired with `tasks`). Empty → [].
 */
export async function insertPendingTasks(tasks: readonly NewPendingTask[]): Promise<number[]> {
	if (tasks.length === 0) return [];
	await holdProcessLiveness();
	try {
		return await insertMatrixRowsSequenceId(
			PENDING_TASK_TABLE,
			PENDING_TASK_SECTION_TIPO,
			tasks.map(taskValues),
			PENDING_TASK_WRITE_CAPABILITY,
		);
	} catch (error) {
		throw missingTableRefusal(error, tasks[0]?.kind ?? '');
	}
}

/** A task's row: owner stamp + every slot, one item each. */
function taskValues(task: NewPendingTask): MatrixWriteValues {
	const t = PENDING_TASK_TIPOS;
	return {
		data: { [PENDING_TASK_OWNER_KEY]: processBootId() },
		string: {
			[t.kind]: textItems(task.kind),
			[t.state]: textItems('pending'),
			[t.sectionTipo]: textItems(task.target.sectionTipo),
		},
		number: {
			[t.sectionId]: numberItems(task.target.sectionId),
			[t.attempts]: numberItems(0),
		},
		misc: { [t.payload]: [{ id: 1, value: task.payload }] },
		date: { [t.created]: [dateItem(task.now)] },
		relation: {
			[t.who]: [
				{
					id: 1,
					type: 'dd151',
					section_id: task.actor,
					section_tipo: 'dd128',
					from_component_tipo: t.who,
				},
			],
		},
		meta: itemCounters([
			t.kind,
			t.state,
			t.sectionTipo,
			t.sectionId,
			t.attempts,
			t.payload,
			t.created,
			t.who,
		]),
	};
}

/** A missing table (0016 not applied) → the loud refusal; any other error as it came. */
function missingTableRefusal(error: unknown, kind: string): unknown {
	if (sqlStateOf(error) !== UNDEFINED_TABLE) return error;
	return new DedaloError('internal.invariant', {
		message: `pending tasks: table '${PENDING_TASK_TABLE}' is missing — migration 0016_matrix_pending_task.sql has not run on this database; a ${kind} cannot be recorded durably`,
		coordinates: { table: PENDING_TASK_TABLE, migration: '0016_matrix_pending_task.sql' },
	});
}

/**
 * THE raw write of an EXISTING task row — its delete (`writes` null) or a key
 * update — so the raw-writer census (write_obligations_tripwire) names ONE unit
 * for dd1604 after the insert. Returns the rows touched by a delete (1 for an
 * update).
 */
async function writeTaskRow(sectionId: number, writes: MatrixKeyWrite[] | null): Promise<number> {
	if (writes === null) {
		return deleteMatrixRecord(
			PENDING_TASK_TABLE,
			PENDING_TASK_SECTION_TIPO,
			sectionId,
			PENDING_TASK_WRITE_CAPABILITY,
		);
	}
	await updateMatrixKeysData(
		PENDING_TASK_TABLE,
		PENDING_TASK_SECTION_TIPO,
		sectionId,
		writes,
		PENDING_TASK_WRITE_CAPABILITY,
	);
	return 1;
}

/**
 * The LAST-ERROR sentence of a failed drain step (dd1616). Never the raw
 * exception text (SEC-18 — a dd1604 record is read back through the ordinary
 * section read): the step, the error's CODE when it is a DedaloError, and where
 * the text is — the swallow site logs it, with its stack, when it happens.
 */
export function failureSentence(what: string, error: unknown): string {
	const code = error instanceof DedaloError ? error.code : 'internal.unexpected';
	return `${what} failed (${code}) — the error text is in the server log`;
}

/** DELETE a task unconditionally (cleanup; a DRAIN settles through {@link settlePendingTask}). */
export async function deletePendingTask(sectionId: number): Promise<boolean> {
	return (await writeTaskRow(sectionId, null)) > 0;
}

/** What a drain asks its settle to do: delete the done task, or record its failure. */
export type PendingTaskDrainOutcome =
	| { kind: 'done' }
	| { kind: 'failed'; lastError: string; now: Date };

/**
 * How a settle ended: the row went (`deleted`), its failure was recorded
 * (`recorded`, with the state written), a transform CARRIED it meanwhile
 * (`carried`: left replayable, its attempt given back), or none was there.
 */
export type PendingTaskSettle =
	| { result: 'deleted' | 'carried' | 'absent' }
	| { result: 'recorded'; state: PendingTaskState };

/**
 * SETTLE a drained task — FENCED against a transform that carried it while
 * the drain ran (RCD-24 seventh + eighth reviews). ONE transaction: the row is
 * read `FOR UPDATE` (a carry in flight holds that lock until its transform
 * commits, so this read waits and sees the carried payload — never the stale
 * one with the delete queued behind the lock) and compared, as jsonb, with
 * `startedFrom`, the payload the drain recomputed from.
 *  - unchanged: a done drain DELETES it; a failed one records the failure
 *    (`attempts` = this drain's, state `failed` at the bound) — under the same
 *    lock, so nothing can carry it between the check and the write;
 *  - CARRIED: the drain's work is stale for the new address — done or failed,
 *    the task is left REPLAYABLE: state `pending`, attempts given back to
 *    `attempts - 1` (what it had before this drain claimed one), so a carried
 *    task is neither charged for nor abandoned over work on its old address.
 */
export async function settlePendingTask(
	sectionId: number,
	startedFrom: unknown,
	attempts: number,
	outcome: PendingTaskDrainOutcome,
): Promise<PendingTaskSettle> {
	return withTransaction(async () => {
		const same = await payloadStillEquals(sectionId, startedFrom);
		if (same === undefined) return { result: 'absent' };
		if (!same) return giveBackClaim(sectionId, attempts);
		return settleUnchanged(sectionId, attempts, outcome);
	});
}

/** The row's payload vs `startedFrom` under FOR UPDATE (jsonb equality); undefined = no row. */
async function payloadStillEquals(
	sectionId: number,
	startedFrom: unknown,
): Promise<boolean | undefined> {
	const rows = (await sql.unsafe(
		`SELECT (misc->'${PENDING_TASK_TIPOS.payload}'->0->'value') = $3::text::jsonb AS same
		   FROM "${PENDING_TASK_TABLE}" WHERE section_tipo = $1 AND section_id = $2 FOR UPDATE`,
		[PENDING_TASK_SECTION_TIPO, sectionId, encodeForJsonb(startedFrom ?? null)],
	)) as { same: boolean | null }[];
	return rows.length === 0 ? undefined : rows[0]?.same === true;
}

/** A CARRIED task: replayable again (`pending`), the attempt this drain claimed given back. */
async function giveBackClaim(sectionId: number, attempts: number): Promise<PendingTaskSettle> {
	await writeTaskRow(sectionId, [
		{ column: 'string', key: PENDING_TASK_TIPOS.state, value: textItems('pending') },
		{
			column: 'number',
			key: PENDING_TASK_TIPOS.attempts,
			value: numberItems(Math.max(0, attempts - 1)),
		},
		// this drain ended too, so it owns nothing (recordPendingTaskFailure's rule):
		// kept, the stamp barred every peer's replay while the writer lived (RDA-174)
		{ column: 'data', key: PENDING_TASK_OWNER_KEY, value: null },
	]);
	return { result: 'carried' };
}

/** An UNCHANGED task: a done drain deletes it, a failed one records its failure. */
async function settleUnchanged(
	sectionId: number,
	attempts: number,
	outcome: PendingTaskDrainOutcome,
): Promise<PendingTaskSettle> {
	if (outcome.kind === 'failed') {
		const state = await recordPendingTaskFailure(
			sectionId,
			attempts,
			outcome.lastError,
			outcome.now,
		);
		return { result: 'recorded', state };
	}
	return { result: (await writeTaskRow(sectionId, null)) > 0 ? 'deleted' : 'absent' };
}

/** The key writes of a state change (+ the attempt stamp). */
function stateWrites(state: PendingTaskState, now: Date): MatrixKeyWrite[] {
	const t = PENDING_TASK_TIPOS;
	return [
		{ column: 'string', key: t.state, value: textItems(state) },
		{ column: 'date', key: t.lastAttempt, value: [dateItem(now)] },
	];
}

/**
 * SET a task `running` with `attempts`, UNCONDITIONALLY — a state write, NOT a
 * claim: it compares nothing and stamps no owner. The replay claims through
 * {@link claimPendingTask} (compare-and-set); this remains for a caller that
 * shapes a row's state on purpose (the store's own gates).
 */
export async function markPendingTaskRunning(
	sectionId: number,
	attempts: number,
	now: Date,
): Promise<void> {
	await writeTaskRow(sectionId, [
		...stateWrites('running', now),
		{ column: 'number', key: PENDING_TASK_TIPOS.attempts, value: numberItems(attempts) },
	]);
}

/** How a replay's claim of one row ended. */
export type PendingTaskClaim =
	/** The row is this replay's now (state written, owner stamped). */
	| 'claimed'
	/** Another drain holds it, or it moved on since it was listed: left untouched. */
	| 'lost';

/**
 * THE REPLAY CLAIM — compare-and-set (RCY-144). ONE transaction: the row is
 * read `FOR NO KEY UPDATE` (the claim rewrites slots, never deletes the row: the
 * lock-mode law, delete_inverse_lost_update_native G5 — it still serializes with
 * a carry's and another claim's NO KEY lock and with the settle's FOR UPDATE) and taken only when it is still what the replay listed —
 * state `pending` or `running`, `attempts` equal to `attemptsBefore` — AND its
 * owner (PENDING_TASK_OWNER_KEY) is absent, this process, or DEAD. Then, under
 * the same lock: a drain claim (`abandon` absent) writes `running`, attempts +
 * 1 and the owner stamp — the attempt counted before the drain, so a poison
 * task reaches the bound; an abandon writes the failure ({@link
 * recordPendingTaskFailure}) for a row whose attempts are spent. Anything else
 * is `lost` and nothing is written: a live peer's in-flight drain is never
 * re-drained, and two booting replays never both claim one row.
 */
export async function claimPendingTask(
	sectionId: number,
	attemptsBefore: number,
	now: Date,
	abandon?: string,
): Promise<PendingTaskClaim> {
	return withTransaction(async () => {
		const row = await lockedClaimState(sectionId);
		if (row === undefined || !(await claimable(row, attemptsBefore))) return 'lost';
		if (abandon !== undefined) {
			await recordPendingTaskFailure(sectionId, attemptsBefore, abandon, now);
			return 'claimed';
		}
		await writeTaskRow(sectionId, [
			...stateWrites('running', now),
			{
				column: 'number',
				key: PENDING_TASK_TIPOS.attempts,
				value: numberItems(attemptsBefore + 1),
			},
			{ column: 'data', key: PENDING_TASK_OWNER_KEY, value: processBootId() },
		]);
		return 'claimed';
	});
}

/** What a claim compares, read under the row lock. */
interface ClaimState {
	state: string;
	attempts: number;
	owner: string | null;
}

/** The row's state / attempts / owner under `FOR NO KEY UPDATE`; undefined = no row. */
async function lockedClaimState(sectionId: number): Promise<ClaimState | undefined> {
	const t = PENDING_TASK_TIPOS;
	const rows = (await sql.unsafe(
		`SELECT "string"->'${t.state}'->0->>'value' AS state,
		        "number"->'${t.attempts}'->0->>'value' AS attempts,
		        data->>'${PENDING_TASK_OWNER_KEY}' AS owner
		   FROM "${PENDING_TASK_TABLE}" WHERE section_tipo = $1 AND section_id = $2 FOR NO KEY UPDATE`,
		[PENDING_TASK_SECTION_TIPO, sectionId],
	)) as { state: string | null; attempts: string | number | null; owner: string | null }[];
	const row = rows[0];
	if (row === undefined) return undefined;
	return { state: row.state ?? 'pending', attempts: Number(row.attempts ?? 0), owner: row.owner };
}

/** Is the locked row still the one listed, and is its owner gone (or this process)? */
async function claimable(row: ClaimState, attemptsBefore: number): Promise<boolean> {
	if (row.state !== 'pending' && row.state !== 'running') return false;
	if (row.attempts !== attemptsBefore) return false;
	return row.owner === null || row.owner === processBootId() || !(await isProcessAlive(row.owner));
}

/**
 * RECORD a failed drain: `attempts` = the attempts spent INCLUDING this one
 * (a live drain's first = 1; a replay's = what its claim counted), the last
 * error, the attempt stamp; state `failed` once the attempts reach
 * PENDING_TASK_MAX_ATTEMPTS, else back to `pending` (the next boot replays it).
 * Returns the state written.
 *
 * A failure RELEASES the owner stamp (RC deep audit RCZ-082 / RCY-142): the
 * stamp says "a live drain owns this row", and a recorded failure is a drain
 * that ENDED. Kept, it barred every peer's replay for as long as the writer
 * lived (weeks, on a supervised engine) — RCY-144 protects in-flight drains,
 * never a finished one. Released, a peer's boot replay (a rolling restart, a
 * second instance) may claim it; the writer itself still never re-drains a row
 * above its own boot's high-water mark.
 */
export async function recordPendingTaskFailure(
	sectionId: number,
	attempts: number,
	lastError: string,
	now: Date,
): Promise<PendingTaskState> {
	const t = PENDING_TASK_TIPOS;
	const state: PendingTaskState = attempts >= PENDING_TASK_MAX_ATTEMPTS ? 'failed' : 'pending';
	await writeTaskRow(sectionId, [
		...stateWrites(state, now),
		{ column: 'number', key: t.attempts, value: numberItems(attempts) },
		{
			column: 'string',
			key: t.lastError,
			value: textItems(lastError.slice(0, LAST_ERROR_MAX_CHARS)),
		},
		// null REMOVES the key (updateMatrixKeysData): an ended drain owns nothing.
		{ column: 'data', key: PENDING_TASK_OWNER_KEY, value: null },
	]);
	return state;
}

/** The first item's `value` of a slot in a column bag. */
function slotValue(bag: unknown, tipo: string): unknown {
	if (bag === null || typeof bag !== 'object') return undefined;
	const items = (bag as Record<string, unknown>)[tipo];
	return Array.isArray(items) ? (items[0] as { value?: unknown } | undefined)?.value : undefined;
}

/** A stored row as a {@link PendingTaskRow}. */
function rowOf(row: {
	section_id: number;
	string: unknown;
	number: unknown;
	misc: unknown;
}): PendingTaskRow {
	const t = PENDING_TASK_TIPOS;
	return {
		sectionId: Number(row.section_id),
		kind: String(slotValue(row.string, t.kind) ?? ''),
		state: String(slotValue(row.string, t.state) ?? 'pending') as PendingTaskState,
		attempts: Number(slotValue(row.number, t.attempts) ?? 0),
		payload: slotValue(row.misc, t.payload),
	};
}

/**
 * A move of record ADDRESSES an update transform performs on the record tables
 * (update/transform/{tipos,locators,tables}.ts). Those walks hold no capability,
 * so they never see this table (db/matrix.ts BULK_WRITABLE_MATRIX_TABLES): the
 * STORE carries its tasks along, in the transform's own transaction — or a
 * replayable obligation would keep the old address, and the boot replay would
 * recompute a record that no longer exists while the moved one stays stale.
 *
 *   - `tipo`:    a move_tld rename — every string VALUE equal to `oldTipo` in the
 *                payload (target, component tipos, locator section_tipo /
 *                from_component_tipo; never a key) and the Section tipo slot.
 *   - `section`: a changes_in_locators section move — every ADDRESS of `oldTipo`
 *                (a locator `{section_tipo, section_id}`, or the engine's
 *                `{sectionTipo, sectionId}`) becomes `newTipo` with its id +
 *                `idOffset`, the Section tipo / Section id slots likewise.
 *   - `table`:   a move_to_table — an address `{table, sectionTipo}` of
 *                `sectionTipo` in `fromTable` names `toTable`.
 *
 * A payload names records ONLY in those two address forms (the ledger's v2
 * payload: obligation_ledger.ts ObligationPayload) — the store's address law.
 */
export type PendingTaskAddressMove =
	| { kind: 'tipo'; oldTipo: string; newTipo: string }
	| { kind: 'section'; oldTipo: string; newTipo: string; idOffset: number }
	| { kind: 'table'; sectionTipo: string; fromTable: string; toTable: string };

/**
 * The tipos this store itself is made of — the section and every node under it,
 * dd1604–dd1618 (WC-2026-11-28): a transform never renames them.
 */
const OWN_TIPOS: ReadonlySet<string> = new Set(
	Array.from({ length: 15 }, (_, index) => `dd${1604 + index}`),
);

/**
 * CARRY every task the move touches (see {@link PendingTaskAddressMove}). With
 * `apply`, the rows are read under `FOR NO KEY UPDATE` (the carry rewrites slots,
 * never the row's key — the lock-mode law; the settle's `FOR UPDATE` still waits
 * on it) and rewritten through this
 * store's capability inside `withTransaction` — which JOINS the transform's
 * transaction when one is open (runDefinitionFile always opens one, so the
 * carry commits or rolls back WITH the move) and opens its own on a bare
 * executor call; without `apply`, it only counts. The task's own record address
 * (`section_tipo = 'dd1604'`) is never touched, and a move naming one of this
 * store's own tipos is refused. Returns the tasks changed (or that would be).
 */
export async function carryPendingTaskAddresses(
	move: PendingTaskAddressMove,
	apply: boolean,
): Promise<number> {
	const named = move.kind === 'table' ? [move.sectionTipo] : [move.oldTipo, move.newTipo];
	const own = named.find((tipo) => OWN_TIPOS.has(tipo));
	if (own !== undefined) {
		throw new DedaloError('internal.invariant', {
			message: `pending tasks: a transform may not move '${own}' — it is one of the Pending tasks section's own tipos`,
			coordinates: { table: PENDING_TASK_TABLE, tipo: own },
		});
	}
	return apply
		? withTransaction(() => carryMatchingTasks(move, true))
		: carryMatchingTasks(move, false);
}

/** Read the rows the move can touch (locked when applying) and carry each one. */
async function carryMatchingTasks(move: PendingTaskAddressMove, apply: boolean): Promise<number> {
	const needle = move.kind === 'table' ? move.sectionTipo : move.oldTipo;
	const rows = (await sql.unsafe(
		`SELECT section_id, "string", "number", misc FROM "${PENDING_TASK_TABLE}"
		  WHERE section_tipo = $1 AND ("string"::text LIKE $2 OR misc::text LIKE $2)
		  ORDER BY section_id${apply ? ' FOR NO KEY UPDATE' : ''}`,
		[PENDING_TASK_SECTION_TIPO, `%"${needle}"%`],
	)) as { section_id: number; string: unknown; number: unknown; misc: unknown }[];
	let changed = 0;
	for (const row of rows) {
		const writes = movedTaskWrites(row, move);
		if (writes.length === 0) continue;
		changed += 1;
		if (apply) await writeTaskRow(Number(row.section_id), writes);
	}
	return changed;
}

/** The slot writes that carry ONE task row through a move (none: the row is not touched). */
function movedTaskWrites(
	row: { string: unknown; number: unknown; misc: unknown },
	move: PendingTaskAddressMove,
): MatrixKeyWrite[] {
	return [...movedAddressWrites(row, move), ...movedPayloadWrites(row, move)];
}

/** The task's own address slots (dd1609 / dd1610) when they name the moved section. */
function movedAddressWrites(
	row: { string: unknown; number: unknown },
	move: PendingTaskAddressMove,
): MatrixKeyWrite[] {
	if (move.kind === 'table') return [];
	const t = PENDING_TASK_TIPOS;
	if (slotValue(row.string, t.sectionTipo) !== move.oldTipo) return [];
	const retipo: MatrixKeyWrite = {
		column: 'string',
		key: t.sectionTipo,
		value: textItems(move.newTipo),
	};
	if (move.kind === 'tipo') return [retipo];
	return sectionMoveAddressWrites(slotValue(row.number, t.sectionId), move, retipo);
}

/**
 * A section move's address-slot writes, by the locator rebase's own pair rule
 * (moveSectionAddressPair, C8 review round 2): only a movable id (≥ 1) is
 * re-addressed — `Number(null)` + offset named the destination's newest live record.
 * A task at any other id keeps its whole address (the vacated old section, where it
 * reaches nothing); a task with NO id or a null one (section-scoped) follows the tipo,
 * its id slot untouched (never written as 0).
 */
function sectionMoveAddressWrites(
	id: unknown,
	move: Extract<PendingTaskAddressMove, { kind: 'section' }>,
	retipo: MatrixKeyWrite,
): MatrixKeyWrite[] {
	const node: Record<string, unknown> =
		id === undefined ? { tipo: move.oldTipo } : { tipo: move.oldTipo, id };
	const moved = moveSectionAddressPair(
		node,
		{ tipo: 'tipo', id: 'id' },
		{ oldTipo: move.oldTipo, newTipo: move.newTipo, offset: move.idOffset },
	);
	if (!moved) return [];
	// no id, a null id (it follows the tipo, unshifted) or no offset: the tipo alone
	const shifted = movableSectionIdOf(node.id);
	if (shifted === null || move.idOffset === 0) return [retipo];
	return [
		retipo,
		{ column: 'number', key: PENDING_TASK_TIPOS.sectionId, value: numberItems(shifted) },
	];
}

/** The payload slot (dd1611), rewritten when any reference in it names what moved. */
function movedPayloadWrites(
	row: { misc: unknown },
	move: PendingTaskAddressMove,
): MatrixKeyWrite[] {
	const items = (row.misc as Record<string, unknown> | null)?.[PENDING_TASK_TIPOS.payload];
	if (!Array.isArray(items) || items.length === 0) return [];
	const payload = structuredClone((items[0] as { value?: unknown }).value);
	if (!moveAddressesIn(payload, move)) return [];
	const next = structuredClone(items) as { value?: unknown }[];
	(next[0] as { value?: unknown }).value = payload;
	return [{ column: 'misc', key: PENDING_TASK_TIPOS.payload, value: next }];
}

/** Rewrite, in place, every reference the move names inside a payload. True when anything changed. */
function moveAddressesIn(value: unknown, move: PendingTaskAddressMove): boolean {
	if (Array.isArray(value))
		return moveChildren(value as unknown as Record<number, unknown>, value.keys(), move);
	if (value === null || typeof value !== 'object') return false;
	const node = value as Record<string, unknown>;
	const pair = moveAddressPair(node, move);
	return moveChildren(node, Object.keys(node), move) || pair;
}

/** Move each child of a container (array items or object values); true when any changed. */
function moveChildren(
	container: Record<string | number, unknown>,
	keys: Iterable<string | number>,
	move: PendingTaskAddressMove,
): boolean {
	let changed = false;
	for (const key of keys) if (moveChild(container, key, move)) changed = true;
	return changed;
}

/**
 * One child: a tipo move rewrites a string VALUE equal to the old tipo (a key
 * is never an address); anything else is walked for the references inside it.
 */
function moveChild(
	container: Record<string | number, unknown>,
	key: string | number,
	move: PendingTaskAddressMove,
): boolean {
	if (move.kind === 'tipo' && container[key] === move.oldTipo) {
		container[key] = move.newTipo;
		return true;
	}
	return moveAddressesIn(container[key], move);
}

/** The address node shapes a payload names records in. */
const ADDRESS_KEY_PAIRS = [
	['section_tipo', 'section_id'],
	['sectionTipo', 'sectionId'],
] as const;

/** An address node — `{section_tipo, section_id}` or `{sectionTipo, sectionId}` — moved by a section / table move. */
function moveAddressPair(node: Record<string, unknown>, move: PendingTaskAddressMove): boolean {
	if (move.kind === 'tipo') return false;
	let changed = false;
	for (const [tipoKey, idKey] of ADDRESS_KEY_PAIRS)
		if (moveOnePair(node, tipoKey, idKey, move)) changed = true;
	return changed;
}

/** One address pair of a node through a section move (tipo + id offset) or a table move (its table). */
function moveOnePair(
	node: Record<string, unknown>,
	tipoKey: string,
	idKey: string,
	move: Exclude<PendingTaskAddressMove, { kind: 'tipo' }>,
): boolean {
	if (move.kind === 'section') {
		// C8 review round 2: the locator rebase's own pair rule — only a movable id (≥ 1)
		// is re-addressed (old/0, old/null… landed on the destination's newest record).
		return moveSectionAddressPair(
			node,
			{ tipo: tipoKey, id: idKey },
			{ oldTipo: move.oldTipo, newTipo: move.newTipo, offset: move.idOffset },
		);
	}
	if (node[tipoKey] !== move.sectionTipo || node.table !== move.fromTable) return false;
	node.table = move.toTable;
	return true;
}

/**
 * The highest task id now (0 when none, or when the table does not exist yet —
 * an update run that owns the boot applies 0016 after listen). A boot reads it
 * BEFORE the listener binds: every task above it belongs to this one. A task
 * at or below it is a REPLAY CANDIDATE, not an orphan by that fact alone — a
 * peer engine on the same database may own it and be draining it now; the
 * listing drops a live owner's rows and the claim re-checks under the row lock
 * (RCY-144: PENDING_TASK_OWNER_KEY, claimPendingTask).
 */
export async function pendingTaskHighWater(): Promise<number> {
	try {
		const rows = (await sql.unsafe(
			`SELECT COALESCE(MAX(section_id), 0) AS high FROM "${PENDING_TASK_TABLE}" WHERE section_tipo = $1`,
			[PENDING_TASK_SECTION_TIPO],
		)) as { high: number | string }[];
		return Number(rows[0]?.high ?? 0);
	} catch (error) {
		if (sqlStateOf(error) === UNDEFINED_TABLE) return 0;
		throw error;
	}
}

/** The replayable-row predicate (kind `$1`; state pending or running; id up to `$2`). */
function replayableWhere(): string {
	const t = PENDING_TASK_TIPOS;
	return `section_tipo = '${PENDING_TASK_SECTION_TIPO}' AND section_id <= $2
		   AND "string"->'${t.kind}'->0->>'value' = $1
		   AND "string"->'${t.state}'->0->>'value' IN ('pending', 'running')`;
}

/**
 * Whose rows a listing takes: `not_alive_elsewhere` (the boot replay: unowned,
 * this process's, a dead process's) or `deadOrLeft` (a running server's sweep:
 * a dead process's, and of this process's own only the payload groups named —
 * those it left undrained; the others it is draining now).
 */
export type ReplayableOwners = 'not_alive_elsewhere' | { deadOrLeft: ReadonlySet<string> };

/** One listed replayable task: its id and the payload fields the lister asked for. */
export interface ListedPendingTask {
	sectionId: number;
	/** The named top-level payload fields present on the row (absent ones omitted). */
	fields: Readonly<Record<string, unknown>>;
}

/**
 * Every REPLAYABLE task of `kind` (state pending or running — a `running` one
 * is a replay a previous process died in) up to `highWater` whose owner is not
 * ANOTHER LIVE process (RCY-144, PENDING_TASK_OWNER_KEY), in id order (=
 * write order: the ids come from one sequence), each with ONLY the named
 * top-level payload `fields` (a replay groups and marks from these, then loads
 * whole payloads page by page — {@link loadPendingTasks}). Kind and state are
 * filtered IN SQL: `failed` rows stay for the operator, never read. Field
 * names are bound, never interpolated.
 */
export async function listReplayableTasks(
	kind: string,
	highWater: number,
	fields: readonly string[],
	owners: ReplayableOwners = 'not_alive_elsewhere',
): Promise<ListedPendingTask[]> {
	if (highWater <= 0) return [];
	const rows = (await sql.unsafe(
		`SELECT section_id, data->>'${PENDING_TASK_OWNER_KEY}' AS owner,
		        (SELECT jsonb_object_agg(field.key, field.value)
		           FROM jsonb_each(CASE WHEN jsonb_typeof(misc->'${PENDING_TASK_TIPOS.payload}'->0->'value') = 'object'
		                                THEN misc->'${PENDING_TASK_TIPOS.payload}'->0->'value' ELSE '{}'::jsonb END) AS field
		          WHERE field.key = ANY($3::text[])) AS fields
		   FROM "${PENDING_TASK_TABLE}"
		  WHERE ${replayableWhere()}
		  ORDER BY section_id`,
		[
			kind,
			highWater,
			`{${fields.map((field) => `"${field.replace(/[^A-Za-z0-9_]/g, '')}"`).join(',')}}`,
		],
	)) as { section_id: number; owner: string | null; fields: unknown }[];
	const live = await liveForeignOwners(rows.map((row) => row.owner));
	return rows
		.map(({ owner, ...row }) => ({
			owner,
			sectionId: Number(row.section_id),
			fields: isJsonObject(row.fields) ? row.fields : {},
		}))
		.filter(({ owner, fields }) =>
			owner !== null && owner !== processBootId()
				? !live.has(owner)
				: takesUnheldRow(owners, owner, fields.group),
		)
		.map(({ sectionId, fields }) => ({ sectionId, fields }));
}

/** Whether a listing takes a row no OTHER process owns (see {@link ReplayableOwners}). */
function takesUnheldRow(owners: ReplayableOwners, owner: string | null, group: unknown): boolean {
	if (owners === 'not_alive_elsewhere') return true;
	return owner !== null && typeof group === 'string' && owners.deadOrLeft.has(group);
}

/**
 * The OTHER processes among `owners` that are alive (RCY-144) — their rows are
 * another engine's in-flight drains, never this replay's. Each distinct owner
 * probed once; this process's own rows stay under the high-water rule.
 */
async function liveForeignOwners(owners: readonly (string | null)[]): Promise<Set<string>> {
	const live = new Set<string>();
	const self = processBootId();
	for (const owner of new Set(owners)) {
		if (owner === null || owner === self) continue;
		if (await isProcessAlive(owner)) live.add(owner);
	}
	return live;
}

/** A task of a kind with few rows, as {@link listPendingTasksOfKind} reads it. */
export interface KindTask extends PendingTaskRow {
	/** The boot id of the process that wrote or last re-stamped it (PENDING_TASK_OWNER_KEY). */
	owner: string | null;
}

/**
 * Every pending / running task of `kind`, whole, in id order — for a kind that
 * holds a handful of rows (the archive restore's resume markers, RCY-308);
 * never for `observer_obligation`, which is listed by group and page. `page`: only the
 * first `limit` above `afterId` — for a kind whose payloads are large (media moves).
 */
export async function listPendingTasksOfKind(
	kind: string,
	page: { afterId: number; limit: number } | null = null,
): Promise<KindTask[]> {
	const t = PENDING_TASK_TIPOS;
	const rows = (await sql.unsafe(
		`SELECT section_id, "string", "number", misc, data->>'${PENDING_TASK_OWNER_KEY}' AS owner
		   FROM "${PENDING_TASK_TABLE}"
		  WHERE section_tipo = $1 AND "string"->'${t.kind}'->0->>'value' = $2
		    AND "string"->'${t.state}'->0->>'value' IN ('pending', 'running')
		    AND ($3::bigint IS NULL OR section_id > $3::bigint)
		  ORDER BY section_id LIMIT $4::bigint`,
		[PENDING_TASK_SECTION_TIPO, kind, page?.afterId ?? null, page?.limit ?? null],
	)) as {
		section_id: number;
		string: unknown;
		number: unknown;
		misc: unknown;
		owner: string | null;
	}[];
	return rows.map((row) => ({ ...rowOf(row), owner: row.owner }));
}

/** How many tasks {@link listPendingTasksOfKind} would list, without reading them. */
export async function countPendingTasksOfKind(kind: string): Promise<number> {
	const t = PENDING_TASK_TIPOS;
	const [row] = (await sql.unsafe(
		`SELECT count(*)::int AS count FROM "${PENDING_TASK_TABLE}"
		  WHERE section_tipo = $1 AND "string"->'${t.kind}'->0->>'value' = $2
		    AND "string"->'${t.state}'->0->>'value' IN ('pending', 'running')`,
		[PENDING_TASK_SECTION_TIPO, kind],
	)) as { count: number }[];
	return Number(row?.count ?? 0);
}

/**
 * REWRITE a task's payload and stamp THIS process as its owner (inside the
 * ambient transaction, when there is one — the archive restore advances its
 * resume marker in each chunk's own transaction, RCY-308).
 */
export async function rewritePendingTaskPayload(
	sectionId: number,
	payload: unknown,
): Promise<void> {
	await holdProcessLiveness();
	await writeTaskRow(sectionId, [
		{ column: 'misc', key: PENDING_TASK_TIPOS.payload, value: [{ id: 1, value: payload }] },
		{ column: 'data', key: PENDING_TASK_OWNER_KEY, value: processBootId() },
	]);
}

/** One page of a transaction's group listing ({@link listGroupTaskPage}). */
export interface GroupTaskPage {
	/** The task's kind. */
	kind: string;
	/** The payload `group` every listed row carries. */
	group: string;
	/** Rows with an id ABOVE this (the keyset cursor)… */
	afterId: number;
	/** …and at most this (the group's last id — the range the transaction wrote). */
	lastId: number;
	limit: number;
	/** The top-level payload fields each row lists (as {@link listReplayableTasks}). */
	fields: readonly string[];
}

/**
 * ONE PAGE of a transaction's own rows of `kind` and `group`, in id order, by
 * KEYSET over the id range the transaction wrote (RCY-236: the obligation
 * ledger drains a spilled transaction's rows after its COMMIT). A range scan on
 * the record key, never a whole-table filter: the rows of other transactions
 * in the range are skipped by the group test. Pending / running rows only (a
 * row a peer already settled is gone).
 */
export async function listGroupTaskPage(page: GroupTaskPage): Promise<ListedPendingTask[]> {
	const t = PENDING_TASK_TIPOS;
	const rows = (await sql.unsafe(
		`SELECT section_id,
		        (SELECT jsonb_object_agg(field.key, field.value)
		           FROM jsonb_each(CASE WHEN jsonb_typeof(misc->'${t.payload}'->0->'value') = 'object'
		                                THEN misc->'${t.payload}'->0->'value' ELSE '{}'::jsonb END) AS field
		          WHERE field.key = ANY($6::text[])) AS fields
		   FROM "${PENDING_TASK_TABLE}"
		  WHERE section_tipo = '${PENDING_TASK_SECTION_TIPO}' AND section_id > $2 AND section_id <= $3
		    AND "string"->'${t.kind}'->0->>'value' = $1
		    AND "string"->'${t.state}'->0->>'value' IN ('pending', 'running')
		    AND misc->'${t.payload}'->0->'value'->>'group' = $4
		  ORDER BY section_id LIMIT $5`,
		[
			page.kind,
			page.afterId,
			page.lastId,
			page.group,
			page.limit,
			`{${page.fields.map((field) => `"${field.replace(/[^A-Za-z0-9_]/g, '')}"`).join(',')}}`,
		],
	)) as { section_id: number; fields: unknown }[];
	return rows.map((row) => ({
		sectionId: Number(row.section_id),
		fields: isJsonObject(row.fields) ? row.fields : {},
	}));
}

/** A decoded jsonb object (the listing's field map). */
/** The tasks of `ids` (one page of a replay), in id order. */
export async function loadPendingTasks(ids: readonly number[]): Promise<PendingTaskRow[]> {
	if (ids.length === 0) return [];
	const rows = (await sql.unsafe(
		`SELECT section_id, "string", "number", misc FROM "${PENDING_TASK_TABLE}"
		  WHERE section_tipo = $1 AND section_id = ANY($2::int[])
		  ORDER BY section_id`,
		// an int array literal of the addressable ids (THE INT4 ROW-ID LAW,
		// concepts/section_id.ts: an id no row can hold is dropped, never a cast
		// that aborts the read) — bound, never interpolated
		[PENDING_TASK_SECTION_TIPO, `{${int4RowIds(ids).join(',')}}`],
	)) as { section_id: number; string: unknown; number: unknown; misc: unknown }[];
	return rows.map(rowOf);
}
