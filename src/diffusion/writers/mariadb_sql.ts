/**
 * MariaDB SQL writer — the 'sql' DiffusionWriter (DIFFUSION_SPEC §4.3).
 *
 * Consumes ProjectedRows (the lang ladder's output) and lands them in the
 * plan's target database through src/diffusion/targets/mariadb/ — the only
 * MariaDB surface in the tree. The writer knows the PLAN (tables, columns),
 * never the ontology.
 *
 * Session lifecycle (WriterSession contract, writers/types.ts):
 * - open(plan): pool for plan.target.database + LOUD reachability probe —
 *   a missing/ungranted database is MissingTargetDatabaseError (typed config
 *   failure at open, before any schema or row work; never auto-created).
 * - ensureSchema(): ONCE per run, serialized table by table: CREATE TABLE IF
 *   NOT EXISTS → INFORMATION_SCHEMA column diff → additive ALTER ADD. DDL
 *   auto-commits in MariaDB, so this NEVER runs inside a row transaction
 *   (plan D5.7) — deliberately unlike the old engine, which re-ran
 *   create/ensure inside every insert_table_data transaction.
 * - writeRows(): multi-row upserts (~DEDALO_DIFFUSION_BATCH_ROWS rows per
 *   statement, byte-budget capped) inside ONE transaction per call — the
 *   old engine's one-INSERT-per-record loop is deliberately replaced.
 * - removeRecords(): batched DELETE by section_id; a missing table/database
 *   (errno 1146/1049) is a tolerated no-op — the old engine's delete
 *   posture, kept verbatim. Fails CLOSED (ruling D7): a removal it cannot
 *   prove complete (a DELETE that threw, markers not withdrawn) answers
 *   `unconfirmed` — the runner's durable pending debt — never a bare throw.
 * - close(): per-table {table_name, records_affected, records_count} — the
 *   old engine's engine_response.tables shape (lib/types.ts:186), which the
 *   byte-identical client renders.
 * - abort(): no-op — SQL work is transactional; anything uncommitted was
 *   already rolled back by the failed writeRows call.
 *
 * Every statement that can WAIT on a target-side lock runs through
 * boundSqlTargetStatement (core/diffusion_bridge/target_lock.ts): the runner
 * calls this writer inside its fenced unit, which keeps its target for as long
 * as a statement waits — a metadata lock held by the public site's long read
 * would otherwise hold the target fence (and every door on it) for MariaDB's
 * default `lock_wait_timeout`, a day. Waited out, the statement fails (errno
 * 1205), the unit rolls back and the run fails loudly — except an unpublish's
 * DELETE, which removeRecords answers `unconfirmed` (durable pending debt).
 */

import { readString } from '../../config/readers.ts';
import { globalRowKey } from '../../core/diffusion_bridge/global_tables.ts';
import { boundSqlTargetStatement } from '../../core/diffusion_bridge/target_lock.ts';
import { DedaloError, isDedaloError } from '../../core/errors/index.ts';
import { globalKeyType } from '../plan/global_tables.ts';
import type { FieldPlan, GlobalTablePlan, PublicationPlan, SectionPlan } from '../plan/types.ts';
import { deriveGlobalRows } from '../project/global_table.ts';
import type { ProjectedRow } from '../project/lang_ladder.ts';
import type { MariadbExecResult } from '../targets/mariadb/db.ts';
import {
	getTargetPool,
	isMissingDatabaseError,
	isMissingTableError,
	probeTargetDatabase,
	valueRejection,
} from '../targets/mariadb/db.ts';
import {
	columnStorageBytes,
	DEFAULT_UPSERT_BATCH_BYTES,
	DEFAULT_UPSERT_BATCH_ROWS,
	fieldSqlType,
	generateAddColumns,
	generateBatchUpsert,
	generateColumnsQuery,
	generateCreateTable,
	generateDelete,
	generateKeysQuery,
	generatePublicationSchemaStatements,
	generateSelectHeld,
	type LiveColumn,
	liveRowSizeViolation,
	liveTableKeys,
	mergePublicationSchema,
	PUBLICATION_SCHEMA_TABLE,
	planUpsertBatches,
	tableColumnFields,
} from '../targets/mariadb/sql_generator.ts';
import { applyTableState } from '../targets/mediastore/media_index.ts';
import { WriterRunLog } from './files.ts';
import type {
	ArtifactEvent,
	DiffusionWriter,
	TableCounters,
	WriteBatchResult,
	WriterCloseContext,
	WriterContinuity,
	WriterOpenContext,
	WriterRunSummary,
	WriterSession,
} from './types.ts';

