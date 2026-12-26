/**
 * portalize_data (move_to_portal) executor — THE flat-data + link-back pattern
 * (UPDATE_PROCESS Phase 5, the pattern the user named): copy a source record's
 * component data into a NEW target-section record, leave a component_portal
 * locator on the SOURCE pointing at the new record, null the moved source
 * components, and relocate the Time Machine history to the new coordinates.
 *
 * SCHEMA NOTE (WC-025 functional port): PHP builds main_components_obj via
 * section->Save; the TS write path has no one-shot Save, and the data lives in
 * split typed columns keyed by tipo. This port operates at the matrix-column
 * level: for each mapped component it finds the column carrying the source
 * tipo's value, copies it under the target tipo into the new record (rewriting
 * from_component_tipo on relation locators), then nulls the source key. TM is
 * relocated with save_tm suppressed (a direct UPDATE, no new snapshot).
 *
 * D6 (fixed 2026-08-09, WC-2026-08-09-portalize-portal-merge): the portal write
 * is a READ-THEN-MERGE (pre-existing portal content survives; an already-present
 * locator writes nothing, so a re-run is idempotent), two moves claiming one
 * (column, target_tipo) resolve FIRST-WINS with the loser left intact on the
 * source, one corrupt jsonb column skips its row instead of aborting the run,
 * and the five write steps of a row run in ONE transaction.
 *
 * RCY-235 (2026-12-11): an executed portalize is a RECORD WRITE like any
 * component save — it used to write the source and target rows raw
 * (updateMatrixKeysData), around the record chokepoint, so observer mirrors,
 * the RAG index, the section-data caches, the `relation_search` index and the
 * modified stamps went stale after a move. Now:
 *  - the new record's flat data and the source's portal link + nulled keys
 *    are each ONE key write through the record chokepoint (record_write.ts —
 *    the locked before-images, the operator's modified stamps, the derived
 *    `relation_search`, the tree's cycle check, then the post-write hook:
 *    cache fan-out, RAG index event, observer obligation, drained after the
 *    file's COMMIT); the new record's birth is createSectionRecord's own;
 *  - the entry is the RELOCATION posture, persistRestoredKeys (review C0): a
 *    move writes EXISTING values verbatim, never a curator's new ones. So
 *    (a) the locator-target law is EXEMPT — a moved locator to a record
 *    deleted years ago (pre-protocol residue, kept on purpose) is history,
 *    not an added link; the hand-save entry judged every moved locator ADDED
 *    (the new record's before-image is empty) and refused relation.target_deleted,
 *    rolling the whole definition file back; (b) a COVERED observer slot
 *    (a set_dato_external mirror) is a DERIVATION, never moved: written, it
 *    is not declared as a change and is recomputed from truth after COMMIT —
 *    on the new record (whoever references IT) and on the source, whose
 *    NULL is decided the same way: the source slot converges on its own
 *    truth, refilled if the source is still referenced (the hand-save entry
 *    refused both as record.derived_slot); (c) a legacy machine-name value
 *    is converted, not refused. Gate: obligation_ledger_native case 7i;
 *  - the actor is the operator the job carries (transform/actor.ts — a run
 *    with none is refused before any write; it was the constant -1);
 *  - the source walk is KEYSET-PAGED (PORTALIZE_PAGE_SIZE rows, the RCX-303
 *    bound on the walk's own reads — it used to read a whole section's columns
 *    into one array; what each row owes until the file's COMMIT is
 *    bounded by the write path instead: RCY-236, see lang.ts) and, on execute, each page is
 *    read FOR NO KEY UPDATE: the merge the portal write makes is that of the
 *    locked row (an unlocked read then write-back overwrote a save that
 *    committed in between — the W9 review S2-1 lost update). The walk stops at
 *    the section's highest section_id read before the first page, so a target
 *    record this run creates in the SAME section is never walked as a source.
 * EVERY CARRIER (2026-12-23, RDA-020/070): what must follow a moved value is the shared
 * list address_carriers.ts, answered in {@link PORTAL_CARRIERS} — its media files and the
 * index and tag locators that name the value itself included.
 * ONT-5 (RCY-400): through the save entry a component mapped onto a
 * component_relation_parent, or a portal that is one, is cycle-checked like a
 * curator's save (gate: tree_cycle_race_native C6 `update.move_to_portal`).
 */

