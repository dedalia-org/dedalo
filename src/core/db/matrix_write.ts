/**
 * Matrix write path — mirrors the PHP upsert contract byte-compatibly.
 *
 * PHP reference: class.matrix_db_manager.php update():
 *   1. UPDATE <table> SET col=$n... WHERE section_id=$1 AND section_tipo=$2
 *   2. if 0 rows affected → INSERT the same columns (upsert-by-update).
 *   Values are bound as JSON TEXT parameters; Postgres parses them to jsonb.
 *   Table and column names are allowlist-validated identifiers.
 *
 * This module reproduces exactly that, with every JSON value forced through
 * json_codec (the byte-compat chokepoint): callers hand either a JS value
 * (encoded via encodeForJsonb) or a RawJsonText (lossless passthrough of an
 * unmodified column). SQL NULL is expressed as null.
 *
 * TIME MACHINE: in PHP, component saves also append an audit row to
 * matrix_time_machine (tm_db_manager). That belongs to the section_record
 * save pipeline (Phase 6); the hook contract lives in time_machine.ts as
 * TimeMachineWriteHook so this layer stays free of business logic.
 *
 * BUN GOTCHA (discovered 2026-07-01 on Bun 1.3.9; re-probed on 1.4.0
 * 2026-08-25 and STILL PRESENT — the Rust rewrite did not change it, so this
 * is a live trap, not a historical note): when a parameter's inferred
 * type is jsonb, Bun's SQL client JSON-ENCODES the JS value itself — a
 * pre-encoded JSON string arrives DOUBLE-encoded (a jsonb string!). We
 * therefore bind every jsonb value as $n::text::jsonb: the param is typed
 * text (sent verbatim), and Postgres parses it — keeping json_codec, not Bun,
 * in charge of the byte-compat semantics. Verified canonical-text-identical
 * against real rows.
 */

import { EXPLICIT_ID_CEILING, INT4_MAX, INT4_MIN } from '../concepts/section_id.ts';
import { DedaloError } from '../errors/dedalo_error.ts';
import { assertNotReadOnlyRequest } from '../security/read_only_scope.ts';
import {
	type PruneBatchOptions,
	type PruneBatchOutcome,
	type PruneCursor,
	type PruneStepResult,
	type PruneStepRow,
	pruneInBatches,
	pruneStepResult,
} from './batched_prune.ts';
import { sessionWallClockCutoff } from './db_timestamp.ts';
import { asRawJsonText, encodeForJsonb, type RawJsonText } from './json_codec.ts';
import {
	assertMatrixTable,
	CAPABILITY_GUARDED_MATRIX_TABLES,
	MATRIX_JSONB_COLUMNS,
	type MatrixJsonbColumn,
	type MatrixTableName,
} from './matrix.ts';
import { isInTransaction, sql } from './postgres.ts';
import { ensureRecordGenerationTable } from './record_generation.ts';

/**
 * The EXPLICIT ordered column list of a standard matrix table, exactly as PHP
 * matrix_db_manager::get_columns_name() (array_keys of the $columns allowlist,
 * class.matrix_db_manager.php:80-94) returns it. Consumed by the ontology
 * data-IO psql `\copy` export (core/ontology/data_io.ts): listing columns
 * explicitly — instead of SELECT * — keeps the COPY file schema-stable if new
 * columns are ever added to the tables, and keeps TS export files
 * column-order-identical to PHP-produced ones. Pinned as a literal on purpose:
 * do NOT derive it from MATRIX_JSONB_COLUMNS.
 */
export const MATRIX_COPY_COLUMNS: readonly string[] = [
	'section_id',
	'section_tipo',
	'data',
	'relation',
	'string',
	'date',
	'iri',
	'geo',
	'number',
	'media',
	'misc',
	'relation_search',
	'meta',
];

/**
 * One column's new content: a JS value to encode, a RawJsonText to pass
 * through untouched, or null for SQL NULL.
 */
export type MatrixColumnWrite = unknown | RawJsonText | null;

/** Values keyed by jsonb column name (only allowlisted columns accepted). */
export type MatrixWriteValues = Partial<Record<MatrixJsonbColumn, MatrixColumnWrite>>;

/**
 * Resolve one MatrixColumnWrite into the SQL parameter to bind.
 *
 * The RawJsonText brand is compile-time only (a runtime string is just a
 * string, and a bare string is ALSO a legal jsonb value — encoded as "..."),
 * so raw passthrough must be requested explicitly per call via
 * options.rawTextPassthrough. With it on, string values are bound verbatim;
 * with it off (default), every value — strings included — goes through the
 * codec.
 */
function toBoundParameter(value: MatrixColumnWrite, treatStringsAsRaw: boolean): string | null {
	if (value === null) {
		return null;
	}
	if (treatStringsAsRaw && typeof value === 'string') {
		return value;
	}
	return encodeForJsonb(value);
}

/**
 * CAPABILITY-GUARDED TABLES (RCD-24 fourth review, 2026-11-28). A table with ONE
 * writer module is enforced HERE, at run time, not by scanning source for who
 * names it (four review rounds showed a static census never converges: barrel
 * re-exports, `export *`, `await import()`, a computed name…). Every door of this
 * module that takes a table name refuses a guarded table unless the call carries
 * the table's CAPABILITY — a `Symbol` its owning module declares, keeps
 * unexported, and registers ONCE at load (`registerTableWriteCapability`). A
 * Symbol is unique by identity, so `Symbol('same description')` is not it; a
 * second registration is refused, so a module that registered first would make
 * the owner fail to load — loudly, never a silent second writer. Before the owner
 * loads, nothing is registered and every guarded call is refused (fail closed).
 * Raw DML on the table outside the writer homes stays sql_confinement T2's.
 */
const CAPABILITY_GUARDED_TABLES = CAPABILITY_GUARDED_MATRIX_TABLES;

/** The registered capability of matrix_pending_task (the ONE guarded table today). */
let pendingTaskWriteCapability: symbol | undefined;

/**
 * Register a guarded table's capability — called ONCE, by its owning module, at
 * load. A table that is not guarded, a value that is not a Symbol, or a second
 * registration is refused (internal.invariant).
 */
export function registerTableWriteCapability(tableName: string, capability: symbol): void {
	const owner = CAPABILITY_GUARDED_TABLES[tableName];
	if (owner === undefined || typeof capability !== 'symbol') {
		throw new DedaloError('internal.invariant', {
			message: `registerTableWriteCapability: '${tableName}' is not a capability-guarded table (or the capability is not a Symbol)`,
			coordinates: { table: tableName },
		});
	}
	if (pendingTaskWriteCapability !== undefined) {
		throw new DedaloError('internal.invariant', {
			message: `registerTableWriteCapability: '${tableName}' already has its capability — only ${owner} registers it, once`,
			coordinates: { table: tableName, owner },
		});
	}
	pendingTaskWriteCapability = capability;
}

/**
 * The table gate of every door: the allowlist (assertMatrixTable), then — for a
 * capability-guarded table — the registered capability, by identity. A call
 * without it is refused naming the owning module; nothing is written.
 */
function assertWritableTable(
	tableName: string,
	door: string,
	capability?: symbol,
): asserts tableName is MatrixTableName {
	assertMatrixTable(tableName);
	const owner = CAPABILITY_GUARDED_TABLES[tableName];
	if (owner === undefined) return;
	if (pendingTaskWriteCapability !== undefined && capability === pendingTaskWriteCapability) return;
	throw new DedaloError('internal.invariant', {
		message: `${door}: '${tableName}' is written only through ${owner} — this call carries no capability for it`,
		coordinates: { table: tableName, door, owner },
	});
}

/** Options for updateMatrixRecord. */
export interface MatrixWriteOptions {
	/**
	 * When true, string values in `values` are treated as RawJsonText
	 * (lossless passthrough). Use for round-trip writes of unmodified
	 * columns read via rawText. Default false: strings are encoded as JSON
	 * strings like any other JS value.
	 */
	rawTextPassthrough?: boolean;
}

/**
 * Upsert component data columns for one record — the PHP update() contract.
 * Returns 'updated' | 'inserted'.
 */
