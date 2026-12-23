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
 *
 * EVERY CARRIER (2026-12-23, RDA-020/036/070/083/084): what a rename must carry is the
 * shared list address_carriers.ts, answered in {@link TIPO_CARRIERS} — media files, text
 * marks, profile grants and per-user record lists included. The file is refused first
 * when two values or records would meet at one address (collisions.ts), and a renamed
 * section is fenced and must be left empty, as move_locator's is (RCY-077).
 */

import { isJsonObject } from '../../concepts/guards.ts';
import { BULK_WRITABLE_MATRIX_TABLES, MATRIX_JSONB_COLUMNS } from '../../db/matrix.ts';
import { sql } from '../../db/postgres.ts';
import { ensureRecordGenerationTable } from '../../db/record_generation.ts';
import { DedaloError } from '../../errors/dedalo_error.ts';
import { requiredOntologyTld } from '../../ontology/tld.ts';
import {
	carryPendingTaskAddresses,
	PENDING_TASK_TABLE,
	type PendingTaskAddressMove,
} from '../../section_record/pending_task_store.ts';
import { type AccessMove, carryAccessStores, namesAccessStore } from './access_rewrite.ts';
import { transformActorUserId } from './actor.ts';
import {
	type CarrierPlan,
	carryAddresses,
	MOVE_CARRIERS,
	type MoveCarrier,
} from './address_carriers.ts';
import { AddressMap, type TipoStep } from './address_map.ts';
import { assertNoCollisions, foldRenamedKeys } from './collisions.ts';
import type { TipoMoveItem } from './definitions.ts';
import { assertRowLinksAcyclic } from './link_cycle_check.ts';
import {
	assertSectionVacated,
	dischargeAddressMove,
	fenceSourceCounters,
	type MovedPrimaryRow,
} from './locators.ts';
import { beginMediaCarry, carryMedia } from './media_carry.ts';
import {
	type LinkMerge,
	MERGE_LINKS,
	MERGED_COLUMNS,
	mergeLinkColumns,
	withoutFramesOf,
} from './merge_links.ts';
import {
	changedText,
	REBASE_PAGE_SIZE,
	type ReferenceWalk,
	type RewrittenValue,
	type ValuePlace,
	valueText,
	walkReferences,
} from './reference_walk.ts';
import type { TransformRecorder } from './report.ts';
import { scalarCount } from './sql_util.ts';
import { mapMarkPayloads, renameTipoInPayload } from './text_marks.ts';
import { reportOwedUnpublishes } from './unpublish_moved.ts';

const TIPO_RE = /^[a-z]+[0-9]+$/;

/**
 * The words an entry's `perform` may say. `replace_tipo` and `update_dataframe` are the v6
 * files' and need no answer (the rename and its frames are what the tool does);
 * `merge_links` declares that the entry's links join the target's (merge_links.ts).
 */
const TIPO_PERFORMS: ReadonlySet<unknown> = new Set([
	'replace_tipo',
	'update_dataframe',
	MERGE_LINKS,
]);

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
	assertPerforms(safeMap);
	const tables = rewritableTables();
	// an executing run is attributed to its operator (refused without one); a dry run writes nothing
	const actor = recorder.dryRun || safeMap.length === 0 ? null : transformActorUserId('move_tld');
	const steps = safeMap.filter((entry) => entry.old !== entry.new).map(tipoStep);
	if (steps.length === 0) return;
	await assertNoCollisions(steps, recorder);
	const map = new AddressMap();
	const media = await beginMediaCarry(movedTipos(steps), map, recorder, actor);
	for (const step of steps) {
		await applyTipoStep(step, tables, actor, recorder);
		map.steps.push(step);
	}
	await carryMedia(media, 'move_tld');
}

/** One entry as the step every carrier reads: a rename shifts no id. */
function tipoStep(entry: TipoMoveItem): TipoStep {
	const { old: oldTipo, new: newTipo } = entry;
	return entry.type === 'section'
		? { kind: 'section', oldTipo, newTipo, offset: 0 }
		: { kind: 'component', oldTipo, newTipo, mergeLinks: declaresMerge(entry) };
}

function declaresMerge(entry: TipoMoveItem): boolean {
	return Array.isArray(entry.perform) && entry.perform.includes(MERGE_LINKS);
}

/** Refuse the file when an entry asks for something this tool does not do. */
function assertPerforms(entries: readonly TipoMoveItem[]): void {
	for (const entry of entries) {
		const why = performRefusal(entry);
		if (why === null) continue;
		throw new DedaloError('update.refused', {
			message: `changes_in_tipos: ${entry.old} → ${entry.new}: ${why} — the definition file is refused, nothing was written`,
			coordinates: { rule: 'move_tld_perform' },
		});
	}
}

/** Why an entry's `perform` cannot be done, or null. */
function performRefusal(entry: TipoMoveItem): string | null {
	const perform: unknown = entry.perform ?? [];
	if (!Array.isArray(perform)) return '"perform" is not a list';
	const unknown = perform.find((word) => !TIPO_PERFORMS.has(word));
	if (unknown !== undefined)
		return `"perform" says ${JSON.stringify(unknown)}, which is none of ${[...TIPO_PERFORMS].join(', ')}`;
	return perform.includes(MERGE_LINKS) && entry.type !== 'component'
		? `"${MERGE_LINKS}" is for a component entry`
		: null;
}