import {
	BULK_WRITABLE_MATRIX_TABLES,
	MATRIX_JSONB_COLUMNS,
	type MatrixJsonbColumn,
} from '../../db/matrix.ts';
import { absorbComponentItemIds, allocateComponentItemId } from '../../db/matrix_write.ts';
import { sql, withTransaction } from '../../db/postgres.ts';
import { getMatrixTableFromTipo, getModelByTipo } from '../../ontology/resolver.ts';
import { createSectionRecord } from '../../section/record/create_record.ts';
import { gateReplayedValue } from '../../section/record/write_value_gates.ts';
import { persistRestoredKeys, type RecordWriteTarget } from '../../section_record/record_write.ts';
import { transformActorUserId } from './actor.ts';
import {
	type CarrierPlan,
	carryAddresses,
	MOVE_CARRIERS,
	type MoveCarrier,
} from './address_carriers.ts';
import { AddressMap, addressKey } from './address_map.ts';
import { followedReferences, renamedHolders } from './component_references.ts';
import type { PortalizeItem } from './definitions.ts';
import { destinationBase } from './locators.ts';
import { beginMediaCarry, carryMedia } from './media_carry.ts';
import {
	collectPortalizeMoves,
	decodeColumnText,
	type PortalizeKeyWrite,
	type PortalizeMove,
	type PortalizeWritePlan,
	planPortalizeWrites,
	planPortalWrite,
	planTmRelocations,
	portalValueRefusal,
	unmappedFrameSlots,
	valuedSourceTipos,
} from './portalize_plan.ts';
import { walkReferences } from './reference_walk.ts';
import type { TransformRecorder } from './report.ts';

const TIPO_RE = /^[a-z]+[0-9]+$/;

export async function executePortalize(
	rawItems: unknown,
	recorder: TransformRecorder,
): Promise<void> {
	const given = Array.isArray(rawItems) ? (rawItems as PortalizeItem[]) : [];
	const items = given.filter((item) => {
		const refusal = itemRefusal(item);
		if (refusal !== null) recorder.error(refusal);
		return refusal === null;
	});
	if (items.length === 0) return;
	const actor = recorder.dryRun ? null : transformActorUserId('move_to_portal');
	const file = portalFile(items, recorder, actor);
	const components = [...new Set(items.flatMap((item) => sourceTiposOf(item)))];
	const media = await beginMediaCarry({ sections: [], components }, file.map, recorder, actor);
	await carryAddresses(MOVE_CARRIERS, PORTAL_CARRIERS, file);
	await carryMedia(media, 'move_to_portal');
}

/**
 * Why an item cannot run, or null. A malformed component mapping refuses the WHOLE item
 * (RDA-375): run without it, every record got a target missing that component, under a
 * report that said OK — and a corrected rerun creates a second target, never completes
 * the first.
 */
function itemRefusal(item: PortalizeItem): string | null {
	const tipos = [item.source_section, item.target_section, item.portal];
	if (!tipos.every((tipo) => TIPO_RE.test(tipo ?? '')))
		return `portalize: invalid section/portal tipos in ${item.info ?? 'item'}`;
	const given = Array.isArray(item.components) ? item.components : [];
	const bad = given.filter((component) => !isMapping(component));
	if (given.length > 0 && bad.length === 0) return null;
	const what =
		given.length === 0
			? 'no component mapping'
			: `invalid component mapping ${bad.map((c) => `${c?.source_tipo}→${c?.target_tipo}`).join(', ')}`;
	return `portalize: ${what} in ${item.info ?? `${item.source_section}→${item.target_section}`} — the item was not run`;
}

