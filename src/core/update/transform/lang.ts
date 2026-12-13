/**
 * change_data_lang / lang_to_nolan (move_lang) executor — re-key one
 * component's data across languages, or to no-lang (UPDATE_PROCESS Phase 5).
 * PHP walks the legacy `datos.components`; here the component data lives in a
 * typed column keyed by component tipo, as the v7 ITEM ARRAY
 * `<column> -> tipo = [{id, lang, value}, …]` — each item carries its own
 * `lang` (docs/core/data_model). The port relabels the `lang` of the items in
 * `fromLang` (WC-025 functional port). Activity/TM suppression is structural
 * (no TM snapshot is written).
 *
 * RCX-149 (2026-11-30, WC-2026-11-30-move-lang-v7-items): the executor used to
 * address a v6 lang-KEYED object (`<column> -> tipo -> lang`) the engine never
 * writes, so it moved no v7 data — while its Time Machine tail relabelled EVERY
 * TM row of the component. The TM history is now relabelled (the row's `lang`
 * column AND the items inside its `data`) ONLY at the (section_tipo,
 * section_id) addresses whose data this run actually moved, in the same unit.
 *
 * A row where an item of `fromLang` shares its id with an item already in
 * `toLang` is REFUSED and reported, never merged or overwritten (D5,
 * engineering/wire_contract/WC-2026-08-09-move-lang-collision-refused.md) —
 * its data AND its history stay as they were. So is a row whose Time Machine
 * already holds a `toLang` history of the component (the target LANE is
 * occupied): relabelling into it would interleave two languages' histories in
 * one lane.
 *
 * W9 review (2026-11-30, WC-2026-11-30-move-lang-record-obligations): the move
 * is a RECORD WRITE like any other — each moved row goes through the
 * chokepoint's post-write hook (record_write.ts afterRecordWrite: the
 * data-cache fan-out, the RAG index event, the observer obligation with the
 * component's before/after items), and the relabel is KEYSET-PAGED
 * (MOVE_LANG_PAGE_SIZE rows, locked FOR NO KEY UPDATE in the UPDATE itself), its TM
 * tail relabelled page by page — the walk itself never holds a whole table's
 * address set.
 *
 * RCY-236 (fixed 2026-12-13, WC-2026-12-13-obligation-ledger-spill). THE ONE
 * statement for every paged transform (move_lang here, move_locator
 * locators.ts, move_to_portal portalize.ts point at it): the pages bound the
 * walk's OWN reads and writes; what each moved row OWES until the file's
 * COMMIT is bounded by the write path, not by the walk. The obligation ledger
 * keeps at most LEDGER_MEMORY_ENTRIES entries of one transaction in memory —
 * past that an entry is its dd1604 row only, and after COMMIT one group drain
 * reads the rows back page by page (section_record/obligation_ledger.ts, THE
 * IN-TRANSACTION BUDGET); the section-data fan-out queues once per section per
 * transaction (section_record/save_event.ts fireSaveEvent). What stays
 * O(rows), stated: the dd1604 rows themselves (on disk, inside the file's
 * transaction), and — after COMMIT, while the group drains — the shared
 * guard's dedup sets (visited / recomputed / written: one short key per target
 * or slot, the DEDUP design's price). Not a per-page commit: a half-applied
 * move is not resumable (its offsets and rebases are not idempotent), so the
 * file stays one unit.
 */

import { config } from '../../../config/config.ts';
import { encodeForJsonb } from '../../db/json_codec.ts';
import { BULK_WRITABLE_MATRIX_TABLES, MATRIX_JSONB_COLUMNS } from '../../db/matrix.ts';
import { sql } from '../../db/postgres.ts';
import { afterRecordWrite } from '../../section_record/record_write.ts';
import { transformActorUserId } from './actor.ts';
import type { LangMoveItem } from './definitions.ts';
import type { TransformRecorder } from './report.ts';
import { scalarCount } from './sql_util.ts';

const TIPO_RE = /^[a-z]+[0-9]+$/;
const LANG_RE = /^lg-[a-z]{2,}$/;
const NOLAN = 'lg-nolan';

