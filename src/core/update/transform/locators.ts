/**
 * changes_in_locators (move_locator) executor — move a section's records to
 * another section, offsetting each section_id by the destination counter, and
 * rebasing every referencing locator (UPDATE_PROCESS Phase 5).
 *
 * PHP: new_section_id = old_section_id + counter::get_counter_value(new); the
 * primary rows are re-keyed and every OTHER record's embedded locators are
 * rebased. Re-expressed against the split schema (WC-025 functional port): the
 * primary move is a structural UPDATE; the embedded rebase is an app-layer
 * jsonb walk (locator_rewrite.ts) because the id offset is per-reference.
 * `set_move_identification_value` stamps a "Moved from X" reference locator on
 * every moved record (move_identification.ts — written since RCX-148).
 *
 * Three integrity fixes landed 2026-08-09 (defect ledger D1/D2/D3, one wire
 * entry: WC-2026-08-09-changes-in-locators-integrity): the destination counter
 * is ADVANCED past the ids the move consumed, the matrix_time_machine tail is
 * re-keyed with the move, and a malformed section item is REPORTED instead of
 * silently dropped. See each helper's docblock.
 */

import { encodeForJsonb } from '../../db/json_codec.ts';
import { BULK_WRITABLE_MATRIX_TABLES, MATRIX_JSONB_COLUMNS } from '../../db/matrix.ts';
import { sql } from '../../db/postgres.ts';
import { ensureRecordGenerationTable } from '../../db/record_generation.ts';
import {
	carryPendingTaskAddresses,
	PENDING_TASK_TABLE,
	type PendingTaskAddressMove,
} from '../../section_record/pending_task_store.ts';
import type { TipoMoveItem } from './definitions.ts';
import { rebaseLocatorsInValue } from './locator_rewrite.ts';
import {
	type MovedRecords,
	type MoveIdentificationCache,
	setMoveIdentificationValue,
} from './move_identification.ts';
import type { TransformRecorder } from './report.ts';
import { scalarCount } from './sql_util.ts';

const TIPO_RE = /^[a-z]+[0-9]+$/;

/** SELECT the destination counter (PHP counter::get_counter_value; 0 if absent). */
async function counterValue(tipo: string): Promise<number> {
	const rows = (await sql.unsafe('SELECT value FROM matrix_counter WHERE tipo = $1 LIMIT 1', [
		tipo,
	])) as { value: number }[];
	return rows.length > 0 ? Number(rows[0]?.value ?? 0) : 0;
}

/** Both ends of a `{type:'section'}` item are well-formed tipos. */
function isTipoPair(item: TipoMoveItem): boolean {
	return TIPO_RE.test(item.old ?? '') && TIPO_RE.test(item.new ?? '');
}

/**
 * The section moves this executor runs, REPORTING what it refuses.
 *
 * D3 (FIXED 2026-08-09) — a `{type:'section'}` item whose `old`/`new` is not a
 * tipo used to be dropped by a bare `.filter` with no `recorder.error`: an
 * operator's typo produced a report byte-indistinguishable from a clean run, so
 * the upgrade proceeded (move_tld, the add_data hooks, the follow-up portalize)
 * against a section that was never moved. It is now recorded, and the rest of
 * the batch still runs. `type:'component'` items stay SILENT — they are
 * legitimate content of a move_locator definition file, handled by move_tld
 * (tipos.ts), and PHP filters them the same way (class.transform_data.php:1640).
 */
function collectSectionMoves(items: TipoMoveItem[], recorder: TransformRecorder): TipoMoveItem[] {
	const moves: TipoMoveItem[] = [];
	for (const item of items) {
		if (item.type !== 'section') continue;
		if (isTipoPair(item)) moves.push(item);
		else recorder.error(`changes_in_locators: invalid item ${item.old}→${item.new}`);
	}
	return moves;
}

/**
 * Re-key the moved section's matrix_time_machine tail — section_tipo→new and
 * section_id += the SAME base as the primary move, in the same pass.
 *
 * D2 (FIXED 2026-08-09) — matrix_time_machine is deliberately absent from
 * MATRIX_TABLE_ALLOWLIST (it does not carry the standard record columns, and
 * widening that list would let generic matrix code project columns TM lacks),
 * so the allowlist sweep never reached it: every moved record's audit history
 * stayed pointed at coordinates that no longer exist, and every restore/diff
 * the TM UI offers silently showed nothing. Handled here as a NAMED exception,
 * exactly like tipos.ts (`renameColumn('matrix_time_machine', …)`) and
 * portalize.ts (`planTmRelocations`). This restores PHP parity: the oracle
 * passes matrix_time_machine in `$ar_tables` (class.move_locator.php:173-192).
 */