/** Are both ends of a component mapping tipos? */
function isMapping(component: { source_tipo?: string; target_tipo?: string } | null): boolean {
	return TIPO_RE.test(component?.source_tipo ?? '') && TIPO_RE.test(component?.target_tipo ?? '');
}

/** What the steps of one definition file share. */
interface PortalFile {
	items: readonly PortalizeItem[];
	/** Where every moved value went. */
	map: AddressMap;
	recorder: TransformRecorder;
	actor: number | null;
	/** DRY RUN: the last id each target section would have given out. */
	predicted: Map<string, number>;
}

function portalFile(
	items: readonly PortalizeItem[],
	recorder: TransformRecorder,
	actor: number | null,
): PortalFile {
	return { items, map: new AddressMap(), recorder, actor, predicted: new Map() };
}

/** The item's usable component mappings. */
function componentsOf(item: PortalizeItem): { source_tipo: string; target_tipo: string }[] {
	return item.components.filter(isMapping);
}

function sourceTiposOf(item: PortalizeItem): string[] {
	return componentsOf(item).map((component) => component.source_tipo);
}

/** move_to_portal's answer for every address carrier (address_carriers.ts), in that list's order. */
const PORTAL_CARRIERS: CarrierPlan<MoveCarrier, PortalFile> = {
	pending_tasks: {
		not_moved:
			'a waiting task is about the source RECORD, which stays; every write here owes its own',
	},
	record_rows: async (file) => {
		for (const item of file.items) await portalizeOne(item, file.recorder, {}, file);
	},
	time_machine_rows: { with: 'record_rows' },
	record_generation: {
		not_moved:
			'the target record is new (its birth sets its own fence) and the source record stays',
	},
	counters: { with: 'record_rows' },
	record_values: async (file) => {
		for (const table of BULK_WRITABLE_MATRIX_TABLES) {
			if (table === 'matrix_counter' || table === 'matrix_counter_dd') continue;
			await followValues(table, MATRIX_JSONB_COLUMNS, file);
		}
	},
	text_marks: { with: 'record_values' },
	profile_grants: {
		not_moved:
			'the value is now in another section: who may read or edit it there is that section’s own grants, an administrator’s decision',
	},
	record_filters: { not_moved: 'a record list names records, and the source record stays' },
	time_machine_values: async (file) => {
		await followValues('matrix_time_machine', ['data'], file);
		for (const item of file.items) await renameRelocatedHolders(item, file);
	},
};

/** Every locator and mark that names a moved VALUE follows it (component_references.ts). */
async function followValues(
	table: string,
	columns: readonly string[],
	{ map, items, recorder, actor }: PortalFile,
): Promise<void> {
	if (map.records.size === 0) return;
	const tipos = [...new Set(items.flatMap(sourceTiposOf))];
	const rewrite = (text: string) => followedReferences(text, map);
	await walkReferences(
		table,
		{ door: 'move_to_portal', tipos, columns, rewrite, actor },
		recorder,
		{
			onRow: (id, changed) =>
				recorder.record({
					op: 'rewrite_locator',
					table,
					target: `id ${id}`,
					detail: `follow the moved value (${changed.join(',')})`,
				}),
		},
	);
}

/** The relocated history of a moved relation names its new component, as its value does. */
async function renameRelocatedHolders(
	item: PortalizeItem,
	{ recorder, actor }: PortalFile,
): Promise<void> {
	const components = componentsOf(item);
	const tipos = new Map(components.map((c) => [c.source_tipo, c.target_tipo]));
	const targets = [...new Set(tipos.values())].join(',');
	await walkReferences(
		'matrix_time_machine',
		{
			door: 'move_to_portal',
			tipos: [],
			where: {
				text: "section_tipo = $2 AND tipo = ANY(string_to_array($3, ',')) AND data::text LIKE '%component_tipo\"%'",
				params: [item.target_section, targets],
			},
			columns: ['data'],
			rewrite: (text) => renamedHolders(text, tipos),
			actor,
		},
		recorder,
	);
}

