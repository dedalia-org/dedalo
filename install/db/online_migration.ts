/**
 * ONLINE MIGRATIONS — the grammar of a migration that runs AFTER the listener
 * binds (2026-09-27; runner: migrate.ts `runOnlineMigrations`).
 *
 * WHY A SECOND CLASS. The boot runner (`runMigrations`) is awaited in
 * startServer BEFORE `Bun.serve` binds the socket, and a migration's run is
 * unbounded (statement_timeout = 0). A full-heap `CREATE INDEX` on the time
 * machine (29M rows on a large install: the seq scan alone 4.5-12 s, plus the
 * sort) therefore kept the socket closed for minutes — and the systemd
 * watchdog (deploy/dedalo-ts-watchdog.sh, a 30 s /health probe with no boot
 * grace) read the missing socket as dead: with an update pending it ROLLED THE
 * UPDATE BACK mid-build (the index transaction rolled back with it, so every
 * retry repeated it — the release could never land); with none it restarted
 * the server into the same unrecorded build, forever.
 *
 * An index that only makes readers FASTER (every reader is correct without it)
 * has no reason to hold the listener. Such a file is tagged ONLINE and runs in
 * the background once the server serves: `CREATE INDEX CONCURRENTLY` (no write
 * lock on the live table; outside any transaction, which CONCURRENTLY requires),
 * then `ANALYZE`. A build that dies (a restart mid-build) leaves an INVALID
 * index, which `IF NOT EXISTS` would silently keep forever — the runner drops
 * such a leftover before it retries, and records the file only once every
 * index it names is VALID.
 *
 * THE GRAMMAR (closed — anything else is refused, at run time and by
 * migration_shared_row_tripwire): after `--` comments are stripped, the file is
 * `;`-separated statements, each either
 *   - `CREATE [UNIQUE] INDEX CONCURRENTLY IF NOT EXISTS <name> ON …`, or
 *   - `ANALYZE …`, or
 *   - `SELECT dedalo_widen_id_column('<table>', '<column>')` — an ID WIDENING
 *     (E9, 2026-12-13): an append-only log's `integer` row id becomes `bigint`
 *     online (install/db/id_widening.ts: twin column + trigger, batched
 *     backfill, validated NOT NULL, CONCURRENT index twins, one short catalogue
 *     swap). A DIRECTIVE, never sent to Postgres (no such function exists:
 *     psql running the file fails loudly), and closed to WIDEN_ID_TARGETS.
 *     It writes rows — each row's own id into its twin column, meaning unchanged.
 *   - `SELECT dedalo_attach_unique_constraint('<table>', '<constraint>')` — a
 *     declared UNIQUE constraint ATTACHED online (RCZ-080, owner ruling
 *     2026-12-17; install/db/attach_unique.ts: duplicates removed — the newest
 *     row kept, every removed row written in full to the update log first —,
 *     the index built CONCURRENTLY, then `ADD CONSTRAINT … UNIQUE USING
 *     INDEX`). A DIRECTIVE, never sent to Postgres, closed to
 *     ATTACH_UNIQUE_TARGETS — which also names the columns (the file names none).
 *     The one online statement that DELETES rows, and only duplicates of a
 *     declared record address.
 * No transaction control, no `SET` (the runner sets the session bounds on its
 * reserved connection), nothing else that writes a row.
 *
 * PURE: no DB import, so the hermetic tripwire can read it.
 */

/** The tag an online migration file carries (verbatim, a `--` comment). */
export const ONLINE_MIGRATION_TAG = '-- ONLINE MIGRATION:';

/** One statement of an online migration. */
export type OnlineStatement =
	| { kind: 'create_index'; indexName: string; sql: string }
	| { kind: 'analyze'; sql: string }
	| { kind: 'widen_id'; table: string; column: string; sql: string }
	| {
			kind: 'attach_unique';
			table: string;
			constraint: string;
			columns: readonly string[];
			sql: string;
	  };

/**
 * The columns an ID WIDENING may name — the append-only logs whose row id
 * grows by one per audited action (E9). Closed: a record table's `section_id`
 * is a record address, not a log row id, and is not this class.
 */
export const WIDEN_ID_TARGETS: readonly string[] = Object.freeze([
	'matrix_time_machine.id',
	'matrix_activity.id',
	'matrix_activity_diffusion.id',
]);

