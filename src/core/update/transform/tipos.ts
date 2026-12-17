/**
 * changes_in_tipos (move_tld) executor — bulk rename an ontology tipo/TLD
 * across every matrix table (UPDATE_PROCESS Phase 5).
 *
 * SCHEMA NOTE (WC-025): PHP transform_data::changes_in_tipos targets the
 * LEGACY monolithic `datos` column; the live schema is split typed columns
 * (data/relation/string/…). This TS port re-expresses the SAME operation
 * against the current schema — a FUNCTIONAL port, not a byte translation
 * (the PHP oracle runs against a dead schema, so there is no byte oracle;
 * precedent: diffusion's functional-parity bar). The embedded-locator rewrite
 * uses PHP's OWN string-level approach (`replace_tm_data`: `"old"` → `"new"`)
 * generalized across the jsonb columns — schema-agnostic and faithful.
 *
 * ONT-5 (RCY-400, 2026-12-11): a rename can ADD tree edges — a component key
 * renamed onto a component_relation_parent turns its locators into parent
 * links, and a section rename makes a dangling `"<new>"` locator resolve to a
 * renamed record. So every record the entry touched — each renamed record and
 * each record whose `relation` was rewritten — has its stored parent links
 * checked as ADDED once the entry's rewrites are all in (link_cycle_check.ts —
 * the check move_locator shares), under its row lock. A cycle through
 * a changed edge passes through such a record, and one through an edge that
 * came alive passes through the renamed record it now reaches. A loop through
 * a touched record refuses the file — one already stored too: the operator
 * repairs it (the tree's loop repair still works) and reruns; a rename never
 * carries a loop forward silently. Gates: tree_cycle_race_native C6
 * `update.move_tld` (the component rename) and `update.move_tld(section)` (the
 * section rename bringing a dangling locator alive).
 *
 * RECORD WRITES ON THE SERVING ENGINE (RCZ-128, the RCY-235 class): move_tld runs
 * as a maintenance job in the live process, so every row it renames or rewrites
 * is a record write and owes the chokepoint's post-write obligations — exactly
 * like move_locator (locators.ts, whose two dischargers it shares):
 *  - a SECTION RENAME changes a record's address (oldTipo/k → newTipo/k): a DEATH
 *    at the old address and a BIRTH at the new one (both sections' data caches
 *    fan out, the RAG index forgets the old address and indexes the new one, the
 *    observer ledger takes both);
 *  - an EMBEDDED-TIPO REWRITE changes a row's keys/locators: a KEYS write with
 *    every changed key's before/after (a renamed component key is the old key
 *    emptied and the new key filled), re-indexed.
 * Both walks are keyset-paged and lock their page in its own SELECT (the
 * move_locator shape, RCX-303/RCY-077), so a page's obligations never hold a
 * whole table. Time Machine rows are history, not records: rewritten, no hook.
 */

import { BULK_WRITABLE_MATRIX_TABLES, MATRIX_JSONB_COLUMNS } from '../../db/matrix.ts';
import { sql } from '../../db/postgres.ts';
import { ensureRecordGenerationTable } from '../../db/record_generation.ts';
import { requiredOntologyTld } from '../../ontology/tld.ts';
import type { KeyChange } from '../../section_record/obligation_ledger.ts';
import {
	carryPendingTaskAddresses,
	PENDING_TASK_TABLE,
	type PendingTaskAddressMove,
} from '../../section_record/pending_task_store.ts';
import { transformActorUserId } from './actor.ts';
import type { TipoMoveItem } from './definitions.ts';
import { assertRowLinksAcyclic } from './link_cycle_check.ts';
import {
	dischargeAddressMove,
	dischargeRebase,
	type MovedPrimaryRow,
	REBASE_PAGE_SIZE,
} from './locators.ts';
import type { TransformRecorder } from './report.ts';
import { scalarCount } from './sql_util.ts';

const TIPO_RE = /^[a-z]+[0-9]+$/;

/** Tables that carry section_tipo + jsonb columns to rewrite (counter/TM handled apart). */
function rewritableTables(): string[] {
	return BULK_WRITABLE_MATRIX_TABLES.filter(
		(table) => table !== 'matrix_counter' && table !== 'matrix_counter_dd',
	);
}

