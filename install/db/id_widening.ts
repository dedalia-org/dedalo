/**
 * ONLINE ID WIDENING — an append-only log's `id integer` becomes `bigint`
 * without a table rewrite under ACCESS EXCLUSIVE (RC deep audit E9, owner
 * ruling 2026-12-11; the class: an append-only log whose int4 row id grows by
 * one per audited action).
 *
 * WHY. `matrix_time_machine.id`, `matrix_activity.id` and
 * `matrix_activity_diffusion.id` are `integer` fed by sequences with NO
 * MAXVALUE: past 2^31-1 every INSERT fails 22003 — every audited write (a TM
 * row is inside the save's transaction) is refused. `ALTER COLUMN … TYPE
 * bigint` rewrites the table and rebuilds every index under ACCESS EXCLUSIVE:
 * tens of minutes on a decade-scale time machine with every audited write
 * blocked. Rejected.
 *
 * THE STAGES (each idempotent; the whole procedure is re-entrant from any
 * point a crash or a shutdown leaves it in — the online runner records the
 * file only after it returns):
 *   1. ADD COLUMN IF NOT EXISTS `<col>_wide bigint` (metadata only) and a
 *      BEFORE INSERT trigger `NEW.<col>_wide := NEW.<col>` — from here every new
 *      row carries its twin;
 *   2. BACKFILL by primary-key range, `BACKFILL_BATCH` rows per statement, each
 *      its own transaction, up to the max id seen AFTER the trigger exists;
 *      progress logged; a re-run re-walks finished ranges cheaply (they update
 *      nothing);
 *   3. `CHECK (<col>_wide IS NOT NULL) NOT VALID`, then VALIDATE (SHARE UPDATE
 *      EXCLUSIVE: writes go on);
 *   4. every index whose key or predicate names the column gets a TWIN on the
 *      wide column, built CONCURRENTLY (the primary key's twin is UNIQUE);
 *   5. THE SWAP, one short transaction under `SWAP_LOCK_TIMEOUT` (retried on a
 *      lock timeout): drop the trigger, the primary key and the narrow column
 *      (its indexes go with it), SET NOT NULL (the validated check spares the
 *      scan), rename the wide column and the twins to the canonical names,
 *      restore the default, PRIMARY KEY USING INDEX, the sequence AS bigint
 *      OWNED BY the new column;
 *   6. ANALYZE.
 * A table whose column is already bigint (a fresh install from the seed, or a
 * finished run) answers at stage 0 and changes nothing.
 *
 * WHAT IT COSTS: the backfill rewrites every row version once (disk headroom
 * ≈ the table's size until autovacuum), the index twins are full builds; the
 * server serves throughout.
 *
 * LOCKS (RCZ-113 — three exclusive acquisitions per table, not one): stage 1
 * (ADD COLUMN, DROP/CREATE TRIGGER), stage 3's `ADD CONSTRAINT … NOT VALID` and
 * the stage-5 swap each take ACCESS EXCLUSIVE for catalogue work only, each
 * under `SWAP_LOCK_TIMEOUT` (5 s queued wait — readers and audited saves queue
 * behind it meanwhile) and retried up to 5 times with 1+2+4+8+16 s backoff;
 * stage 3's VALIDATE then holds SHARE UPDATE EXCLUSIVE (writes go on) for a full
 * scan. A stage that runs out of retries fails the online run; the runner
 * records nothing and the next boot resumes it from where it stopped.
 *
 * PREPARED STATEMENTS (RCZ-017): the swap changes the id's result type. Bun
 * re-prepares a stale pooled statement on its own, but inside a transaction a
 * stale statement answers 0A000 'cached plan must not change result type'. So
 * the swap recycles THIS process's pool generations at once, and every other
 * process on the database heals on its first 0A000 (postgres.ts POOL
 * GENERATIONS): at most one failed transaction per stale connection there.
 *
 * WHO RUNS IT: the online runner (migrate.ts), for a
 * `SELECT dedalo_widen_id_column('<table>', '<column>')` directive
 * (online_migration.ts — closed to WIDEN_ID_TARGETS): the three directives of
 * migrations/0019_log_ids_bigint_online.sql (7.0.0, owner seal ruling
 * 2026-12-13); a fresh install's seed is already bigint.
 *
 * (!) The column moves to the END of the table on a migrated install (a fresh
 * one holds it first). No reader may depend on a log table's column order.
 *
 * Gate: test/unit/id_widening_native.test.ts (a scratch log table on the
 * marked suite DB: rows, ids, index names and definitions identical, the type
 * bigint, an id past 2^31 inserted; rows written during the backfill carry
 * their twin; a re-run is a no-op; a run stopped between stages resumes).
 */
