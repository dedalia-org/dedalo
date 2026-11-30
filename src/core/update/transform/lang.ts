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
 * its data AND its history stay as they were.
 */

import { config } from '../../../config/config.ts';
import { encodeForJsonb } from '../../db/json_codec.ts';
import { BULK_WRITABLE_MATRIX_TABLES, MATRIX_JSONB_COLUMNS } from '../../db/matrix.ts';
import { sql } from '../../db/postgres.ts';
import type { LangMoveItem } from './definitions.ts';
import type { TransformRecorder } from './report.ts';
import { scalarCount } from './sql_util.ts';

const TIPO_RE = /^[a-z]+[0-9]+$/;
const LANG_RE = /^lg-[a-z]{2,}$/;
const NOLAN = 'lg-nolan';

export async function executeMoveLang(
	rawItems: unknown,
	recorder: TransformRecorder,
): Promise<void> {
	const items = Array.isArray(rawItems) ? (rawItems as LangMoveItem[]) : [];
	// lang-law-exempt(update.move_lang.default_lang): an UPDATE transform runs with no request (the update runner); the legacy un-langed data it re-keys was written in the install main data lang
	const dataLangDefault = config.lang.dataLangDefault;

	for (const item of items) {
		const move = langMoveOf(item, dataLangDefault, recorder);
		if (move === null) continue;
		// The component's items live in one of the typed columns under its tipo;
		// every matrix table that could carry it is walked.
		for (const table of BULK_WRITABLE_MATRIX_TABLES) {
			if (table === 'matrix_counter' || table === 'matrix_counter_dd') continue;
			for (const column of MATRIX_JSONB_COLUMNS) {
				await relabelLang(table, column, move, recorder);
			}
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
	const fromLang = item.to_nolan ? dataLangDefault : (item.from_lang ?? dataLangDefault);
	const toLang = item.to_nolan ? NOLAN : (item.to_lang ?? NOLAN);
	if (!LANG_RE.test(fromLang) || (toLang !== NOLAN && !LANG_RE.test(toLang))) {
		recorder.error(`move_lang: invalid lang ${fromLang}→${toLang}`);
		return null;
	}
	return fromLang === toLang ? null : { tipo, fromLang, toLang };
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

/**
 * The row predicates of one (table, column): `carries` = an item of $1 is in
 * $2; `collides` = one of those items shares its id with an item already in
 * $3 (D5: refused, never merged); `movable` = carries and not collides.
 */
function langPredicates(column: string): { collides: string; movable: string } {
	const items = itemsOf(`"${column}" -> $1::text`);
	const carries = `"${column}" IS NOT NULL AND EXISTS (SELECT 1 FROM jsonb_array_elements(${items}) f
		 WHERE f.value->>'lang' = $2::text)`;
	const collides = `${carries} AND EXISTS (SELECT 1 FROM jsonb_array_elements(${items}) f
		 JOIN jsonb_array_elements(${items}) t ON t.value->>'id' = f.value->>'id'
		 WHERE f.value->>'lang' = $2::text AND t.value->>'lang' = $3::text)`;
	return { collides, movable: `${carries} AND NOT (${collides})` };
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
	const { collides } = langPredicates(column);
	const count = await scalarCount(
		`SELECT count(*)::int AS count FROM "${table}" WHERE ${collides}`,
		[move.tipo, move.fromLang, move.toLang],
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

/**
 * Relabel the `fromLang` items of `<column> -> tipo` to `toLang` in every row
 * that carries one and does not collide (D5), THEN the Time Machine history of
 * exactly those addresses (relabelTimeMachine). One UPDATE per (table, column).
 */
async function relabelLang(
	table: string,
	column: string,
	move: LangMove,
	recorder: TransformRecorder,
): Promise<void> {
	await reportLangCollisions(table, column, move, recorder);
	const { movable } = langPredicates(column);
	const params = [move.tipo, move.fromLang, move.toLang];
	const detail = (rows: number) => `lang ${move.fromLang}→${move.toLang} (${rows})`;
	if (recorder.dryRun) {
		const count = await scalarCount(
			`SELECT count(*)::int AS count FROM "${table}" WHERE ${movable}`,
			params,
		);
		if (count === 0) return;
		recorder.record({
			op: 'update',
			table,
			target: `${column}.${move.tipo}`,
			detail: detail(count),
		});
		const tm = await scalarCount(
			`SELECT count(*)::int AS count FROM matrix_time_machine tm
			 WHERE tm.tipo = $1 AND EXISTS (SELECT 1 FROM "${table}" m WHERE ${movable.replaceAll(`"${column}"`, `m."${column}"`)}
			   AND m.section_tipo = tm.section_tipo AND m.section_id = tm.section_id)
			   AND (tm.lang = $2 OR EXISTS (SELECT 1 FROM jsonb_array_elements(${itemsOf('tm.data')}) f
			                                WHERE f.value->>'lang' = $2::text))`,
			params,
		);
		recordTimeMachine(move, tm, recorder);
		return;
	}
	const rows = (await sql.unsafe(
		`UPDATE "${table}" SET "${column}" = jsonb_set("${column}", ARRAY[$1::text], ${relabelled(`"${column}" -> $1::text`)})
		 WHERE ${movable} RETURNING section_tipo, section_id`,
		params,
	)) as { section_tipo: string; section_id: number }[];
	if (rows.length === 0) return;
	recorder.record({
		op: 'update',
		table,
		target: `${column}.${move.tipo}`,
		detail: detail(rows.length),
	});
	await relabelTimeMachine(move, rows, recorder);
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
		        data = CASE WHEN jsonb_typeof(tm.data) = 'array' THEN ${relabelled('tm.data')} ELSE tm.data END
		   FROM jsonb_to_recordset($4::text::jsonb) AS moved(section_tipo text, section_id int)
		  WHERE tm.tipo = $1 AND tm.section_tipo = moved.section_tipo AND tm.section_id = moved.section_id
		    AND (tm.lang = $2 OR EXISTS (SELECT 1 FROM jsonb_array_elements(${itemsOf('tm.data')}) f
		                                 WHERE f.value->>'lang' = $2::text))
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