/**
 * Apply one move_tld definition file. Each item is `{old,new,type,perform}`;
 * `type:'section'` entries drive the section_tipo column rename, all entries
 * drive the embedded-tipo string rewrite (component tipos live inside
 * locators/keys). Counter rows for a renamed tipo are CARRIED to the new tipo
 * (P0-14 — PHP dropped them and left the allocator to rebuild from live rows,
 * which re-minted the ids of deleted records).
 */
export async function executeChangesInTipos(
	rawItems: unknown,
	recorder: TransformRecorder,
): Promise<void> {
	const safeMap = safeEntriesOf(rawItems, recorder);
	const tables = rewritableTables();
	// an executing run is attributed to its operator (refused without one); a dry run writes nothing
	const actor = recorder.dryRun || safeMap.length === 0 ? null : transformActorUserId('move_tld');
	for (const entry of safeMap) await applyTipoEntry(entry, tables, actor, recorder);
}

/** The definition file's entries this tool may run; every other one is recorded as an error. */
function safeEntriesOf(rawItems: unknown, recorder: TransformRecorder): TipoMoveItem[] {
	const items = Array.isArray(rawItems) ? (rawItems as TipoMoveItem[]) : [];
	const map = items.filter((item) => TIPO_RE.test(item.old ?? '') && TIPO_RE.test(item.new ?? ''));
	if (map.length !== items.length) {
		// TIPO_RE is a DELIBERATE boundary, not an oversight: it requires digits, so a
		// bare-tld entry (`{"old":"qdp","new":"tch"}`) can never be written. This tool
		// renames TIPOS, never TLD NAMESPACES — see the ONT-TLD refusal below.
		recorder.error('some map entries have an unsafe old/new tipo — skipped');
	}
	// ONT-TLD: an ontology ROOT section (`<tld>0`) is never renamed by this tool.
	// It is not a gap to fill — it is an operation that cannot work here:
	//  - the rows carry their tld in `ontology7`, a BARE string that no tipo rewrite
	//    below can reach, so the whole ontology would keep declaring the old
	//    namespace and parse into it (ontology_state's `foreign` drift, en masse);
	//  - `matrix_ontology` has a UNIQUE (section_id, section_tipo) index, and two
	//    real ontologies routinely share section_ids, so the bulk UPDATE aborts.
	//    (The file is one atomic unit now — engine.ts runDefinitionFile — so the
	//    abort rolls the whole file back instead of leaving it half-renamed; it
	//    would still never succeed.)
	// A tld rename is done in the ontology MASTER and redistributed by the ontology
	// import, which rewrites ontology7 as it lands (data_io_import's
	// normalizeOntologyTld). Refused loudly rather than half-performed.
	const governed = map.filter(
		(item) =>
			requiredOntologyTld(item.old ?? '') !== null || requiredOntologyTld(item.new ?? '') !== null,
	);
	for (const item of governed) {
		recorder.error(
			`${item.old} → ${item.new}: an ontology root section (<tld>0) cannot be renamed here — its records carry the tld in ontology7, which this tool cannot rewrite. Rename the tld in the ontology master and redistribute it with the ontology import (update_ontology); move_tld migrates the DATA sections only`,
		);
	}
	return map.filter((item) => !governed.includes(item));
}

