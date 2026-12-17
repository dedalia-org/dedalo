/**
 * ONLINE UNIQUE ATTACH — a declared UNIQUE constraint reaches an existing
 * install without an index build under ACCESS EXCLUSIVE (RCZ-080, owner ruling
 * 2026-12-17; the class: a constraint `db_pg_definitions.json` ar_constraint
 * declares on a shared table that an install's schema lacks).
 *
 * WHY. `ALTER TABLE … ADD CONSTRAINT … UNIQUE (…)` builds its index under
 * ACCESS EXCLUSIVE — every write to the table (and every reader) queues behind a
 * full-heap sort; and it FAILS on the first duplicate, so an install carrying
 * one never gets the constraint at all. A boot migration may not do either on a
 * shared table (migration_shared_row_tripwire).
 *
 * THE STAGES (each idempotent; re-entrant from any point a crash or a shutdown
 * leaves it in — the online runner records the file only after it returns):
 *   0. the constraint already exists (a fresh install's seed ships it, or a
 *      finished run) → `already_attached`, nothing touched; a constraint of
 *      that name with ANOTHER definition is refused loudly;
 *   1. DUPLICATES (the owner's policy): per (columns) value that occurs more
 *      than once, the NEWEST row — the highest `id`, the table's insertion
 *      order — is kept; every other row is first written IN FULL to the update
 *      log (`update.log`, fsync'd — its directory too when the file is new) as
 *      a batch's INTENT, and only then deleted, in the same transaction as the
 *      row locks that froze the WHOLE group (the kept row included: a group
 *      whose kept row vanished meanwhile is left to the next batch, never
 *      emptied); after COMMIT one line confirms the batch. A log write that
 *      fails rolls the batch back and nothing is deleted; a batch the log
 *      names with no `committed` line deleted nothing. Each batch waits at most
 *      `SWAP_LOCK_TIMEOUT` for a row lock (retried, id_widening's bound), and
 *      the runner's stop is asked between batches (`afterBatch`);
 *   2. `CREATE UNIQUE INDEX CONCURRENTLY <constraint> ON <table> (<columns>)` —
 *      writes go on. A duplicate written between stage 1 and the build (the
 *      table has no constraint yet) fails the build (23505) and leaves an
 *      INVALID index: it is dropped and stages 1–2 run again, up to
 *      `MAX_ATTEMPTS` times; past that the run fails and the next boot resumes;
 *   3. `ALTER TABLE … ADD CONSTRAINT <constraint> UNIQUE USING INDEX
 *      <constraint>` — catalogue work only, under `SWAP_LOCK_TIMEOUT`, retried
 *      on a lock timeout (id_widening's bound). The index keeps its name, so
 *      the result is byte-identical to the seed's `ADD CONSTRAINT … UNIQUE`.
 *
 * WHO RUNS IT: the online runner (migrate.ts), for a
 * `SELECT dedalo_attach_unique_constraint('<table>', '<constraint>')` directive
 * (online_migration.ts — closed to ATTACH_UNIQUE_TARGETS, which also names the
 * columns: the file names no column). The seed compiler asserts the seed
 * already declares it (seed_build.ts); a fresh install answers stage 0.
 *
 * Gate: test/unit/attach_unique_native.test.ts (a scratch table on the marked
 * suite DB: duplicates removed newest-kept, every removed row's full content
 * in the log BEFORE its delete — an unwritable log deletes nothing —, a
 * duplicate written mid-run retried away, the constraint identical to a
 * seed-declared one, a re-run a no-op); seed_equals_migrated_native (road A
 * attaches it for real on the previous release's seed).
 */
import { open, stat } from 'node:fs/promises';
import { dirname } from 'node:path';
import { encodeForJsonb } from '../../src/core/db/json_codec.ts';
import type { sql as SqlClient } from '../../src/core/db/postgres.ts';
import { updateLogPath } from '../../src/core/update/update_log_path.ts';
import { inTransaction, SWAP_LOCK_TIMEOUT, withLockRetry } from './id_widening.ts';

