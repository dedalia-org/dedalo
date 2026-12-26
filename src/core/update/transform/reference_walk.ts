/**
 * THE REFERENCE WALK — one table's jsonb columns, every row that names a moved tipo,
 * rewritten and written back. Shared by the three address movers (address_carriers.ts
 * `record_values`, `text_marks`, `profile_grants`, `record_filters`, and
 * `time_machine_values` for matrix_time_machine): ONE walk, so a mover cannot rewrite
 * records and forget their history.
 *
 * RCX-303 (2026-11-30): KEYSET-PAGED by id (`id > last ORDER BY id LIMIT n`), inside the
 * file's transaction — a walk that materialised every matching row of a whole table in one
 * array could kill the shared server process mid-move.
 *
 * W9 review S2-1 (2026-11-30): an executing walk reads each page FOR NO KEY UPDATE (the
 * lock-mode law, T1-19: the write-back changes no key). The movers run on the serving
 * engine while users may save; an unlocked page read then a whole-column write-back
 * silently overwrote a save that committed in between. A dry run writes nothing and locks
 * nothing.
 *
 * An executed write-back IS A RECORD WRITE (W9 review3 S2-1, RCZ-128): the chokepoint's
 * post-write hook runs for the row — the section's cache fan-out, the RAG index, and the
 * observer obligation with every changed key's before/after. Time Machine rows are
 * history, not records: rewritten, no hook.
 */

import { encodeForJsonb } from '../../db/json_codec.ts';
import { assertSectionTable, type SectionTableName } from '../../db/matrix.ts';
import { sql } from '../../db/postgres.ts';
import { owedUnpublishClause } from '../../diffusion_bridge/diffusion_delete.ts';
import type { KeyChange } from '../../section_record/obligation_ledger.ts';
import { afterRecordWrite } from '../../section_record/record_write.ts';
import type { TransformRecorder } from './report.ts';
import { tipoPatterns } from './text_marks.ts';

/** The rows fetched per keyset page: what the walk holds at a time, whatever the move touches. */
export const REBASE_PAGE_SIZE = 500;

/** The Time Machine table: its payload rows are rewritten, but they are history, not records. */
const TIME_MACHINE_TABLE = 'matrix_time_machine';

/** The movers that write records through this walk. */
export type MoverDoor = 'move_locator' | 'move_tld' | 'move_to_portal';

/** Where a value was read: what a rewrite may need to know about it. */
export interface ValuePlace {
	table: string;
	column: string;
	/** The row, for a message. */
	address: string;
	/** matrix_time_machine only: what the row's payload is about. */
	tmTipo?: string;
}

/** A rewritten value: its new JSON text, and what the operator must be told. */
export interface RewrittenValue {
	text: string;
	/** Grants that stayed at the vacated address (access_rewrite.ts). */
	keptGrants?: number;
	/** Marks that name the moved tipo and could not be read (text_marks.ts). */
	unreadableMarks?: number;
}

/** What a walk rewrites and how. */
export interface ReferenceWalk {
	door: MoverDoor;
	/** A row is read when a column names one of these… */
	tipos: readonly string[];
	/** …or, instead, when this holds (its parameters start at $2). */
	where?: { text: string; params: readonly string[] };
	columns: readonly string[];
	/** A row's columns before `rewrite` reads them one by one: what a move changes across them. */
	prepare?: (
		row: Readonly<Record<string, string | null>>,
	) => Readonly<Record<string, string | null>>;
	/** The value after the move, or null when it does not change. */
	rewrite: (text: string, place: ValuePlace) => RewrittenValue | null;
	/** The operator an executing walk writes as; null: a dry run. */
	actor: number | null;
}

/** The walk's bound and observers — production passes none (test seam). */
export interface ReferenceWalkOptions {
	pageSize?: number;
	/** Observes each fetched page (awaited: a gate may act between the read and the write-back). */
	onPage?: (rows: number) => void | Promise<void>;
	/** Told each changed row and its changed columns. */
	onRow?: (rowId: string, columns: readonly string[]) => void;
}

/** One fetched row: `id` as text (a bigint key; only ever compared and bound back). */
type WalkedRow = Record<string, string | null> & { id: string };