/** Max section_ids per DELETE statement (IN-list kept boring and bounded). */
const DELETE_BATCH_IDS = 500;

/** Row cap per upsert statement (plan D1: DEDALO_DIFFUSION_BATCH_ROWS, default 200). */
function upsertBatchRows(): number {
	const configured = Number(readString('DEDALO_DIFFUSION_BATCH_ROWS'));
	return Number.isFinite(configured) && configured > 0
		? Math.floor(configured)
		: DEFAULT_UPSERT_BATCH_ROWS;
}

/**
 * The distinct global tables a plan writes (by name — the compiler refused two
 * nodes under one name, so one name is one anatomy).
 */
function distinctGlobalTables(plan: PublicationPlan): GlobalTablePlan[] {
	const byName = new Map<string, GlobalTablePlan>();
	for (const section of plan.sections) {
		for (const global of section.globalTables ?? []) {
			if (!byName.has(global.schema.tableName)) byName.set(global.schema.tableName, global);
		}
	}
	return [...byName.values()];
}

/** Anything `unsafe` can run on: the pool or one of its transactions. */
type SqlRunner = { unsafe(sql: string, params: (string | number | null)[]): Promise<unknown> };

/** Upsert rows into one table in byte-capped multi-row statements; returns affected rows. */
async function upsertRows(
	runner: SqlRunner,
	table: SectionPlan,
	rows: ProjectedRow[],
): Promise<number> {
	const columnNames = tableColumnFields(table).map((field) => field.columnName);
	const batches = planUpsertBatches(rows, columnNames, {
		maxRowsPerStatement: upsertBatchRows(),
		maxBytesPerStatement: DEFAULT_UPSERT_BATCH_BYTES,
	});
	let affectedRows = 0;
	for (const batch of batches) {
		const statement = generateBatchUpsert(table.tableName, columnNames, batch);
		let result: MariadbExecResult;
		try {
			result = (await runner.unsafe(
				boundSqlTargetStatement(statement.sql),
				statement.params,
			)) as MariadbExecResult;
		} catch (error) {
			throw rejectedValueError(table, batch, error) ?? error;
		}
		affectedRows += result.affectedRows ?? 0;
	}
	return affectedRows;
}

/** The remedy's second half: schema evolution is additive-only, the live column never follows. */
const THEN_ALTER =
	'then ALTER the live column (published columns are never retyped), or shorten the value.';

/**
 * What the operator must do about a refused value. Only errno 1406 is about LENGTH:
 * 1264 (out of range) and 1366 (incorrect value) are a value of the wrong kind for the
 * column. A too-long value is measured against its DECLARED type first — VARCHAR(n) in
 * characters, TEXT / MEDIUMTEXT in bytes. Past that limit the ontology is what must
 * widen (dropping the table would only recreate the same column); only a value the
 * declared type holds proves the live column narrower than the ontology.
 */
function refusalRemedy(errno: number, field: FieldPlan | undefined, value: string | null): string {
	if (field === undefined) return 'The column is not in the publication plan.';
	const declared = fieldSqlType(field);
	if (errno !== 1406) {
		return `The ontology declares ${declared}: the value does not match the column's type, range or charset — check the field's source data and model in the ontology, and that the live column has the declared type.`;
	}
	return tooLongRemedy(declared, declaredCapacity(declared, field), value);
}

/** What a declared type holds, in the unit MariaDB counts it by. */
interface DeclaredCapacity {
	/** null = the type declares no length. */
	limit: number | null;
	unit: 'characters' | 'bytes';
	sizeOf: (value: string) => number;
	/** The wider type the ontology offers, as the remedy names it. */
	wider: string;
}

function declaredCapacity(declared: string, field: FieldPlan): DeclaredCapacity {
	const varchar = /^VARCHAR\((\d+)\)$/.exec(declared);
	if (varchar !== null) {
		return {
			limit: Number(varchar[1]),
			unit: 'characters',
			sizeOf: (value) => [...value].length,
			wider: '',
		};
	}
	return {
		limit: columnStorageBytes(field),
		unit: 'bytes',
		sizeOf: (value) => Buffer.byteLength(value, 'utf8'),
		wider: ' to field_mediumtext',
	};
}

