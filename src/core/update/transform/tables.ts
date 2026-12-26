/**
 * move_data_between_matrix_tables (move_to_table) executor — relocate a
 * section's rows from one matrix table to another (UPDATE_PROCESS Phase 5).
 * PHP INSERT…SELECT (id omitted) + DELETE per tipo, one transaction each.
 * Re-expressed against the SPLIT columns (MATRIX_COPY_COLUMNS) instead of the
 * PHP legacy `datos` (WC-025 functional port).
 */

import { assertMatrixTable, BULK_WRITABLE_MATRIX_TABLES } from '../../db/matrix.ts';
import { carryCounterHighWaterMark, MATRIX_COPY_COLUMNS } from '../../db/matrix_write.ts';
import { sql, withTransaction } from '../../db/postgres.ts';
import {
	carryPendingTaskAddresses,
	PENDING_TASK_TABLE,
} from '../../section_record/pending_task_store.ts';
import { fireSaveEvent } from '../../section_record/save_event.ts';
import type { TableMoveItem } from './definitions.ts';
import type { TransformRecorder } from './report.ts';

const TIPO_RE = /^[a-z]+[0-9]+$/;

/**
 * Validate ONE definition item; returns the message to record, or null when the
 * item may run. Identifier gate: `source_section` must be a tipo and both table
 * names must be allowlist members (they are interpolated into raw SQL).
 *
 * D4 (FIXED 2026-08-09) — `source_table === target_table` is now REFUSED before
 * any SQL runs. The self-move issued `INSERT INTO t SELECT … FROM t WHERE
 * section_tipo = $1` followed by `DELETE FROM t WHERE section_tipo = $1`, so on
 * `matrix_activity_diffusion` — the ONE allowlisted table with no
 * UNIQUE (section_id, section_tipo) — the section was duplicated and then BOTH
 * copies deleted inside a COMMITTED transaction, with `errors: []` and a report
 * claiming a clean move. These transforms write no Time Machine trail, so the
 * loss was unrecoverable short of a database backup. On the other 22 tables the
 * unique index turned the same item into a raw PostgresError that escaped the
 * executor and silently dropped every remaining item of the definition file.
 */
function validateTableMoveItem(item: TableMoveItem): string | null {
	const sectionTipo = item.source_section;
	const source = item.source_table;
	const target = item.target_table;
	if (
		!TIPO_RE.test(sectionTipo ?? '') ||
		!BULK_WRITABLE_MATRIX_TABLES.includes(source) ||
		!BULK_WRITABLE_MATRIX_TABLES.includes(target)
	) {
		return `move_to_table: invalid item ${sectionTipo} ${source}→${target}`;
	}
	if (source === target) {
		return `move_to_table: refused self-move ${sectionTipo} ${source}→${target} (source and target table are the same)`;
	}
	return null;
}

export async function executeMoveToTable(
	rawItems: unknown,
	recorder: TransformRecorder,
): Promise<void> {
	const items = Array.isArray(rawItems) ? (rawItems as TableMoveItem[]) : [];
	for (const item of items) {
		const invalid = validateTableMoveItem(item);
		if (invalid !== null) recorder.error(invalid);
		else await moveSectionTable(item, recorder);
	}
}

/** Move ONE valid item's rows (dry run: count and report only). */
async function moveSectionTable(item: TableMoveItem, recorder: TransformRecorder): Promise<void> {
	const sectionTipo = item.source_section;
	const source = item.source_table;
	const target = item.target_table;
	const count = await sectionRowCount(source, sectionTipo);
	if (count === 0) return;
	const move = { kind: 'table', sectionTipo, fromTable: source, toTable: target } as const;
	if (recorder.dryRun) {
		recordTableMove(recorder, move, count, await carryPendingTaskAddresses(move, false));
		return;
	}
	const { moved, carried } = await moveRowsWithTasks(move);
	recordTableMove(recorder, move, moved, carried);
}