import { recyclePoolConnections, type sql as SqlClient } from '../../src/core/db/postgres.ts';

type Reserved = typeof SqlClient;

/** Rows per backfill statement (one transaction each). */
export const BACKFILL_BATCH = 20_000;

/** The swap's lock wait, and the delays between its retries. */
export const SWAP_LOCK_TIMEOUT = '5s';
const SWAP_RETRY_DELAYS_MS: readonly number[] = [1_000, 2_000, 4_000, 8_000, 16_000];

const IDENTIFIER = /^[a-z_][a-z0-9_]*$/;
const LOCK_NOT_AVAILABLE = '55P03';

/** The column being widened, and the names derived from it. */
export interface WideningTarget {
	table: string;
	column: string;
}

/** Hooks a gate uses to act BETWEEN stages (never set by the engine). */
export interface WideningHooks {
	/** Called after each backfill batch with the next range start. */
	afterBatch?: (nextId: number) => Promise<void> | void;
	/** Return true to stop before the swap (a crash's shape). */
	stopBeforeSwap?: () => boolean;
}

export type WideningOutcome = 'already_wide' | 'widened' | 'stopped_before_swap';

/** Names every stage uses, derived once. */
function namesOf(target: WideningTarget) {
	const { table, column } = target;
	for (const name of [table, column]) {
		if (!IDENTIFIER.test(name)) throw new Error(`id widening: bad identifier '${name}'`);
	}
	return {
		wide: `${column}_wide`,
		trigger: `${table}_${column}_wide_sync`,
		func: `dedalo_${table}_${column}_wide_sync`,
		check: `${table}_${column}_wide_not_null`,
		pkeyTwin: `${table}_${column}_wide_key`,
	};
}

/**
 * Widen `target` on the reserved connection (the online runner's: outside any
 * transaction, statement_timeout 0). Idempotent and re-entrant.
 */
export async function widenIdColumn(
	reserved: Reserved,
	target: WideningTarget,
	hooks: WideningHooks = {},
): Promise<WideningOutcome> {
	const names = namesOf(target);
	if ((await columnType(reserved, target.table, target.column)) === 'bigint') {
		return 'already_wide';
	}
	await installTwinColumn(reserved, target, names);
	await backfill(reserved, target, names.wide, hooks);
	await validateNotNull(reserved, target.table, names);
	const twins = await buildIndexTwins(reserved, target, names);
	if (hooks.stopBeforeSwap?.() === true) return 'stopped_before_swap';
	await withLockRetry(() => swap(reserved, target, names, twins));
	// The id's RESULT type changed (int4 → int8): every statement this process's
	// pools prepared over it would answer 0A000 inside a transaction — a fresh
	// pool generation carries none (postgres.ts POOL GENERATIONS, RCZ-017).
	recyclePoolConnections(`${target.table}.${target.column} widened to bigint`);
	await reserved.unsafe(`ANALYZE "${target.table}"`, []);
	return 'widened';
}

/** The column's SQL type name (`integer`, `bigint`), or null when absent. */
export async function columnType(
	reserved: Reserved,
	table: string,
	column: string,
): Promise<string | null> {
	const rows = (await reserved.unsafe(
		`SELECT format_type(a.atttypid, a.atttypmod) AS type
		   FROM pg_attribute a
		  WHERE a.attrelid = to_regclass($1) AND a.attname = $2 AND NOT a.attisdropped`,
		[`public.${table}`, column],
	)) as { type: string }[];
	return rows[0]?.type ?? null;
}

type Names = ReturnType<typeof namesOf>;

/** Stage 1: the twin column and its insert trigger (short catalogue locks, retried). */
async function installTwinColumn(reserved: Reserved, target: WideningTarget, names: Names) {
	const { table, column } = target;
	await reserved.unsafe(
		`CREATE OR REPLACE FUNCTION "${names.func}"() RETURNS trigger LANGUAGE plpgsql AS $$
		 BEGIN NEW."${names.wide}" := NEW."${column}"; RETURN NEW; END $$`,
		[],
	);
	await withLockRetry(() =>
		inTransaction(reserved, async (tx) => {
			await tx.unsafe(`SET LOCAL lock_timeout = '${SWAP_LOCK_TIMEOUT}'`, []);
			await tx.unsafe(`ALTER TABLE "${table}" ADD COLUMN IF NOT EXISTS "${names.wide}" bigint`, []);
			await tx.unsafe(`DROP TRIGGER IF EXISTS "${names.trigger}" ON "${table}"`, []);
			await tx.unsafe(
				`CREATE TRIGGER "${names.trigger}" BEFORE INSERT ON "${table}"
				 FOR EACH ROW EXECUTE FUNCTION "${names.func}"()`,
				[],
			);
		}),
	);
}