export async function updateMatrixRecord(
	tableName: string,
	sectionTipo: string,
	sectionId: number,
	values: MatrixWriteValues,
	options: MatrixWriteOptions = {},
): Promise<'updated' | 'inserted'> {
	assertNotReadOnlyRequest('updateMatrixRecord');
	assertWritableTable(tableName, 'updateMatrixRecord');

	const columnNames = Object.keys(values) as MatrixJsonbColumn[];
	if (columnNames.length === 0) {
		throw new DedaloError('internal.invariant', {
			message: 'updateMatrixRecord: empty values payload',
			coordinates: { table: tableName, section_tipo: sectionTipo, section_id: sectionId },
		});
	}
	for (const columnName of columnNames) {
		// Identifier gate: column names must be in the fixed jsonb column set.
		if (!MATRIX_JSONB_COLUMNS.includes(columnName)) {
			throw new DedaloError('internal.invariant', {
				message: `updateMatrixRecord: column '${columnName}' is not an allowlisted jsonb column (spec §7.6)`,
				coordinates: { table: tableName, column: columnName },
			});
		}
	}

	const rawPassthrough = options.rawTextPassthrough === true;
	const boundValues = columnNames.map((columnName) =>
		toBoundParameter(values[columnName], rawPassthrough),
	);

	// Mirror PHP param layout: $1=section_id, $2=section_tipo, then columns.
	const parameters: (string | number | null)[] = [sectionId, sectionTipo, ...boundValues];
	// ::text::jsonb — see the BUN GOTCHA note in the module header.
	const setClauses = columnNames
		.map((columnName, index) => `"${columnName}" = $${index + 3}::text::jsonb`)
		.join(', ');

	const updateResult = (await sql.unsafe(
		`UPDATE "${tableName}" SET ${setClauses}
		 WHERE section_id = $1 AND section_tipo = $2
		 RETURNING id`,
		parameters,
	)) as unknown[];

	if (updateResult.length > 0) {
		return 'updated';
	}

	// No existing record → INSERT, same columns and parameter order as PHP.
	//
	// (!) P0-14 — this branch deliberately opens NO generation epoch, and that is
	// the subtle half of the rule. It re-creates a row at coordinates the caller
	// already named: the Time Machine SECTION RESTORE resurrecting a deleted
	// record (tool_time_machine.ts persistRecordColumns), and the save path's
	// lost-create race (S1-02). Both are the SAME record continuing — an
	// undelete, not a rebirth — and opening an epoch here would cut a curator off
	// from the very history they just asked to restore. An epoch belongs only
	// where a NEW id is minted (insertMatrixRecordWith{Counter,ExplicitId}).
	const insertColumns = ['section_id', 'section_tipo', ...columnNames.map((c) => `"${c}"`)].join(
		', ',
	);
	// $1/$2 are section_id/section_tipo (plain); jsonb columns get the text cast.
	const insertPlaceholders = parameters
		.map((_, index) => (index < 2 ? `$${index + 1}` : `$${index + 1}::text::jsonb`))
		.join(', ');
	await sql.unsafe(
		`INSERT INTO "${tableName}" (${insertColumns}) VALUES (${insertPlaceholders})`,
		parameters,
	);
	return 'inserted';
}

/**
 * Per-KEY update of one component's slice inside a jsonb column — the PHP
 * matrix_db_manager::update_by_key contract (jsonb_set style). This is the
 * write shape the save path MUST use: it touches ONLY the component's tipo
 * key, so concurrent writes by the PHP server to OTHER components in the same
 * column are never clobbered (two-server coexistence, spec §2.2).
 *
 * The key (component tipo) is an identifier inside the jsonb path — validated
 * by the caller via the ontology (a resolved tipo), and defensively checked
 * here against the tipo grammar.
 */
export async function updateMatrixKeyData(
	tableName: string,
	sectionTipo: string,
	sectionId: number,
	columnName: string,
	key: string,
	value: unknown,
): Promise<void> {
	assertNotReadOnlyRequest('updateMatrixKeyData');
	await updateMatrixKeysData(tableName, sectionTipo, sectionId, [
		{ column: columnName as MatrixJsonbColumn, key, value },
	]);
}

/** One {column, key, value} write unit of update_by_key. null value ⇒ remove the key. */
export interface MatrixKeyWrite {
	column: MatrixJsonbColumn;
	key: string;
	value: unknown;
}

/**
 * Multi-key form of update_by_key — ONE UPDATE statement covering every
 * {column, key} pair, exactly like PHP matrix_db_manager::update_by_key. This
 * is what lets a component value and the record's modified-audit stamps land
 * in a single DB update (PHP section_record::save_component_data).
 *
 * Keys targeting the same column nest their expressions. A NULL value REMOVES
 * the key using the `#-` operator, which reproduces the PHP end state exactly
 * (oracle-verified by delete_data_differential):
 *  - a column that loses its LAST key keeps '{}' (PHP delete_key contract);
 *  - a column that is SQL NULL stays NULL (`NULL #- path` propagates) — the
 *    PHP save_key_data "columns_to_delete" guard, which exists to stop
 *    update_by_key from materializing '{}' in a previously-NULL column.
 * Non-null values upsert via jsonb_set_lax over COALESCE(col,'{}').
 *
 * Returns the AFFECTED ROW COUNT (0 or 1): a caller racing a concurrent
 * record delete gets 0 instead of a silent no-op and can fail loud (S2-02).
 */
/**
 * The key grammar of one jsonb column — the literal-path INJECTION GUARD (the
 * key is spelled into `'{key}'`, never bound). Component columns are keyed by
 * tipo; `data` is SECTION INFO, keyed by snake_case names (`created_date`,
 * `created_by_user_id`, a dd1604 task's `owner_boot` — RCY-144). Neither admits
 * a quote, brace, comma or space.
 */
function matrixKeyGrammar(column: MatrixJsonbColumn): RegExp {
	return column === 'data' ? /^[a-z][a-z_]*$/ : /^[a-z]+[0-9]+$/;
}

export async function updateMatrixKeysData(
	tableName: string,
	sectionTipo: string,
	sectionId: number,
	writes: readonly MatrixKeyWrite[],
	capability?: symbol,
): Promise<number> {
	assertNotReadOnlyRequest('updateMatrixKeysData');
	assertWritableTable(tableName, 'updateMatrixKeysData', capability);
	if (writes.length === 0) {
		throw new DedaloError('internal.invariant', {
			message: 'updateMatrixKeysData: empty writes payload',
			coordinates: { table: tableName, section_tipo: sectionTipo, section_id: sectionId },
		});
	}
	for (const write of writes) {
		if (!MATRIX_JSONB_COLUMNS.includes(write.column)) {
			throw new DedaloError('internal.invariant', {
				message: `updateMatrixKeysData: column '${write.column}' is not allowlisted (spec §7.6)`,
				coordinates: { table: tableName, column: write.column },
			});
		}
		if (!matrixKeyGrammar(write.column).test(write.key)) {
			throw new DedaloError('internal.invariant', {
				message: `updateMatrixKeysData: key '${write.key}' fails the ${write.column} key grammar (spec §7.6)`,
				coordinates: { table: tableName, key: write.key },
			});
		}
	}

	// Group by column, preserving write order inside each column: the column's
	// SET expression nests one wrapper per key around the current column value.
	const writesByColumn = new Map<MatrixJsonbColumn, MatrixKeyWrite[]>();
	for (const write of writes) {
		const group = writesByColumn.get(write.column);
		if (group) {
			group.push(write);
		} else {
			writesByColumn.set(write.column, [write]);
		}
	}

	const parameters: (string | number | null)[] = [sectionTipo, sectionId];
	const setClauses: string[] = [];
	for (const [column, columnWrites] of writesByColumn) {
		let expression = `"${column}"`;
		for (const write of columnWrites) {
			if (write.value === null) {
				// Key removal: NULL column stays NULL, last key leaves '{}' (see doc).
				expression = `(${expression}) #- '{${write.key}}'`;
			} else {
				parameters.push(encodeForJsonb(write.value));
				// ::text::jsonb — see the BUN GOTCHA note in the module header.
				expression = `jsonb_set_lax(COALESCE(${expression}, '{}'::jsonb), '{${write.key}}', $${parameters.length}::text::jsonb, true, 'delete_key')`;
			}
		}
		setClauses.push(`"${column}" = ${expression}`);
	}

	const updated = (await sql.unsafe(
		`UPDATE "${tableName}"
		 SET ${setClauses.join(', ')}
		 WHERE section_tipo = $1 AND section_id = $2
		 RETURNING id`,
		parameters,
	)) as unknown[];
	return updated.length;
}

/**
 * Read ONE jsonb key of a matrix row under a `FOR NO KEY UPDATE` row lock (T2 —
 * matrix SQL lives in this module). The name keeps "ForUpdate" (it is the
 * writer's lock); the strength is the LOCK-MODE LAW (T1-19 / D01,
 * WC-2026-11-12-locator-target-deleted-refused): a door that does not DELETE the
 * row takes `FOR NO KEY UPDATE` — the same mutual exclusion among writers
 * (FNKU⊥FNKU, FNKU⊥FOR SHARE, FNKU⊥DELETE) — and never conflicts with the
 * `FOR KEY SHARE` a save takes on the records its locators point at
 * (lockMatrixRowsForKeyShare). `FOR UPDATE` is kept for the doors that DELETE
 * the row they lock (gate: delete_inverse_lost_update_native G5, the census).
 *
 * A read-modify-write of a component key is only safe if the read holds the row
 * lock to COMMIT: `updateMatrixKeysData` replaces the WHOLE key value, so an
 * unlocked read + later write silently reverts anything another session
 * committed on that key in between. `save_component.ts` already locks this way
 * before every component write; this is the same lock for the write-backs that
 * live outside the save pipeline (files_info reconciles).
 *
 * MUST be called inside `withTransaction` — outside one the lock is released by
 * the statement's own implicit transaction and buys nothing, so that is a
 * programming error and throws.
 *
 * Returns the key's array value, `[]` when the key is absent or not an array,
 * and `null` when the ROW does not exist (the caller must not then write).
 */