async function moveTimeMachineRows(
	oldTipo: string,
	newTipo: string,
	base: number,
	recorder: TransformRecorder,
): Promise<void> {
	const detail = (rows: number) => `→${newTipo}, id+=${base} (${rows} rows)`;
	if (recorder.dryRun) {
		const count = await scalarCount(
			'SELECT count(*)::int AS count FROM matrix_time_machine WHERE section_tipo = $1',
			[oldTipo],
		);
		if (count > 0)
			recorder.record({
				op: 'update',
				table: 'matrix_time_machine',
				target: oldTipo,
				detail: detail(count),
			});
		return;
	}
	const rows = (await sql.unsafe(
		`UPDATE matrix_time_machine SET section_tipo = $1, section_id = section_id + $2
		 WHERE section_tipo = $3 RETURNING id`,
		[newTipo, base, oldTipo],
	)) as unknown[];
	// The GENERATION fence is keyed by the same address (P0-14): re-key it with
	// the same transform, or a moved record whose history was fenced comes out
	// the other side with no epoch — "no epoch means all history" — and its
	// panel lists the dead record's snapshots again.
	await ensureRecordGenerationTable();
	await sql.unsafe(
		`UPDATE dedalo_ts_record_generation
		    SET section_tipo = $1, section_id = section_id + $2
		  WHERE section_tipo = $3`,
		[newTipo, base, oldTipo],
	);
	if (rows.length > 0)
		recorder.record({
			op: 'update',
			table: 'matrix_time_machine',
			target: oldTipo,
			detail: detail(rows.length),
		});
}

/** Highest section_id held by `tipo` across the tables the move touched. */
async function maxSectionId(tables: string[], tipo: string): Promise<number> {
	if (tables.length === 0) return 0;
	const union = tables
		.map(
			(table) => `SELECT COALESCE(MAX(section_id), 0) AS m FROM "${table}" WHERE section_tipo = $1`,
		)
		.join(' UNION ALL ');
	const rows = (await sql.unsafe(`SELECT COALESCE(MAX(m), 0)::int AS m FROM (${union}) AS moved`, [
		tipo,
	])) as { m: number }[];
	return Number(rows[0]?.m ?? 0);
}

/**
 * Raise the destination counter to the highest section_id the move consumed.
 *
 * D1 (FIXED 2026-08-09) — the base was READ per entry and never written back,
 * so a SECOND entry into the same destination (two definition files, or two
 * lines of one) got the IDENTICAL base and its offset id range overlapped the
 * first one's. The phase-1 UPDATE then hit UNIQUE (section_id, section_tipo)
 * and threw, leaving the section PARTIALLY moved — some tables re-keyed and
 * committed, the rest not, the jsonb rebase never run, no TM trail to restore
 * from. Advancing the counter is a DELIBERATE DIVERGENCE from the PHP oracle,
 * which only reads it (class.transform_data.php:1649-1657); see
 * engineering/wire_contract/WC-2026-08-09-changes-in-locators-integrity.md.
 *
 * GREATEST, never a plain SET: a counter must never go down, and two runs
 * converge. Dry run predicts the value and writes nothing.
 */
async function advanceDestinationCounter(
	oldTipo: string,
	newTipo: string,
	base: number,
	tables: string[],
	recorder: TransformRecorder,
): Promise<void> {
	// Execute: the rows already carry the new tipo. Dry run: they have not
	// moved, so the predicted top id is the source's highest plus the base.
	const measured = await maxSectionId(tables, recorder.dryRun ? oldTipo : newTipo);
	if (measured === 0) return;
	const highest = recorder.dryRun ? measured + base : measured;
	if (!recorder.dryRun) {
		await sql.unsafe(
			`INSERT INTO matrix_counter (tipo, value) VALUES ($1, $2)
			 ON CONFLICT (tipo) DO UPDATE SET value = GREATEST(matrix_counter.value, EXCLUDED.value)`,
			[newTipo, highest],
		);
	}
	recorder.record({
		op: 'advance_counter',
		table: 'matrix_counter',
		target: newTipo,
		detail: `value ≥ ${highest} (was ${base})`,
	});
}