/** Stage 2: every row's twin, by primary-key range, a batch per transaction. */
async function backfill(
	reserved: Reserved,
	target: WideningTarget,
	wide: string,
	hooks: WideningHooks,
) {
	const { table, column } = target;
	const [bounds] = (await reserved.unsafe(
		`SELECT min("${column}")::bigint AS lo, max("${column}")::bigint AS hi FROM "${table}"`,
		[],
	)) as { lo: string | null; hi: string | null }[];
	if (bounds?.lo == null || bounds.hi == null) return;
	const hi = Number(bounds.hi);
	let filled = 0;
	for (let start = Number(bounds.lo); start <= hi; start += BACKFILL_BATCH) {
		const result = await reserved.unsafe(
			`UPDATE "${table}" SET "${wide}" = "${column}"
			  WHERE "${column}" >= $1 AND "${column}" < $2 AND "${wide}" IS NULL`,
			[start, start + BACKFILL_BATCH],
		);
		filled += result.count ?? 0;
		if ((start - Number(bounds.lo)) % (BACKFILL_BATCH * 50) === 0) {
			console.log(
				`[migrations] ${table}.${column} widening: backfill at ${start} of ${hi} (${filled} filled)`,
			);
		}
		await hooks.afterBatch?.(start + BACKFILL_BATCH);
	}
}

/** Stage 3: the NOT NULL proof, validated without blocking writes. */
async function validateNotNull(reserved: Reserved, table: string, names: Names) {
	const [existing] = (await reserved.unsafe(
		`SELECT convalidated AS valid FROM pg_constraint WHERE conrelid = to_regclass($1) AND conname = $2`,
		[`public.${table}`, names.check],
	)) as { valid: boolean }[];
	if (existing === undefined) {
		await withLockRetry(() =>
			inTransaction(reserved, async (tx) => {
				await tx.unsafe(`SET LOCAL lock_timeout = '${SWAP_LOCK_TIMEOUT}'`, []);
				await tx.unsafe(
					`ALTER TABLE "${table}" ADD CONSTRAINT "${names.check}" CHECK ("${names.wide}" IS NOT NULL) NOT VALID`,
					[],
				);
			}),
		);
	}
	if (existing?.valid !== true) {
		await reserved.unsafe(`ALTER TABLE "${table}" VALIDATE CONSTRAINT "${names.check}"`, []);
	}
}

/** One narrow index and the twin that replaces it at the swap. */
export interface IndexTwin {
	/** The canonical (narrow) index name — the twin takes it at the swap. */
	name: string;
	twin: string;
	primary: boolean;
}

/**
 * Stage 4: a twin of every index that names the column (key or predicate),
 * built CONCURRENTLY; an INVALID leftover of a killed build is dropped first.
 * The definition is the narrow index's own (pg_get_indexdef) with the bare
 * identifier `<col>` replaced by the wide column — a quoted literal ('id') and
 * a longer identifier (section_id) are not the column and are kept.
 */
async function buildIndexTwins(
	reserved: Reserved,
	target: WideningTarget,
	names: Names,
): Promise<IndexTwin[]> {
	const twins: IndexTwin[] = [];
	for (const index of await indexesNaming(reserved, target)) {
		const twin = index.primary ? names.pkeyTwin : `${index.name}_wide`;
		const definition = index.primary
			? `CREATE UNIQUE INDEX CONCURRENTLY "${twin}" ON "${target.table}" ("${names.wide}")`
			: twinDefinition(index.definition, index.name, twin, target.column, names.wide);
		await buildConcurrently(reserved, twin, definition);
		twins.push({ name: index.name, twin, primary: index.primary });
	}
	return twins;
}