export async function readMatrixKeyForUpdate(
	tableName: string,
	sectionTipo: string,
	sectionId: number,
	columnName: MatrixJsonbColumn,
	key: string,
): Promise<unknown[] | null> {
	return readMatrixKeyLocked(tableName, sectionTipo, sectionId, columnName, key, 'UPDATE');
}

/**
 * Read ONE jsonb key of a matrix row under a `FOR SHARE` row lock — the
 * reader's half of the tree's cycle check (relations/parent.ts).
 *
 * `FOR SHARE` (not `FOR KEY SHARE`) is the weakest mode that CONFLICTS with
 * the implicit `FOR NO KEY UPDATE` every plain UPDATE takes: a session that is
 * rewriting this row's parent links makes the share read WAIT, and under READ
 * COMMITTED the waited read returns the row version that session committed. Two
 * share readers never block each other, so walks over shared ancestors do not
 * queue. Same guards, same refusal outside a transaction, same answers as
 * `readMatrixKeyForUpdate`.
 */
export async function readMatrixKeyForShare(
	tableName: string,
	sectionTipo: string,
	sectionId: number,
	columnName: MatrixJsonbColumn,
	key: string,
): Promise<unknown[] | null> {
	return readMatrixKeyLocked(tableName, sectionTipo, sectionId, columnName, key, 'SHARE');
}

/** The two row-lock strengths a key read may take (closed: the SQL suffix comes from here only). */
type KeyLockStrength = 'UPDATE' | 'SHARE';

/** Per strength: the door name its refusals carry and its lock clause. */
const KEY_LOCK: Readonly<Record<KeyLockStrength, { door: string; clause: string }>> = {
	UPDATE: { door: 'readMatrixKeyForUpdate', clause: 'FOR NO KEY UPDATE' },
	SHARE: { door: 'readMatrixKeyForShare', clause: 'FOR SHARE' },
};

/** The identifier + transaction guards of a locked key read (refuses as internal.invariant). */
function assertLockedKeyRead(
	{ door, clause }: { door: string; clause: string },
	tableName: string,
	columnName: MatrixJsonbColumn,
	key: string,
	coordinates: { section_tipo: string; section_id: number },
): asserts tableName is MatrixTableName {
	assertWritableTable(tableName, door);
	if (!MATRIX_JSONB_COLUMNS.includes(columnName)) {
		throw new DedaloError('internal.invariant', {
			message: `${door}: column '${columnName}' is not allowlisted (spec §7.6)`,
			coordinates: { table: tableName, column: columnName },
		});
	}
	if (!/^[a-z]+[0-9]+$/.test(key)) {
		throw new DedaloError('internal.invariant', {
			message: `${door}: key '${key}' fails the tipo grammar (spec §7.6)`,
			coordinates: { table: tableName, key },
		});
	}
	if (!isInTransaction()) {
		throw new DedaloError('internal.invariant', {
			message:
				`${door}: ${clause} outside a transaction holds no lock past the ` +
				'statement — wrap the read-modify-write in withTransaction',
			coordinates: { table: tableName, ...coordinates },
		});
	}
}

/** The guarded body of the two locked key reads. */
async function readMatrixKeyLocked(
	tableName: string,
	sectionTipo: string,
	sectionId: number,
	columnName: MatrixJsonbColumn,
	key: string,
	strength: KeyLockStrength,
): Promise<unknown[] | null> {
	const lock = KEY_LOCK[strength];
	assertLockedKeyRead(lock, tableName, columnName, key, {
		section_tipo: sectionTipo,
		section_id: sectionId,
	});
	const rows = (await sql.unsafe(
		`SELECT "${columnName}"->'${key}' AS items FROM "${tableName}"
		 WHERE section_tipo = $1 AND section_id = $2 ${lock.clause}`,
		[sectionTipo, sectionId],
	)) as { items: unknown }[];
	if (rows.length === 0) return null;
	const items = rows[0]?.items;
	return Array.isArray(items) ? items : [];
}

/** One matrix row to lock (table + section coordinates). */
export interface MatrixRowRef {
	table: string;
	sectionTipo: string;
	sectionId: number;
}

/**
 * Take `FOR NO KEY UPDATE` row locks (the writer's lock — see the lock-mode law
 * on readMatrixKeyForUpdate) on a SET of matrix rows in ONE global order — the
 * tree's sibling rewrites (relations/parent.ts recalculateSiblingOrders /
 * sortChildren) lock every row they may rewrite through this, BEFORE the
 * first read, so two rewrites over overlapping siblings can never lock in
 * opposite orders (a lock-order inversion is a 40P01 deadlock).
 *
 * The order: groups by (table, section_tipo) in CODE-UNIT order (never
 * localeCompare — a collation is not a lock order), then `section_id`
 * ascending inside one statement (`ORDER BY … FOR UPDATE`: the lock node sits
 * above the sort, so rows lock in sorted order). Ids are truncated, checked as
 * integers and de-duplicated; a missing row is simply not locked (the caller's
 * own locked read then answers null for it) — and an id outside int4 names no
 * row by construction, so it is dropped the same way (RCZ-076).
 *
 * A locked READ only — it changes no value. MUST run inside withTransaction:
 * outside one the locks die with the statement, so that is a programming error
 * and throws, even for an empty set.
 */
export async function lockMatrixRowsForUpdate(rows: readonly MatrixRowRef[]): Promise<void> {
	if (!isInTransaction()) {
		throw new DedaloError('internal.invariant', {
			message:
				'lockMatrixRowsForUpdate: FOR NO KEY UPDATE outside a transaction holds no lock past the ' +
				'statement — wrap the rewrite in withTransaction',
			coordinates: { rows: rows.length },
		});
	}
	for (const group of groupRowsForLocking(rows)) {
		await sql.unsafe(
			`SELECT section_id FROM "${group.table}"
			 WHERE section_tipo = $1 AND section_id = ANY($2::int[])
			 ORDER BY section_id FOR NO KEY UPDATE`,
			[group.sectionTipo, `{${group.ids.join(',')}}`],
		);
	}
}

/**
 * Take `FOR KEY SHARE` row locks on a SET of matrix rows — the records a save's
 * locators point at (T1-19 / D01, section_record/locator_targets.ts) — in the
 * same ONE global order as lockMatrixRowsForUpdate, and answer the rows that
 * EXIST (a missing row locks nothing).
 *
 * `FOR KEY SHARE` is the weakest lock that CONFLICTS with a DELETE (and with
 * `FOR UPDATE`, which the record delete takes on its target first —
 * delete_record.ts lockRecordSnapshot) and with NOTHING a writer takes
 * (`FOR NO KEY UPDATE`, a plain UPDATE): a save holding it keeps the target
 * alive until its COMMIT, so the delete's inverse search (a later statement)
 * sees the new locator; a save that waited on a delete that COMMITTED gets the
 * row back as absent (READ COMMITTED re-check) and refuses. MUST run inside
 * withTransaction (same refusal as the writer's lock), even for an empty set.
 */
export async function lockMatrixRowsForKeyShare(
	rows: readonly MatrixRowRef[],
): Promise<MatrixRowRef[]> {
	if (!isInTransaction()) {
		throw new DedaloError('internal.invariant', {
			message:
				'lockMatrixRowsForKeyShare: FOR KEY SHARE outside a transaction holds no lock past the ' +
				'statement — wrap the write in withTransaction',
			coordinates: { rows: rows.length },
		});
	}
	const present: MatrixRowRef[] = [];
	for (const group of groupRowsForLocking(rows)) {
		const found = (await sql.unsafe(
			`SELECT section_id FROM "${group.table}"
			 WHERE section_tipo = $1 AND section_id = ANY($2::int[])
			 ORDER BY section_id FOR KEY SHARE`,
			[group.sectionTipo, `{${group.ids.join(',')}}`],
		)) as { section_id: number }[];
		for (const row of found) {
			present.push({
				table: group.table,
				sectionTipo: group.sectionTipo,
				sectionId: Number(row.section_id),
			});
		}
	}
	return present;
}

/** Group, validate and order the rows of one lock batch (see lockMatrixRowsForUpdate). */
function groupRowsForLocking(
	rows: readonly MatrixRowRef[],
): { table: MatrixTableName; sectionTipo: string; ids: number[] }[] {
	const groups = new Map<
		string,
		{ table: MatrixTableName; sectionTipo: string; ids: Set<number> }
	>();
	for (const row of rows) {
		assertWritableTable(row.table, 'matrix row lock');
		const id = Math.trunc(Number(row.sectionId));
		if (!Number.isSafeInteger(id)) {
			throw new DedaloError('internal.invariant', {
				message: `matrix row lock: section_id '${String(row.sectionId)}' is not an integer`,
				coordinates: { table: row.table, section_tipo: row.sectionTipo },
			});
		}
		// The int4 law (RCZ-076): no row holds an id outside the int4 column, so it
		// locks nothing — exactly a missing row (`'{3000000000}'::int[]` was a 22003
		// that aborted the caller's save as an untyped 500).
		if (id < INT4_MIN || id > INT4_MAX) continue;
		const groupKey = `${row.table}\u0000${row.sectionTipo}`;
		const group = groups.get(groupKey) ?? {
			table: row.table,
			sectionTipo: row.sectionTipo,
			ids: new Set<number>(),
		};
		group.ids.add(id);
		groups.set(groupKey, group);
	}
	return [...groups.entries()]
		.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
		.map(([, group]) => ({
			table: group.table,
			sectionTipo: group.sectionTipo,
			ids: [...group.ids].sort((a, b) => a - b),
		}));
}