/** One entry of the file: steps 0–3b, in order. */
async function applyTipoEntry(
	entry: TipoMoveItem,
	tables: readonly string[],
	actor: number | null,
	recorder: TransformRecorder,
): Promise<void> {
	const { old: oldTipo, new: newTipo, type } = entry;
	// An IDENTITY entry (a hand-maintained map listing a tipo that does not move)
	// renames nothing: no row is written, so no record dies or is born (RCZ-128 —
	// a death and a birth at the same address would be a fabricated write), and
	// the counter it would "carry" stays standing (carryCounter's P0-14 rule).
	if (oldTipo === newTipo) return;
	/** The records this entry touched, by table (ONT-5 check, step 3b). */
	const touched: TouchedRows = new Map();

	// 0. the Pending tasks: their store carries them (the walks below cannot).
	//    FIRST, before this rename enqueues obligations of its own (RCZ-128):
	//    those are already about the right addresses — a death at the OLD one —
	//    and a carry after them would re-address them onto the new record
	//    (the move_locator order, locators.ts step 0).
	await carryPendingTasks({ kind: 'tipo', oldTipo, newTipo }, oldTipo, recorder);

	// 1. section_tipo column rename (section-type entries only)
	if (type === 'section') {
		await renameSectionRows(tables, { oldTipo, newTipo, actor }, recorder, touched);
		// matrix_time_machine also keys sections by section_tipo.
		await renameColumn('matrix_time_machine', 'section_tipo', oldTipo, newTipo, recorder);
		// ...and so does the GENERATION store, which fences a reborn record from
		// a dead one's history at the same address (P0-14). Re-keying the TM
		// rows without re-keying the epoch leaves the fence pointing at a tipo
		// that no longer exists — the reborn record's panel silently lists the
		// dead record's snapshots again, and the restore gate reads epoch 0.
		await carryGenerationEpochs(oldTipo, newTipo, recorder);
		// The section keeps its records — and their ids — under the new tipo,
		// so it must keep its high-water mark too: CARRY the counter, then drop
		// the old row (P0-14).
		await carryCounter(oldTipo, newTipo, recorder);
	}

	// 2. TM `tipo` column rename (both section + component tipos are TM tipos)
	await renameColumn('matrix_time_machine', 'tipo', oldTipo, newTipo, recorder);

	// 3. embedded-tipo string rewrite across every jsonb column (PHP replace_tm_data,
	//    generalized): a quoted "<old>" becomes "<new>" inside locators/keys.
	await rewriteEmbeddedEverywhere(tables, { oldTipo, newTipo, actor }, recorder, touched);
	// TM payload column too (history: rewritten, no record hook).
	await rewriteEmbeddedTipo('matrix_time_machine', 'data', oldTipo, newTipo, recorder);
	// 3b. ONT-5: no edge the rename changed or brought alive closes a loop.
	for (const [table, ids] of touched) await assertRowLinksAcyclic(table, ids);
}

/** Row ids an entry touched, by table (the ONT-5 check's input). */
type TouchedRows = Map<string, number[]>;

function addTouched(touched: TouchedRows, table: string, ids: readonly number[]): void {
	if (ids.length > 0) touched.set(table, [...(touched.get(table) ?? []), ...ids]);
}

/** One entry's rename: old → new, and the operator an executing run writes as (null: a dry run). */
interface TipoRename {
	oldTipo: string;
	newTipo: string;
	actor: number | null;
}

/** Step 1: every table's rows of the section renamed (a dry run counts them); ids → `touched`. */
async function renameSectionRows(
	tables: readonly string[],
	rename: TipoRename,
	recorder: TransformRecorder,
	touched: TouchedRows,
): Promise<void> {
	for (const table of tables) {
		const count =
			rename.actor === null
				? await scalarCount(
						`SELECT count(*)::int AS count FROM "${table}" WHERE section_tipo = $1`,
						[rename.oldTipo],
					)
				: await renameSectionRowsIn(table, rename, rename.actor, touched);
		if (count === 0) continue;
		recorder.record({
			op: 'update',
			table,
			target: rename.oldTipo,
			detail: `section_tipo→${rename.newTipo} (${count} rows)`,
		});
	}
}

/**
 * One table's section rename, keyset-paged with each page locked in its own
 * SELECT; every renamed row is a death at the old address and a birth at the new
 * one (RCZ-128 — locators.ts dischargeAddressMove, a move with base 0). The
 * renamed ids → `touched`. Answers how many.
 */