/** Every tipo a row may be found under before the first rename. */
function movedTipos(steps: readonly TipoStep[]): { sections: string[]; components: string[] } {
	const named = (kind: TipoStep['kind']) =>
		steps.filter((step) => step.kind === kind).flatMap((step) => [step.oldTipo, step.newTipo]);
	return { sections: named('section'), components: named('component') };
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

/** What one entry's steps share. */
interface TipoRun {
	step: TipoStep;
	rename: TipoRename;
	tables: readonly string[];
	recorder: TransformRecorder;
	/** The records this entry touched, by table (ONT-5 check). */
	touched: TouchedRows;
}

/** move_tld's answer for every address carrier (address_carriers.ts), in that list's order. */
const TIPO_CARRIERS: CarrierPlan<MoveCarrier, TipoRun> = {
	pending_tasks: ({ rename: { oldTipo, newTipo }, recorder }) =>
		carryPendingTasks({ kind: 'tipo', oldTipo, newTipo }, oldTipo, recorder),
	record_rows: async (run) => {
		if (run.step.kind !== 'section') return;
		// RCY-077's fence, here too (RDA-036): no record is born in the section while its
		// rows are renamed, and none is left behind — every reference is rewritten by tipo
		if (run.rename.actor !== null) await fenceSourceCounters(run.rename.oldTipo);
		await renameSectionRows(run.tables, run.rename, run.recorder, run.touched);
		if (run.rename.actor !== null)
			await assertSectionVacated(run.rename.oldTipo, 'changes_in_tipos');
	},
	time_machine_rows: async ({ step, rename: { oldTipo, newTipo, actor }, recorder }) => {
		if (mergeOf(step) !== null) await partHistoryFrames({ oldTipo, newTipo }, actor, recorder);
		if (step.kind === 'section')
			await renameColumn('matrix_time_machine', 'section_tipo', oldTipo, newTipo, recorder);
		// both section and component tipos are TM tipos
		await renameColumn('matrix_time_machine', 'tipo', oldTipo, newTipo, recorder);
	},
	// The GENERATION store fences a reborn record from a dead one's history at the
	// same address (P0-14). Re-keying the TM rows without re-keying the epoch leaves
	// the fence pointing at a tipo that no longer exists — the reborn record's panel
	// silently lists the dead record's snapshots again, and the restore gate reads
	// epoch 0.
	record_generation: async ({ step, rename: { oldTipo, newTipo }, recorder }) => {
		if (step.kind === 'section') await carryGenerationEpochs(oldTipo, newTipo, recorder);
	},
	// The section keeps its records — and their ids — under the new tipo, so it must
	// keep its high-water mark too: CARRY the counter, then drop the old row (P0-14).
	counters: async ({ step, rename: { oldTipo, newTipo }, recorder }) => {
		if (step.kind === 'section') await carryCounter(oldTipo, newTipo, recorder);
	},
	record_values: async (run) => {
		for (const table of run.tables) await rewriteTable(table, MATRIX_JSONB_COLUMNS, run);
	},
	text_marks: { with: 'record_values' },
	profile_grants: { with: 'record_values' },
	record_filters: { with: 'record_values' },
	time_machine_values: rewriteHistory,
};

/** The merge an entry declares, or null. */
function mergeOf(step: TipoStep): LinkMerge | null {
	return step.kind === 'component' && step.mergeLinks === true ? step : null;
}

/**
 * The history rows of the two fields about to be one, each without the other's frames
 * (merge_links.ts withoutFramesOf) — before the rename, while their names still differ.
 */
async function partHistoryFrames(
	{ oldTipo, newTipo }: LinkMerge,
	actor: number | null,
	recorder: TransformRecorder,
): Promise<void> {
	let rows = 0;
	for (const [own, other] of [
		[oldTipo, newTipo],
		[newTipo, oldTipo],
	] as const) {
		const walk: ReferenceWalk = {
			door: 'move_tld',
			tipos: [other],
			where: {
				text: 'tipo = $2 AND data @> $3::text::jsonb',
				params: [own, JSON.stringify([{ main_component_tipo: other }])],
			},
			columns: ['data'],
			rewrite: (text) => ({
				text: changedText(text, withoutFramesOf(JSON.parse(text), other)),
			}),
			actor,
		};
		await walkReferences('matrix_time_machine', walk, recorder, {
			onRow: () => {
				rows += 1;
			},
		});
	}
	if (rows > 0)
		recorder.record({
			op: 'update',
			table: 'matrix_time_machine',
			target: newTipo,
			detail: `history rows without the other field's frames (${rows})`,
		});
}

/** A row's columns with the two declared link fields made one (a history row's: its snapshot's). */
function mergedRow(
	table: string,
	row: Readonly<Record<string, string | null>>,
	merge: LinkMerge,
): Readonly<Record<string, string | null>> {
	const decode = (text: string | null | undefined): unknown => {
		const value: unknown = JSON.parse(text ?? 'null');
		return value;
	};
	if (table === 'matrix_time_machine') {
		const snapshot = decode(row.data);
		if (!isJsonObject(snapshot)) return row;
		const merged = mergeLinkColumns(snapshot, merge);
		return merged === snapshot ? row : { ...row, data: valueText(merged) };
	}
	const columns = Object.fromEntries(MERGED_COLUMNS.map((column) => [column, decode(row[column])]));
	const merged = mergeLinkColumns(columns, merge);
	if (merged === columns) return row;
	const texts = MERGED_COLUMNS.map((column) => [
		column,
		merged[column] === null ? null : valueText(merged[column]),
	]);
	return { ...row, ...Object.fromEntries(texts) };
}

/** The history keeps naming what the records name. */
function rewriteHistory(run: Parameters<typeof rewriteTable>[2]): ReturnType<typeof rewriteTable> {
	return rewriteTable('matrix_time_machine', ['data'], run);
}

/** One entry of the file: every carrier, then the cycle check. */
async function applyTipoStep(
	step: TipoStep,
	tables: readonly string[],
	actor: number | null,
	recorder: TransformRecorder,
): Promise<void> {
	const rename = { oldTipo: step.oldTipo, newTipo: step.newTipo, actor };
	const touched: TouchedRows = new Map();
	await carryAddresses(MOVE_CARRIERS, TIPO_CARRIERS, { step, rename, tables, recorder, touched });
	// ONT-5: no edge the rename changed or brought alive closes a loop.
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
	let records = 0;
	for (const table of tables) {
		const count =
			rename.actor === null
				? await scalarCount(
						`SELECT count(*)::int AS count FROM "${table}" WHERE section_tipo = $1`,
						[rename.oldTipo],
					)
				: await renameSectionRowsIn(table, rename, rename.actor, touched);
		if (count === 0) continue;
		records += count;
		recorder.record({
			op: 'update',
			table,
			target: rename.oldTipo,
			detail: `section_tipo→${rename.newTipo} (${count} rows)`,
		});
	}
	await reportOwedUnpublishes(rename.oldTipo, records, recorder);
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

/**
 * The embedded-tipo rewrite of one table (PHP replace_tm_data, generalized): a quoted
 * `"<old>"` becomes `"<new>"` in every walked column, and every rewritten record row is a
 * keys write (RCZ-128). Rows whose `relation` changed → `touched` (parent links live there
 * only, relations/parent.ts lockedKey).
 */
async function rewriteTable(
	table: string,
	columns: readonly string[],
	run: TipoRun,
): Promise<void> {
	const { oldTipo, newTipo, actor } = run.rename;
	const access: AccessMove = { kind: run.step.kind, oldTipo, newTipo, offset: 0 };
	const merge = mergeOf(run.step);
	const walk: ReferenceWalk = {
		door: 'move_tld',
		tipos: [oldTipo],
		columns,
		...(merge === null ? {} : { prepare: (row) => mergedRow(table, row, merge) }),
		rewrite: (text, place) => renamedValue(text, access, place),
		actor,
	};
	const rows = new Map<string, number>();
	const related: number[] = [];
	await walkReferences(table, walk, run.recorder, {
		onRow: (id, changed) => {
			for (const column of changed) rows.set(column, (rows.get(column) ?? 0) + 1);
			if (actor !== null && changed.includes('relation')) related.push(Number(id));
		},
	});
	addTouched(run.touched, table, related);
	for (const [column, count] of rows)
		run.recorder.record({
			op: 'rewrite_locator',
			table,
			target: column,
			detail: `"${oldTipo}"→"${newTipo}" (${count} rows)`,
		});
}

/** One value with the tipo renamed: keys, values, text marks and the access stores. */
function renamedValue(text: string, move: AccessMove, place: ValuePlace): RewrittenValue | null {
	const { oldTipo, newTipo } = move;
	const renamed = mapMarkPayloads(
		foldedText(text, oldTipo, newTipo).replaceAll(`"${oldTipo}"`, `"${newTipo}"`),
		(payload) => renameTipoInPayload(payload, oldTipo, newTipo),
	);
	if (!namesAccessStore(text, place.tmTipo)) return renamed === text ? null : { text: renamed };
	const carried = carryAccessStores(JSON.parse(text), JSON.parse(renamed), move, place.tmTipo);
	return { text: changedText(text, carried.value), keptGrants: carried.kept };
}

/** The text with the two keys already one, when it names both (collisions.ts). */
function foldedText(text: string, oldTipo: string, newTipo: string): string {
	const names = (tipo: string) => text.includes(`"${tipo}":`);
	if (!names(oldTipo) || !names(newTipo)) return text;
	return valueText(foldRenamedKeys(JSON.parse(text), oldTipo, newTipo));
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

/** For the gates (engineering/CONVENTIONS.md §3). */
export const __test = { TIPO_CARRIERS, performRefusal };