/**
 * Atomically allocate the next data-item id for a component on one record.
 *
 * PHP kept a per-component counter in the 'meta' jsonb column under the
 * component tipo ({"count": N}) and allocated ids under a per-record advisory
 * lock. The TS single UPDATE … RETURNING increments atomically at the row
 * level: two concurrent TS allocations can never return the same id, so
 * TS↔TS safety rests on single-statement row atomicity alone. (During the
 * coexistence window this additionally took PHP's S2-05 advisory allocation
 * lock — removed at the 2026-07-11 cutover, PHP engine retired;
 * rewrite/COEXISTENCE.md history.)
 */
export async function allocateComponentItemId(
	tableName: string,
	sectionTipo: string,
	sectionId: number,
	componentTipo: string,
): Promise<number> {
	const [id] = await allocateComponentItemIds(tableName, sectionTipo, sectionId, componentTipo, 1);
	return id as number;
}

/**
 * Allocate `count` consecutive item ids in ONE counter statement (RDA-039), in
 * ascending order; none, and no statement, for a count of 0. A value that needs
 * several ids asks for them here: one allocation per item rewrote the whole
 * record row per item, inside the save's transaction and under its row lock.
 * All or nothing: a block that would pass the int4 ceiling mints no id.
 */
export async function allocateComponentItemIds(
	tableName: string,
	sectionTipo: string,
	sectionId: number,
	componentTipo: string,
	count: number,
): Promise<number[]> {
	// The counter is a real UPDATE of `meta`: a resend of a read-only action would bump it
	// again, so it is a write door like the value primitives (security/read_only_scope.ts).
	assertNotReadOnlyRequest('allocateComponentItemIds');
	assertWritableTable(tableName, 'allocateComponentItemIds');
	if (!/^[a-z]+[0-9]+$/.test(componentTipo)) {
		throw new DedaloError('internal.invariant', {
			message: `allocateComponentItemIds: key '${componentTipo}' fails the tipo grammar (spec §7.6)`,
			coordinates: { table: tableName, key: componentTipo },
		});
	}
	if (count === 0) return [];
	// PHP stores the counter as an ARRAY of one object: {tipo: [{count: N}]}
	// (canonical shape on every real record) — read/write element 0.
	const rows = (await sql.unsafe(
		`UPDATE "${tableName}"
		 SET meta = jsonb_set(
			COALESCE(meta, '{}'::jsonb),
			'{${componentTipo}}',
			jsonb_build_array(jsonb_build_object('count', COALESCE((meta->'${componentTipo}'->0->>'count')::int, 0) + $3::int))
		 )
		 WHERE section_tipo = $1 AND section_id = $2
		   AND COALESCE((meta->'${componentTipo}'->0->>'count')::bigint, 0) + $3::int <= ${INT4_MAX}
		 RETURNING (meta->'${componentTipo}'->0->>'count')::int AS last_id`,
		[sectionTipo, sectionId, count],
	)) as { last_id: number }[];
	const lastId = rows[0]?.last_id;
	if (lastId === undefined) {
		throw await itemIdAllocationError(tableName, sectionTipo, sectionId, componentTipo);
	}
	return Array.from({ length: count }, (_, index) => lastId - count + 1 + index);
}

/** Why an allocation updated no row: the counter is at the int4 ceiling, or the record is absent. */
async function itemIdAllocationError(
	tableName: MatrixTableName,
	sectionTipo: string,
	sectionId: number,
	componentTipo: string,
): Promise<DedaloError> {
	const coordinates = {
		table: tableName,
		section_tipo: sectionTipo,
		section_id: sectionId,
		tipo: componentTipo,
	};
	// THE CEILING, TYPED (RCX-155): a counter at int4 max mints nothing — said
	// with the component named, never a Postgres 22003 out of the arithmetic.
	// The save door keeps every caller id ITEM_ID_HEADROOM below it
	// (section/record/item_id_law.ts), so only data written past that law lands here.
	const exists = await componentCounterRowExists(tableName, sectionTipo, sectionId);
	return new DedaloError('internal.invariant', {
		message: exists
			? `allocateComponentItemId: the item counter of '${componentTipo}' on ${sectionTipo}/${sectionId} is at the int4 ceiling (${INT4_MAX}); no id can be minted`
			: `allocateComponentItemId: record ${sectionTipo}/${sectionId} not found in ${tableName}`,
		coordinates,
	});
}

/** Whether the record row exists (the ceiling vs not-found split above). */
async function componentCounterRowExists(
	tableName: MatrixTableName,
	sectionTipo: string,
	sectionId: number,
): Promise<boolean> {
	const rows = (await sql.unsafe(
		`SELECT 1 FROM "${tableName}" WHERE section_tipo = $1 AND section_id = $2`,
		[sectionTipo, sectionId],
	)) as unknown[];
	return rows.length > 0;
}

/**
 * Insert a NEW section record, allocating its section_id through the matrix
 * counter like PHP matrix_db_manager::create: one statement that (1) computes
 * MAX(section_id)+1 as the missing-counter fallback, (2) upserts the per-tipo
 * counter (initialising to that fallback, else incrementing), and (3) inserts
 * the row with the counter value as section_id. Atomicity rests on the single
 * statement — the `locked` advisory-lock CTE PHP carried (and this module
 * copied) was DEAD CODE: unreferenced plain-SELECT CTEs are never evaluated
 * (S3-51; removed here. The standing upstream-PHP notice is moot since the
 * 2026-07-11 cutover — the PHP engine is retired and unmaintained).
 *
 * SELF-HEAL (S2-01, PHP class.matrix_db_manager.php:293-320 posture): when the
 * counter row EXISTS but lags behind MAX(section_id) (post-restore, external
 * import, PHP-side writes during coexistence), the allocated id collides with
 * the squatter row. The insert uses ON CONFLICT DO NOTHING on the
 * (section_id, section_tipo) unique key, detects the miss, realigns the
 * counter to GREATEST(value, MAX(section_id)) and retries ONCE (depth guard) —
 * a wedged-writes incident becomes a self-healing blip. ON CONFLICT (instead
 * of catching 23505) keeps the path usable inside an ambient transaction,
 * where a raised error would abort the whole tx.
 *
 * Returns the new section_id.
 */
/**
 * Raise a component's item-id counter to at least the max of the given item
 * ids (PHP component_common::set_data :1009-1019 raise_component_counter):
 * explicit ids — imports, migrations, seeded/restored data — are ABSORBED so
 * later allocations can never reuse them. Never lowers the counter; a no-op
 * when the items carry no numeric ids. PHP runs this on EVERY set_data.
 */
export async function absorbComponentItemIds(
	tableName: string,
	sectionTipo: string,
	sectionId: number,
	componentTipo: string,
	items: readonly unknown[],
): Promise<void> {
	// Raises the same `meta` counter (an UPDATE): a write door under the read-only scope.
	assertNotReadOnlyRequest('absorbComponentItemIds');
	assertWritableTable(tableName, 'absorbComponentItemIds');
	if (!/^[a-z]+[0-9]+$/.test(componentTipo)) {
		throw new DedaloError('internal.invariant', {
			message: `absorbComponentItemIds: key '${componentTipo}' fails the tipo grammar (spec §7.6)`,
			coordinates: { table: tableName, key: componentTipo },
		});
	}
	const maxId = maxItemId(items);
	if (maxId <= 0) return;
	assertItemIdFitsCounter(maxId, tableName, sectionTipo, sectionId, componentTipo);
	// Single guarded UPDATE: GREATEST + the WHERE recheck make the raise
	// atomic at the row level (never lowers, never lost between engines —
	// there is only this one since the 2026-07-11 cutover).
	await sql.unsafe(
		`UPDATE "${tableName}"
		 SET meta = jsonb_set(
			COALESCE(meta, '{}'::jsonb),
			'{${componentTipo}}',
			jsonb_build_array(jsonb_build_object('count',
				GREATEST(COALESCE((meta->'${componentTipo}'->0->>'count')::int, 0), $3::int)))
		 )
		 WHERE section_tipo = $1 AND section_id = $2
		   AND COALESCE((meta->'${componentTipo}'->0->>'count')::int, 0) < $3::int`,
		[sectionTipo, sectionId, maxId],
	);
}