async function renameSectionRowsIn(
	table: string,
	rename: TipoRename,
	actor: number,
	touched: TouchedRows,
): Promise<number> {
	const columns = MATRIX_JSONB_COLUMNS.map((column) => `t."${column}"`).join(', ');
	const move = { oldTipo: rename.oldTipo, newTipo: rename.newTipo, base: 0 };
	let renamed = 0;
	let after = 0;
	for (;;) {
		const rows = (await sql.unsafe(
			`WITH page AS (SELECT id FROM "${table}" WHERE section_tipo = $2 AND id > $3
			                ORDER BY id LIMIT ${REBASE_PAGE_SIZE} FOR UPDATE)
			 UPDATE "${table}" t SET section_tipo = $1
			   FROM page WHERE t.id = page.id AND t.section_tipo = $2
			 RETURNING t.id, t.section_id, ${columns}`,
			[rename.newTipo, rename.oldTipo, after],
		)) as (MovedPrimaryRow & { id: number | string })[];
		if (rows.length === 0) return renamed;
		const ids = rows.map((row) => Number(row.id));
		after = Math.max(after, ...ids);
		addTouched(touched, table, ids);
		for (const row of rows) await dischargeAddressMove(table, move, row, actor, 'move_tld');
		renamed += rows.length;
	}
}

/** Step 3: the embedded-tipo rewrite in every jsonb column; `relation` rewrites → `touched`. */
async function rewriteEmbeddedEverywhere(
	tables: readonly string[],
	rename: TipoRename,
	recorder: TransformRecorder,
	touched: TouchedRows,
): Promise<void> {
	for (const table of tables) {
		for (const column of MATRIX_JSONB_COLUMNS) {
			const ids =
				rename.actor === null
					? await rewriteEmbeddedTipo(table, column, rename.oldTipo, rename.newTipo, recorder)
					: await rewriteRecordColumn(table, column, rename, rename.actor, recorder);
			// parent links live in `relation` only (relations/parent.ts lockedKey)
			if (column === 'relation') addTouched(touched, table, ids);
		}
	}
}

/** A rewritten record row: its address and the column's text before and after. */
type RewrittenRow = {
	id: number | string;
	section_tipo: string;
	/** The driver's raw int column — read through Number() (dischargeRebase); never a union type. */
	section_id: unknown;
	before: string;
	after: string;
};

/**
 * The embedded-tipo rewrite of one RECORD table's column, executing (RCZ-128):
 * keyset-paged, each page locked in its own SELECT — `FOR NO KEY UPDATE`: the write
 * changes no key, so it never conflicts with a save's `FOR KEY SHARE` pre-lock (T1-19,
 * locators.ts rebaseReferencingLocators) — and every rewritten row a
 * keys write through the chokepoint (locators.ts dischargeRebase) with each
 * changed key's before/after. Answers the rewritten row ids.
 */