/** The errno 1406 half of {@link refusalRemedy}: the value against its declared type. */
function tooLongRemedy(declared: string, capacity: DeclaredCapacity, value: string | null): string {
	const { limit, unit, wider } = capacity;
	if (limit === null || value === null) {
		return `The ontology declares ${declared}: check that the live column has that type.`;
	}
	const size = capacity.sizeOf(value);
	if (size <= limit) {
		return `The ontology declares ${declared}, so the live column is older and narrower: published columns are never retyped — ALTER it (or drop the table and re-publish).`;
	}
	const excess = `The ontology declares ${declared}, which holds ${limit} ${unit}; this value has ${size}`;
	if (declared === 'MEDIUMTEXT') {
		return `${excess}: the ontology has no wider text field, so the field must publish less data.`;
	}
	return `${excess}: widen the field there${wider}, ${THEN_ALTER}`;
}

/**
 * A strict-mode value refusal named down to the record: table, column, section_id,
 * lang, the value's length and the type the ontology declares. Left raw it was an
 * untyped `diffusion.run_failed` naming nothing. The remedy is refusalRemedy's.
 */
export function rejectedValueError(
	table: SectionPlan,
	batch: ProjectedRow[],
	error: unknown,
): DedaloError | null {
	const rejection = valueRejection(error);
	if (rejection === null) return null;
	const row = batch[rejection.row - 1];
	const field = tableColumnFields(table).find((f) => f.columnName === rejection.column);
	const value = row?.columns[rejection.column] ?? null;
	const record = row
		? `section_id ${row.sectionId}, lang ${row.lang ?? '-'}`
		: `statement row ${rejection.row}`;
	const length = value === null ? '' : ` (${[...value].length} chars)`;
	const message = `MariaDB refused a value (errno ${rejection.errno}) for ${table.tableName}.${rejection.column}, ${record}${length}. ${refusalRemedy(rejection.errno, field, value)}`;
	return new DedaloError('diffusion.value_rejected', {
		message,
		publicMessage: message,
		coordinates: {
			table: table.tableName,
			column: rejection.column,
			section_id: row ? Number(row.sectionId) : '',
			errno: rejection.errno,
		},
		cause: error,
	});
}

/**
 * Batched DELETE by section_id. A missing table or database means "nothing was
 * ever published there" — a zero-row no-op (oracle errno 1146/1049 posture).
 * `progress.rows` counts as each statement returns, so a caller that catches a
 * LATER chunk's failure still knows what the earlier chunks removed.
 */
async function deleteByIds(
	runner: SqlRunner,
	tableName: string,
	sectionIds: readonly (number | string)[],
	progress: { rows: number } = { rows: 0 },
): Promise<number> {
	const before = progress.rows;
	for (let offset = 0; offset < sectionIds.length; offset += DELETE_BATCH_IDS) {
		const statement = generateDelete(
			tableName,
			sectionIds.slice(offset, offset + DELETE_BATCH_IDS),
		);
		try {
			const result = (await runner.unsafe(
				boundSqlTargetStatement(statement.sql),
				statement.params,
			)) as MariadbExecResult;
			progress.rows += result.affectedRows ?? 0;
		} catch (error) {
			if (isMissingTableError(error) || isMissingDatabaseError(error)) break;
			throw error;
		}
	}
	return progress.rows - before;
}

/** The unconfirmed answer of a removal (RCX-065 / RCY-244): fixed reasons, cause LOG-ONLY. */
function unconfirmedRemoval(
	sectionIds: readonly (number | string)[],
	deleted: number,
	reason: string,
): WriteBatchResult {
	return { written: 0, deleted, unconfirmed: { sectionIds: [...sectionIds], reason } };
}

class MariadbWriterSession implements WriterSession {
	private readonly plan: PublicationPlan;
	private readonly database: string;
	/** Per-table counters (restored on resume: the summary counts the whole run). */
	private readonly log: WriterRunLog;
	private schemaEnsured = false;

	constructor(plan: PublicationPlan, database: string, context?: WriterOpenContext) {
		this.plan = plan;
		this.database = database;
		this.log = new WriterRunLog(
			[
				...plan.sections.map((section) => section.tableName),
				...distinctGlobalTables(plan).map((global) => global.schema.tableName),
			],
			context,
		);
	}

	get continuity(): WriterContinuity {
		return this.log.continuity;
	}

	private countersFor(tableName: string): TableCounters {
		return this.log.countersFor(tableName);
	}