/** The rows of a section in one table. */
async function sectionRowCount(table: string, sectionTipo: string): Promise<number> {
	assertMatrixTable(table);
	const rows = (await sql.unsafe(
		`SELECT count(*)::int AS count FROM "${table}" WHERE section_tipo = $1`,
		[sectionTipo],
	)) as { count: number }[];
	return rows[0]?.count ?? 0;
}

/**
 * ONE transaction: copy the section's rows to the target table, delete them
 * from the source, and carry the Pending tasks that address them to the new
 * table (pending_task_store carryPendingTaskAddresses). Returns the rows moved and
 * the tasks carried.
 *
 * The source table is LOCKED against every writer first (RDA-152): the copy and the
 * delete take a snapshot each, and a record created or saved between the two was
 * deleted without having been copied. A writer in flight is waited for and its row
 * moves with the rest; a later one waits for this transaction.
 *
 * ON THE SERVING ENGINE (RCZ-128, the RCY-235 class): a table move relocates each
 * row VERBATIM — its address (section_tipo/section_id) and its content are
 * unchanged, so no observer source changed and the RAG index (keyed by address)
 * holds the same text. What it does owe is the SECTION-DATA fan-out: every cache
 * built over the section's rows (datalists, the security/filter caches) is told,
 * after COMMIT (save_event.ts fireSaveEvent — once per section per transaction).
 *
 * …and the TRIGGER-DERIVED STORES (matrix_relation_index, matrix_string_search): they are
 * keyed by ADDRESS only, with no table column, so the copy's INSERT trigger indexes each
 * record and the source DELETE's trigger then deletes those very rows — every record of the
 * section would leave the inverse index and the string search. A no-op `UPDATE OF
 * section_tipo` on the moved rows, after the DELETE, re-fires both syncs (delete by the old
 * address, insert from the row) inside the same transaction.
 */
async function moveRowsWithTasks(move: {
	kind: 'table';
	sectionTipo: string;
	fromTable: string;
	toTable: string;
}): Promise<{ moved: number; carried: number }> {
	const columns = MATRIX_COPY_COLUMNS.map((column: string) => `"${column}"`).join(',');
	return withTransaction(async () => {
		await sql.unsafe(`LOCK TABLE "${move.fromTable}" IN SHARE ROW EXCLUSIVE MODE`);
		const moved = await sectionRowCount(move.fromTable, move.sectionTipo);
		await sql.unsafe(
			`INSERT INTO "${move.toTable}" (${columns}) SELECT ${columns} FROM "${move.fromTable}" WHERE section_tipo = $1`,
			[move.sectionTipo],
		);
		await sql.unsafe(`DELETE FROM "${move.fromTable}" WHERE section_tipo = $1`, [move.sectionTipo]);
		// SEC7-224: carry the section_id counter high-water mark via T2 writer home.
		await carryCounterHighWaterMark(move.fromTable, move.toTable, move.sectionTipo);
		// re-derive the address-keyed stores the source DELETE just took away (see above)
		await sql.unsafe(
			`UPDATE "${move.toTable}" SET section_tipo = section_tipo WHERE section_tipo = $1`,
			[move.sectionTipo],
		);
		await fireSaveEvent(move.sectionTipo);
		// the Pending tasks that address these records now name the new table
		return { moved, carried: await carryPendingTaskAddresses(move, true) };
	});
}

/** The report of one table move (dry run or applied — the same lines). */
function recordTableMove(
	recorder: TransformRecorder,
	move: { sectionTipo: string; fromTable: string; toTable: string },
	count: number,
	carried: number,
): void {
	if (carried > 0)
		recorder.record({
			op: 'update',
			table: PENDING_TASK_TABLE,
			target: move.sectionTipo,
			detail: `pending tasks carried (${carried})`,
		});
	recorder.record({
		op: 'insert',
		table: move.toTable,
		target: move.sectionTipo,
		detail: `${count} rows from ${move.fromTable}`,
	});
	recorder.record({
		op: 'delete',
		table: move.fromTable,
		target: move.sectionTipo,
		detail: `${count} rows`,
	});
}