async function rewriteRecordColumn(
	table: string,
	column: string,
	rename: TipoRename,
	actor: number,
	recorder: TransformRecorder,
): Promise<number[]> {
	const needle = `"${rename.oldTipo}"`;
	const replacement = `"${rename.newTipo}"`;
	const ids: number[] = [];
	let after = 0;
	for (;;) {
		const rows = (await sql.unsafe(
			`WITH page AS (SELECT id, "${column}"::text AS before FROM "${table}"
			                WHERE "${column}" IS NOT NULL AND "${column}"::text LIKE $3 AND id > $4
			                ORDER BY id LIMIT ${REBASE_PAGE_SIZE} FOR NO KEY UPDATE)
			 UPDATE "${table}" t SET "${column}" = replace(t."${column}"::text, $1::text, $2::text)::jsonb
			   FROM page WHERE t.id = page.id
			 RETURNING t.id, t.section_tipo, t.section_id, page.before, t."${column}"::text AS after`,
			[needle, replacement, `%${needle}%`, after],
		)) as RewrittenRow[];
		if (rows.length === 0) break;
		for (const row of rows) {
			after = Math.max(after, Number(row.id));
			ids.push(Number(row.id));
			const changes = renamedKeyChanges(column, JSON.parse(row.before), JSON.parse(row.after));
			await dischargeRebase(table, row, changes, actor, 'move_tld');
		}
	}
	if (ids.length > 0)
		recorder.record({
			op: 'rewrite_locator',
			table,
			target: column,
			detail: `${needle}→${replacement} (${ids.length} rows)`,
		});
	return ids;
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
 * Every key of a keyed column the rewrite changed, before/after — over the UNION
 * of the keys: a renamed component key is its old key emptied AND its new key
 * filled (locators' rebase changes values only, never keys).
 */
export function renamedKeyChanges(column: string, before: unknown, after: unknown): KeyChange[] {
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

/** `UPDATE <table> SET <column> = new WHERE <column> = old` (structural columns). */
async function renameColumn(
	table: string,
	column: 'section_tipo' | 'tipo',
	oldValue: string,
	newValue: string,
	recorder: TransformRecorder,
): Promise<void> {
	if (recorder.dryRun) {
		const count = await scalarCount(
			`SELECT count(*)::int AS count FROM "${table}" WHERE ${column} = $1`,
			[oldValue],
		);
		if (count > 0)
			recorder.record({
				op: 'update',
				table,
				target: oldValue,
				detail: `${column}→${newValue} (${count})`,
			});
		return;
	}
	const rows = (await sql.unsafe(
		`UPDATE "${table}" SET ${column} = $1 WHERE ${column} = $2 RETURNING id`,
		[newValue, oldValue],
	)) as unknown[];
	if (rows.length > 0)
		recorder.record({
			op: 'update',
			table,
			target: oldValue,
			detail: `${column}→${newValue} (${rows.length})`,
		});
}

/**
 * CARRY the generation epochs of a renamed section to its new tipo.
 *
 * The epoch store fences a reborn record from the dead record's history at the
 * same address (P0-14). The rename rewrites every `matrix_time_machine` row's
 * `section_tipo` without changing a single `section_id`, so the fence must move
 * with the rows — otherwise `recordEpoch` finds nothing at the new tipo,
 * "no epoch means all history" applies, and the reborn record's panel lists the
 * dead record's snapshots again.
 *
 * Not `renameColumn`: that helper does `RETURNING id`, and this store's key is
 * composite. Merge-then-drop, GREATEST on collision (an epoch may only move
 * FORWARD — one that moved backwards would re-admit a dead generation).
 */
async function carryGenerationEpochs(
	oldTipo: string,
	newTipo: string,
	recorder: TransformRecorder,
): Promise<void> {
	if (oldTipo === newTipo) return;
	await ensureRecordGenerationTable();
	if (recorder.dryRun) {
		const count = await scalarCount(
			'SELECT count(*)::int AS count FROM dedalo_ts_record_generation WHERE section_tipo = $1',
			[oldTipo],
		);
		if (count > 0)
			recorder.record({
				op: 'update',
				table: 'dedalo_ts_record_generation',
				target: oldTipo,
				detail: `carry generation epochs→${newTipo} (${count})`,
			});
		return;
	}
	await sql.unsafe(
		`INSERT INTO dedalo_ts_record_generation (section_tipo, section_id, epoch_tm_id)
		 SELECT $2, section_id, epoch_tm_id
		   FROM dedalo_ts_record_generation WHERE section_tipo = $1
		 ON CONFLICT (section_tipo, section_id) DO UPDATE
		    SET epoch_tm_id = GREATEST(
		          dedalo_ts_record_generation.epoch_tm_id, EXCLUDED.epoch_tm_id)`,
		[oldTipo, newTipo],
	);
	const dropped = (await sql.unsafe(
		'DELETE FROM dedalo_ts_record_generation WHERE section_tipo = $1 RETURNING section_id',
		[oldTipo],
	)) as unknown[];
	if (dropped.length > 0)
		recorder.record({
			op: 'update',
			table: 'dedalo_ts_record_generation',
			target: oldTipo,
			detail: `carry generation epochs→${newTipo} (${dropped.length})`,
		});
}

/** The two counter tables a section can be governed by (see carryCounter). */
const COUNTER_TABLES = ['matrix_counter', 'matrix_counter_dd'] as const;

/** Carry one counter table's row for a renamed tipo: raise the destination, drop the source. */
async function carryOneCounterTable(
	counterTable: (typeof COUNTER_TABLES)[number],
	oldTipo: string,
	newTipo: string,
	recorder: TransformRecorder,
): Promise<void> {
	if (recorder.dryRun) {
		const count = await scalarCount(
			`SELECT count(*)::int AS count FROM ${counterTable} WHERE tipo = $1`,
			[oldTipo],
		);
		if (count > 0)
			recorder.record({
				op: 'update',
				table: counterTable,
				target: oldTipo,
				detail: `carry counter→${newTipo}`,
			});
		return;
	}
	// Raise the destination to the old counter's value (GREATEST — a counter
	// already standing at the new tipo is never lowered), then drop the source.
	const carried = (await sql.unsafe(
		`INSERT INTO ${counterTable} (tipo, value)
		 SELECT $2, value FROM ${counterTable} WHERE tipo = $1
		 ON CONFLICT (tipo) DO UPDATE SET value = GREATEST(${counterTable}.value, EXCLUDED.value)
		 RETURNING value`,
		[oldTipo, newTipo],
	)) as { value: number }[];
	const rows = (await sql.unsafe(`DELETE FROM ${counterTable} WHERE tipo = $1 RETURNING tipo`, [
		oldTipo,
	])) as unknown[];
	if (rows.length > 0)
		recorder.record({
			op: 'update',
			table: counterTable,
			target: oldTipo,
			detail: `carry counter→${newTipo} (${String(carried[0]?.value ?? 'absent')})`,
		});
}

/**
 * CARRY a renamed section's counter row to its new name, then drop the old one.
 *
 * (!) Deliberate divergence from PHP changes_in_tipos:997
 * (WC-2026-08-30-section-id-counter-is-a-high-water-mark, P0-14).
 * PHP dropped the old counter and left the new tipo with none, trusting the
 * allocator to "rebuild" it — but the allocator's bootstrap derives its restart
 * point from rows that are still ALIVE, so every id freed by a deleted record
 * became re-mintable the moment a section was renamed. The rename moves the
 * records and their `matrix_time_machine` rows to the new tipo without changing
 * a single section_id, so the high-water mark must move with them.
 *
 * BOTH counter tables are carried: a section backed by a `_dd` matrix table is
 * governed by `matrix_counter_dd`, and the ontology node that would say which
 * one may already be renamed or gone by the time this transform runs. Carrying
 * from a table that holds no row is a no-op, so carrying both is safer than
 * resolving and guessing.
 */
async function carryCounter(
	oldTipo: string,
	newTipo: string,
	recorder: TransformRecorder,
): Promise<void> {
	// A move_tld map is hand-maintained and routinely lists every tipo of a TLD,
	// including ones that do not move. For an identity entry the "carry" upserts
	// the row onto ITSELF (a no-op GREATEST) and the DELETE would then destroy
	// the only counter — re-creating the exact defect this function closes.
	if (oldTipo === newTipo) return;

	for (const counterTable of COUNTER_TABLES) {
		await carryOneCounterTable(counterTable, oldTipo, newTipo, recorder);
	}
}

/**
 * String-level embedded-tipo rewrite in one jsonb column (PHP replace_tm_data
 * generalized): `replace(col::text, '"old"', '"new"')::jsonb` where the column
 * text contains the quoted old tipo. Matched on the double-quoted token so a
 * substring (qdp1 inside qdp100) never false-matches.
 */
async function rewriteEmbeddedTipo(
	table: string,
	column: string,
	oldTipo: string,
	newTipo: string,
	recorder: TransformRecorder,
): Promise<number[]> {
	const needle = `"${oldTipo}"`;
	const replacement = `"${newTipo}"`;
	if (recorder.dryRun) {
		const count = await scalarCount(
			`SELECT count(*)::int AS count FROM "${table}" WHERE "${column}" IS NOT NULL AND "${column}"::text LIKE $1`,
			[`%${needle}%`],
		);
		if (count > 0)
			recorder.record({
				op: 'rewrite_locator',
				table,
				target: `${column}`,
				detail: `${needle}→${replacement} (${count} rows)`,
			});
		return [];
	}
	const rows = (await sql.unsafe(
		`UPDATE "${table}" SET "${column}" = replace("${column}"::text, $1::text, $2::text)::jsonb
		 WHERE "${column}" IS NOT NULL AND "${column}"::text LIKE $3 RETURNING id`,
		[needle, replacement, `%${needle}%`],
	)) as { id: number }[];
	if (rows.length > 0)
		recorder.record({
			op: 'rewrite_locator',
			table,
			target: `${column}`,
			detail: `${needle}→${replacement} (${rows.length} rows)`,
		});
	return rows.map((row) => Number(row.id));
}