/** Source rows read per keyset page (the RCX-303 bound). Exported for the gate. */
export const PORTALIZE_PAGE_SIZE = 500;

/** Test seam: the walk's page size and a per-page observer. */
export interface PortalizeOptions {
	pageSize?: number;
	onPage?: (rows: number) => void;
}

/** One source row as the walk reads it: its id and every jsonb column as text. */
type SourceRow = Record<string, string | null> & { section_id: number };

/** What one item's walk needs, resolved once. */
interface PortalizeRun {
	item: PortalizeItem;
	sourceTable: string;
	targetTable: string;
	components: readonly { source_tipo: string; target_tipo: string }[];
	recorder: TransformRecorder;
	/** The operator (execute); null on a dry run. */
	actor: number | null;
	file: PortalFile;
}

/** Exported for test/unit/portalize_plan_native.test.ts (the dry-run gate). */
export async function portalizeOne(
	item: PortalizeItem,
	recorder: TransformRecorder,
	options: PortalizeOptions = {},
	file?: PortalFile,
): Promise<void> {
	const run = await portalizeRunOf(item, recorder, file);
	if (run === null) return;
	const pageSize = Math.max(1, Math.trunc(options.pageSize ?? PORTALIZE_PAGE_SIZE));
	const ceiling = await highestSectionId(run.sourceTable, item.source_section);
	let after: number | null = null;
	for (;;) {
		const rows = await sourcePage(run, after, ceiling, pageSize);
		options.onPage?.(rows.length);
		const last = rows[rows.length - 1];
		if (last === undefined) return;
		for (const row of rows) await portalizeRow(run, row);
		after = Number(last.section_id);
	}
}

/** What one item's walk needs, or null (reported) when a section has no matrix table. */
async function portalizeRunOf(
	item: PortalizeItem,
	recorder: TransformRecorder,
	file: PortalFile | undefined,
): Promise<PortalizeRun | null> {
	const sourceTable = await getMatrixTableFromTipo(item.source_section);
	const targetTable = await getMatrixTableFromTipo(item.target_section);
	if (sourceTable === null || targetTable === null) {
		recorder.error(`portalize: no matrix table for ${item.source_section}/${item.target_section}`);
		return null;
	}
	// the operator the job carries — resolved BEFORE the first write; none refuses
	const actor = recorder.dryRun ? null : transformActorUserId('move_to_portal');
	return {
		item,
		sourceTable,
		targetTable,
		components: componentsOf(item),
		recorder,
		actor,
		file: file ?? portalFile([item], recorder, actor),
	};
}

/** The section's highest section_id before the walk (null: the section holds no row). */
async function highestSectionId(table: string, sectionTipo: string): Promise<number | null> {
	const rows = (await sql.unsafe(
		`SELECT max(section_id)::bigint AS top FROM "${table}" WHERE section_tipo = $1`,
		[sectionTipo],
	)) as { top: string | number | null }[];
	const top = rows[0]?.top;
	return top === null || top === undefined ? null : Number(top);
}

/**
 * One keyset page of the source section (section_id order, past `after`, up to
 * the ceiling), read FOR NO KEY UPDATE on execute (the write-back changes no
 * key); a dry run reads it unlocked and writes nothing.
 */
async function sourcePage(
	run: PortalizeRun,
	after: number | null,
	ceiling: number | null,
	pageSize: number,
): Promise<SourceRow[]> {
	if (ceiling === null) return [];
	const columnList = MATRIX_JSONB_COLUMNS.map((column) => `"${column}"::text AS ${column}`).join(
		',',
	);
	return (await sql.unsafe(
		`SELECT section_id, ${columnList} FROM "${run.sourceTable}"
		  WHERE section_tipo = $1 AND ($2::bigint IS NULL OR section_id > $2::bigint) AND section_id <= $3::bigint
		  ORDER BY section_id ASC LIMIT ${pageSize}${run.recorder.dryRun ? '' : ' FOR NO KEY UPDATE'}`,
		[run.item.source_section, after, ceiling],
	)) as SourceRow[];
}