export async function executeChangesInLocators(
	rawItems: unknown,
	recorder: TransformRecorder,
): Promise<void> {
	const items = Array.isArray(rawItems) ? (rawItems as TipoMoveItem[]) : [];
	const sections = collectSectionMoves(items, recorder);
	/** One reference record per (section, component, q) for the whole run (PHP static cache). */
	const identificationCache: MoveIdentificationCache = new Map();

	for (const entry of sections) {
		const oldTipo = entry.old;
		const newTipo = entry.new;
		const base = await counterValue(newTipo);
		/** Tables that actually held rows of the moved section (D1 input). */
		const touched: string[] = [];
		/** The moved records' NEW ids (execute) / how many would move (dry run). */
		const movedIds: number[] = [];
		let movedCount = 0;

		// 1. move the primary records: section_tipo→new, section_id += base.
		for (const table of BULK_WRITABLE_MATRIX_TABLES) {
			if (table === 'matrix_counter' || table === 'matrix_counter_dd') continue;
			if (recorder.dryRun) {
				const count = await scalarCount(
					`SELECT count(*)::int AS count FROM "${table}" WHERE section_tipo = $1`,
					[oldTipo],
				);
				movedCount += count;
				if (count > 0) {
					touched.push(table);
					recorder.record({
						op: 'update',
						table,
						target: oldTipo,
						detail: `→${newTipo}, id+=${base} (${count} rows)`,
					});
				}
			} else {
				const rows = (await sql.unsafe(
					`UPDATE "${table}" SET section_tipo = $1, section_id = section_id + $2 WHERE section_tipo = $3 RETURNING section_id`,
					[newTipo, base, oldTipo],
				)) as { section_id: unknown }[];
				for (const row of rows) movedIds.push(Number(row.section_id));
				movedCount += rows.length;
				if (rows.length > 0) {
					touched.push(table);
					recorder.record({
						op: 'update',
						table,
						target: oldTipo,
						detail: `→${newTipo}, id+=${base} (${rows.length} rows)`,
					});
				}
			}
		}

		// 1b. the Time Machine tail (D2) and the destination counter (D1). The
		//     counter MUST be advanced here, before the next entry reads its
		//     base — that is the whole point of the fix.
		await moveTimeMachineRows(oldTipo, newTipo, base, recorder);
		await advanceDestinationCounter(oldTipo, newTipo, base, touched, recorder);

		// 2. rebase referencing locators in every jsonb column of every table
		//    (app-layer walk — the id offset is per-reference).
		for (const table of BULK_WRITABLE_MATRIX_TABLES) {
			if (table === 'matrix_counter' || table === 'matrix_counter_dd') continue;
			await rebaseReferencingLocators(table, oldTipo, newTipo, base, recorder);
		}
		// TM payloads carry locators too (D2, second face). MATRIX_JSONB_COLUMNS
		// does not describe TM, so its one payload column is passed explicitly.
		await rebaseReferencingLocators('matrix_time_machine', oldTipo, newTipo, base, recorder, {
			columns: ['data'],
		});
		// 2b. the Pending tasks: their store carries them (the walks above cannot).
		await carryPendingTasks(
			{ kind: 'section', oldTipo, newTipo, idOffset: base },
			oldTipo,
			recorder,
		);

		// 3. set_move_identification_value hooks (append a "Moved from X" locator
		//    to every moved record — move_identification.ts, RCX-148).
		await applyIdentificationHooks(
			entry,
			{ sectionTipo: newTipo, ids: movedIds, count: movedCount },
			identificationCache,
			recorder,
		);
	}
}

/** Run the entry's `set_move_identification_value` hooks (any other fn is ignored). */
async function applyIdentificationHooks(
	entry: TipoMoveItem,
	moved: MovedRecords,
	cache: MoveIdentificationCache,
	recorder: TransformRecorder,
): Promise<void> {
	for (const hook of entry.add_data_to_new_section ?? []) {
		if (hook.fn === 'transform_data::set_move_identification_value') {
			await setMoveIdentificationValue(hook.options, moved, cache, recorder);
		}
	}
}

/**
 * CARRY the Pending tasks (dd1604) through a move of record addresses: the bulk
 * walk above holds no capability and never sees `matrix_pending_task`, so its
 * store moves them itself, in THIS transaction (pending_task_store.ts
 * carryPendingTaskAddresses) — a replayable obligation keeps its record's NEW
 * address, never the old one. Dry run: counted, nothing written.
 */
async function carryPendingTasks(
	move: PendingTaskAddressMove,
	label: string,
	recorder: TransformRecorder,
): Promise<void> {
	const carried = await carryPendingTaskAddresses(move, !recorder.dryRun);
	if (carried > 0)
		recorder.record({
			op: 'update',
			table: PENDING_TASK_TABLE,
			target: label,
			detail: `pending tasks carried (${carried})`,
		});
}