type Reserved = typeof SqlClient;

/** Duplicate groups resolved per transaction. */
export const DEDUPE_GROUP_BATCH = 1_000;

/** Dedupe + build rounds before the run gives up (the next boot resumes). */
export const MAX_ATTEMPTS = 5;

const IDENTIFIER = /^[a-z_][a-z0-9_]*$/;
const UNIQUE_VIOLATION = '23505';

/** The constraint to attach, and the columns it makes unique. */
export interface AttachTarget {
	table: string;
	constraint: string;
	columns: readonly string[];
}

/** Hooks a gate uses (never set by the engine). */
export interface AttachHooks {
	/** The update log to write removed rows to (default: updateLogPath()). */
	logPath?: string;
	/** The migration file named in the log lines. */
	file?: string;
	/** Called after each dedupe round, before the index build (a racing writer's shape). */
	afterDedupe?: (attempt: number) => Promise<void> | void;
	/** Called after each COMMITTED dedupe batch (the runner's stop latch). */
	afterBatch?: () => Promise<void> | void;
}

export interface AttachOutcome {
	state: 'already_attached' | 'attached';
	/** Rows removed as duplicates (each logged in full first). */
	removed: number;
}

/** Attach `target` on the reserved connection (the online runner's). Idempotent and re-entrant. */
export async function attachUniqueConstraint(
	reserved: Reserved,
	target: AttachTarget,
	hooks: AttachHooks = {},
): Promise<AttachOutcome> {
	assertIdentifiers(target);
	if (await constraintPresent(reserved, target)) return { state: 'already_attached', removed: 0 };
	await assertKeepColumn(reserved, target.table);
	let removed = 0;
	for (let attempt = 1; (await indexValidity(reserved, target.constraint)) !== true; attempt++) {
		if (attempt > MAX_ATTEMPTS) {
			throw new Error(
				`attach ${target.constraint}: duplicates kept reappearing through ${MAX_ATTEMPTS} rounds — retried next boot`,
			);
		}
		removed += await dedupeAndBuild(reserved, target, hooks, attempt);
	}
	await withLockRetry(
		() =>
			inTransaction(reserved, async (tx) => {
				await tx.unsafe(`SET LOCAL lock_timeout = '${SWAP_LOCK_TIMEOUT}'`, []);
				await tx.unsafe(
					`ALTER TABLE "${target.table}" ADD CONSTRAINT "${target.constraint}" UNIQUE USING INDEX "${target.constraint}"`,
					[],
				);
			}),
		`attach ${target.constraint}`,
	);
	return { state: 'attached', removed };
}

/** One round: drop an INVALID leftover, remove the duplicates, build the index (a 23505 = another round). */
async function dedupeAndBuild(
	reserved: Reserved,
	target: AttachTarget,
	hooks: AttachHooks,
	attempt: number,
): Promise<number> {
	if ((await indexValidity(reserved, target.constraint)) === false) {
		await reserved.unsafe(`DROP INDEX CONCURRENTLY IF EXISTS "${target.constraint}"`, []);
	}
	const removed = await removeDuplicates(reserved, target, hooks);
	await hooks.afterDedupe?.(attempt);
	const columns = target.columns.map((column) => `"${column}"`).join(', ');
	try {
		await reserved.unsafe(
			`CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS "${target.constraint}" ON "${target.table}" (${columns})`,
			[],
		);
	} catch (error) {
		if (!isUniqueViolation(error)) throw error;
		console.warn(
			`[migrations] attach ${target.constraint}: a duplicate was written during round ${attempt} — removing it and rebuilding`,
		);
	}
	return removed;
}

/**
 * Stage 1: every duplicate row but the newest of its group, logged in full and
 * then deleted — a batch of groups per transaction, the whole group locked first.
 */