/**
 * The constraints an ONLINE ATTACH may name, `<table>.<constraint>` → its
 * columns — exactly the ar_constraint expansion (db_pg_definitions.json
 * `all_matrix_constraint_section_id_section_tipo_key`) for a table whose
 * shipped schema lacked it (RCZ-080). Closed: anything else is refused.
 */
export const ATTACH_UNIQUE_TARGETS: Readonly<Record<string, readonly string[]>> = Object.freeze({
	'matrix_activity_diffusion.matrix_activity_diffusion_section_id_section_tipo_key': Object.freeze([
		'section_id',
		'section_tipo',
	]),
});

const ATTACH_UNIQUE =
	/^SELECT\s+dedalo_attach_unique_constraint\(\s*'([a-z_][a-z0-9_]*)'\s*,\s*'([a-z_][a-z0-9_]*)'\s*\)$/i;

const WIDEN_ID =
	/^SELECT\s+dedalo_widen_id_column\(\s*'([a-z_][a-z0-9_]*)'\s*,\s*'([a-z_][a-z0-9_]*)'\s*\)$/i;

const CREATE_INDEX_CONCURRENTLY =
	/^CREATE\s+(?:UNIQUE\s+)?INDEX\s+CONCURRENTLY\s+IF\s+NOT\s+EXISTS\s+([a-z_][a-z0-9_]*)\s+ON\s+/i;
const ANALYZE = /^ANALYZE\b/i;

/** Whether a migration file's text declares it ONLINE. */
export function isOnlineMigration(content: string): boolean {
	return content.includes(ONLINE_MIGRATION_TAG);
}

/** The text with `--` line comments removed. */
export function stripSqlComments(content: string): string {
	return content.replace(/--[^\n]*/g, '');
}

/**
 * The statements of an online migration, in order. Throws on any statement
 * outside the grammar (see the header) and on a file with none.
 */
export function parseOnlineMigration(file: string, content: string): OnlineStatement[] {
	const statements: OnlineStatement[] = [];
	for (const raw of stripSqlComments(content).split(';')) {
		const text = raw.trim();
		if (text !== '') statements.push(parseOnlineStatement(file, text));
	}
	if (statements.length === 0) throw new Error(`online migration ${file}: no statement`);
	return statements;
}

/** One statement of the closed grammar, or a refusal naming it. */
function parseOnlineStatement(file: string, text: string): OnlineStatement {
	const widen = WIDEN_ID.exec(text);
	if (widen !== null) return widenStatement(file, widen[1] as string, widen[2] as string, text);
	const attach = ATTACH_UNIQUE.exec(text);
	if (attach !== null) return attachStatement(file, attach[1] as string, attach[2] as string, text);
	const index = CREATE_INDEX_CONCURRENTLY.exec(text);
	if (index !== null) return { kind: 'create_index', indexName: index[1] as string, sql: text };
	if (ANALYZE.test(text)) return { kind: 'analyze', sql: text };
	throw new Error(
		`online migration ${file}: statement outside the grammar (CREATE INDEX CONCURRENTLY IF NOT EXISTS | ANALYZE | SELECT dedalo_widen_id_column | SELECT dedalo_attach_unique_constraint): ${text.slice(0, 120)}`,
	);
}

/** A widening directive, refused unless it names a WIDEN_ID_TARGETS column. */
function widenStatement(
	file: string,
	table: string,
	column: string,
	text: string,
): OnlineStatement {
	if (!WIDEN_ID_TARGETS.includes(`${table}.${column}`)) {
		throw new Error(
			`online migration ${file}: ${table}.${column} is not an append-only log id (WIDEN_ID_TARGETS)`,
		);
	}
	return { kind: 'widen_id', table, column, sql: text };
}

/** An attach directive, refused unless it names an ATTACH_UNIQUE_TARGETS constraint. */
function attachStatement(
	file: string,
	table: string,
	constraint: string,
	text: string,
): OnlineStatement {
	const columns = ATTACH_UNIQUE_TARGETS[`${table}.${constraint}`];
	if (columns === undefined) {
		throw new Error(
			`online migration ${file}: ${table}.${constraint} is not a declared online attach (ATTACH_UNIQUE_TARGETS)`,
		);
	}
	return { kind: 'attach_unique', table, constraint, columns, sql: text };
}