/**
 * The rebase walk's page: rows fetched per keyset page (RCX-303). The walk
 * holds at most this many rows (× the columns' text) at a time, whatever the
 * size of the section the move touches.
 */
export const REBASE_PAGE_SIZE = 500;

/** The rebase walk's columns, bound and observer — production passes none (test seam). */
export interface RebaseWalkOptions {
	columns?: readonly string[];
	pageSize?: number;
	/** Told the size of every fetched page (the gate's measure of the bound). */
	/** Observes each fetched page (awaited: a gate may act between the read and the write-back). */
	onPage?: (rows: number) => void | Promise<void>;
}

/** One fetched row: `id` as text (a bigint key; only ever compared and bound back). */
type RebaseRow = Record<string, string | null> & { id: string };

/**
 * Rebase every locator referencing `oldTipo` inside one table's jsonb columns.
 * Reads only rows whose column text mentions the old tipo (cheap prefilter),
 * decodes, rebases in the app layer, writes the changed columns back.
 * `columns` defaults to the standard record's typed jsonb set; matrix_time_machine
 * (D2) passes its single payload column explicitly.
 *
 * RCX-303 (2026-11-30): KEYSET-PAGED by id (`id > last ORDER BY id LIMIT n`),
 * inside the same transaction — the walk used to materialise every matching row
 * (11 columns as text) of a whole table in one array in the shared server
 * process, enough on a large install to kill it mid-move.
 *
 * W9 review S2-1 (2026-11-30): an executing walk reads each page FOR NO KEY
 * UPDATE (the lock-mode law, T1-19: the write-back changes no key).
 * The move runs on the serving engine (the move_locator maintenance widget)
 * while users save; an unlocked page read then a whole-column write-back
 * silently overwrote a save that committed in between (READ COMMITTED: a
 * transaction alone does not prevent the lost update). A dry run writes
 * nothing and locks nothing.
 */
export async function rebaseReferencingLocators(
	table: string,
	oldTipo: string,
	newTipo: string,
	base: number,
	recorder: TransformRecorder,
	options: RebaseWalkOptions = {},
): Promise<void> {
	const columns = options.columns ?? MATRIX_JSONB_COLUMNS;
	const pageSize = Math.max(1, Math.trunc(options.pageSize ?? REBASE_PAGE_SIZE));
	const columnList = columns.map((column) => `"${column}"::text AS ${column}`).join(',');
	const whereAny = columns.map((column) => `"${column}"::text LIKE $1`).join(' OR ');
	const pageSql = `SELECT id::text AS id, ${columnList} FROM "${table}" WHERE id > $2 AND (${whereAny})
		 ORDER BY id LIMIT ${pageSize}${recorder.dryRun ? '' : ' FOR NO KEY UPDATE'}`;
	const rebase = { oldTipo, newTipo, baseCounter: base };
	let after = '0';
	for (;;) {
		const rows = (await sql.unsafe(pageSql, [`%"${oldTipo}"%`, after])) as RebaseRow[];
		await options.onPage?.(rows.length);
		for (const row of rows) await rebaseRow(table, row, columns, rebase, recorder);
		const last = rows[rows.length - 1];
		if (last === undefined || rows.length < pageSize) return;
		after = last.id;
	}
}

/** Rebase one fetched row's matching columns and write back the changed ones. */
async function rebaseRow(
	table: string,
	row: RebaseRow,
	columns: readonly string[],
	rebase: { oldTipo: string; newTipo: string; baseCounter: number },
	recorder: TransformRecorder,
): Promise<void> {
	const changedColumns: Record<string, unknown> = {};
	for (const column of columns) {
		const text = row[column];
		if (text === null || text === undefined || !text.includes(`"${rebase.oldTipo}"`)) continue;
		const decoded = JSON.parse(text);
		if (rebaseLocatorsInValue(decoded, rebase)) changedColumns[column] = decoded;
	}
	const changed = Object.keys(changedColumns);
	if (changed.length === 0) return;
	if (!recorder.dryRun) {
		const setClauses = changed.map((column, index) => `"${column}" = $${index + 2}::text::jsonb`);
		const params = [row.id, ...changed.map((column) => encodeForJsonb(changedColumns[column]))];
		await sql.unsafe(`UPDATE "${table}" SET ${setClauses.join(',')} WHERE id = $1`, params);
	}
	recorder.record({
		op: 'rewrite_locator',
		table,
		target: `id ${row.id}`,
		detail: `rebase ${changed.join(',')}`,
	});
}