/** Rows relabelled per keyset page (the RCX-303 bound, same reason). */
export const MOVE_LANG_PAGE_SIZE = 500;

/** Test seam: observes each executed page's row count. */
export interface MoveLangOptions {
	pageSize?: number;
	onPage?: (rows: number) => void;
}

export async function executeMoveLang(
	rawItems: unknown,
	recorder: TransformRecorder,
	options: MoveLangOptions = {},
): Promise<void> {
	const items = Array.isArray(rawItems) ? (rawItems as LangMoveItem[]) : [];
	// lang-law-exempt(update.move_lang.default_lang): an UPDATE transform runs with no request (the update runner); the legacy un-langed data it re-keys was written in the install main data lang
	const dataLangDefault = config.lang.dataLangDefault;

	for (const item of items) {
		const move = langMoveOf(item, dataLangDefault, recorder);
		if (move !== null) await relabelEverywhere(move, recorder, options);
	}
}

/**
 * The component's items live in one of the typed columns under its tipo; every
 * matrix table that could carry it (the counters cannot) is walked.
 */
async function relabelEverywhere(
	move: LangMove,
	recorder: TransformRecorder,
	options: MoveLangOptions,
): Promise<void> {
	for (const table of BULK_WRITABLE_MATRIX_TABLES) {
		if (table === 'matrix_counter' || table === 'matrix_counter_dd') continue;
		for (const column of MATRIX_JSONB_COLUMNS) {
			await relabelLang(table, column, move, recorder, options);
		}
	}
}

/**
 * One definition item as a validated move, or null: a malformed tipo or lang is
 * reported; a no-op item (same lang both ends) is skipped silently, so it never
 * reads as a collision with itself.
 */
function langMoveOf(
	item: LangMoveItem,
	dataLangDefault: string,
	recorder: TransformRecorder,
): LangMove | null {
	const tipo = item.component_tipo;
	if (!TIPO_RE.test(tipo ?? '')) {
		recorder.error(`move_lang: invalid component tipo ${tipo}`);
		return null;
	}
	const { fromLang, toLang } = langEndpoints(item, dataLangDefault);
	if (!validLangPair(fromLang, toLang)) {
		recorder.error(`move_lang: invalid lang ${fromLang}→${toLang}`);
		return null;
	}
	return fromLang === toLang ? null : { tipo, fromLang, toLang };
}

/** The item's source and target langs: `to_nolan` forces default→nolan, else each end falls back. */
function langEndpoints(
	item: LangMoveItem,
	dataLangDefault: string,
): { fromLang: string; toLang: string } {
	if (item.to_nolan) return { fromLang: dataLangDefault, toLang: NOLAN };
	return { fromLang: item.from_lang ?? dataLangDefault, toLang: item.to_lang ?? NOLAN };
}

/** A real lang on the source end; a real lang or nolan on the target end. */
function validLangPair(fromLang: string, toLang: string): boolean {
	return LANG_RE.test(fromLang) && (toLang === NOLAN || LANG_RE.test(toLang));
}

/** One validated item of a move_lang definition. */
interface LangMove {
	tipo: string;
	fromLang: string;
	toLang: string;
}

/** `<expr>` as a jsonb array, or the empty array (a non-array value holds no item). */
function itemsOf(expr: string): string {
	return `CASE WHEN jsonb_typeof(${expr}) = 'array' THEN ${expr} ELSE '[]'::jsonb END`;
}

/** `<expr>` with every item whose lang is $2 relabelled $3, positions kept. */
function relabelled(expr: string): string {
	return `(SELECT COALESCE(jsonb_agg(CASE WHEN e.value->>'lang' = $2::text
	                 THEN jsonb_set(e.value, '{lang}', to_jsonb($3::text)) ELSE e.value END
	                 ORDER BY e.ordinality), '[]'::jsonb)
	         FROM jsonb_array_elements(${itemsOf(expr)}) WITH ORDINALITY AS e(value, ordinality))`;
}

/** The row predicates of one (row alias, column) — see langPredicates. */
interface LangPredicates {
	collides: string;
	laneOccupied: string;
	movable: string;
}

