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
 *
 * ONT-5 (review C4/C13, 2026-12-11): a move can bring a tree edge ALIVE. The
 * records land at addresses above the destination counter, and a DANGLING
 * parent locator elsewhere (legal — a save never refuses one) may already name
 * one of them; if the moved record's own ancestry reaches that holder, the move
 * closes a loop no locator rewrite touched. So after the rebase every moved
 * record has its stored parent links checked as added (link_cycle_check.ts) —
 * tree.cycle rolls the file back. Gate: tree_cycle_race_native C6
 * `update.move_locator`.
 *
 * WHY THE MOVED RECORDS ARE ENOUGH (C8 review, second half of 43eab97cfe): the
 * rebase also rewrites HOLDERS — every locator naming the old section — and those
 * are not checked. A rewritten holder link old/k → new/(k + base) is alive only if
 * new/(k + base) is live; the base is the destination's counter FLOOR
 * (destinationBase: above every live and Time Machine id of the destination), so the
 * only live addresses ≥ base are the moved records, and k + base names one only when
 * old/k moved — the SAME edge, renamed, never a new one. A dangling holder link stays
 * dangling. Every edge that is new therefore points at a moved record (checked), and
 * a cycle through a moved record uses one of its own parent links. That makes the
 * check total ONLY with the floored base AND only for k ≥ 1 (C8 review round 2): a
 * holder id that is not a movable address (null, '', 0, a negative, junk) is never
 * rebased — `Number(null|'')` + base named the destination's newest live record —
 * and a source row at an id ≤ 0 refuses the move (assertMovableSourceIds), so k + base
 * is always above every pre-existing destination id. Gates: tree_cycle_race_native
 * C6b (a destination record past a stale counter the raw counter would rebase a
 * dangling holder link onto) and C6c (holder ids null / '' / 0 against the newest
 * live destination record); transform_locators_native (the source refusal).
 *
 * EVERY CARRIER (2026-12-23, RDA-020/069/070/083): what a move must carry is the shared
 * list address_carriers.ts, answered in {@link LOCATOR_CARRIERS} — media files, text
 * marks, profile grants and per-user record lists included.
 */

import { BULK_WRITABLE_MATRIX_TABLES, MATRIX_JSONB_COLUMNS } from '../../db/matrix.ts';
import { counterFloorExpression, counterTableFor } from '../../db/matrix_write.ts';
import { sql } from '../../db/postgres.ts';
import { ensureRecordGenerationTable } from '../../db/record_generation.ts';
import { DedaloError } from '../../errors/dedalo_error.ts';
import { getMatrixTableFromTipo } from '../../ontology/resolver.ts';
import {
	carryPendingTaskAddresses,
	PENDING_TASK_TABLE,
	type PendingTaskAddressMove,
} from '../../section_record/pending_task_store.ts';
import { afterRecordWrite, wholeRowCoveredSlots } from '../../section_record/record_write.ts';
import { fireRagRecordEvent } from '../../section_record/save_event.ts';
import { type AccessMove, carryAccessStores, namesAccessStore } from './access_rewrite.ts';
import { transformActorUserId } from './actor.ts';
import {
	type CarrierPlan,
	carryAddresses,
	MOVE_CARRIERS,
	type MoveCarrier,
} from './address_carriers.ts';
import { AddressMap } from './address_map.ts';
import type { TipoMoveItem } from './definitions.ts';
import { assertSectionLinksAcyclic } from './link_cycle_check.ts';
import { rebaseLocatorsInValue, rebaseMarksInValue } from './locator_rewrite.ts';
import { beginMediaCarry, carryMedia } from './media_carry.ts';
import {
	type MovedRecords,
	type MoveIdentificationCache,
	setMoveIdentificationValue,
} from './move_identification.ts';
import {
	changedText,
	REBASE_PAGE_SIZE,
	type ReferenceWalk,
	type RewrittenValue,
	type ValuePlace,
	walkReferences,
} from './reference_walk.ts';
import type { TransformRecorder } from './report.ts';
import { scalarCount } from './sql_util.ts';
import { oweUnpublish, reportOwedUnpublishes } from './unpublish_moved.ts';