async function removeDuplicates(
	reserved: Reserved,
	target: AttachTarget,
	hooks: AttachHooks,
): Promise<number> {
	let removed = 0;
	for (;;) {
		const batch = await withLockRetry(
			() => inTransaction(reserved, (tx) => removeDuplicateBatch(tx, target, hooks)),
			`attach ${target.constraint} dedupe`,
		);
		if (batch.deleted === 0 && !batch.skippedGroups) return removed;
		if (batch.deleted > 0) await appendLogLines(hooks, [batchCommittedLine(target, batch)]);
		removed += batch.deleted;
		await hooks.afterBatch?.();
	}
}

/** One committed dedupe batch: its log id, the rows it deleted, whether a group was left for later. */
interface DedupeBatch {
	id: string;
	deleted: number;
	skippedGroups: boolean;
}

/** One dedupe transaction (see removeDuplicates). */
async function removeDuplicateBatch(
	tx: Reserved,
	target: AttachTarget,
	hooks: AttachHooks,
): Promise<DedupeBatch> {
	await tx.unsafe(`SET LOCAL lock_timeout = '${SWAP_LOCK_TIMEOUT}'`, []);
	const locked = await lockDuplicateGroups(tx, target);
	const rows = locked.filter((row) => row.id !== row.keep && keptRowLocked(locked, row.keep));
	const batch: DedupeBatch = {
		id: crypto.randomUUID(),
		deleted: 0,
		skippedGroups: rows.length < locked.filter((row) => row.id !== row.keep).length,
	};
	if (rows.length === 0) return batch;
	// THE LOG FIRST (owner ruling): a failed write throws here and the
	// transaction rolls back with nothing deleted.
	await appendLogLines(hooks, removedRowLines(target, rows, hooks, batch.id));
	const deleted = await tx.unsafe(
		`DELETE FROM "${target.table}" WHERE id IN (SELECT jsonb_array_elements_text($1::text::jsonb)::bigint)`,
		[encodeForJsonb(rows.map((row) => row.id))],
	);
	if (deleted.count !== rows.length) {
		throw new Error(
			`attach ${target.constraint}: deleted ${deleted.count} of ${rows.length} locked duplicate rows`,
		);
	}
	batch.deleted = rows.length;
	return batch;
}

/** A duplicate row and the id its group keeps. */
interface LockedRow {
	id: string;
	keep: string;
	row: string;
}

/**
 * Lock every row of up to DEDUPE_GROUP_BATCH duplicate groups — the kept row
 * too, so a concurrent delete cannot remove the survivor under the batch.
 * NULLs never collide under UNIQUE: such rows are no duplicates.
 */
async function lockDuplicateGroups(tx: Reserved, target: AttachTarget): Promise<LockedRow[]> {
	const columns = target.columns.map((column) => `"${column}"`).join(', ');
	const notNull = target.columns.map((column) => `"${column}" IS NOT NULL`).join(' AND ');
	return (await tx.unsafe(
		`WITH groups AS (
		   SELECT ${columns}, max(id) AS keep FROM "${target.table}"
		    WHERE ${notNull} GROUP BY ${columns} HAVING count(*) > 1 LIMIT $1)
		 SELECT d.id::text AS id, g.keep::text AS keep, row_to_json(d)::text AS row
		   FROM "${target.table}" d JOIN groups g USING (${columns})
		  ORDER BY d.id FOR UPDATE OF d`,
		[DEDUPE_GROUP_BATCH],
	)) as LockedRow[];
}

/** Is the group's kept row among the locked ones (not deleted since the group was read)? */
function keptRowLocked(locked: readonly LockedRow[], keep: string): boolean {
	return locked.some((row) => row.id === keep);
}