	/**
	 * Schema critical section: serialized per table, strictly BEFORE any DML.
	 * Additive only — existing columns are never retyped or dropped.
	 */
	async ensureSchema(): Promise<void> {
		for (const section of this.plan.sections) await this.ensureTable(section);
		// Global tables: the same three steps, keyed by their VARCHAR composite key.
		for (const global of distinctGlobalTables(this.plan)) {
			await this.ensureTable(global.schema, globalKeyType(global));
		}
		if (this.plan.publicationSchema !== undefined) {
			const pool = getTargetPool(this.database);
			const { create, read } = generatePublicationSchemaStatements(PUBLICATION_SCHEMA_TABLE, {});
			await pool.unsafe(boundSqlTargetStatement(create), []);
			const stored = (await pool.unsafe(boundSqlTargetStatement(read), [])) as { data?: unknown }[];
			const merged = mergePublicationSchema(stored[0]?.data, this.plan.publicationSchema);
			const { replace } = generatePublicationSchemaStatements(PUBLICATION_SCHEMA_TABLE, merged);
			await pool.unsafe(boundSqlTargetStatement(replace.sql), replace.params);
		}
		this.schemaEnsured = true;
	}

	/** CREATE IF NOT EXISTS → INFORMATION_SCHEMA diff → additive ALTER ADD, for one table. */
	private async ensureTable(table: SectionPlan, sectionIdType?: string): Promise<void> {
		const pool = getTargetPool(this.database);
		// 1. Table with the full plan anatomy (no-op when it already exists).
		await pool.unsafe(
			boundSqlTargetStatement(
				generateCreateTable(table, sectionIdType !== undefined ? { sectionIdType } : {}),
			),
			[],
		);

		// 2. Diff live columns against the plan (covers pre-existing tables).
		//    Unbounded on purpose: INFORMATION_SCHEMA takes a high-priority
		//    metadata lock that never queues behind a pending writer.
		const columnsQuery = generateColumnsQuery(this.database, table.tableName);
		const rows = (await pool.unsafe(columnsQuery.sql, columnsQuery.params)) as LiveColumn[];
		const existingColumns = new Set(rows.map((row) => row.COLUMN_NAME));

		// 3. Additive ALTER ADD for every plan column the table lacks — its index
		//    only under the LIVE table's key budget (RCX-209: the 64-key cap counts
		//    the keys the table holds, not the plan's), read the same unbounded way.
		const missingColumns = tableColumnFields(table)
			.map((field) => field.columnName)
			.filter((columnName) => !existingColumns.has(columnName));
		if (missingColumns.length === 0) return;
		// RCZ-181: the row-width budget judged on the LIVE table (it keeps retired columns),
		// refused typed and named BEFORE any ALTER — never a half-applied evolution + errno 1118.
		const tooWide = liveRowSizeViolation(table, rows, missingColumns);
		if (tooWide !== null) {
			throw new DedaloError('diffusion.table_too_wide', {
				message: tooWide,
				publicMessage: tooWide, // public: the column list IS the fix (registry)
				coordinates: { database: this.database, table: table.tableName },
			});
		}
		const keysQuery = generateKeysQuery(this.database, table.tableName);
		const live = liveTableKeys(
			(await pool.unsafe(keysQuery.sql, keysQuery.params)) as { INDEX_NAME: string }[],
		);
		for (const alterSql of generateAddColumns(table, missingColumns, live)) {
			await pool.unsafe(boundSqlTargetStatement(alterSql), []);
		}
	}