const TIPO_RE = /^[a-z]+[0-9]+$/;

/**
 * The destination's counter before any table is known (PHP counter::get_counter_value;
 * 0 if absent) — the HIGHER of its two counter rows (RCZ-293: a `_dd` section is
 * governed by matrix_counter_dd, never matrix_counter alone). Each table's routed
 * counter is then read (dry run) or raised (execute) by destinationBase itself.
 */
async function counterValue(tipo: string): Promise<number> {
	const rows = (await sql.unsafe(
		`SELECT GREATEST(
		   COALESCE((SELECT value FROM matrix_counter WHERE tipo = $1), 0),
		   COALESCE((SELECT value FROM matrix_counter_dd WHERE tipo = $1), 0)) AS value`,
		[tipo],
	)) as { value: number }[];
	return Number(rows[0]?.value ?? 0);
}

/**
 * THE ID OFFSET of a section move (`section_id += base`): never below the destination's
 * counter FLOOR (C8 review of 43eab97cfe — the source was floored, the destination still
 * read the raw counter). A destination whose counter row is missing or stale (rows or TM
 * history seeded/imported past the allocator) gave base 0 or a low base: a moved record
 * could land on a DEAD id of the destination — re-minting it (P0-14), inheriting its Time
 * Machine history and reviving every dangling locator to it. The base is
 * GREATEST(counter, counterFloorExpression) over every table the moved rows can meet the
 * destination in: the destination's own (its ontology table + any table holding a row of
 * it) AND the source's (the moved rows land in the tables they are in — a destination with
 * no table of its own still has a Time Machine past there). EXECUTE also FENCES it, as the
 * source: the counter row is materialized at that value (raise-only) and stays locked to
 * COMMIT, so no create of the destination mints an id inside the range the move takes.
 * A dry run only reads.
 */
export async function destinationBase(
	oldTipo: string,
	newTipo: string,
	dryRun: boolean,
): Promise<number> {
	let base = await counterValue(newTipo);
	const tables = new Set([...(await sourceTablesOf(newTipo)), ...(await sourceTablesOf(oldTipo))]);
	for (const table of tables) {
		const counterTable = counterTableFor(table);
		const floor = counterFloorExpression(table, '$1::text');
		const statement = dryRun
			? `SELECT GREATEST(COALESCE((SELECT value FROM ${counterTable} WHERE tipo = $1::text), 0), ${floor}) AS value`
			: `INSERT INTO ${counterTable} (tipo, value) VALUES ($1::text, ${floor})
			   ON CONFLICT (tipo) DO UPDATE SET value = GREATEST(${counterTable}.value, EXCLUDED.value)
			   RETURNING value`;
		const rows = (await sql.unsafe(statement, [newTipo])) as { value: number }[];
		base = Math.max(base, Number(rows[0]?.value ?? 0));
	}
	return base;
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
		if (!isTipoPair(item))
			recorder.error(`changes_in_locators: invalid item ${item.old}→${item.new}`);
		// a section moved onto ITSELF is no move: refused, never walked (W9 review4 #1/#5)
		else if (item.old === item.new)
			recorder.error(`changes_in_locators: self-move ${item.old}→${item.new} refused`);
		else moves.push(item);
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
 *
 * RDA-069 (2026-12-23): a WHOLE-RECORD row (a deleted record's snapshot) is about the
 * section itself — its `tipo` IS the section tipo. Left behind, the moved history was read
 * at the new address by section and never matched by tipo: a record deleted before the
 * move was no longer listed as deleted, nor recoverable. It follows the section.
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
		`UPDATE matrix_time_machine
		    SET section_tipo = $1, section_id = section_id + $2,
		        tipo = CASE WHEN tipo = $3 THEN $1 ELSE tipo END
		  WHERE section_tipo = $3 RETURNING id`,
		[newTipo, base, oldTipo],
	)) as unknown[];
	if (rows.length > 0)
		recorder.record({
			op: 'update',
			table: 'matrix_time_machine',
			target: oldTipo,
			detail: detail(rows.length),
		});
}