/** The batch's INTENT lines: a header, then every row to remove, in full. */
function removedRowLines(
	target: AttachTarget,
	rows: readonly LockedRow[],
	hooks: AttachHooks,
	batchId: string,
): string[] {
	const stamp = new Date().toISOString();
	return [
		`\n${stamp} online migration ${hooks.file ?? ''}: attaching ${target.constraint} — batch ${batchId}: removing ${rows.length} duplicate row(s) of ${target.table} (per (${target.columns.join(', ')}) the NEWEST row, highest id, is kept); each row in full (deleted only if a 'batch ${batchId} committed' line follows):`,
		...rows.map(
			(row) =>
				`${stamp} removing ${target.table} id ${row.id} (kept id ${row.keep}) batch ${batchId}: ${row.row}`,
		),
	];
}

/** The line that confirms a batch's delete COMMITTED. */
function batchCommittedLine(target: AttachTarget, batch: DedupeBatch): string {
	return `${new Date().toISOString()} batch ${batch.id} committed: ${batch.deleted} row(s) of ${target.table} deleted`;
}

/** Append lines to the update log, fsync'd — and its directory, when this call created the file. */
async function appendLogLines(hooks: AttachHooks, lines: readonly string[]): Promise<void> {
	const path = hooks.logPath ?? updateLogPath();
	const created = !(await fileExists(path));
	const handle = await open(path, 'a');
	try {
		await handle.write(`${lines.join('\n')}\n`);
		await handle.sync();
	} finally {
		await handle.close();
	}
	if (created) await syncDirectory(dirname(path));
}

/** Does `path` exist (a stat that fails = no)? */
async function fileExists(path: string): Promise<boolean> {
	try {
		await stat(path);
		return true;
	} catch {
		return false;
	}
}

/** fsync a directory, so a file created in it survives a crash. */
async function syncDirectory(dir: string): Promise<void> {
	const handle = await open(dir, 'r');
	try {
		await handle.sync();
	} finally {
		await handle.close();
	}
}

/** Stage 0: present with the expected definition → true; absent → false; another definition → refused. */
async function constraintPresent(reserved: Reserved, target: AttachTarget): Promise<boolean> {
	const rows = (await reserved.unsafe(
		`SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint
		  WHERE conrelid = to_regclass($1) AND conname = $2`,
		[`public.${target.table}`, target.constraint],
	)) as { def: string }[];
	if (rows.length === 0) return false;
	const expected = `UNIQUE (${target.columns.join(', ')})`;
	if (rows[0]?.def !== expected) {
		throw new Error(
			`attach ${target.constraint}: a constraint of that name exists as '${rows[0]?.def}', not '${expected}'`,
		);
	}
	return true;
}

/** The keep-newest policy reads the table's `id` (its insertion order): required. */
async function assertKeepColumn(reserved: Reserved, table: string): Promise<void> {
	const rows = (await reserved.unsafe(
		`SELECT 1 FROM pg_attribute WHERE attrelid = to_regclass($1) AND attname = 'id' AND NOT attisdropped`,
		[`public.${table}`],
	)) as unknown[];
	if (rows.length === 0) {
		throw new Error(
			`attach on ${table}: no such table, or no 'id' column to keep the newest row by`,
		);
	}
}

/** `true` valid, `false` present but INVALID, `null` absent. */
async function indexValidity(reserved: Reserved, name: string): Promise<boolean | null> {
	const rows = (await reserved.unsafe(
		`SELECT i.indisvalid AS valid FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
		  WHERE c.relname = $1 AND c.relnamespace = 'public'::regnamespace`,
		[name],
	)) as { valid: boolean }[];
	return rows.length === 0 ? null : rows[0]?.valid === true;
}

function assertIdentifiers(target: AttachTarget): void {
	for (const name of [target.table, target.constraint, ...target.columns]) {
		if (!IDENTIFIER.test(name)) throw new Error(`attach unique: bad identifier '${name}'`);
	}
	if (target.columns.length === 0) throw new Error('attach unique: no column');
}

function isUniqueViolation(error: unknown): boolean {
	const { errno, code } = (error ?? {}) as { errno?: unknown; code?: unknown };
	return errno === UNIQUE_VIOLATION || code === UNIQUE_VIOLATION;
}