/** The highest finite numeric item `id` in `items` (truncated), 0 when none. */
function maxItemId(items: readonly unknown[]): number {
	let maxId = 0;
	for (const item of items) {
		const id = Number((item as { id?: unknown } | null)?.id);
		if (Number.isFinite(id) && id > maxId) maxId = Math.trunc(id);
	}
	return maxId;
}

/**
 * Typed, never a 22003 out of the cast (RCX-155): an id the int4 counter column
 * cannot hold names no item the engine could ever have minted.
 */
function assertItemIdFitsCounter(
	maxId: number,
	tableName: string,
	sectionTipo: string,
	sectionId: number,
	componentTipo: string,
): void {
	if (maxId <= INT4_MAX) return;
	throw new DedaloError('request.invalid_data', {
		message: `absorbComponentItemIds: item id ${maxId} of '${componentTipo}' on ${sectionTipo}/${sectionId} is past the int4 item counter`,
		coordinates: {
			table: tableName,
			section_tipo: sectionTipo,
			section_id: sectionId,
			tipo: componentTipo,
		},
	});
}

/**
 * The counter table that governs a matrix table. THE ONE definition of the
 * allocator's routing rule — the maintenance widget must agree with it, or its
 * audit reports a counter the allocator does not read and its repair writes a
 * row that governs nothing.
 */
export function counterTableFor(tableName: string | null): string {
	return tableName?.endsWith('_dd') ? 'matrix_counter_dd' : 'matrix_counter';
}

/**
 * SEC7-224: carry the section_id counter high-water mark when relocating a
 * section between a `_dd` and non-`_dd` matrix table. Lives in `matrix_write.ts`
 * so matrix_counter / matrix_counter_dd DML stays inside its T2 writer home.
 * Every `$1` carries its cast: untyped, the inserted value and the comparison
 * deduce two types for one parameter (42P08) and the move cannot run.
 */
export async function carryCounterHighWaterMark(
	fromTable: string,
	toTable: string,
	sectionTipo: string,
): Promise<void> {
	assertNotReadOnlyRequest('carryCounterHighWaterMark');
	assertMatrixTable(fromTable);
	assertMatrixTable(toTable);
	const fromCounter = counterTableFor(fromTable);
	const toCounter = counterTableFor(toTable);
	if (fromCounter === toCounter) return;
	const floor = counterFloorExpression(toTable, '$1::text');
	if (toCounter === 'matrix_counter_dd') {
		await sql.unsafe(
			`INSERT INTO matrix_counter_dd (tipo, value)
			 SELECT $1::text, GREATEST(
				COALESCE((SELECT value FROM matrix_counter WHERE tipo = $1::text), 0),
				${floor}
			 )
			 ON CONFLICT (tipo) DO UPDATE SET value = GREATEST(matrix_counter_dd.value, EXCLUDED.value)`,
			[sectionTipo],
		);
	} else {
		await sql.unsafe(
			`INSERT INTO matrix_counter (tipo, value)
			 SELECT $1::text, GREATEST(
				COALESCE((SELECT value FROM matrix_counter_dd WHERE tipo = $1::text), 0),
				${floor}
			 )
			 ON CONFLICT (tipo) DO UPDATE SET value = GREATEST(matrix_counter.value, EXCLUDED.value)`,
			[sectionTipo],
		);
	}
}

/**
 * THE COUNTER FLOOR (P0-14) — a SQL expression for the highest section_id EVER
 * MINTED for a tipo, with `$1` bound to the section_tipo.
 *
 * ONE definition, shared by every door that repairs or bootstraps a counter
 * (the allocator here, the `counters_status` maintenance widget), because a
 * widget that computed a NARROWER floor than the allocator would hand the
 * operator a repair button that re-mints dead ids — a button strictly worse
 * than pressing nothing, since the allocator's own self-heal would have used
 * the wider floor.
 *
 * The floor is NOT `MAX(section_id)` over live rows: a deleted record frees no
 * id. `matrix_time_machine` survives record deletion, so its MAX witnesses ids
 * whose rows are gone — an index-only scan on
 * (section_tipo, section_id DESC, id DESC).
 *
 * HONEST LIMIT: this WIDENS the floor, it does not guarantee it. TM is
 * conditionally written (a create appends no row, `saveTm:false` suppresses
 * them for bulk imports, TM_EXCLUDED_SECTIONS skips dd15/dd655/dd1521) and is append-only by
 * convention, not by constraint. It is damage limitation for counters already
 * lost; the guarantee is that no writer LOWERS the counter
 * (`test/unit/matrix_counter_monotonic_tripwire.test.ts`).
 *
 * BOTH counter tables get the witness. An earlier draft excluded
 * `matrix_counter_dd` "because TM does not track the ontology tables" — an
 * assumption nothing enforces: `recordTimeMachine` skips only
 * TM_EXCLUDED_SECTIONS (dd15, dd655, dd1521) and non-positive ids, so a save on a `_dd`-backed
 * section writes a TM row like any other. TM rows are keyed by `section_tipo`,
 * which is correct whichever matrix table the section lives on, and GREATEST
 * can only WIDEN the floor — where TM holds nothing the subquery yields 0 and
 * changes nothing. A narrower floor resting on an unverified premise is exactly
 * the shape of the defect this function exists to close.
 */
export function counterFloorExpression(tableName: string, tipoParam = '$1'): string {
	assertMatrixTable(tableName);
	const liveMax = `(SELECT COALESCE(MAX(section_id), 0) FROM "${tableName}" WHERE section_tipo = ${tipoParam})`;
	const tmMax = `(SELECT COALESCE(MAX(section_id), 0) FROM matrix_time_machine WHERE section_tipo = ${tipoParam})`;
	return `GREATEST(${liveMax}, ${tmMax})`;
}

/**
 * Whether an INSERT leaves this column out: undefined (not given) or null =
 * SQL NULL, as in every other matrix writer — never the jsonb literal `null`.
 * The scalar is refused by the row triggers (matrix_string_search_sync /
 * matrix_relation_index_sync: jsonb_each — a TM snapshot carries
 * `"string": null` for a record that never had a string value; undeleting one
 * died on it) and by every later key removal (`#-` → "cannot delete path in
 * scalar": a duplicate whose re-derived `_hi` index came out empty was born
 * with relation_search = 'null' and no autocomplete_hi on it could be cleared).
 */
function isAbsentColumn(value: unknown): boolean {
	return value === undefined || value === null;
}

/**
 * Insert a NEW section record at a counter-allocated section_id — THE id
 * allocator, and the one door that mints a record's permanent address.
 *
 * THE LAW (P0-14): a section_id is never re-minted. It is the address of the
 * record's Time Machine history, its media files, its diffusion rows and its
 * activity trail, and every one of those stores keys the bare address with no
 * generation of its own — so a re-minted id silently adopts a dead record's
 * data. The counter is therefore a HIGH-WATER MARK of ids ever issued, NOT a
 * count of live rows: `counter > MAX(section_id)` is the normal, correct state
 * after any tail delete. No writer anywhere may lower it — gated by
 * `test/unit/matrix_counter_monotonic_tripwire.test.ts`.
 */