/**
 * The row predicates of one (table, column), over the row aliased `row`:
 * `carries` = an item of $1 is in $2; `collides` = one of those items shares
 * its id with an item already in $3 (D5: refused, never merged);
 * `laneOccupied` = carries, no id collision, but the address already has a $3
 * Time Machine history of $1 (refused: the lanes would interleave); `movable` =
 * carries and neither.
 */
function langPredicates(row: string, column: string): LangPredicates {
	const value = `${row}."${column}"`;
	const items = itemsOf(`${value} -> $1::text`);
	const carries = `${value} IS NOT NULL AND EXISTS (SELECT 1 FROM jsonb_array_elements(${items}) f
		 WHERE f.value->>'lang' = $2::text)`;
	const idCollision = `EXISTS (SELECT 1 FROM jsonb_array_elements(${items}) f
		 JOIN jsonb_array_elements(${items}) t ON t.value->>'id' = f.value->>'id'
		 WHERE f.value->>'lang' = $2::text AND t.value->>'lang' = $3::text)`;
	const lane = `EXISTS (SELECT 1 FROM matrix_time_machine lane
		 WHERE lane.section_tipo = ${row}.section_tipo AND lane.section_id = ${row}.section_id
		   AND lane.tipo = $1 AND lane.lang = $3::text)`;
	return {
		collides: `${carries} AND ${idCollision}`,
		laneOccupied: `${carries} AND NOT ${idCollision} AND ${lane}`,
		movable: `${carries} AND NOT ${idCollision} AND NOT ${lane}`,
	};
}

/**
 * Count, and REFUSE, the rows where an item of `fromLang` would land on an id
 * `toLang` already holds.
 *
 * D5 (FIXED 2026-08-09) — the move used to overwrite the target language's
 * value with no error and no undo. REFUSAL, not merge, is the landing point:
 * never destroy what the transform did not create (the portalize precedent,
 * WC-2026-08-09-portalize-portal-merge). The refused row's history is not
 * relabelled either (RCX-149): data and TM stay in step.
 *
 * Reported identically in dry run and execute, so the preview an operator gates
 * on predicts exactly what the run will refuse.
 */
async function reportLangCollisions(
	table: string,
	column: string,
	move: LangMove,
	recorder: TransformRecorder,
): Promise<void> {
	const { collides, laneOccupied } = langPredicates('r', column);
	const params = [move.tipo, move.fromLang, move.toLang];
	await reportLaneOccupied(table, column, move, laneOccupied, recorder);
	const count = await scalarCount(
		`SELECT count(*)::int AS count FROM "${table}" r WHERE ${collides}`,
		params,
	);
	if (count === 0) return;
	recorder.error(
		`move_lang: ${count} row(s) in ${table}.${column} already carry ${move.tipo} ${move.toLang} — ${move.fromLang}→${move.toLang} refused there, both values left in place`,
	);
	recorder.record({
		op: 'refuse_collision',
		table,
		target: `${column}.${move.tipo}`,
		detail: `lang ${move.fromLang}→${move.toLang} collision (${count})`,
	});
}

/** Count, and REFUSE, the rows whose `toLang` Time Machine lane is occupied. */
async function reportLaneOccupied(
	table: string,
	column: string,
	move: LangMove,
	laneOccupied: string,
	recorder: TransformRecorder,
): Promise<void> {
	const count = await scalarCount(
		`SELECT count(*)::int AS count FROM "${table}" r WHERE ${laneOccupied}`,
		[move.tipo, move.fromLang, move.toLang],
	);
	if (count === 0) return;
	recorder.error(
		`move_lang: ${count} row(s) in ${table}.${column} already have a ${move.toLang} Time Machine history of ${move.tipo} — ${move.fromLang}→${move.toLang} refused there (the histories would interleave), data and history left in place`,
	);
	recorder.record({
		op: 'refuse_collision',
		table,
		target: `${column}.${move.tipo}`,
		detail: `lang ${move.fromLang}→${move.toLang} target lane occupied (${count})`,
	});
}

/**
 * Relabel the `fromLang` items of `<column> -> tipo` to `toLang` in every row
 * that carries one and is not refused (D5, an occupied lane), page by page;
 * each page's Time Machine history follows (relabelTimeMachine), then each
 * moved row's post-write obligations (afterRecordWrite).
 */