/** The narrow indexes naming the column (twins excluded), with their definitions. */
async function indexesNaming(reserved: Reserved, target: WideningTarget) {
	const rows = (await reserved.unsafe(
		`SELECT c.relname AS name, pg_get_indexdef(i.indexrelid) AS definition, i.indisprimary AS primary
		   FROM pg_index i
		   JOIN pg_class c ON c.oid = i.indexrelid
		  WHERE i.indrelid = to_regclass($1)
		    AND EXISTS (SELECT 1 FROM pg_attribute a
		                 WHERE a.attrelid = i.indrelid AND a.attname = $2
		                   AND (a.attnum = ANY (i.indkey) OR pg_get_expr(i.indpred, i.indrelid) ~ ('(^|[^a-z0-9_''"])' || $2 || '($|[^a-z0-9_''"])')))
		  ORDER BY c.relname`,
		[`public.${target.table}`, target.column],
	)) as { name: string; definition: string; primary: boolean }[];
	return rows;
}

/** A narrow index's definition rewritten onto the wide column, CONCURRENTLY, under the twin's name. */
export function twinDefinition(
	definition: string,
	name: string,
	twin: string,
	column: string,
	wide: string,
): string {
	const head = /^CREATE (UNIQUE )?INDEX (\S+) ON /.exec(definition);
	if (head === null || head[2] !== name) {
		throw new Error(`id widening: unexpected index definition for ${name}: ${definition}`);
	}
	const rest = definition.slice(head[0].length);
	const bare = new RegExp(`(?<![A-Za-z0-9_'"])${column}(?![A-Za-z0-9_'"])`, 'g');
	return `CREATE ${head[1] ?? ''}INDEX CONCURRENTLY "${twin}" ON ${rest.replace(bare, `"${wide}"`)}`;
}

/** Build one index CONCURRENTLY; a VALID twin is kept, an INVALID one rebuilt. */
async function buildConcurrently(reserved: Reserved, name: string, definition: string) {
	const [state] = (await reserved.unsafe(
		`SELECT i.indisvalid AS valid FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
		  WHERE c.relname = $1 AND c.relnamespace = 'public'::regnamespace`,
		[name],
	)) as { valid: boolean }[];
	if (state?.valid === true) return;
	if (state !== undefined) await reserved.unsafe(`DROP INDEX CONCURRENTLY IF EXISTS "${name}"`, []);
	await reserved.unsafe(definition, []);
}

/** What the swap must carry from the narrow column to the wide one. */
interface NarrowState {
	defaultExpr: string | null;
	sequence: string | null;
	pkey: string | null;
}

/** Stage 5: the swap — catalogue work only, one transaction. */
async function swap(
	reserved: Reserved,
	target: WideningTarget,
	names: Names,
	twins: readonly IndexTwin[],
) {
	await inTransaction(reserved, async (tx) => {
		await tx.unsafe(`SET LOCAL lock_timeout = '${SWAP_LOCK_TIMEOUT}'`, []);
		await tx.unsafe(`LOCK TABLE "${target.table}" IN ACCESS EXCLUSIVE MODE`, []);
		const state = await narrowState(tx, target);
		await dropNarrow(tx, target, names, state);
		await promoteWide(tx, target, names, state, twins);
	});
}

/** The narrow column's default, owned sequence and the table's primary key. */
async function narrowState(tx: Reserved, target: WideningTarget): Promise<NarrowState> {
	const [row] = (await tx.unsafe(
		`SELECT pg_get_expr(d.adbin, d.adrelid) AS default_expr,
		        pg_get_serial_sequence($1, $2) AS sequence,
		        (SELECT conname FROM pg_constraint WHERE conrelid = to_regclass($1) AND contype = 'p') AS pkey
		   FROM pg_attribute a
		   LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
		  WHERE a.attrelid = to_regclass($1) AND a.attname = $2 AND NOT a.attisdropped`,
		[`public.${target.table}`, target.column],
	)) as { default_expr: string | null; sequence: string | null; pkey: string | null }[];
	return {
		defaultExpr: row?.default_expr ?? null,
		sequence: row?.sequence ?? null,
		pkey: row?.pkey ?? null,
	};
}

/** The trigger, the primary key, the check and the narrow column (its indexes with it) go. */
async function dropNarrow(tx: Reserved, target: WideningTarget, names: Names, state: NarrowState) {
	const { table, column } = target;
	await tx.unsafe(`DROP TRIGGER IF EXISTS "${names.trigger}" ON "${table}"`, []);
	await tx.unsafe(`DROP FUNCTION IF EXISTS "${names.func}"()`, []);
	if (state.pkey !== null)
		await tx.unsafe(`ALTER TABLE "${table}" DROP CONSTRAINT "${state.pkey}"`, []);
	// the validated check spares SET NOT NULL its scan
	await tx.unsafe(`ALTER TABLE "${table}" ALTER COLUMN "${names.wide}" SET NOT NULL`, []);
	await tx.unsafe(`ALTER TABLE "${table}" DROP CONSTRAINT "${names.check}"`, []);
	// a sequence OWNED BY the narrow column would be dropped with it
	if (state.sequence !== null)
		await tx.unsafe(`ALTER SEQUENCE ${state.sequence} OWNED BY NONE`, []);
	await tx.unsafe(`ALTER TABLE "${table}" DROP COLUMN "${column}"`, []);
}