export async function insertMatrixRecordWithCounter(
	tableName: string,
	sectionTipo: string,
	jsonbColumns: Partial<Record<MatrixJsonbColumn, unknown>>,
	depth = 0,
): Promise<number> {
	assertNotReadOnlyRequest('insertMatrixRecordWithCounter');
	// the counter lane first: no capability makes it legal for a sequence table
	assertCounterLaneTable(tableName, 'insertMatrixRecordWithCounter');
	assertWritableTable(tableName, 'insertMatrixRecordWithCounter');
	// '_dd' ontology tables use the master-managed counter (PHP DB-01).
	const counterTable = counterTableFor(tableName);

	// Dynamic jsonb columns: section_tipo is $1, section_id comes from the CTE,
	// each provided column binds as $n::text::jsonb (the BUN GOTCHA — see header).
	const columnNames: string[] = ['"section_tipo"', '"section_id"'];
	const selectExprs: string[] = ['$1', 'updated_counter.value'];
	const params: (string | RawJsonText)[] = [sectionTipo];
	let paramIndex = 2;
	for (const [columnName, value] of Object.entries(jsonbColumns)) {
		if (isAbsentColumn(value)) continue;
		if (!MATRIX_JSONB_COLUMNS.includes(columnName as MatrixJsonbColumn)) {
			throw new DedaloError('internal.invariant', {
				message: `insertMatrixRecordWithCounter: '${columnName}' is not a matrix jsonb column`,
				coordinates: { table: tableName, column: columnName },
			});
		}
		columnNames.push(`"${columnName}"`);
		selectExprs.push(`$${paramIndex}::text::jsonb`);
		params.push(encodeForJsonb(value));
		paramIndex++;
	}

	const historicalMax = counterFloorExpression(tableName);
	// The statement below writes the generation store in the same breath.
	await ensureRecordGenerationTable();

	const rows = (await sql.unsafe(
		`WITH calc_start AS (
			-- Only the MISSING-counter case consults the floor, and CASE does not
			-- evaluate the branch it does not take — so the witness subqueries stay
			-- off the hot create path, where the counter row always exists.
			SELECT CASE
				WHEN EXISTS (SELECT 1 FROM ${counterTable} WHERE tipo = $1) THEN 0
				ELSE ${historicalMax}
			END + 1 AS next_start
		),
		updated_counter AS (
			INSERT INTO ${counterTable} (tipo, value)
			SELECT $1, next_start FROM calc_start
			ON CONFLICT (tipo) DO UPDATE SET value = ${counterTable}.value + 1
			RETURNING value
		),
		born AS (
			INSERT INTO "${tableName}" (${columnNames.join(', ')})
			SELECT ${selectExprs.join(', ')} FROM updated_counter
			ON CONFLICT (section_id, section_tipo) DO NOTHING
			RETURNING section_id
		),
		-- P0-14 (second half): a record born where a dead one lived must not
		-- inherit its time-machine history. The epoch rides the SAME statement as
		-- the birth, so the two commit together — a second statement could be lost
		-- to a dropped connection after the row committed, leaving a reborn record
		-- permanently fenceless with no repair path.
		-- The join sees only PRE-EXISTING rows at the address: the record being
		-- born has written none yet, so an address with no history yields no epoch
		-- row at all (the store stays sparse — one row per actual rebirth).
		opened_epoch AS (
			INSERT INTO dedalo_ts_record_generation (section_tipo, section_id, epoch_tm_id)
			SELECT $1, born.section_id, MAX(tm.id) + 1
			  FROM born
			  JOIN matrix_time_machine tm
			    ON tm.section_tipo = $1 AND tm.section_id = born.section_id
			 GROUP BY born.section_id
			ON CONFLICT (section_tipo, section_id) DO UPDATE
			   SET epoch_tm_id = GREATEST(
			         dedalo_ts_record_generation.epoch_tm_id, EXCLUDED.epoch_tm_id),
			       opened_at = now()
		)
		SELECT section_id FROM born`,
		params as (string | number | null)[],
	)) as { section_id: number }[];
	const sectionId = rows[0]?.section_id;
	if (sectionId === undefined) {
		// Counter collision: the allocated id already exists (stale counter).
		// Realign to GREATEST(value, historical max) and retry once (S2-01).
		// The realign reuses the SAME floor as the bootstrap (P0-14): a collision
		// proves the counter is behind the live rows, and the TM witness keeps the
		// repair from stopping at a live MAX that a tail delete has lowered.
		if (depth < 1) {
			await sql.unsafe(
				`UPDATE ${counterTable}
				 SET value = GREATEST(${counterTable}.value, ${historicalMax})
				 WHERE tipo = $1`,
				[sectionTipo],
			);
			console.error(
				`insertMatrixRecordWithCounter: stale counter for '${sectionTipo}' on ${tableName} — realigned to the historical max (live rows + time machine), retrying once (S2-01 self-heal)`,
			);
			return insertMatrixRecordWithCounter(tableName, sectionTipo, jsonbColumns, depth + 1);
		}
		throw new DedaloError('internal.invariant', {
			message: `insertMatrixRecordWithCounter: insert into ${tableName} returned no section_id (counter for '${sectionTipo}' still colliding after realign)`,
			coordinates: { table: tableName, section_tipo: sectionTipo },
		});
	}
	return Number(sectionId);
}

/**
 * Every explicit-id insert — every door, every caller — refuses an id the
 * counter could not be raised to and survive (EXPLICIT_ID_CEILING, RCX-079):
 * nothing is locked, raised or written.
 */
function assertExplicitIdBelowCeiling(
	tableName: string,
	sectionTipo: string,
	sectionId: number,
): void {
	if (Number.isSafeInteger(sectionId) && sectionId <= EXPLICIT_ID_CEILING) return;
	throw new DedaloError('request.invalid_data', {
		message: `explicit section_id ${String(sectionId)} for '${sectionTipo}' is above the explicit-id ceiling (${EXPLICIT_ID_CEILING}): a counter raised there would leave the section unable to create records`,
		coordinates: { table: tableName, section_tipo: sectionTipo },
	});
}

/**
 * THE explicit-id INSERT statement (see insertMatrixRecordWithExplicitId): the
 * advisory lock, the counter raise, the row. Answers the inserted section_id,
 * or `undefined` when `tolerateConflict` let an existing row stand (ON CONFLICT
 * DO NOTHING — no error, so an ambient transaction survives).
 */
async function insertExplicitIdRow(
	tableName: string,
	sectionTipo: string,
	sectionId: number,
	jsonbColumns: Partial<Record<MatrixJsonbColumn, unknown>>,
	tolerateConflict: boolean,
): Promise<number | undefined> {
	// the counter lane first: no capability makes it legal for a sequence table
	assertCounterLaneTable(tableName, 'insertExplicitIdRow');
	assertWritableTable(tableName, 'insertExplicitIdRow');
	assertExplicitIdBelowCeiling(tableName, sectionTipo, sectionId);
	const counterTable = counterTableFor(tableName);

	// $1 = section_tipo, $2 = section_id, then each provided jsonb column.
	const columnNames: string[] = ['"section_tipo"', '"section_id"'];
	const valuePlaceholders: string[] = ['$1', '$2'];
	const params: (string | number | RawJsonText)[] = [sectionTipo, sectionId];
	let paramIndex = 3;
	for (const [columnName, value] of Object.entries(jsonbColumns)) {
		if (isAbsentColumn(value)) continue;
		if (!MATRIX_JSONB_COLUMNS.includes(columnName as MatrixJsonbColumn)) {
			throw new DedaloError('internal.invariant', {
				message: `insertMatrixRecordWithExplicitId: '${columnName}' is not a matrix jsonb column`,
				coordinates: { table: tableName, column: columnName },
			});
		}
		columnNames.push(`"${columnName}"`);
		valuePlaceholders.push(`$${paramIndex}::text::jsonb`);
		params.push(encodeForJsonb(value));
		paramIndex++;
	}

	const rows = (await sql.unsafe(
		`WITH locked AS (
			SELECT pg_advisory_xact_lock(hashtext($1))
		),
		raise_counter AS (${explicitIdCounterRaise(tableName, counterTable)})
		INSERT INTO "${tableName}" (${columnNames.join(', ')})
		SELECT ${valuePlaceholders.join(', ')} FROM raise_counter
		${tolerateConflict ? 'ON CONFLICT (section_id, section_tipo) DO NOTHING' : ''}
		RETURNING section_id`,
		params as (string | number | null)[],
	)) as { section_id: number }[];
	return rows[0]?.section_id;
}

/**
 * THE explicit-id COUNTER RAISE ($1 = section_tipo, $2 = the id), over a `locked`
 * CTE holding the section's advisory xact lock — ONE statement text shared by
 * the row insert (insertExplicitIdRow) and the range raise
 * (raiseSectionCounterTo), so the two cannot drift.
 *
 * A row this CREATES is seeded from the same floor as the counter-driven
 * allocator (P0-14). Seeding it at the explicit id alone would leave the counter
 * below the highest id ever minted, and the NEXT counter-driven create would take
 * the EXISTS branch, never consult the floor, and be born at a deleted record's
 * address. The CASE keeps the witness off the path where the counter row already
 * exists.
 */
function explicitIdCounterRaise(tableName: string, counterTable: string): string {
	return `INSERT INTO ${counterTable} (tipo, value)
			SELECT $1, CASE
				WHEN EXISTS (SELECT 1 FROM ${counterTable} WHERE tipo = $1) THEN $2::int
				ELSE GREATEST($2::int, ${counterFloorExpression(tableName)})
			END FROM locked
			ON CONFLICT (tipo) DO UPDATE SET value = GREATEST(${counterTable}.value, EXCLUDED.value)
			RETURNING value`;
}

/**
 * RAISE a section's counter to at least `sectionId` WITHOUT creating a row — the
 * explicit-id door's counter half (same advisory lock, same floor seed, same
 * ceiling, raise-only). For a caller about to write a known id RANGE over
 * several transactions: raised ONCE, committed, before the first, a concurrent
 * counter-driven create allocates ABOVE the range for the whole run instead of
 * taking an id the caller has not written yet (the archive restore's chunks,
 * RCZ-245).
 */
export async function raiseSectionCounterTo(
	tableName: string,
	sectionTipo: string,
	sectionId: number,
): Promise<void> {
	assertNotReadOnlyRequest('raiseSectionCounterTo');
	assertCounterLaneTable(tableName, 'raiseSectionCounterTo');
	assertWritableTable(tableName, 'raiseSectionCounterTo');
	assertExplicitIdBelowCeiling(tableName, sectionTipo, sectionId);
	await sql.unsafe(
		`WITH locked AS (
			SELECT pg_advisory_xact_lock(hashtext($1))
		)
		${explicitIdCounterRaise(tableName, counterTableFor(tableName))}`,
		[sectionTipo, sectionId],
	);
}

