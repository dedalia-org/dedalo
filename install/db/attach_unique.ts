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
 *      log (`update.log`, fsync'd), and only then deleted, in the same
 *      transaction as the row locks that froze it: a log write that fails rolls
 *      the batch back and nothing is deleted;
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
import { open } from 'node:fs/promises';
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
 * then deleted — a batch of groups per transaction, the rows locked first.
 */
async function removeDuplicates(
	reserved: Reserved,
	target: AttachTarget,
	hooks: AttachHooks,
): Promise<number> {
	const columns = target.columns.map((column) => `"${column}"`).join(', ');
	const notNull = target.columns.map((column) => `"${column}" IS NOT NULL`).join(' AND ');
	let removed = 0;
	for (;;) {
		let batch = 0;
		await inTransaction(reserved, async (tx) => {
			// NULLs never collide under UNIQUE: such rows are no duplicates.
			const rows = (await tx.unsafe(
				`WITH groups AS (
				   SELECT ${columns}, max(id) AS keep FROM "${target.table}"
				    WHERE ${notNull} GROUP BY ${columns} HAVING count(*) > 1 LIMIT $1)
				 SELECT d.id::text AS id, g.keep::text AS keep, row_to_json(d)::text AS row
				   FROM "${target.table}" d JOIN groups g USING (${columns})
				  WHERE d.id <> g.keep ORDER BY d.id FOR UPDATE OF d`,
				[DEDUPE_GROUP_BATCH],
			)) as { id: string; keep: string; row: string }[];
			if (rows.length === 0) return;
			// THE LOG FIRST (owner ruling): a failed write throws here and the
			// transaction rolls back with nothing deleted.
			await appendRemovedRows(target, rows, hooks);
			const deleted = await tx.unsafe(
				`DELETE FROM "${target.table}" WHERE id IN (SELECT jsonb_array_elements_text($1::text::jsonb)::bigint)`,
				[encodeForJsonb(rows.map((row) => row.id))],
			);
			if (deleted.count !== rows.length) {
				throw new Error(
					`attach ${target.constraint}: deleted ${deleted.count} of ${rows.length} locked duplicate rows`,
				);
			}
			batch = rows.length;
		});
		if (batch === 0) return removed;
		removed += batch;
	}
}

/** The removed rows, in full, appended to the update log and fsync'd. */
async function appendRemovedRows(
	target: AttachTarget,
	rows: readonly { id: string; keep: string; row: string }[],
	hooks: AttachHooks,
): Promise<void> {
	const stamp = new Date().toISOString();
	const lines = [
		`\n${stamp} online migration ${hooks.file ?? ''}: attaching ${target.constraint} — removing ${rows.length} duplicate row(s) of ${target.table} (per (${target.columns.join(', ')}) the NEWEST row, highest id, is kept); each removed row in full:`,
		...rows.map(
			(row) => `${stamp} removed ${target.table} id ${row.id} (kept id ${row.keep}): ${row.row}`,
		),
	];
	const handle = await open(hooks.logPath ?? updateLogPath(), 'a');
	try {
		await handle.write(`${lines.join('\n')}\n`);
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