async function relabelLang(
	table: string,
	column: string,
	move: LangMove,
	recorder: TransformRecorder,
	options: MoveLangOptions,
): Promise<void> {
	await reportLangCollisions(table, column, move, recorder);
	if (recorder.dryRun) return predictRelabel(table, column, move, recorder);
	const total = await relabelPages(table, column, move, recorder, options);
	if (total > 0) {
		recorder.record({
			op: 'update',
			table,
			target: `${column}.${move.tipo}`,
			detail: `lang ${move.fromLang}→${move.toLang} (${total})`,
		});
	}
}

/** The execute's keyset walk: page, TM tail, obligations — until a short page. Answers the rows moved. */
async function relabelPages(
	table: string,
	column: string,
	move: LangMove,
	recorder: TransformRecorder,
	options: MoveLangOptions,
): Promise<number> {
	// the operator the job carries — resolved BEFORE the first write; none refuses (W9 review3 #20)
	const actor = transformActorUserId('move_lang');
	const pageSize = Math.max(1, Math.trunc(options.pageSize ?? MOVE_LANG_PAGE_SIZE));
	let after = '0';
	let total = 0;
	for (;;) {
		const rows = await relabelPage(table, column, move, after, pageSize);
		options.onPage?.(rows.length);
		total += rows.length;
		if (rows.length > 0) {
			await relabelTimeMachine(move, rows, recorder);
			await dischargeObligations({ table, column, move, actor }, rows);
		}
		// A short page IS the end (RCY-077 class, checked): the page is locked in
		// its own SELECT, so LockRows refills a page a concurrent delete or a
		// no-longer-matching update thinned — short only when the table holds
		// no further match (an extra empty-page pass would only rescan the
		// table's tail, once per column).
		if (rows.length < pageSize) return total;
		after = lastId(rows);
	}
}

/** The dry run: how many rows, and how many history rows, the execute will relabel. */
async function predictRelabel(
	table: string,
	column: string,
	move: LangMove,
	recorder: TransformRecorder,
): Promise<void> {
	const params = [move.tipo, move.fromLang, move.toLang];
	const count = await scalarCount(
		`SELECT count(*)::int AS count FROM "${table}" r WHERE ${langPredicates('r', column).movable}`,
		params,
	);
	if (count === 0) return;
	recorder.record({
		op: 'update',
		table,
		target: `${column}.${move.tipo}`,
		detail: `lang ${move.fromLang}→${move.toLang} (${count})`,
	});
	const tm = await scalarCount(
		`SELECT count(*)::int AS count FROM matrix_time_machine tm
		 WHERE tm.tipo = $1 AND EXISTS (SELECT 1 FROM "${table}" m WHERE ${langPredicates('m', column).movable}
		   AND m.section_tipo = tm.section_tipo AND m.section_id = tm.section_id)
		   AND (tm.lang = $2 OR EXISTS (SELECT 1 FROM jsonb_array_elements(${itemsOf('tm.data')}) f
		                                WHERE f.value->>'lang' = $2::text))`,
		params,
	);
	recordTimeMachine(move, tm, recorder);
}

/** One relabelled row: its address, and the component's items before and after. */
interface MovedRow {
	id: string;
	section_tipo: string;
	section_id: number;
	before: unknown;
	after: unknown;
}

/**
 * Relabel ONE keyset page: the movable rows past `after`, locked FOR NO KEY
 * UPDATE (the lock-mode law, T1-19: a non-deleting write) and rewritten in the
 * same statement — the relabelled jsonb is computed in the locking CTE from the
 * LOCKED row version (no read-modify-write window), and the SET assigns that
 * column (GATE-18: no computed expression in a jsonb write position).
 */