/** Re-key the generation fence of the moved section (a dry run reports the history it fences, above). */
async function moveRecordGenerations(
	{ oldTipo, newTipo, base }: SectionMove,
	recorder: TransformRecorder,
): Promise<void> {
	if (recorder.dryRun) return;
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
 * converge. Dry run predicts the value and writes nothing. Answers the highest id taken.
 */
async function advanceDestinationCounter(
	oldTipo: string,
	newTipo: string,
	base: number,
	tables: string[],
	recorder: TransformRecorder,
): Promise<number> {
	// Execute: the rows already carry the new tipo. Dry run: they have not
	// moved, so the predicted top id is the source's highest plus the base.
	const measured = await maxSectionId(tables, recorder.dryRun ? oldTipo : newTipo);
	if (measured === 0) return base;
	const highest = recorder.dryRun ? measured + base : measured;
	// RCZ-293: the counter that GOVERNS each table the rows landed in — the same
	// routing destinationBase fenced and the allocator mints from (counterTableFor);
	// a hard-coded matrix_counter left a `_dd` section's real counter below the
	// moved range at COMMIT, so the allocator re-minted ids inside it.
	for (const counterTable of new Set(tables.map(counterTableFor))) {
		if (!recorder.dryRun) {
			await sql.unsafe(
				`INSERT INTO ${counterTable} (tipo, value) VALUES ($1, $2)
				 ON CONFLICT (tipo) DO UPDATE SET value = GREATEST(${counterTable}.value, EXCLUDED.value)`,
				[newTipo, highest],
			);
		}
		recorder.record({
			op: 'advance_counter',
			table: counterTable,
			target: newTipo,
			detail: `value ≥ ${highest} (was ${base})`,
		});
	}
	return highest;
}

/** Test seam of a move_locator run — production passes none. */
export interface LocatorMoveOptions {
	/** Observes each primary page's moved-row count, inside the file's transaction (awaited). */
	onPrimaryPage?: (rows: number) => void | Promise<void>;
}

export async function executeChangesInLocators(
	rawItems: unknown,
	recorder: TransformRecorder,
	options: LocatorMoveOptions = {},
): Promise<void> {
	const items = Array.isArray(rawItems) ? (rawItems as TipoMoveItem[]) : [];
	const sections = collectSectionMoves(items, recorder);
	if (sections.length === 0) return;
	/** One reference record per (section, component, q) for the whole run (PHP static cache). */
	const identificationCache: MoveIdentificationCache = new Map();
	const actor = recorder.dryRun ? null : transformActorUserId('move_locator');
	const map = new AddressMap();
	const named = sections.flatMap((entry) => [entry.old, entry.new]);
	const media = await beginMediaCarry({ sections: named, components: [] }, map, recorder, actor);
	/** DRY RUN: the ids the file's earlier entries would take, per destination. */
	const predicted = new Map<string, number>();

	for (const entry of sections) {
		const oldTipo = entry.old;
		const newTipo = entry.new;
		// BEFORE the base: destinationBase already fences (writes) the destination counter.
		await assertMovableSourceIds(oldTipo);
		const base = Math.max(
			await destinationBase(oldTipo, newTipo, recorder.dryRun),
			predicted.get(newTipo) ?? 0,
		);
		const move = { oldTipo, newTipo, base };
		const run: LocatorRun = {
			move,
			actor,
			recorder,
			options,
			touched: [],
			movedIds: [],
			movedCount: 0,
			highest: base,
		};
		await carryAddresses(MOVE_CARRIERS, LOCATOR_CARRIERS, run);
		predicted.set(newTipo, run.highest);
		map.steps.push({ kind: 'section', oldTipo, newTipo, offset: base });
		// ONT-5: no edge the move brought alive closes a loop. Every such edge points at
		// a MOVED record — a rebased holder link cannot land on another live one while
		// `base` is the floor (header, "why the moved records are enough").
		for (const table of run.touched) await assertSectionLinksAcyclic(table, newTipo, run.movedIds);
		// set_move_identification_value hooks (append a "Moved from X" locator to every
		// moved record — move_identification.ts, RCX-148).
		await applyIdentificationHooks(
			entry,
			{ sectionTipo: newTipo, ids: run.movedIds, count: run.movedCount },
			identificationCache,
			recorder,
		);
	}
	await carryMedia(media, 'move_locator');
}

/** What one section move's steps share. */
interface LocatorRun {
	move: SectionMove;
	/** The operator (execute); null: a dry run. */
	actor: number | null;
	recorder: TransformRecorder;
	options: LocatorMoveOptions;
	/** Tables that actually held rows of the moved section (D1 input). */
	touched: string[];
	/** The moved records' NEW ids (execute). */
	movedIds: number[];
	/** How many moved (or would). */
	movedCount: number;
	/** The highest id the move takes in the destination. */
	highest: number;
}

/** move_locator's answer for every address carrier (address_carriers.ts), in that list's order. */
const LOCATOR_CARRIERS: CarrierPlan<MoveCarrier, LocatorRun> = {
	// FIRST, before this move enqueues obligations of its own (W9 review3 S2-1): those are
	// already about the right addresses — a death at the OLD one, a rebased referencer's
	// `removed` old locator — and a carry after them would re-address them.
	pending_tasks: ({ move, recorder }) =>
		carryPendingTasks(
			{ kind: 'section', oldTipo: move.oldTipo, newTipo: move.newTipo, idOffset: move.base },
			move.oldTipo,
			recorder,
		),
	// section_tipo→new, section_id += base. RCY-077: the source section's counter rows are
	// locked FIRST (no record of it can be born while it moves), and the walk must leave the
	// source EMPTY — the rebase below rewrites by tipo, so a row left behind would have every
	// reference to it rebased onto an id that does not exist.
	record_rows: async (run) => {
		run.movedCount = await moveSectionPrimaries(run.move, run, run.recorder, run.options);
	},
	time_machine_rows: ({ move, recorder }) =>
		moveTimeMachineRows(move.oldTipo, move.newTipo, move.base, recorder),
	record_generation: ({ move, recorder }) => moveRecordGenerations(move, recorder),
	// the counter MUST be advanced before the next entry reads its base (D1)
	counters: async (run) => {
		const { oldTipo, newTipo, base } = run.move;
		run.highest = await advanceDestinationCounter(
			oldTipo,
			newTipo,
			base,
			run.touched,
			run.recorder,
		);
	},
	record_values: async ({ move, recorder }) => {
		for (const table of RECORD_TABLES)
			await rebaseReferencingLocators(table, move.oldTipo, move.newTipo, move.base, recorder);
	},
	text_marks: { with: 'record_values' },
	profile_grants: { with: 'record_values' },
	record_filters: { with: 'record_values' },
	// D2, second face: MATRIX_JSONB_COLUMNS does not describe TM, so its one payload column
	// is passed explicitly.
	time_machine_values: ({ move, recorder }) =>
		rebaseReferencingLocators(
			'matrix_time_machine',
			move.oldTipo,
			move.newTipo,
			move.base,
			recorder,
			{ columns: ['data'] },
		),
};

/** One section move: the old tipo, the new one, the id offset (the destination counter). */
export interface SectionMove {
	oldTipo: string;
	newTipo: string;
	base: number;
}

/** A moved primary row: its NEW id and its record columns (decoded jsonb). */
export type MovedPrimaryRow = Record<string, unknown> & { section_id: unknown };

/**
 * Step 1 of a section move — the primary records, every table: section_tipo →
 * new, section_id += base (a dry run counts them). RCY-077: the source
 * section's counter rows are locked FIRST, and the source must be EMPTY after
 * the walk, else the file is refused (assertSectionVacated). Answers how many
 * rows moved; fills `out.movedIds` (execute) and `out.touched` (tables that
 * held rows — the D1 counter input).
 */
async function moveSectionPrimaries(
	move: SectionMove,
	out: { movedIds: number[]; touched: string[] },
	recorder: TransformRecorder,
	options: LocatorMoveOptions,
): Promise<number> {
	if (!recorder.dryRun) await fenceSourceCounters(move.oldTipo);
	let movedCount = 0;
	for (const table of RECORD_TABLES) {
		const count = await primaryRowsOf(table, move, out.movedIds, recorder, options);
		movedCount += count;
		if (count > 0) recordPrimaryMove(table, move, count, out.touched, recorder);
	}
	if (!recorder.dryRun) await assertSectionVacated(move.oldTipo);
	await reportOwedUnpublishes(move.oldTipo, movedCount, recorder);
	return movedCount;
}

/** The record tables a section's rows live in (the counter tables are not records). */
const RECORD_TABLES = BULK_WRITABLE_MATRIX_TABLES.filter(
	(table) => table !== 'matrix_counter' && table !== 'matrix_counter_dd',
);

/** One table's primary rows: moved (execute) or counted (dry run). */
async function primaryRowsOf(
	table: string,
	move: SectionMove,
	movedIds: number[],
	recorder: TransformRecorder,
	options: LocatorMoveOptions,
): Promise<number> {
	if (!recorder.dryRun)
		return movePrimaryRows(table, move, movedIds, { onPage: options.onPrimaryPage });
	return scalarCount(`SELECT count(*)::int AS count FROM "${table}" WHERE section_tipo = $1`, [
		move.oldTipo,
	]);
}

/** A table that held rows of the moved section: the D1 input and the report line. */
function recordPrimaryMove(
	table: string,
	move: SectionMove,
	count: number,
	touched: string[],
	recorder: TransformRecorder,
): void {
	touched.push(table);
	recorder.record({
		op: 'update',
		table,
		target: move.oldTipo,
		detail: `→${move.newTipo}, id+=${move.base} (${count} rows)`,
	});
}

/** The primary walk's bound and observer — production passes none (test seam). */
export interface PrimaryMoveOptions {
	pageSize?: number;
	/** Observes each page's moved-row count (awaited). */
	onPage?: (rows: number) => void | Promise<void>;
}

/**
 * Move one table's rows of the section, page by page (the walk's bound —
 * RCX-303: never a whole section's records in one array), and discharge each
 * moved row's post-write obligations (W9 review3 S2-1). Answers how many moved;
 * pushes their NEW ids onto `movedIds`.
 *
 * RCY-236: the pages bound the walk's own reads and writes; what each moved
 * row owes until the file's COMMIT is bounded by the write path — the one
 * statement is lang.ts's header. `movedIds` is O(rows moved) (one number per
 * row: the provenance stamp's input and the cycle check's).
 *
 * A move CHANGES A RECORD'S ADDRESS: to everything downstream the record at the
 * old address is gone and one at the new address is born. So each row is a
 * DEATH at the old address (every target its edges pointed at drops it; the
 * section's data caches fan out; the RAG index forgets the old address) and a
 * BIRTH at the new one (the targets list it; the RAG index indexes it) — the
 * same two declarations the record delete and create make.
 *
 * RCY-077 (2026-12-11): the page is LOCKED IN ITS OWN SELECT (`LIMIT n FOR
 * UPDATE` — the write changes the row's key, section_tipo/section_id, so the
 * key-changing lock mode). An unlocked page CTE snapshotted ids, and a row a
 * concurrent delete removed while the UPDATE waited on it was skipped: the page
 * came back SHORT and the walk, which ended on a short page, stopped with every
 * higher row of the section unmoved. Locked, PostgreSQL's LockRows skips the
 * deleted row and refills the page from the next one. And the walk now ends
 * only on an EMPTY page, never on a short one — whatever shortened a page, the
 * next pass looks again. The caller then asserts the source is empty
 * (assertSectionVacated).
 */
export async function movePrimaryRows(
	table: string,
	move: SectionMove,
	movedIds: number[],
	options: PrimaryMoveOptions = {},
): Promise<number> {
	const actor = transformActorUserId('move_locator');
	const columns = MATRIX_JSONB_COLUMNS.map((column) => `t."${column}"`).join(', ');
	const pageSize = Math.max(1, Math.trunc(options.pageSize ?? REBASE_PAGE_SIZE));
	let moved = 0;
	// keyset on id (W9 review4 #1/#5): every pass starts past the last row it
	// took, so the walk progresses whatever the write does to the page predicate
	let after = 0;
	for (;;) {
		const rows = (await sql.unsafe(
			`WITH page AS (SELECT id FROM "${table}" WHERE section_tipo = $3 AND id > $4
			                ORDER BY id LIMIT ${pageSize} FOR UPDATE)
			 UPDATE "${table}" t SET section_tipo = $1, section_id = t.section_id + $2
			   FROM page WHERE t.id = page.id AND t.section_tipo = $3
			 RETURNING t.id, t.section_id, ${columns}`,
			[move.newTipo, move.base, move.oldTipo, after],
		)) as (MovedPrimaryRow & { id: number | string })[];
		await options.onPage?.(rows.length);
		if (rows.length === 0) return moved;
		for (const row of rows) {
			after = Math.max(after, Number(row.id));
			movedIds.push(Number(row.section_id));
			await dischargeAddressMove(table, move, row, actor);
		}
		moved += rows.length;
	}
}

/**
 * RCY-077 — FENCE the moving section's births until the file commits: hold its
 * counter row(s) locked. Every counter-allocated create upserts that row
 * (matrix_write.ts insertMatrixRecordWithCounter), so a concurrent create of the
 * SOURCE section waits for this transaction instead of committing a row the walk
 * has already passed. A fence must lock a row that EXISTS (review C16): a section
 * with no counter row (rows seeded or imported past the allocator) would lock
 * nothing, and the allocator's missing-counter branch would INSERT one and go on.
 * So the row is MATERIALIZED first, at the counter floor (the highest id ever
 * minted — exactly the value that branch would start from, so nothing is
 * re-minted and nothing skipped) — an upsert whose conflict arm locks the row
 * either way, GREATEST-raised (never lowered: matrix_counter_monotonic_tripwire).
 * The counters fenced are those governing every table holding a row of the
 * section, and the table a create of it would use (the ontology's); a tipo with
 * neither has nothing a create could allocate.
 */
export async function fenceSourceCounters(oldTipo: string): Promise<void> {
	for (const table of await sourceTablesOf(oldTipo)) {
		const counterTable = counterTableFor(table);
		const floor = counterFloorExpression(table, '$1::text');
		await sql.unsafe(
			`INSERT INTO ${counterTable} (tipo, value) VALUES ($1::text, ${floor})
			 ON CONFLICT (tipo) DO UPDATE SET value = GREATEST(${counterTable}.value, EXCLUDED.value)`,
			[oldTipo],
		);
	}
}

/** The record tables holding a row of `tipo`, plus the one the ontology resolves for it (source AND destination: destinationBase). */
async function sourceTablesOf(tipo: string): Promise<string[]> {
	const tables = new Set<string>();
	const resolved = await getMatrixTableFromTipo(tipo);
	if (resolved !== null) tables.add(resolved);
	for (const table of RECORD_TABLES) {
		const held = await scalarCount(
			`SELECT count(*)::int AS count FROM (SELECT 1 FROM "${table}" WHERE section_tipo = $1 LIMIT 1) AS one`,
			[tipo],
		);
		if (held > 0) tables.add(table);
	}
	return [...tables];
}

/**
 * C8 review round 2 — the move shifts EVERY source row (`section_id += base`) and
 * `base` is the destination's counter floor, so a row at an id ≤ 0 (the -1 root
 * record, a 0 seeded by hand) would land ON or BELOW the destination's newest record:
 * a unique-key collision at best, a DEAD destination id re-minted (P0-14) with its
 * Time Machine history at worst. Only ids ≥ 1 are movable (movableSectionIdOf, the
 * same rule the locator rebase and the pending-task carry apply); a source holding
 * any other — record, history or generation fence — is refused before anything is
 * written, dry run included: `update.refused` (rule `move_locator_nonpositive_id`).
 */
export async function assertMovableSourceIds(oldTipo: string): Promise<void> {
	// …and the generation fence, which moveTimeMachineRows re-keys the same way (a
	// fence row may outlive its record and its history). Read-only: a table not yet
	// created lazily holds nothing to move.
	const generation = (await sql.unsafe(
		"SELECT to_regclass('dedalo_ts_record_generation') IS NOT NULL AS present",
	)) as { present: boolean }[];
	const tables = [
		...new Set([
			...RECORD_TABLES,
			'matrix_time_machine',
			...(generation[0]?.present ? ['dedalo_ts_record_generation'] : []),
		]),
	];
	for (const table of tables) {
		const found = await scalarCount(
			`SELECT count(*)::int AS count FROM "${table}" WHERE section_tipo = $1 AND section_id < 1`,
			[oldTipo],
		);
		if (found === 0) continue;
		throw new DedaloError('update.refused', {
			message: `changes_in_locators: ${found} row(s) of ${oldTipo} in ${table} sit at a section_id below 1 — a move adds the destination's highest id to every id, so they would land on or below the destination's newest record; the move is refused, nothing was written`,
			coordinates: { rule: 'move_locator_nonpositive_id', table, section_tipo: oldTipo, found },
		});
	}
}

/**
 * RCY-077 — after the primary walk, NO row of the old section may remain in any
 * table: the rebase that follows rewrites every locator naming `oldTipo`, by
 * tipo, so a row left behind would keep its data while every reference to it
 * names `newTipo`/(id + base), a record that does not exist — silent reference
 * corruption across the install. Refused instead: `update.refused` (rule
 * `move_locator_incomplete`), and the file's transaction rolls the whole move
 * back (engine.ts — one definition file, one atomic unit). move_tld's section rename
 * asks the same of its own walk (RDA-036): its references are rewritten by tipo too.
 */
export async function assertSectionVacated(
	oldTipo: string,
	door: 'changes_in_locators' | 'changes_in_tipos' = 'changes_in_locators',
): Promise<void> {
	for (const table of BULK_WRITABLE_MATRIX_TABLES) {
		if (table === 'matrix_counter' || table === 'matrix_counter_dd') continue;
		const remaining = await scalarCount(
			`SELECT count(*)::int AS count FROM "${table}" WHERE section_tipo = $1`,
			[oldTipo],
		);
		if (remaining === 0) continue;
		throw new DedaloError('update.refused', {
			message: `${door}: ${remaining} row(s) of ${oldTipo} in ${table} were not moved — the move is refused and rolled back (a reference rebase over a partly moved section corrupts every locator to the rows left behind)`,
			coordinates: { rule: 'move_locator_incomplete', table, section_tipo: oldTipo, remaining },
		});
	}
}

/** The moved row's record columns (the jsonb set), and every component key they carry. */
function recordColumnsOf(row: MovedPrimaryRow): {
	columns: Record<string, unknown>;
	keys: string[];
} {
	const columns: Record<string, unknown> = {};
	const keys = new Set<string>();
	for (const column of MATRIX_JSONB_COLUMNS) {
		const value = row[column];
		if (value === null || value === undefined) continue;
		columns[column] = value;
		for (const key of keyedColumnKeys(value)) keys.add(key);
	}
	return { columns, keys: [...keys] };
}

/** The component keys of a keyed (object) column; any other value holds none. */
function keyedColumnKeys(value: unknown): string[] {
	return typeof value === 'object' && value !== null && !Array.isArray(value)
		? Object.keys(value)
		: [];
}

/**
 * One moved row's obligations: a death at the old address, a birth at the new one.
 * Shared with move_tld's section rename (tipos.ts — a move with base 0, RCZ-128):
 * `door` names the transform the chokepoint reports.
 */
export async function dischargeAddressMove(
	table: string,
	move: SectionMove,
	row: MovedPrimaryRow,
	actor: number,
	door: 'move_locator' | 'move_tld' = 'move_locator',
): Promise<void> {
	const newId = Number(row.section_id);
	const { columns, keys } = recordColumnsOf(row);
	const oldAddress = { table, sectionTipo: move.oldTipo, sectionId: newId - move.base };
	await afterRecordWrite(oldAddress, {
		door,
		touchedKeys: keys,
		// the old address holds no record any more: its index entry is DELETED below
		rag: null,
		observed: { kind: 'death', columns, actor },
	});
	await fireRagRecordEvent({
		kind: 'delete',
		sectionTipo: oldAddress.sectionTipo,
		sectionId: oldAddress.sectionId,
	});
	// …and its public copy is owed an unpublish, as at any record's death (RDA-311)
	await oweUnpublish(oldAddress.sectionTipo, oldAddress.sectionId, actor);
	// The birth's covered slots (W9 review4 #3): every one the row carries ∪
	// every one the NEW section declares — recomputed from truth after COMMIT,
	// never dispatched as edges (a mirror moved in with the record is whoever
	// referenced it under the OLD address). Verbatim: the move carries the
	// record's stamps unchanged, so its recomputes stamp nothing either.
	const selfRecompute = await wholeRowCoveredSlots(move.newTipo, row.relation);
	await afterRecordWrite(
		{ table, sectionTipo: move.newTipo, sectionId: newId },
		{
			door,
			touchedKeys: keys,
			rag: 'index',
			observed: { kind: 'birth', columns, selfRecompute, verbatim: true, actor },
		},
	);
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

/** The rebase walk's columns, bound and observer — production passes none (test seam). */
export interface RebaseWalkOptions {
	columns?: readonly string[];
	pageSize?: number;
	/** Observes each fetched page (awaited: a gate may act between the read and the write-back). */
	onPage?: (rows: number) => void | Promise<void>;
}

/**
 * Rebase every address of `oldTipo` inside one table's jsonb columns: locators, the
 * addresses in text marks, and the two access stores (reference_walk.ts — paged, locked,
 * discharged). `columns` defaults to the standard record's typed jsonb set;
 * matrix_time_machine (D2) passes its single payload column explicitly.
 */
export async function rebaseReferencingLocators(
	table: string,
	oldTipo: string,
	newTipo: string,
	base: number,
	recorder: TransformRecorder,
	options: RebaseWalkOptions = {},
): Promise<void> {
	const move: AccessMove = { kind: 'section', oldTipo, newTipo, offset: base };
	const walk: ReferenceWalk = {
		door: 'move_locator',
		tipos: [oldTipo],
		columns: options.columns ?? MATRIX_JSONB_COLUMNS,
		rewrite: (text, place) => rebasedValue(text, move, place),
		actor: recorder.dryRun ? null : transformActorUserId('move_locator'),
	};
	await walkReferences(table, walk, recorder, {
		pageSize: options.pageSize,
		onPage: options.onPage,
		onRow: (id, changed) =>
			recorder.record({
				op: 'rewrite_locator',
				table,
				target: `id ${id}`,
				detail: `rebase ${changed.join(',')}`,
			}),
	});
}

/** One value with every address of the moved section rebased, or null: it names none. */
function rebasedValue(text: string, move: AccessMove, place: ValuePlace): RewrittenValue | null {
	if (!text.includes(move.oldTipo)) return null;
	const spec = { oldTipo: move.oldTipo, newTipo: move.newTipo, baseCounter: move.offset };
	const decoded = JSON.parse(text) as unknown;
	rebaseLocatorsInValue(decoded, spec);
	const marks = rebaseMarksInValue(decoded, spec);
	const carried = namesAccessStore(text, place.tmTipo)
		? carryAccessStores(JSON.parse(text), marks.value, move, place.tmTipo)
		: { value: marks.value, kept: 0 };
	return {
		text: changedText(text, carried.value),
		keptGrants: carried.kept,
		unreadableMarks: marks.unreadable,
	};
}

/** For the gates (engineering/CONVENTIONS.md §3). */
export const __test = { LOCATOR_CARRIERS };