/**
 * INSERT-ONLY: materialize a row at an explicit address the caller believes
 * EMPTY, and say whether it did. `false` = the address is occupied, and the row
 * standing there is untouched — never overwritten the way an upsert
 * (updateMatrixRecord) would. The undelete of a record that must not land on
 * whatever was created at its address since (the bulk revert's cascade
 * undelete). Same lock, counter raise and no-epoch rule as
 * insertMatrixRecordWithExplicitId (an undelete is the same record continuing).
 */
export async function insertMatrixRecordIfAbsent(
	tableName: string,
	sectionTipo: string,
	sectionId: number,
	jsonbColumns: Partial<Record<MatrixJsonbColumn, unknown>>,
): Promise<boolean> {
	assertNotReadOnlyRequest('insertMatrixRecordIfAbsent');
	return (
		(await insertExplicitIdRow(tableName, sectionTipo, sectionId, jsonbColumns, true)) !== undefined
	);
}

/**
 * Insert a NEW section record with an EXPLICIT section_id (the PHP import /
 * explicit-id create path used by ontology provisioning: `<tld>0` node records
 * whose section_id is chosen by the caller, e.g. descriptor=1, model=2, typology
 * groupers). Mirrors insertMatrixRecordWithCounter's advisory lock so a
 * concurrent counter-driven insert on the same tipo can't race, and raises the
 * per-tipo counter to GREATEST(value, section_id) so a later auto-allocation
 * never reuses this id. By default throws if the (section_tipo, section_id)
 * row already exists (PHP create returns false → provisioning rolls back);
 * with options.onConflict='ignore' an existing row is TOLERATED (ON CONFLICT
 * DO NOTHING — no error, so an ambient transaction survives) and the given
 * sectionId is returned — the save path's lost-create race (S1-02: two saves
 * both find no row and both try to materialize it). Returns section_id.
 */
export async function insertMatrixRecordWithExplicitId(
	tableName: string,
	sectionTipo: string,
	sectionId: number,
	jsonbColumns: Partial<Record<MatrixJsonbColumn, unknown>>,
	options: { onConflict?: 'throw' | 'ignore' } = {},
): Promise<number> {
	assertNotReadOnlyRequest('insertMatrixRecordWithExplicitId');
	const tolerateConflict = options.onConflict === 'ignore';
	const inserted = await insertExplicitIdRow(
		tableName,
		sectionTipo,
		sectionId,
		jsonbColumns,
		tolerateConflict,
	);
	if (inserted === undefined) {
		if (tolerateConflict) {
			// The row already exists (concurrent create won the race) — that is
			// exactly the tolerated outcome; the caller re-reads under its lock.
			// NO epoch is opened: nothing was born, and opening one here would cut
			// the EXISTING record off from its own history.
			return sectionId;
		}
		throw new DedaloError('internal.invariant', {
			message: `insertMatrixRecordWithExplicitId: insert into ${tableName} returned no section_id`,
			coordinates: { table: tableName, section_tipo: sectionTipo, section_id: sectionId },
		});
	}
	// (!) P0-14 — NO epoch is opened here, deliberately. An EXPLICIT id is one the
	// caller already believes belongs to this record: a fixture or import
	// materializing a known record, the save path's lost-create race (S1-02), an
	// ontology node provisioned at a fixed id. None of those is a rebirth, and
	// opening an epoch would cut a record off from its own history — measured:
	// hooking it here severed the canonical test3 playground records from theirs.
	// A rebirth is a COUNTER allocation landing on an id that was used before,
	// which is insertMatrixRecordWithCounter's business, not this door's.
	return Number(inserted);
}

/**
 * Append items to ONE component key of a matrix row ATOMICALLY — the pure-insert
 * fast path of save_component (PHP has no twin: it read-modify-writes and loses
 * one of two concurrent inserts). `COALESCE(col->key, '[]') || $n` is evaluated
 * inside the UPDATE, so two concurrent appends both survive without a row
 * lock. Callers that need the merged shape (dedupe, id stamping) must take the
 * read-modify-write chokepoint under readMatrixKeyForUpdate instead.
 *
 * T2: the statement lives HERE so save_component.ts carries no matrix DML of its
 * own. Returns the affected row count (0 ⇒ the record vanished under the caller).
 */
export async function appendMatrixKeyItems(
	tableName: string,
	sectionTipo: string,
	sectionId: number,
	column: MatrixJsonbColumn,
	key: string,
	items: readonly unknown[],
): Promise<number> {
	assertNotReadOnlyRequest('appendMatrixKeyItems');
	assertWritableTable(tableName, 'appendMatrixKeyItems');
	if (!MATRIX_JSONB_COLUMNS.includes(column)) {
		throw new DedaloError('internal.invariant', {
			message: `appendMatrixKeyItems: column '${column}' is not allowlisted (spec §7.6)`,
			coordinates: { table: tableName, column },
		});
	}
	if (!/^[a-z]+[0-9]+$/.test(key)) {
		throw new DedaloError('internal.invariant', {
			message: `appendMatrixKeyItems: key '${key}' fails the tipo grammar (spec §7.6)`,
			coordinates: { table: tableName, key },
		});
	}
	if (items.length === 0) {
		throw new DedaloError('internal.invariant', {
			message: 'appendMatrixKeyItems: empty items payload',
			coordinates: { table: tableName, section_tipo: sectionTipo, section_id: sectionId, key },
		});
	}
	const updated = (await sql.unsafe(
		`UPDATE "${tableName}"
		 SET "${column}" = jsonb_set(
			COALESCE("${column}", '{}'::jsonb),
			'{${key}}',
			COALESCE("${column}"->'${key}', '[]'::jsonb) || $3::text::jsonb
		 )
		 WHERE section_tipo = $1 AND section_id = $2
		 RETURNING id`,
		[sectionTipo, sectionId, encodeForJsonb(items)],
	)) as unknown[];
	return updated.length;
}

/**
 * The sequence-id tables the counter-lane doors REFUSE outright (RCD-24): a
 * dd1604 pending task never owns a matrix_counter value — a counter allocation
 * would hold the section's counter row lock until the caller's transaction
 * commits (the reason the table has its own sequence), and an explicit-id
 * GREATEST raise would mint ids the sequence later collides with.
 * matrix_activity is NOT listed: the suite corpus plants its frozen activity
 * rows at their recorded ids through the explicit-id door
 * (test_data/test_corpus/ensure.ts) — a pre-existing lane this change leaves
 * as it was.
 */
const COUNTER_LANE_REFUSED_TABLES: readonly string[] = ['matrix_pending_task'];

/**
 * REFUSE a counter-lane insert (insertMatrixRecordWithCounter, the explicit-id
 * doors) into a COUNTER_LANE_REFUSED_TABLES table. ONE chokepoint under every
 * door that could try (create, duplicate, import, a TM undelete, an archive
 * restore, a tool register): the section itself is also consultation-only,
 * this is the belt under those suspenders.
 */
function assertCounterLaneTable(tableName: string, door: string): void {
	if (!COUNTER_LANE_REFUSED_TABLES.includes(tableName)) return;
	throw new DedaloError('internal.invariant', {
		message: `${door}: '${tableName}' allocates its section_id from its own sequence — a matrix_counter allocation or an explicit id is refused (insertMatrixRowSequenceId is its door)`,
		coordinates: { table: tableName },
	});
}

/**
 * Insert a row whose section_id the TABLE allocates from its own sequence —
 * the activity log shape (matrix_activity.section_id DEFAULT nextval(…)), where
 * the row is an append-only event and no counter row exists for the tipo.
 * Exactly the tables whose schema carries that default may use this door: a
 * table without it inserts a NULL section_id, which is a record with no
 * address, so the door refuses any other table by name.
 *
 * Returns the allocated section_id. Every jsonb value goes through json_codec.
 */
export const SEQUENCE_ID_MATRIX_TABLES: readonly string[] = [
	'matrix_activity',
	// dd1604 Pending tasks (RCD-24, 0016): a row written INSIDE a caller's save
	// transaction must not hold a matrix_counter row lock until its COMMIT
	'matrix_pending_task',
];

export async function insertMatrixRowSequenceId(
	tableName: string,
	sectionTipo: string,
	values: MatrixWriteValues,
	capability?: symbol,
): Promise<number> {
	assertNotReadOnlyRequest('insertMatrixRowSequenceId');
	assertWritableTable(tableName, 'insertMatrixRowSequenceId', capability);
	if (!SEQUENCE_ID_MATRIX_TABLES.includes(tableName)) {
		throw new DedaloError('internal.invariant', {
			message: `insertMatrixRowSequenceId: '${tableName}' allocates no section_id sequence — use insertMatrixRecordWithCounter`,
			coordinates: { table: tableName },
		});
	}
	const columns = Object.keys(values) as MatrixJsonbColumn[];
	if (columns.length === 0) {
		throw new DedaloError('internal.invariant', {
			message: 'insertMatrixRowSequenceId: empty values payload',
			coordinates: { table: tableName, section_tipo: sectionTipo },
		});
	}
	const parameters: (string | null)[] = [sectionTipo];
	const placeholders: string[] = [];
	for (const column of columns) {
		if (!MATRIX_JSONB_COLUMNS.includes(column)) {
			throw new DedaloError('internal.invariant', {
				message: `insertMatrixRowSequenceId: column '${column}' is not allowlisted (spec §7.6)`,
				coordinates: { table: tableName, column },
			});
		}
		parameters.push(toBoundParameter(values[column], false));
		placeholders.push(`$${parameters.length}::text::jsonb`);
	}
	const rows = (await sql.unsafe(
		`INSERT INTO "${tableName}" (section_tipo, ${columns.map((column) => `"${column}"`).join(', ')})
		 VALUES ($1, ${placeholders.join(', ')})
		 RETURNING section_id`,
		parameters,
	)) as { section_id: number }[];
	return Number(rows[0]?.section_id);
}