async function relabelPage(
	table: string,
	column: string,
	move: LangMove,
	after: string,
	pageSize: number,
): Promise<MovedRow[]> {
	return (await sql.unsafe(
		`WITH page AS (
		   SELECT r.id, r."${column}" -> $1::text AS before,
		          jsonb_set(r."${column}", ARRAY[$1::text], ${relabelled(`r."${column}" -> $1::text`)}) AS relabelled_value
		     FROM "${table}" r
		    WHERE r.id > $4::bigint AND ${langPredicates('r', column).movable}
		    ORDER BY r.id LIMIT ${pageSize} FOR NO KEY UPDATE)
		 UPDATE "${table}" t SET "${column}" = page.relabelled_value
		   FROM page WHERE t.id = page.id
		 RETURNING t.id::text AS id, t.section_tipo, t.section_id, page.before, t."${column}" -> $1::text AS after`,
		[move.tipo, move.fromLang, move.toLang, after],
	)) as MovedRow[];
}

/** The highest id of a page (RETURNING carries no order). */
function lastId(rows: readonly MovedRow[]): string {
	return rows.reduce(
		(max, row) => (BigInt(row.id) > BigInt(max) ? row.id : max),
		rows[0]?.id ?? '0',
	);
}

/** A jsonb value as an item array (a non-array holds none). */
function itemArray(value: unknown): unknown[] {
	return Array.isArray(value) ? value : [];
}

/**
 * Each moved row is a record write: the chokepoint's post-write hook runs for
 * it (cache fan-out, RAG index, the observer obligation with the component's
 * before/after items) — deferred to the file transaction's COMMIT where the
 * hook defers. The actor: the principal the job carries (resolved by the walk
 * before its first write — a run without one is refused, never stamped -1).
 */
async function dischargeObligations(
	page: { table: string; column: string; move: LangMove; actor: number },
	rows: readonly MovedRow[],
): Promise<void> {
	const { table, column, move, actor } = page;
	for (const row of rows) {
		await afterRecordWrite(
			{ table, sectionTipo: row.section_tipo, sectionId: Number(row.section_id) },
			{
				door: 'move_lang',
				touchedKeys: [move.tipo],
				rag: 'index',
				observed: {
					kind: 'keys',
					changes: [
						{
							column,
							tipo: move.tipo,
							before: itemArray(row.before),
							after: itemArray(row.after),
						},
					],
					actor,
				},
			},
		);
	}
}

/**
 * Relabel the moved component's Time Machine history (PHP change_data_lang TM
 * tail) — ONLY at the addresses whose data was just moved (RCX-149): the row's
 * `lang` column and the items inside its `data`, so a lang-sliced history read
 * or restore sees the same language the data now carries.
 */
async function relabelTimeMachine(
	move: LangMove,
	moved: readonly { section_tipo: string; section_id: number }[],
	recorder: TransformRecorder,
): Promise<void> {
	const rows = (await sql.unsafe(
		`UPDATE matrix_time_machine tm
		    SET lang = CASE WHEN tm.lang = $2 THEN $3 ELSE tm.lang END,
		        data = target.relabelled_data
		   FROM (SELECT h.id,
		                CASE WHEN jsonb_typeof(h.data) = 'array' THEN ${relabelled('h.data')} ELSE h.data END
		                  AS relabelled_data
		           FROM matrix_time_machine h
		           JOIN jsonb_to_recordset($4::text::jsonb) AS moved(section_tipo text, section_id int)
		             ON h.section_tipo = moved.section_tipo AND h.section_id = moved.section_id
		          WHERE h.tipo = $1
		            AND (h.lang = $2 OR EXISTS (SELECT 1 FROM jsonb_array_elements(${itemsOf('h.data')}) f
		                                        WHERE f.value->>'lang' = $2::text))
		          FOR NO KEY UPDATE OF h) AS target
		  WHERE tm.id = target.id
		 RETURNING tm.id`,
		[
			move.tipo,
			move.fromLang,
			move.toLang,
			encodeForJsonb(
				moved.map((row) => ({
					section_tipo: row.section_tipo,
					section_id: Number(row.section_id),
				})),
			),
		],
	)) as unknown[];
	recordTimeMachine(move, rows.length, recorder);
}

/** The TM tail's delta (nothing when no history row was relabelled). */
function recordTimeMachine(move: LangMove, rows: number, recorder: TransformRecorder): void {
	if (rows === 0) return;
	recorder.record({
		op: 'update',
		table: 'matrix_time_machine',
		target: move.tipo,
		detail: `lang ${move.fromLang}→${move.toLang} (${rows})`,
	});
}