/** A source row's moves and stored relations, or null (reported) when a column is unreadable. */
function parseSourceRow(
	run: PortalizeRun,
	row: SourceRow,
): { moves: PortalizeMove[]; relation: Record<string, unknown> } | null {
	try {
		return {
			moves: collectPortalizeMoves(
				row as Readonly<Partial<Record<MatrixJsonbColumn, string | null>>>,
				run.components,
			),
			relation: decodeColumnText(row.relation),
		};
	} catch (error) {
		run.recorder.error(
			`portalize: unreadable jsonb on ${run.item.source_section}/${row.section_id} — row skipped (${
				error instanceof Error ? error.message : String(error)
			})`,
		);
		return null;
	}
}

/** Plan one source row; report, skip, record the dry run, or apply it. */
async function portalizeRow(run: PortalizeRun, row: SourceRow): Promise<void> {
	const { item, recorder } = run;
	const sourceId = row.section_id;
	// The selection law (including the `=== undefined` presence test) lives in
	// portalize_plan.ts — gated by test/unit/portalize_plan_native.test.ts.
	// D6 (2026-08-09): ONE corrupt jsonb column used to abort the whole
	// transform mid-run, after earlier rows were already half-written. The
	// parse is now per-row fatal only: the row is reported and skipped.
	const parsed = parseSourceRow(run, row);
	if (parsed === null) return;
	const { moves, relation } = parsed;
	const valued = valuedSourceTipos(moves);
	if (valued.size === 0) return;
	const existingPortalValue = relation[item.portal];

	// D6: dedupe the moves by (column, target_tipo) — first in plan order
	// wins, the loser is neither written nor nulled (see planPortalizeWrites).
	const plan = planPortalizeWrites(moves);
	for (const collision of plan.collisions) {
		recorder.error(
			`portalize: ${item.source_section}/${sourceId} maps ${collision.droppedSourceTipo} and ` +
				`${collision.keptSourceTipo} onto the same ${collision.column}.${collision.targetTipo} — ` +
				`kept ${collision.keptSourceTipo}, left ${collision.droppedSourceTipo} on the source record`,
		);
	}
	// Refused BEFORE anything is created, so the row is left exactly as it was: a portal
	// key holding a non-array payload (D6), or a value whose frames the file leaves out.
	const refusal =
		portalValueRefusal(existingPortalValue) ??
		frameSlotRefusal(unmappedFrameSlots(relation, run.components, valued));
	if (refusal !== null) {
		recorder.error(
			`portalize: ${item.source_section}/${sourceId} ${item.portal}: ${refusal} — row skipped`,
		);
		return;
	}
	const relocations = planTmRelocations(run.components, plan, relation);
	if (run.actor === null) {
		recordDryRun(run, sourceId, plan);
		noteMovedValues(run, sourceId, await predictedId(run), relocations);
		return;
	}
	const actor = run.actor;
	// D6 (2026-08-09): the five steps run in ONE transaction, so a failure
	// mid-row can no longer leave the data duplicated into the new record
	// with the source not yet nulled. On execute this JOINS the file's own
	// unit (engine.ts runDefinitionFile — one transaction per definition
	// file), so a failed row rolls the WHOLE file back and the report names it.
	const newId = await withTransaction(() =>
		applyPortalizeRow({
			item,
			sourceTable: run.sourceTable,
			targetTable: run.targetTable,
			sourceId,
			plan,
			relocations,
			existingPortalValue,
			recorder,
			actor,
		}),
	);
	noteMovedValues(run, sourceId, newId, relocations);
}