/** The wide column takes the narrow one's name, default, keys, index names and sequence. */
async function promoteWide(
	tx: Reserved,
	target: WideningTarget,
	names: Names,
	state: NarrowState,
	twins: readonly IndexTwin[],
) {
	const { table, column } = target;
	await tx.unsafe(`ALTER TABLE "${table}" RENAME COLUMN "${names.wide}" TO "${column}"`, []);
	await canonicalNotNullName(tx, target);
	if (state.defaultExpr !== null) {
		await tx.unsafe(
			`ALTER TABLE "${table}" ALTER COLUMN "${column}" SET DEFAULT ${state.defaultExpr}`,
			[],
		);
	}
	for (const twin of twins) {
		await tx.unsafe(
			twin.primary
				? `ALTER TABLE "${table}" ADD CONSTRAINT "${twin.name}" PRIMARY KEY USING INDEX "${twin.twin}"`
				: `ALTER INDEX "${twin.twin}" RENAME TO "${twin.name}"`,
			[],
		);
	}
	if (state.sequence !== null) {
		await tx.unsafe(
			`ALTER SEQUENCE ${state.sequence} AS bigint OWNED BY "${table}"."${column}"`,
			[],
		);
	}
}

/**
 * PostgreSQL 18 records a column's NOT NULL as a NAMED constraint, named after the
 * column it was set on: the twin's (`<table>_<column>_wide_not_null`, with a
 * numeric suffix when the stage-3 check still held that name). A column renamed
 * keeps it, so a widened table would differ from a fresh install's
 * (`<table>_<column>_not_null`) — the seed≡migrated gate's finding. Renamed to
 * the canonical name; before 18 there is no such row and this is a no-op.
 */
async function canonicalNotNullName(tx: Reserved, target: WideningTarget): Promise<void> {
	const canonical = `${target.table}_${target.column}_not_null`;
	const rows = (await tx.unsafe(
		`SELECT c.conname
		   FROM pg_constraint c
		   JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = c.conkey[1]
		  WHERE c.conrelid = to_regclass($1) AND c.contype = 'n' AND a.attname = $2`,
		[`public.${target.table}`, target.column],
	)) as { conname: string }[];
	const current = rows[0]?.conname;
	if (current === undefined || current === canonical) return;
	await tx.unsafe(
		`ALTER TABLE "${target.table}" RENAME CONSTRAINT "${current}" TO "${canonical}"`,
		[],
	);
}

/** `work` in one explicit transaction on the reserved connection (ROLLBACK on any failure). */
export async function inTransaction<T>(
	reserved: Reserved,
	work: (tx: Reserved) => Promise<T>,
): Promise<T> {
	await reserved.unsafe('BEGIN', []);
	try {
		const result = await work(reserved);
		await reserved.unsafe('COMMIT', []);
		return result;
	} catch (error) {
		await reserved.unsafe('ROLLBACK', []).catch(() => undefined);
		throw error;
	}
}

/** True for a lock-wait timeout (SQLSTATE 55P03), however the driver carries it. */
function isLockTimeout(error: unknown): boolean {
	const { errno, code } = (error ?? {}) as { errno?: unknown; code?: unknown };
	return errno === LOCK_NOT_AVAILABLE || code === LOCK_NOT_AVAILABLE;
}

/**
 * Run `step`, retrying on a lock timeout (55P03) after a backoff; the last
 * failure propagates. Shared with the empty + attach (empty_attach_unique.ts).
 */
export async function withLockRetry<T>(step: () => Promise<T>, label = 'id widening'): Promise<T> {
	for (const delay of SWAP_RETRY_DELAYS_MS) {
		try {
			return await step();
		} catch (error) {
			if (!isLockTimeout(error)) throw error;
			console.warn(`[migrations] ${label}: lock wait timed out, retrying in ${delay}ms`);
			await Bun.sleep(delay);
		}
	}
	return step();
}