/** Walk one table; every changed value is written back and discharged (execute). */
export async function walkReferences(
	table: string,
	walk: ReferenceWalk,
	recorder: TransformRecorder,
	options: ReferenceWalkOptions = {},
): Promise<void> {
	assertSectionTable(table);
	const pageSize = pageSizeOf(options);
	const patterns = walk.where?.params ?? walk.tipos.flatMap(tipoPatterns);
	const spared = sparedRows(table, patterns.length + 2);
	const pageSql = pageStatement(table, walk, { patternCount: patterns.length, pageSize, spared });
	const bound = [...patterns, ...spared.params];
	let after = '0';
	for (;;) {
		const rows = (await sql.unsafe(pageSql, [after, ...bound])) as WalkedRow[];
		await options.onPage?.(rows.length);
		for (const row of rows) await rewriteRow(table, row, walk, recorder, options.onRow);
		// A short page IS the end (RCY-077 class, checked): an executing walk
		// locks its page in the SELECT, so LockRows refills a page a concurrent
		// delete thinned; a dry run writes nothing.
		const last = rows[rows.length - 1];
		if (last === undefined || rows.length < pageSize) return;
		after = last.id;
	}
}

function pageSizeOf(options: ReferenceWalkOptions): number {
	return Math.max(1, Math.trunc(options.pageSize ?? REBASE_PAGE_SIZE));
}

/** Rows a walk never reads: an SQL condition, its parameters from `$first`. */
interface SparedRows {
	text: string;
	params: readonly string[];
}

/**
 * The publication ledger's OWED unpublishes keep the address they were written for
 * (RDA-311): what is public is still there. Rewritten, the debt named a record that was
 * never published at its new address, and the old public copy was never withdrawn. (A row
 * that owes nothing is the record's own history, and follows it.)
 */
function sparedRows(table: string, first: number): SparedRows {
	if (table !== 'matrix_activity_diffusion') return { text: '', params: [] };
	const params: string[] = [];
	const owed = owedUnpublishClause('relation', (payload) => `$${first - 1 + params.push(payload)}`);
	return { text: ` AND ${owed} IS NOT TRUE`, params };
}

/** One keyset page: the rows any of whose walked columns names a moved tipo. */
function pageStatement(
	table: SectionTableName,
	walk: ReferenceWalk,
	page: { patternCount: number; pageSize: number; spared: SparedRows },
): string {
	const { patternCount, pageSize, spared } = page;
	const columnList = walk.columns.map((column) => `"${column}"::text AS ${column}`).join(',');
	const named = walk.columns
		.flatMap((column) => {
			const text = `"${column}"::text`;
			return Array.from(
				{ length: patternCount / 2 },
				(_, at) => `(${text} LIKE $${at * 2 + 2} AND ${text} ~ $${at * 2 + 3})`,
			);
		})
		.join(' OR ');
	const wanted = walk.where?.text ?? named;
	const about = table === TIME_MACHINE_TABLE ? ', tipo AS tm_tipo' : '';
	return `SELECT id::text AS id, section_tipo, section_id::text AS section_id${about}, ${columnList}
		   FROM "${table}" WHERE id > $1 AND (${wanted})${spared.text}
		  ORDER BY id LIMIT ${pageSize}${walk.actor === null ? '' : ' FOR NO KEY UPDATE'}`;
}

/** Rewrite one fetched row's columns, write the changed ones back, and discharge the write. */
async function rewriteRow(
	table: SectionTableName,
	row: WalkedRow,
	walk: ReferenceWalk,
	recorder: TransformRecorder,
	onRow: ReferenceWalkOptions['onRow'],
): Promise<void> {
	const { texts, changes } = rewrittenColumns(table, row, walk, recorder);
	const changed = Object.keys(texts);
	if (changed.length === 0) return;
	if (walk.actor !== null) {
		const setClauses = changed.map((column, index) => `"${column}" = $${index + 2}::text::jsonb`);
		const params = [row.id, ...changed.map((column) => texts[column] as string)];
		await sql.unsafe(`UPDATE "${table}" SET ${setClauses.join(',')} WHERE id = $1`, params);
		if (table !== TIME_MACHINE_TABLE)
			await dischargeRebase(table, row, changes, walk.actor, walk.door);
	}
	onRow?.(row.id, changed);
}