/**
 * The same door for MANY rows of one table and section tipo: ONE multi-row
 * INSERT (the obligation ledger's deferred recomputes — one statement per page,
 * RCZ-012). Every row names the SAME columns (one VALUES shape). Returns the
 * allocated section_ids ASCENDING — not paired with `rows` (Postgres promises
 * no RETURNING order): a caller that must pair an id with its row inserts it
 * through insertMatrixRowSequenceId, one row.
 */
export async function insertMatrixRowsSequenceId(
	tableName: string,
	sectionTipo: string,
	rows: readonly MatrixWriteValues[],
	capability?: symbol,
): Promise<number[]> {
	assertNotReadOnlyRequest('insertMatrixRowsSequenceId');
	assertWritableTable(tableName, 'insertMatrixRowsSequenceId', capability);
	if (!SEQUENCE_ID_MATRIX_TABLES.includes(tableName)) {
		throw new DedaloError('internal.invariant', {
			message: `insertMatrixRowsSequenceId: '${tableName}' allocates no section_id sequence — use insertMatrixRecordWithCounter`,
			coordinates: { table: tableName },
		});
	}
	if (rows.length === 0) return [];
	const columns = sequenceRowColumns(rows, tableName, sectionTipo);
	const parameters: (string | null)[] = [sectionTipo];
	const tuples: string[] = [];
	for (const values of rows) {
		const placeholders = ['$1'];
		for (const column of columns) {
			parameters.push(toBoundParameter(values[column], false));
			placeholders.push(`$${parameters.length}::text::jsonb`);
		}
		tuples.push(`(${placeholders.join(', ')})`);
	}
	const returned = (await sql.unsafe(
		`INSERT INTO "${tableName}" (section_tipo, ${columns.map((column) => `"${column}"`).join(', ')})
		 VALUES ${tuples.join(', ')}
		 RETURNING section_id`,
		parameters,
	)) as { section_id: number }[];
	return returned.map((row) => Number(row.section_id)).sort((a, b) => a - b);
}

/** The one column set every row names (allowlisted), or a refusal. */
function sequenceRowColumns(
	rows: readonly MatrixWriteValues[],
	tableName: string,
	sectionTipo: string,
): MatrixJsonbColumn[] {
	const columns = Object.keys(rows[0] as MatrixWriteValues) as MatrixJsonbColumn[];
	if (columns.length === 0) {
		throw new DedaloError('internal.invariant', {
			message: 'insertMatrixRowsSequenceId: empty values payload',
			coordinates: { table: tableName, section_tipo: sectionTipo },
		});
	}
	for (const column of columns) {
		if (!MATRIX_JSONB_COLUMNS.includes(column)) {
			throw new DedaloError('internal.invariant', {
				message: `insertMatrixRowsSequenceId: column '${column}' is not allowlisted (spec §7.6)`,
				coordinates: { table: tableName, column },
			});
		}
	}
	const shape = columns.join(',');
	if (rows.some((values) => Object.keys(values).join(',') !== shape)) {
		throw new DedaloError('internal.invariant', {
			message: 'insertMatrixRowsSequenceId: the rows name different columns (one VALUES shape)',
			coordinates: { table: tableName, section_tipo: sectionTipo },
		});
	}
	return columns;
}

/**
 * Append one row to matrix_updates — the (id, data) data-version / migration
 * log (PHP update_dedalo_data_version). NOT a record table (no section
 * address, so not on MATRIX_TABLE_ALLOWLIST); the ONLY writer is this door,
 * used by the update engine's version row and a migration's marker row.
 */
export async function appendMatrixUpdateRow(data: Record<string, unknown>): Promise<void> {
	assertNotReadOnlyRequest('appendMatrixUpdateRow');
	await sql.unsafe('INSERT INTO "matrix_updates" ("data") VALUES ($1::text::jsonb)', [
		encodeForJsonb(data),
	]);
}

/**
 * The APPEND-ONLY EVENT tables a retention window may prune by age
 * (core/retention/prune.ts). Deliberately NOT the record tables: a heritage
 * record is removed by a curator through the delete door, never by a clock, and
 * this door exists so that rule is enforced by an allowlist rather than by
 * everyone remembering it.
 */
export const AGE_PRUNABLE_MATRIX_TABLES: readonly string[] = ['matrix_activity'];

/**
 * Count (dry) or remove (apply) the event rows older than `cutoffIso`, in
 * KEYSET BATCHES (T1-24 / S17): each step is ONE short autocommit statement
 * over at most `batchRows` rows in `("timestamp", id)` order, so a 33 M-row log
 * never meets the statement ceiling as one statement, and the rows a step
 * removed stay removed whatever happens to the next (batched_prune.ts).
 *
 * The SAME predicate answers both, so what an operator is shown before they
 * commit is exactly what the commit removes — per step. Lives here because this
 * file is the matrix DML writer home (sql_confinement T2): the retention
 * registry decides WHETHER and WHEN, the writer owns the statement.
 */
export async function pruneMatrixEventRowsByAge(
	tableName: string,
	cutoffIso: string,
	options: PruneBatchOptions,
): Promise<PruneBatchOutcome> {
	assertNotReadOnlyRequest('pruneMatrixEventRowsByAge');
	assertWritableTable(tableName, 'pruneMatrixEventRowsByAge');
	if (!AGE_PRUNABLE_MATRIX_TABLES.includes(tableName)) {
		throw new DedaloError('internal.invariant', {
			message: `pruneMatrixEventRowsByAge: '${tableName}' is not an append-only event table — records are deleted by a curator, not by a clock`,
			coordinates: { table: tableName },
		});
	}
	if (isInTransaction()) {
		// A batch that commits only with the caller's transaction is the
		// unbatched prune again (one statement's worth of locks and ceiling).
		throw new DedaloError('internal.invariant', {
			message: 'pruneMatrixEventRowsByAge: must run outside a transaction (each batch commits)',
			coordinates: { table: tableName },
		});
	}
	return pruneInBatches(
		(after, limit, apply) => pruneMatrixEventRowsStep(tableName, cutoffIso, after, limit, apply),
		options,
	);
}

/**
 * One keyset step of pruneMatrixEventRowsByAge: the next `limit` rows older
 * than the cutoff after `after`, removed when `apply`. The cursor travels as
 * the column's own text (µs exact), never a JS Date.
 */
async function pruneMatrixEventRowsStep(
	tableName: MatrixTableName,
	cutoffIso: string,
	after: PruneCursor | null,
	limit: number,
	apply: boolean,
): Promise<PruneStepResult> {
	const params: (string | number)[] = [cutoffIso, limit];
	let keyset = '';
	if (after !== null) {
		params.push(after.ts, after.id);
		keyset = ' AND ("timestamp", id) > ($3::timestamp, $4::bigint)';
	}
	const removal = apply
		? `, d AS (DELETE FROM "${tableName}" t USING b WHERE t.id = b.id RETURNING 1)`
		: ', d AS (SELECT 1 WHERE false)';
	const rows = (await sql.unsafe(
		`WITH b AS (SELECT "timestamp" AS ts, id FROM "${tableName}"
		            WHERE "timestamp" < ${sessionWallClockCutoff('$1')}${keyset}
		            ORDER BY "timestamp", id LIMIT $2)${removal},
		      l AS (SELECT ts::text AS last_ts, id AS last_id FROM b ORDER BY ts DESC, id DESC LIMIT 1)
		 SELECT (SELECT count(*) FROM b)::int AS seen, (SELECT count(*) FROM d)::int AS deleted,
		        l.last_ts, l.last_id
		 FROM (SELECT 1) one LEFT JOIN l ON true`,
		params,
	)) as PruneStepRow[];
	return pruneStepResult(rows[0]);
}

/** Delete one record. Returns the number of rows removed (0 or 1). */
export async function deleteMatrixRecord(
	tableName: string,
	sectionTipo: string,
	sectionId: number,
	capability?: symbol,
): Promise<number> {
	assertNotReadOnlyRequest('deleteMatrixRecord');
	assertWritableTable(tableName, 'deleteMatrixRecord', capability);
	const deleted = (await sql.unsafe(
		`DELETE FROM "${tableName}" WHERE section_tipo = $1 AND section_id = $2 RETURNING id`,
		[sectionTipo, sectionId],
	)) as unknown[];
	return deleted.length;
}

export { asRawJsonText };