/** The refusal of a row whose moved values have frames the definition does not map; null: none. */
function frameSlotRefusal(slots: readonly string[]): string | null {
	if (slots.length === 0) return null;
	return `the moved values have qualifiers in ${slots.join(', ')}, which the definition file does not map — add a component mapping for it`;
}

/** DRY RUN: the id the target section would give this record. */
async function predictedId({ item, file }: PortalizeRun): Promise<number> {
	const section = item.target_section;
	const last = file.predicted.get(section) ?? (await destinationBase(section, section, true));
	file.predicted.set(section, last + 1);
	return last + 1;
}

/** Note where one source record's values went, for the carriers that follow them. */
function noteMovedValues(
	{ item, file }: PortalizeRun,
	sourceId: number,
	newId: number,
	relocations: PortalizeRun['components'],
): void {
	for (const component of relocations) {
		const from = {
			componentTipo: component.source_tipo,
			sectionTipo: item.source_section,
			sectionId: sourceId,
		};
		// one source mapped to two targets: what can only be in one place goes to the first
		if (file.map.records.has(addressKey(from))) continue;
		file.map.records.set(addressKey(from), {
			componentTipo: component.target_tipo,
			sectionTipo: item.target_section,
			sectionId: newId,
		});
	}
}

/** A dry run's four deltas for one row (nothing written). */
function recordDryRun(run: PortalizeRun, sourceId: number, plan: PortalizeWritePlan): void {
	const { item, recorder } = run;
	recorder.record({
		op: 'insert',
		table: run.targetTable,
		target: `${item.target_section}/(new)`,
		detail: `${plan.targetWrites.length} flat component(s) from ${item.source_section}/${sourceId}`,
	});
	recorder.record({
		op: 'link_portal',
		table: run.sourceTable,
		target: `${item.source_section}/${sourceId}`,
		detail: `portal ${item.portal} → new ${item.target_section}`,
	});
	recorder.record({
		op: 'null_component',
		table: run.sourceTable,
		target: `${item.source_section}/${sourceId}`,
		detail: `${plan.sourceNulls.length} source component(s)`,
	});
	recorder.record({
		op: 'update',
		table: 'matrix_time_machine',
		target: `${item.source_section}/${sourceId}`,
		detail: 'relocate history to new record',
	});
}