/** The row's changed columns as JSON text, and every changed key's before/after. */
function rewrittenColumns(
	table: string,
	row: WalkedRow,
	walk: ReferenceWalk,
	recorder: TransformRecorder,
): { texts: Record<string, string>; changes: KeyChange[] } {
	const texts: Record<string, string> = {};
	const changes: KeyChange[] = [];
	const at = {
		table,
		address: `${row.section_tipo}/${row.section_id}`,
		tmTipo: row.tm_tipo ?? undefined,
	};
	const prepared = preparedRow(walk, row);
	for (const column of walk.columns) {
		const value = prepared[column];
		if (typeof value !== 'string') continue;
		const before = row[column] ?? 'null';
		const after = rewrittenText(value, { ...at, column }, walk, recorder);
		if (after === before) continue;
		texts[column] = after;
		changes.push(...changedKeys(column, JSON.parse(before), JSON.parse(after)));
	}
	return { texts, changes };
}

/** The row as the walk's rewrite reads it. */
function preparedRow(walk: ReferenceWalk, row: WalkedRow): Readonly<Record<string, string | null>> {
	return walk.prepare === undefined ? row : walk.prepare(row);
}

/** One value after the walk's rewrite (itself when it does not change); what it left behind is said. */
function rewrittenText(
	value: string,
	place: ValuePlace,
	walk: ReferenceWalk,
	recorder: TransformRecorder,
): string {
	const rewritten = walk.rewrite(value, place);
	if (rewritten === null) return value;
	report(rewritten, place, recorder);
	return rewritten.text;
}

/** Say what a rewrite left behind. */
function report(rewritten: RewrittenValue, place: ValuePlace, recorder: TransformRecorder): void {
	// history grants nothing: only the live record's kept grants are the operator's to review
	if ((rewritten.keptGrants ?? 0) > 0 && place.table !== TIME_MACHINE_TABLE) {
		recorder.record({
			op: 'grant_not_carried',
			table: place.table,
			target: place.address,
			detail: `${rewritten.keptGrants} grant(s) of the old address not carried: the profile already grants the new one — review it`,
		});
	}
	if ((rewritten.unreadableMarks ?? 0) > 0) {
		recorder.error(
			`${place.table} ${place.address} ${place.column}: ${rewritten.unreadableMarks} text mark(s) name the moved tipo in a payload that cannot be read — left as they were`,
		);
	}
}

/** A decoded value as the text a rewrite answers. */
export function valueText(value: unknown): string {
	return encodeForJsonb(value);
}

/** The text of `after`, or `before` itself when they are the same value (nothing to write). */
export function changedText(before: string, after: unknown): string {
	const next = valueText(after);
	return next === valueText(JSON.parse(before)) ? before : next;
}

/** A keyed column's plain object, or none. */
function keyedObject(value: unknown): Record<string, unknown> {
	return value !== null && typeof value === 'object' && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: {};
}

/** A jsonb value as an item array (a non-array holds none). */
function itemArray(value: unknown): unknown[] {
	return Array.isArray(value) ? value : [];
}

/**
 * Every key of a keyed column a rewrite changed, before/after — over the UNION of the
 * keys: a renamed component key is its old key emptied AND its new key filled.
 */
function changedKeys(column: string, before: unknown, after: unknown): KeyChange[] {
	const previous = keyedObject(before);
	const next = keyedObject(after);
	return [...new Set([...Object.keys(previous), ...Object.keys(next)])]
		.filter((tipo) => JSON.stringify(previous[tipo]) !== JSON.stringify(next[tipo]))
		.map((tipo) => ({
			column,
			tipo,
			before: itemArray(previous[tipo]),
			after: itemArray(next[tipo]),
		}));
}

/** The rewritten row's post-write obligations — a keys write of the changed keys. */
async function dischargeRebase(
	table: string,
	row: Readonly<Record<string, unknown>>,
	changes: readonly KeyChange[],
	actor: number,
	door: MoverDoor,
): Promise<void> {
	await afterRecordWrite(
		{ table, sectionTipo: String(row.section_tipo), sectionId: Number(row.section_id) },
		{
			door,
			touchedKeys: [...new Set(changes.map((change) => change.tipo))],
			rag: 'index',
			observed: { kind: 'keys', changes, actor },
		},
	);
}

/** For the gates (engineering/CONVENTIONS.md §3). */
export const __test = { changedKeys };