	/**
	 * Upsert one section's projected rows: byte-capped multi-row statements,
	 * ONE transaction for the whole call (a write-batch is atomic; a failure
	 * rolls back the entire call and propagates to the runner).
	 */
	async writeRows(section: SectionPlan, rows: ProjectedRow[]): Promise<WriteBatchResult> {
		if (rows.length === 0) return { written: 0, deleted: 0 };
		if (!this.schemaEnsured) {
			const reason =
				'schema-ensure is a serialized run-start step (DDL auto-commits, never mid-DML)';
			throw new Error(
				`mariadb_sql writer: writeRows('${section.tableName}') before ensureSchema() — ${reason}`,
			);
		}

		const pool = getTargetPool(this.database);
		let affectedRows = 0;
		const globalAffected = new Map<string, number>();
		await pool.begin(async (transaction) => {
			affectedRows = await upsertRows(transaction, section, rows);
			// Global tables, in the SAME transaction (one unit with the source
			// rows): delete-then-insert per record, v6 save_global_table_data
			// :2599-2633 — drops a lang the record no longer has, and holds on a
			// legacy table without the (section_id, lang) key.
			for (const global of section.globalTables ?? []) {
				const globalRows = deriveGlobalRows(section, global, rows);
				const keys = [...new Set(globalRows.map((row) => String(row.sectionId)))];
				const deleted = await deleteByIds(transaction, global.schema.tableName, keys);
				const written = await upsertRows(transaction, global.schema, globalRows);
				globalAffected.set(global.schema.tableName, deleted + written);
			}
		});

		const counters = this.countersFor(section.tableName);
		counters.records_affected += affectedRows;
		counters.records_count += rows.length;
		for (const [tableName, affected] of globalAffected) {
			const globalCounters = this.countersFor(tableName);
			globalCounters.records_affected += affected;
			globalCounters.records_count += rows.length;
		}

		// S2-31: mirror the committed publish into the media marker store
		// (oracle index.ts:213 — after the write, per table; marker failures
		// are reported but never fail the diffusion, index.ts:212-224).
		try {
			const publishedIds = [...new Set(rows.map((row) => row.sectionId))];
			await applyTableState(
				this.database,
				section.tableName,
				section.sectionTipo,
				publishedIds,
				[],
			);
		} catch (error) {
			this.reportUnwrittenMarkers(section.tableName, error);
		}
		return { written: rows.length, deleted: 0 };
	}

	/**
	 * Remove published records (unpublish sentinel + delete propagation). A
	 * missing table or database means "nothing was ever published there" —
	 * tolerated as a zero-row no-op (oracle errno 1146/1049 posture).
	 *
	 * Fails CLOSED (ruling D7): an unpublish this call cannot PROVE complete comes
	 * back `unconfirmed`, which the runner turns into a run error AND durable
	 * dd1758 unpublish_pending debt the retry drain re-runs — never a throw that
	 * fails the run with no record of what it already removed (RCY-244). That
	 * covers BOTH halves:
	 * - the rows: the DELETEs autocommit statement by statement, so a throw after
	 *   the source DELETE (the global table's DELETE, a later chunk, a dropped
	 *   connection) leaves the record half-withdrawn — and even the FIRST
	 *   statement's throw cannot prove it did not commit (a connection lost after
	 *   the server's commit). A ledgered unpublish is always safe to retry: the
	 *   DELETE is idempotent and the drain asks the matrix verdict first. The
	 *   markers are still withdrawn on that path, so the media fails closed now.
	 * - the markers (RCX-065, WC-2026-10-21-unpublish-markers-durable): a marker
	 *   left behind keeps the record's media anonymously served, and no automatic
	 *   reconcile heals it (pub/ is derived FROM dbs/).
	 */
	async removeRecords(
		section: SectionPlan,
		sectionIds: (number | string)[],
	): Promise<WriteBatchResult> {
		if (sectionIds.length === 0) return { written: 0, deleted: 0 };
		const progress = { rows: 0 };
		let rowsFailed = false;
		try {
			await this.deleteRecordRows(section, sectionIds, progress);
		} catch (error) {
			console.error(
				`[diffusion sql] row removal failed for ${this.database}.${section.tableName} (some rows may be gone; the unpublish stays pending for the retry queue):`,
				error,
			);
			rowsFailed = true;
		}
		const markersWithdrawn = await this.withdrawMarkers(section, sectionIds);
		if (rowsFailed) {
			// A fixed sentence: the raw cause is LOG-ONLY (logged just above).
			return unconfirmedRemoval(
				sectionIds,
				progress.rows,
				'rows not removed (cause in the server log)',
			);
		}
		if (!markersWithdrawn) {
			return unconfirmedRemoval(
				sectionIds,
				progress.rows,
				'media markers not withdrawn (cause in the server log)',
			);
		}
		return { written: 0, deleted: progress.rows };
	}

	/**
	 * The records the section's table holds (WriterSession.holds): a missing table or
	 * database holds none; any other failure throws (the target cannot be asked).
	 */
	async holds(section: SectionPlan, sectionIds: (number | string)[]): Promise<(number | string)[]> {
		const held = new Set<string>();
		for (let offset = 0; offset < sectionIds.length; offset += DELETE_BATCH_IDS) {
			const statement = generateSelectHeld(
				section.tableName,
				sectionIds.slice(offset, offset + DELETE_BATCH_IDS),
			);
			try {
				const rows = (await getTargetPool(this.database).unsafe(
					boundSqlTargetStatement(statement.sql),
					statement.params,
				)) as { section_id: unknown }[];
				for (const row of rows) held.add(String(row.section_id));
			} catch (error) {
				if (isMissingTableError(error) || isMissingDatabaseError(error)) return [];
				throw error;
			}
		}
		return sectionIds.filter((sectionId) => held.has(String(sectionId)));
	}