/** The five write steps for ONE source row — transaction-wrapped by the caller. Answers the new id. */
async function applyPortalizeRow(context: {
	item: PortalizeItem;
	sourceTable: string;
	targetTable: string;
	sourceId: number;
	plan: PortalizeWritePlan;
	/** The mapped components whose history follows them (planTmRelocations). */
	relocations: PortalizeRun['components'];
	existingPortalValue: unknown;
	recorder: TransformRecorder;
	/** The operator the job carries (transform/actor.ts). */
	actor: number;
}): Promise<number> {
	const { item, sourceTable, targetTable, sourceId, plan, recorder, actor } = context;
	// 1. create the new target record and write the flat data into it — ONE
	//    save through the record chokepoint (its birth is createSectionRecord's).
	const newId = await createSectionRecord(item.target_section, actor);
	await persistMovedKeys(
		{ table: targetTable, sectionTipo: item.target_section, sectionId: newId },
		plan.targetWrites,
		actor,
	);
	recorder.record({
		op: 'insert',
		table: targetTable,
		target: `${item.target_section}/${newId}`,
		detail: `${plan.targetWrites.length} flat component(s)`,
	});

	// 2. portal locator on the SOURCE record (relation column, portal key).
	//    D6 (2026-08-09): READ-THEN-MERGE, never a blind replace — pre-existing
	//    portal content survives, and an already-present locator writes nothing
	//    (idempotent re-run). The law is planPortalWrite in portalize_plan.ts.
	const portalLocator = {
		section_id: newId,
		section_tipo: item.target_section,
		from_component_tipo: item.portal,
		type: 'dd151',
	};
	const portalPlan = planPortalWrite(context.existingPortalValue, portalLocator);
	const sourceWrites: PortalizeKeyWrite[] = [];
	if (portalPlan.action === 'write') {
		const kept = portalPlan.value.slice(0, -1);
		const id = await nextPortalItemId(sourceTable, item, sourceId, kept);
		const value = [...kept, { id, ...portalLocator }];
		sourceWrites.push({ column: 'relation', key: item.portal, value });
	}
	recorder.record({
		op: 'link_portal',
		table: sourceTable,
		target: `${item.source_section}/${sourceId}`,
		detail:
			portalPlan.action === 'write'
				? `portal ${item.portal} → ${item.target_section}/${newId} (${portalPlan.value.length} locator(s))`
				: `portal ${item.portal} unchanged — ${portalPlan.reason}`,
	});

	// 3. null the moved source components (only the keys whose value actually
	//    landed on the target — a collision loser keeps its data, see the plan).
	//    The portal link and the nulls are ONE save of the source record.
	sourceWrites.push(...plan.sourceNulls);
	await persistMovedKeys(
		{ table: sourceTable, sectionTipo: item.source_section, sectionId: sourceId },
		sourceWrites,
		actor,
	);
	recorder.record({
		op: 'null_component',
		table: sourceTable,
		target: `${item.source_section}/${sourceId}`,
		detail: `${plan.sourceNulls.length} source component(s)`,
	});

	// 4. relocate TM history to the new coordinates (save_tm suppressed —
	//    a direct UPDATE, no new snapshot). Per relocated component tipo.
	for (const component of context.relocations) {
		await sql.unsafe(
			`UPDATE matrix_time_machine SET tipo = $1, section_id = $2, section_tipo = $3
			 WHERE section_id = $4 AND section_tipo = $5 AND tipo = $6`,
			[
				component.target_tipo,
				newId,
				item.target_section,
				sourceId,
				item.source_section,
				component.source_tipo,
			],
		);
	}
	recorder.record({
		op: 'update',
		table: 'matrix_time_machine',
		target: `${item.source_section}/${sourceId}`,
		detail: `relocated to ${item.target_section}/${newId}`,
	});
	// The source record is KEPT — only its moved components are nulled and it
	// now carries the portal link back to the new record (PHP parity).
	return newId;
}

/**
 * The new link's item id (RDA-332), above every id the portal holds: the curator's unlink
 * removes an item BY its id, so a link written without one could not be removed.
 */
async function nextPortalItemId(
	table: string,
	item: PortalizeItem,
	sourceId: number,
	kept: readonly unknown[],
): Promise<number> {
	await absorbComponentItemIds(table, item.source_section, sourceId, item.portal, kept);
	return allocateComponentItemId(table, item.source_section, sourceId, item.portal);
}

/**
 * One portalize key write through the record chokepoint's RELOCATION posture
 * (persistRestoredKeys — see the header: targets exempt, covered slots
 * recomputed, machine names converted): stamped by the operator, every other
 * obligation declared there (RCY-235). Every moved value first passes the
 * value gates as a REPLAY (gateReplayedValue: rich text sanitized, numbers
 * formatted, a stored credential verbatim) — a relocation writes stored values
 * into another record, and no door replays a stored image past the gates
 * (owner ruling 2026-11-18, component_value_gate_census_tripwire).
 */
async function persistMovedKeys(
	target: RecordWriteTarget,
	writes: readonly PortalizeKeyWrite[],
	actor: number,
): Promise<void> {
	if (writes.length === 0) return;
	const gated: PortalizeKeyWrite[] = [];
	for (const write of writes) {
		const model = (await getModelByTipo(write.key)) ?? '';
		gated.push({ ...write, value: await gateReplayedValue(model, write.key, write.value) });
	}
	await persistRestoredKeys(target, gated, { userId: actor }, { actor });
}

/** For the gates (engineering/CONVENTIONS.md §3). */
export const __test = { PORTAL_CARRIERS };