	/**
	 * The record's source rows, then its global rows (v6 publication=no
	 * :1439-1483). `progress` counts the SOURCE rows removed so far.
	 */
	private async deleteRecordRows(
		section: SectionPlan,
		sectionIds: (number | string)[],
		progress: { rows: number },
	): Promise<void> {
		await this.deleteCounted(section.tableName, sectionIds, progress);
		const globalKeys = sectionIds.map((id) => globalRowKey(section.sectionTipo, id));
		for (const global of section.globalTables ?? []) {
			await this.deleteCounted(global.schema.tableName, globalKeys, { rows: 0 });
		}
	}

	/** deleteByIds on the pool, charging the table's counter with what committed — even on a throw. */
	private async deleteCounted(
		tableName: string,
		ids: readonly (number | string)[],
		progress: { rows: number },
	): Promise<void> {
		const before = progress.rows;
		try {
			await deleteByIds(getTargetPool(this.database), tableName, ids, progress);
		} finally {
			this.countersFor(tableName).records_affected += progress.rows - before;
		}
	}

	/**
	 * A publication whose media markers failed. `diffusion.target_busy` is the union
	 * lock's timeout: dbs/ was written, so the next media_index reconcile opens the
	 * media and nobody has to act. Any other cause (an unmounted volume, an I/O error)
	 * may have left dbs/ without the marker, and dbs/ is the truth every reconcile
	 * derives from: only a republication or the rebuild brings it back, so the run says so.
	 */
	private reportUnwrittenMarkers(tableName: string, error: unknown): void {
		const heals = isDedaloError(error) && error.code === 'diffusion.target_busy';
		console.error(
			`[media_index] marker publish failed for ${this.database}.${tableName} (rows committed; ${heals ? 'the next media_index reconcile opens their media' : 'a republication or the media index rebuild opens their media'}):`,
			error,
		);
		if (heals) return;
		this.log.errors.add(
			`${tableName}: records published, but their media markers could not be written: media that were not already public stay closed. Check the media volume, then use "Rebuild media index" in Maintenance (cause in the server log)`,
		);
	}

	/** Withdraw the ids' media markers (S2-31) — false when the store refused (cause logged). */
	private async withdrawMarkers(
		section: SectionPlan,
		sectionIds: (number | string)[],
	): Promise<boolean> {
		try {
			await applyTableState(this.database, section.tableName, section.sectionTipo, [], sectionIds);
			return true;
		} catch (error) {
			console.error(
				`[media_index] marker removal failed for ${this.database}.${section.tableName} (the unpublish stays pending for the retry queue):`,
				error,
			);
			return false;
		}
	}

	/** SQL targets publish rows, not files: no artifact ever enters the run manifest. */
	takeArtifacts(): ArtifactEvent[] {
		return [];
	}

	/** Every write committed in MariaDB inside its call; the state is the counters. */
	async checkpoint(): Promise<unknown> {
		return this.log.checkpoint();
	}

	runSummary(): WriterRunSummary {
		return this.log.summary();
	}

	/** Final per-table counts — the old engine_response.tables shape. */
	async close(_context?: WriterCloseContext): Promise<WriterRunSummary> {
		return this.log.summary();
	}

	/**
	 * Nothing to clean for SQL: every write ran inside a transaction that
	 * either committed or already rolled back; schema DDL is idempotent and
	 * additive. Pools are process-cached, not session-owned.
	 */
	async abort(): Promise<void> {
		// no-op by design
	}
}

/** The 'sql' format writer (registry entry; 'socrata' aliases it, dormant). */
export const mariadbSqlWriter: DiffusionWriter = {
	format: 'sql',
	async open(plan: PublicationPlan, context?: WriterOpenContext): Promise<WriterSession> {
		if (plan.target.kind !== 'table') {
			throw new DedaloError('diffusion.invalid_target', {
				message:
					`mariadb_sql writer requires a 'table' target, got '${plan.target.kind}' ` +
					`(element ${plan.elementTipo})`,
				coordinates: { target_kind: plan.target.kind, element_tipo: plan.elementTipo },
			});
		}
		// Loud config gate: unreachable/ungranted database fails the run HERE.
		await probeTargetDatabase(plan.target.database);
		return new MariadbWriterSession(plan, plan.target.database, context);
	},
};
