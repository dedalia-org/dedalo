/**
 * CSV import EXECUTOR — apply a plan (import_csv.ts) to the database.
 *
 * PHP does this row by row, component by component, each save its own
 * transaction, and asks the DB "does this record exist?" once per row. This
 * executor keeps the semantics and changes the shape:
 *
 *   - ONE existence query per plan CHUNK (`readExistingSectionIds`), not one per
 *     row — the plan arrives in chunks (RCY-018), and a key an earlier chunk
 *     created is the database's answer (its row committed);
 *   - ONE transaction per ROW (withTransaction JOINS an ambient transaction, so
 *     every saveComponentData inside a row shares it). A row is therefore
 *     ALL-OR-NOTHING: a crash mid-row cannot leave half a record written. For a
 *     30-column file that is 1 transaction per row instead of 30.
 *
 * Metadata columns (dd199/dd200/dd197/dd201) get PHP's dual write: the audit
 * component AND the record's own `data`-column metadata, with the modified stamp
 * suppressed so the imported values survive the save that carries them.
 *
 * APPEND MODE (per column, `PlannedColumn.mode`, plan §5). An append column's
 * cell is ADDED to the stored items through the engine's server-only
 * `SaveRequest.appendImport` (the merge runs inside saveComponentData, under
 * its FOR UPDATE lock). An empty cell / empty lang group is a NO-OP, never a
 * clear. Each row runs in TWO PASSES: the main columns first, then the
 * dataframe slot columns + legacy envelope frames — so a frame's `id_key`
 * (a FILE item id) can be re-paired through the main save's `appendedIdMap`
 * whatever the column order. A frame whose main item this row did not import
 * FAILS the row. Rows that repeat a section_id accumulate values. Duplicates
 * are skipped and reported per cell ("N already present, not added").
 */

import { getImportAppendPolicy, isDerivedModel } from '../components/registry.ts';
import { isJsonObject } from '../concepts/guards.ts';
import { AUDIT_TIPOS } from '../concepts/section.ts';
import { DATAFRAME_RELATION_TYPE } from '../concepts/subdatum.ts';
import {
	assertExplicitIdHeadroom,
	ExplicitIdRun,
	type LargeRaiseConfirmation,
} from '../db/explicit_id_guard.ts';
import { type MatrixJsonbColumn, readExistingSectionIds } from '../db/matrix.ts';
import {
	absorbComponentItemIds,
	allocateComponentItemId,
	allocateComponentItemIds,
	readMatrixKeyForUpdate,
} from '../db/matrix_write.ts';
import { withTransaction } from '../db/postgres.ts';
import { DedaloError } from '../errors/index.ts';
import { reportIssue } from '../errors/report_issue.ts';
import {
	getColumnNameByModel,
	getMatrixTableFromTipo,
	getModelByTipo,
	savesInRequestLang,
} from '../ontology/resolver.ts';
import {
	isEmptyLiteralItem,
	type LiteralEqualityFamily,
	literalEqualityFamilyOf,
} from '../section/record/append_merge.ts';
import { bornInCurrentTransaction, createSectionRecord } from '../section/record/create_record.ts';
import {
	metadataPatchFromAuditValue,
	type RecordMetadataPatch,
	setRecordMetadata,
} from '../section/record/record_metadata.ts';
import {
	isLangSlicedModel,
	type SaveResult,
	saveComponentData,
} from '../section/record/save_component.ts';
import { SharedIdAgreement, StoredLiteralIndex } from '../section/record/stored_literal_index.ts';
import type { ModifiedAuditTipo } from '../section_record/index.ts';
import type { Principal } from '../security/permissions.ts';
import {
	authorizeRecordAccess,
	authorizeSectionTarget,
	type FrameOf,
} from '../security/write_door.ts';
import type { CsvPlanChunk, CsvPlanSource, PlannedColumn, PlannedRecord } from './import_csv.ts';
import { type ConformResult, groupItemsByLang, replaceLangGroups } from './import_data.ts';
import { stoppedImportLines } from './import_execute.ts';
import { coveredSlotImportRefusal, isFieldWriteRefusal } from './import_field_refusal.ts';
import {
	appendLabelKey,
	IRI_LABEL_SLOT,
	type LabelLocks,
	type LabelledIriItem,
	labelFrame,
	labelledItemsOf,
	lockLabelTexts,
	preallocateLabelledIds,
	resolveIriLabels,
} from './import_iri_label.ts';
import type { ImportFileReport, ImportProgressFrame, ImportRowIssue } from './import_wire.ts';
import { boundedIssue, CappedLines, omittedLines, REPORT_LINES_MAX } from './run_report.ts';

/**
 * saveComponentData, with its REFUSAL honoured.
 *
 * The write engine answers `{ok:false, message}` for a refusal it wants the
 * caller to surface — ONT-TLD (`ontology7` is derived, not typed),
 * consultation-only sections, an incomplete dataframe pairing. Every call site
 * here used to `await` and discard that, so a file whose column the engine
 * refused was reported as "N updated, 0 failed" while nothing was written.
 *
 * Throwing is right at THIS door specifically: each row already runs inside one
 * transaction with a catch that rolls it back and records an ImportRowIssue
 * (see the row loop below), so a refusal lands in the operator's report as the
 * row's report issue (its message in the server log, P2-23) and the record is
 * left exactly as it was — instead of a row half-written from the columns that
 * happened to precede the refused one.
 *
 * Every save of this executor also declares itself an import of stored
 * credentials: accounts migrated by CSV bring their password hashes.
 */
async function saveOrRefuse(request: Parameters<typeof saveComponentData>[0]): Promise<SaveResult> {
	const outcome = await saveComponentData({ ...request, importsStoredCredential: true });
	if (outcome.ok === false) {
		throw new DedaloError('record.save_failed', {
			message: `save refused for '${request.componentTipo}': ${outcome.message}`,
			coordinates: { tipo: request.componentTipo },
		});
	}
	return outcome;
}

export interface CsvExecuteRequest {
	/**
	 * The file's plan, produced chunk by chunk (import_csv.ts csvPlanSource) —
	 * never held whole (RCY-018).
	 */
	plan: CsvPlanSource;
	sectionTipo: string;
	/**
	 * The importing PRINCIPAL (closure Step 3 req 10): every row's create and
	 * every column's component is asked of the write door as it — the file
	 * door's `section_list` gate named the section only. Its `userId` is the
	 * actor of every save.
	 */
	principal: Principal;
	/**
	 * The dd800 run every save is attributed to — the revert handle. Every save
	 * under it records its BEFORE/AFTER undo pair and a visible after-row
	 * (decision D1, WC bulk-revert-undo-log): an import has no TM opt-out.
	 */
	bulkProcessId: number;
	/**
	 * The request confirmed a large counter raise (large_raise_confirm.ts) — already
	 * judged against the principal by the door; false/absent = the gap refuses.
	 */
	largeRaiseConfirmed?: LargeRaiseConfirmation;
	/**
	 * The ids the whole REQUEST skipped (RDA-1727): the tool hands one to every file of
	 * its batch, so chained keys are bounded across files too. Absent = this file's own.
	 */
	explicitIds?: ExplicitIdRun;
	/** File-level errors accumulated before the plan (unmapped columns, …). */
	errors: string[];
	/** Read-time notices (an encoding conversion) — carried through, never merged
	 * into `errors`: the panel paints an error red, and a conversion is not one. */
	notices: string[];
	/** The job's stop signal (a tray Cancel, the lane's deadline), asked between rows. */
	signal?: AbortSignal | undefined;
	/** Progress context: what the panel shows while this runs. */
	progress: {
		file: string;
		fileIndex: number;
		filesTotal: number;
		/** Component label by tipo (pre-resolved: a progress tick must not hit the ontology). */
		labels: ReadonlyMap<string, string>;
		publish: (frame: ImportProgressFrame) => void;
	};
}

/** How often a progress frame may be published. Each one rewrites the job's pfile. */
const PROGRESS_THROTTLE_MS = 200;

/**
 * The `data`-column metadata this row's audit columns imply (PHP's
 * set_created_date / set_created_by_userID side of the metadata branches) —
 * derived by record_metadata.ts, which the bulk revert shares to put the twin
 * back in agreement with the audit component it restores.
 */
function metadataPatchFor(column: PlannedColumn): RecordMetadataPatch {
	return metadataPatchFromAuditValue(column.tipo, column.conform.result);
}

/** The model of a dataframe SLOT column (its cell holds frames, not main data). */
const DATAFRAME_MODEL = 'component_dataframe';

/** What every write of one row shares (the row runs in ONE transaction). */
interface RowWriteContext {
	table: string;
	sectionTipo: string;
	sectionId: number;
	userId: number;
	/** The importer, for the write door (req 10). */
	principal: Principal;
	/**
	 * The row CREATED its record: a column is asked as a section target, not a
	 * record. Seeded from the existence snapshot, then settled by the insert's
	 * real outcome (bornInCurrentTransaction) before any column is written.
	 */
	isNew: boolean;
	bulkProcessId: number;
	/**
	 * Suppress the per-save modified stamp: decided in pass one, AFTER the door
	 * (RCX-231) — only when the row writes BOTH dd197 and dd201 from the file.
	 */
	skipModifiedStamp: boolean;
	/**
	 * Stamp only this half of the modified pair (set for the one-sided deferred
	 * column: the file writes the other half). Undefined: both halves.
	 */
	modifiedStampOnly?: ModifiedAuditTipo;
	/** Columns of the row the door and the conform admitted (RCX-232: none = not updated). */
	columnsWritten: number;
	row: number;
	/** The file's channels ({@link CsvIssues}): a cell's line is counted and capped there, never pushed. */
	issues: CsvIssues;
	/**
	 * Warnings that only hold if the row COMMITS (an iri label resolved to the
	 * lowest of several records) — flushed with `skipped`, after the commit.
	 */
	deferredWarnings: ImportRowIssue[];
	/**
	 * The row's iri label locks (T0-12), taken FIRST in the row's transaction —
	 * before the create and every column write (`rowLabelledItems`).
	 */
	labelLocks: LabelLocks;
	/**
	 * This row's APPEND main saves: column tipo → file item id (String()) →
	 * final stored id. Pass 2 re-pairs frame `id_key`s through it.
	 */
	appendedIds: Map<string, Map<string, unknown>>;
	/**
	 * Main tipos that have an APPEND column in this row, whatever became of it
	 * (written, empty, or skipped on a conform error). A frame naming one of
	 * them pairs with a FILE item id and must re-pair through `appendedIds`.
	 */
	appendMains: ReadonlySet<string>;
	/** Duplicates skipped per CSV column tipo — reported only once the row COMMITTED. */
	skipped: Map<string, number>;
}

function addSkipped(ctx: RowWriteContext, reportTipo: string, count: number): void {
	if (count > 0) ctx.skipped.set(reportTipo, (ctx.skipped.get(reportTipo) ?? 0) + count);
}

/**
 * A row-level refusal: thrown inside the row transaction, so the row rolls back. The
 * sentence is the engine's, naming only what the caller's own file holds (tipos, ids,
 * modes) — the operator's repair instruction, so a PUBLIC code speaks it
 * (WC-2026-12-20-import-refusals-public).
 */
function rowRefusal(message: string, tipo: string): DedaloError {
	return new DedaloError('request.invalid', {
		message,
		publicMessage: message,
		coordinates: { tipo },
	});
}

/** One frame ready to write: its slot, its pairing (as read from the file), the entry. */
interface PendingFrame {
	slot: string;
	mainComponentTipo: string;
	/** The FILE's id_key (remapped through `appendedIds` on an append write). */
	idKey: unknown;
	frame: Record<string, unknown>;
}

/**
 * A LEGACY {data, dataframe} envelope's frames, parsed (PHP trait.dataframe_common::
 * import_dataframe_data). A frame without a slot (from_component_tipo) or a
 * pairing key, or whose slot is not a component_dataframe, is IGNORED and
 * reported — the same law for both write modes.
 */
async function parseLegacyFrames(
	frames: readonly unknown[],
	mainComponentTipo: string,
	ctx: RowWriteContext,
): Promise<PendingFrame[]> {
	const parsed: PendingFrame[] = [];
	for (const raw of frames) {
		if (!isJsonObject(raw)) {
			ctx.issues.cellWarning({
				section_id: ctx.sectionId,
				component_tipo: mainComponentTipo,
				msg: 'IGNORED: a dataframe frame that is not an object',
				data: raw,
				row: ctx.row,
			});
			continue;
		}
		const slot = raw.from_component_tipo;
		// `section_id_key` is the pre-v7 pairing key — still accepted on import.
		const idKey = raw.id_key ?? raw.section_id_key;
		if (typeof slot !== 'string' || slot === '' || idKey === undefined || idKey === null) {
			ctx.issues.cellWarning({
				section_id: ctx.sectionId,
				component_tipo: mainComponentTipo,
				msg: 'IGNORED: dataframe frame without a slot (from_component_tipo) or a pairing key (id_key)',
				data: raw,
				row: ctx.row,
			});
			continue;
		}
		// The legacy pairing keys are dropped: v7 pairs on id_key alone.
		const { section_id_key: _legacyId, section_tipo_key: _legacyTipo, ...rest } = raw;
		const main = typeof raw.main_component_tipo === 'string' ? raw.main_component_tipo : null;
		parsed.push({
			slot,
			mainComponentTipo: main ?? mainComponentTipo,
			idKey,
			frame: rest,
		});
	}

	const slotModels = new Map<string, string | null>();
	const accepted: PendingFrame[] = [];
	// ONE warning per rejected SLOT (not per frame), its data the slot's frames
	// in their normalised shape — the report shape replace mode always had.
	const rejected = new Map<string, Record<string, unknown>[]>();
	for (const pending of parsed) {
		if (!slotModels.has(pending.slot)) {
			slotModels.set(pending.slot, await getModelByTipo(pending.slot));
		}
		if (slotModels.get(pending.slot) === DATAFRAME_MODEL) {
			accepted.push(pending);
			continue;
		}
		const group = rejected.get(pending.slot);
		if (group === undefined) rejected.set(pending.slot, [normalisedFrame(pending)]);
		else group.push(normalisedFrame(pending));
	}
	for (const [slot, group] of rejected) {
		ctx.issues.cellWarning({
			section_id: ctx.sectionId,
			component_tipo: slot,
			msg: `IGNORED: dataframe frames target '${slot}', which is not a component_dataframe`,
			data: group,
			row: ctx.row,
		});
	}
	return accepted;
}

/**
 * A parsed frame as stored: type dd490, numeric id_key (the file's), its main.
 *
 * D19, FIXED 2026-08-09: the import wrote the literal 'dataframe', which no
 * reader recognises (isDataframeEntry/dataframeEntriesEqual test dd490), so an
 * imported frame was invisible in the widget AND was read as a real portal
 * edge by the `type !== 'dd490'` filters in save_component's observer diff and
 * delete_record's cascade. KNOWN-OPEN, stated rather than narrowed: frames
 * ALREADY written by a previous import still carry the literal 'dataframe' on
 * disk. They need a one-shot repair (rewrite type 'dataframe' → dd490 on
 * frames whose slot resolves component_dataframe); no migration ships here.
 */
function normalisedFrame(pending: PendingFrame): Record<string, unknown> {
	return {
		...pending.frame,
		type: DATAFRAME_RELATION_TYPE,
		id_key: Number(pending.idKey),
		main_component_tipo: pending.mainComponentTipo,
	};
}

/**
 * REPLACE write of a legacy envelope's frames: within each slot, the stored
 * frames of the mains THE FILE'S FRAMES NAME are replaced; every other main's
 * are preserved. Judged per slot on each pending frame's OWN main (a legacy
 * frame may name any main of the slot — isFrameMainOfSlot — and one with none
 * pairs with the carrying column's data tipo, parseLegacyFrames), never on the
 * carrying column: keyed on the column, a file whose frames named main B
 * deleted the stored frames of the column's main A (the file carried none of
 * A's) and appended B's next to B's stored ones (RCZ-131).
 *
 * The preserved frames are read UNDER THE ROW LOCK (`readMatrixKeyForUpdate`,
 * inside the row transaction; the save below re-locks the same row in the
 * same transaction) — an unlocked pre-read here let a concurrent save on the
 * slot land between the read and the write and be silently reverted.
 */
async function writeLegacyFramesReplace(
	pending: readonly PendingFrame[],
	ctx: RowWriteContext,
): Promise<void> {
	const bySlot = new Map<string, Record<string, unknown>[]>();
	for (const frame of pending) {
		const entry = normalisedFrame(frame);
		const slot = frame.slot;
		const group = bySlot.get(slot);
		if (group === undefined) bySlot.set(slot, [entry]);
		else group.push(entry);
	}

	const column = getColumnNameByModel(DATAFRAME_MODEL) as MatrixJsonbColumn | null;
	for (const [slot, group] of bySlot) {
		// Keep the frames of every main the file names none of; replace the named mains' wholesale.
		const replacedMains = new Set(group.map((entry) => entry.main_component_tipo));
		let kept: unknown[] = [];
		if (column !== null) {
			const existing = await readMatrixKeyForUpdate(
				ctx.table,
				ctx.sectionTipo,
				ctx.sectionId,
				column,
				slot,
			);
			kept = (existing ?? []).filter(
				(item) => !isJsonObject(item) || !replacedMains.has(item.main_component_tipo),
			);
		}
		await saveOrRefuse({
			componentTipo: slot,
			sectionTipo: ctx.sectionTipo,
			sectionId: ctx.sectionId,
			lang: 'lg-nolan',
			changedData: [{ action: 'set_data', id: null, value: [...kept, ...group] }],
			userId: ctx.userId,
			// A SLOT save with no caller pairing: it writes no history under the
			// slot — the engine records the COMPOSED row / undo pair of the main
			// the frames name (each carries main_component_tipo, normalisedFrame),
			// the main's data + every slot's frames after this write (D1).
			bulkProcessId: ctx.bulkProcessId,
			skipModifiedStamp: ctx.skipModifiedStamp,
			modifiedStampOnly: ctx.modifiedStampOnly,
		});
	}
}

/**
 * The final `id_key` of a frame on an APPEND write. When this row APPENDED
 * the frame's main component, the file's id_key names a FILE item id, which
 * the main save re-keyed: it is re-paired through that save's
 * `appendedIdMap` (a skipped duplicate maps to the EXISTING item's id). No
 * match FAILS the row — a frame paired to the wrong item, or to nothing, is
 * worse than a refused row — and that holds whether the main column wrote,
 * was empty, or failed conform (no map at all then: the frame's file id must
 * never fall through to a STORED item that happens to carry it). Only a main
 * with NO append column in the row keeps the id_key: it names a stored item.
 */
function pairedIdKey(pending: PendingFrame, ctx: RowWriteContext): number {
	let finalId: unknown = pending.idKey;
	if (ctx.appendMains.has(pending.mainComponentTipo)) {
		finalId = ctx.appendedIds.get(pending.mainComponentTipo)?.get(String(pending.idKey));
		if (finalId === undefined) {
			throw rowRefusal(
				`a dataframe frame in '${pending.slot}' pairs with item ${String(pending.idKey)} of '${pending.mainComponentTipo}', which this row's cell does not carry — the frame has no item to pair with`,
				pending.slot,
			);
		}
	}
	const idKey = Number(finalId);
	if (!Number.isInteger(idKey) || idKey < 1) {
		throw rowRefusal(
			`a dataframe frame in '${pending.slot}' carries id_key '${String(finalId)}', which is not an item id`,
			pending.slot,
		);
	}
	return idKey;
}

/** One slot's frames for one main, by item id (the FRAME BATCH's input). */
interface FrameBatchGroup {
	slot: string;
	main: string;
	byItem: Map<number, Record<string, unknown>[]>;
}

/**
 * APPEND write of frames — through the ENGINE, ONE slot save per (slot, main)
 * carrying every main item's frames (SaveRequest.frameBatch, owner ruling
 * 2026-12-14 "collapse per field per run": N per-item saves each rewrote the
 * main's whole history pair, O(N²) bytes). Per item, as before: the merge runs
 * under the save's FOR UPDATE lock with that item's pairing, the insert law
 * normalizes each frame (dd490, server-stamped pairing), drops one already
 * stored (`dataframeEntriesEqual`) and enforces the slot's `data_limit` per main
 * item (a refusal throws → the row rolls back).
 */
async function writeFramesAppend(
	pending: readonly PendingFrame[],
	ctx: RowWriteContext,
	reportTipo: string,
): Promise<void> {
	for (const group of frameBatchGroups(pending, ctx)) {
		const outcome = await saveOrRefuse({
			...frameBatchRequest(group.slot, group.main, [...group.byItem], ctx),
			appendImport: true,
		});
		addSkipped(ctx, reportTipo, outcome.appendSkipped ?? 0);
	}
}

/** The pending frames, re-paired, grouped by (slot, main) then by item id. */
function frameBatchGroups(
	pending: readonly PendingFrame[],
	ctx: RowWriteContext,
): FrameBatchGroup[] {
	const groups = new Map<string, FrameBatchGroup>();
	for (const entry of pending) {
		const idKey = pairedIdKey(entry, ctx);
		const key = `${entry.slot}|${entry.mainComponentTipo}`;
		let group = groups.get(key);
		if (group === undefined) {
			group = { slot: entry.slot, main: entry.mainComponentTipo, byItem: new Map() };
			groups.set(key, group);
		}
		const frames = group.byItem.get(idKey);
		if (frames === undefined) group.byItem.set(idKey, [entry.frame]);
		else frames.push(entry.frame);
	}
	return [...groups.values()];
}

/** ONE slot save for several items of one main (SaveRequest.frameBatch), as this row writes. */
function frameBatchRequest(
	slot: string,
	main: string,
	items: readonly (readonly [number, readonly unknown[]])[],
	ctx: RowWriteContext,
): Parameters<typeof saveComponentData>[0] {
	return {
		componentTipo: slot,
		sectionTipo: ctx.sectionTipo,
		sectionId: ctx.sectionId,
		lang: 'lg-nolan',
		changedData: items.map(([, frames]) => ({
			action: 'set_data' as const,
			id: null,
			value: [...frames],
		})),
		callerDataframe: { main_component_tipo: main, id_key: items[0]?.[0] },
		frameBatch: items.map(([idKey]) => idKey),
		userId: ctx.userId,
		bulkProcessId: ctx.bulkProcessId,
		skipModifiedStamp: ctx.skipModifiedStamp,
		modifiedStampOnly: ctx.modifiedStampOnly,
	};
}

/** A dataframe SLOT column's frames as PendingFrames (append mode — every one must be paired). */
function slotColumnFrames(column: PlannedColumn): PendingFrame[] {
	return conformFrames(column).map((raw) => pairableFrame(raw, column.tipo));
}

/**
 * Every component tipo the FRAMES of a plan name (RCX-235, the RCD-50 membership
 * law past the column tipo): each legacy {data, dataframe} envelope frame's slot
 * (`from_component_tipo`) and main (`main_component_tipo`), and each slot
 * column frame's main. The file is refused when any is not a member of the
 * target section (tool_import_dedalo_csv, before its dd800 mint) — otherwise a
 * file reused across sections stores frames under a foreign slot key, paired to
 * a main the section does not have: invisible keys no read serves.
 */
export function frameNamedTipos(plan: readonly PlannedRecord[]): FrameNames {
	const named: FrameNames = { slots: new Set(), mainSlots: new Map() };
	for (const record of plan) {
		for (const column of record.columns) addColumnFrameNames(named, column);
	}
	return named;
}

/**
 * What a file's frames name, kept as PAIRS (review fold D3): each SLOT is judged as a
 * member of the section, each MAIN against the slot it pairs with — by the save door's
 * own predicate (dataframe_slots.ts isFrameMainOfSlot), so the preflight refuses exactly
 * the files the door would refuse row by row. A frame naming no main ('' / absent) names
 * none, as the door reads it.
 */
export interface FrameNames {
	readonly slots: Set<string>;
	/** main → the slots it is named against. */
	readonly mainSlots: Map<string, Set<string>>;
}

/** Fold `more` into `into` (csvPlanFrameTipos, chunk by chunk). */
export function mergeFrameNames(into: FrameNames, more: FrameNames): void {
	for (const slot of more.slots) into.slots.add(slot);
	for (const [main, slots] of more.mainSlots) {
		for (const slot of slots) addMainSlot(into, main, slot);
	}
}

/** The (slot, main) pairs one column's frames name (see {@link frameNamedTipos}). */
function addColumnFrameNames(named: FrameNames, column: PlannedColumn): void {
	for (const frame of column.dataframe ?? []) {
		if (isJsonObject(frame))
			addFramePair(named, frame.from_component_tipo, frame.main_component_tipo);
	}
	if (column.model !== DATAFRAME_MODEL || !column.hasData) return;
	for (const frame of conformFrames(column)) {
		if (isJsonObject(frame)) addFramePair(named, column.tipo, frame.main_component_tipo);
	}
}

/** One frame's slot and (when it names one) main. */
function addFramePair(named: FrameNames, slot: unknown, main: unknown): void {
	if (typeof slot !== 'string' || slot === '') return;
	named.slots.add(slot);
	if (typeof main === 'string' && main !== '') addMainSlot(named, main, slot);
}

function addMainSlot(named: FrameNames, main: string, slot: string): void {
	const slots = named.mainSlots.get(main);
	if (slots === undefined) named.mainSlots.set(main, new Set([slot]));
	else slots.add(slot);
}

/** One slot-column frame as a PendingFrame; a frame that cannot be paired refuses the row. */
function pairableFrame(raw: unknown, slot: string): PendingFrame {
	const unpairable = (): DedaloError =>
		rowRefusal(
			`append refused for dataframe '${slot}': a frame carries no main_component_tipo + id_key, so it cannot be paired`,
			slot,
		);
	if (!isJsonObject(raw)) throw unpairable();
	const idKey = raw.id_key ?? raw.section_id_key;
	const main = raw.main_component_tipo;
	if (typeof main !== 'string' || main === '' || idKey == null) throw unpairable();
	const { section_id_key: _legacyId, section_tipo_key: _legacyTipo, ...frame } = raw;
	return { slot, mainComponentTipo: main, idKey, frame };
}

/**
 * Item ids SHARED across a lang-sliced cell's languages (plan §5): the
 * translations of one item carry one id. An item's key is its file id when it
 * has one, else its position (text_area: one key — each lang holds ONE text;
 * its own rule, `resolveSharedTextIds`, never refuses). For every key named by
 * two or more languages the id is RESOLVED AGAINST THE STORED DATA first,
 * under the row lock, before any lang save runs:
 *
 *   - a language whose entry DUPLICATES a stored item of its slice (the
 *     merge's own equality, section/record/stored_literal_index.ts) names that stored id — the others'
 *     new entries take it (they are the item's missing translations), so a
 *     duplicate in one lang never leaves the new translation on another id;
 *   - no language matches: ONE fresh id, allocated only now; a key whose
 *     every language is a duplicate allocates nothing, so re-importing the
 *     same file writes nothing (not even the meta counter);
 *   - the languages DISAGREE (a stored id that another language already
 *     holds under a different value): the row is refused — writing the new
 *     translation under a second id would split the item.
 *
 * The stored ids are ABSORBED into the counter before the first allocation
 * (as saveComponentData does), so a lagging counter can never hand out an id
 * a stored item already carries. Null when there is nothing to share.
 */
async function resolveSharedIds(
	column: PlannedColumn,
	groups: readonly (readonly [string, unknown[]])[],
	ctx: RowWriteContext,
): Promise<Map<string, (number | undefined)[]> | null> {
	if (groups.length < 2 || !isLangSlicedModel(column.model)) return null;
	const isText = getImportAppendPolicy(column.model) === 'text_paragraphs';
	const family = literalEqualityFamilyOf(column.model);
	const keyOf = (item: unknown, index: number): string | null =>
		sharedItemKey(item, index, isText, family);
	const entriesByKey = entriesBySharedKey(groups, keyOf);
	const sharedKeys = [...entriesByKey].filter(([, entries]) => entries.size > 1);
	if (sharedKeys.length === 0) return null;

	const columnName = getColumnNameByModel(column.model) as MatrixJsonbColumn | null;
	if (columnName === null) {
		throw new DedaloError('internal.invariant', {
			message: `append: no matrix column for model '${column.model}' (${column.tipo})`,
			coordinates: { tipo: column.tipo },
		});
	}
	// The DATA tipo keys the stored slot and its meta counter — an alias key
	// holds nothing and counts from 1 (the save hops to the target itself).
	const dataTipo = dataTipoOf(column);
	const stored =
		(await readMatrixKeyForUpdate(
			ctx.table,
			ctx.sectionTipo,
			ctx.sectionId,
			columnName,
			dataTipo,
		)) ?? [];
	await absorbComponentItemIds(ctx.table, ctx.sectionTipo, ctx.sectionId, dataTipo, stored);

	const index = new StoredLiteralIndex(stored, family);
	if (isText) {
		return resolveSharedTextIds(groups, sharedKeys, stored, index, () =>
			allocateComponentItemId(ctx.table, ctx.sectionTipo, ctx.sectionId, dataTipo),
		);
	}
	const agreement = new SharedIdAgreement(index);
	const shared = new Map<string, number>();
	const freshKeys: string[] = [];
	for (const [key, entries] of sharedKeys) {
		const matches = new Map(
			[...entries].map(([lang, entry]) => [lang, index.duplicatesOf(entry, lang)]),
		);
		const held = [...matches.values()].filter((ids) => ids.size > 0);
		if (held.length === 0) {
			freshKeys.push(key);
			continue;
		}
		// Every language a duplicate: nothing is written under this key.
		if (held.length === matches.size) continue;
		// The one id every language agrees on: a matching language matches IT, a
		// new one has it free in its slice.
		const agreed = agreement.agree(matches);
		if (agreed === undefined || !Number.isFinite(Number(agreed))) {
			const candidates = [...new Set(held.flatMap((ids) => [...ids.keys()]))];
			throw rowRefusal(
				`append refused for '${column.tipo}': the translations of one imported item (${[...entries.keys()].join(', ')}) match stored item(s) ${candidates.join(', ')} in some languages but differ from what that item already holds in others — adding them would split the item across two ids`,
				column.tipo,
			);
		}
		shared.set(key, Number(agreed));
	}
	// One counter statement for the cell, not one rewrite of the row per item.
	const freshIds = await allocateComponentItemIds(
		ctx.table,
		ctx.sectionTipo,
		ctx.sectionId,
		dataTipo,
		freshKeys.length,
	);
	for (const [index, key] of freshKeys.entries()) shared.set(key, freshIds[index] as number);
	return new Map(
		groups.map(([lang, items]) => [
			lang,
			items.map((item, index) => shared.get(keyOf(item, index) ?? '')),
		]),
	);
}

/**
 * The text_area half of `resolveSharedIds`. An append adds a PARAGRAPH to each
 * language's own stored text — it never renames or splits a stored text id —
 * so there is nothing to agree on and this NEVER refuses: stored texts may
 * legitimately carry different ids per language (a replace import saves one
 * language at a time, each taking its own counter id).
 *
 *   - a language that already has a text needs no id (the merge extends it);
 *   - the languages WITHOUT one share ONE id: a stored text id (any
 *     language's — the new translation joins its siblings, as the save
 *     path's sibling-id rule does for a one-language cell) free in every one
 *     of their slices, else one fresh id — allocated only when some language
 *     really gets a new text.
 *
 * Blank texts never reach here (`sharedItemKey` keys them null).
 */
async function resolveSharedTextIds(
	groups: readonly (readonly [string, unknown[]])[],
	sharedKeys: readonly (readonly [string, Map<string, unknown>])[],
	stored: readonly unknown[],
	index: StoredLiteralIndex,
	allocate: () => Promise<number>,
): Promise<Map<string, (number | undefined)[]> | null> {
	const langs = [...(sharedKeys.find(([key]) => key === TEXT_KEY)?.[1].keys() ?? [])];
	const newLangs = new Set(langs.filter((lang) => !index.holdsLang(lang)));
	if (newLangs.size === 0) return null;
	// a language without a text holds no id: every stored id is free in it
	const reusable = stored
		.map((item) => (isJsonObject(item) ? item.id : undefined))
		.filter((id) => id != null && Number.isFinite(Number(id)))
		.map(Number)
		.at(0);
	const id = reusable ?? (await allocate());
	return new Map(
		groups.map(([lang, items]) => [
			lang,
			items.map((item) => (newLangs.has(lang) && !isBlankText(item) ? id : undefined)),
		]),
	);
}

/** A text_area entry with no text — the merge skips it (`appendParagraph`). */
function isBlankText(item: unknown): boolean {
	const value = isJsonObject(item) ? item.value : item;
	return value == null || (typeof value === 'string' && value.trim() === '');
}

/** The ONE shared key of a text_area cell (each language holds one text). */
const TEXT_KEY = '#text';

/** key → lang → the lang's (first) entry under that key (null-keyed entries left out). */
function entriesBySharedKey(
	groups: readonly (readonly [string, unknown[]])[],
	keyOf: (item: unknown, index: number) => string | null,
): Map<string, Map<string, unknown>> {
	const entriesByKey = new Map<string, Map<string, unknown>>();
	for (const [lang, items] of groups) {
		for (const [index, item] of items.entries()) {
			const key = keyOf(item, index);
			if (key === null) continue;
			const entries = entriesByKey.get(key) ?? new Map<string, unknown>();
			if (!entries.has(lang)) entries.set(lang, item);
			entriesByKey.set(key, entries);
		}
	}
	return entriesByKey;
}

/**
 * An incoming item's key across a cell's languages (resolveSharedIds): its
 * file id when it has one, else its position; text_area has ONE key. Null for
 * an EMPTY literal entry — no item at all (the merge skips it): it joins no
 * key, so no id is allocated for it and it never makes a key look shared.
 */
function sharedItemKey(
	item: unknown,
	index: number,
	isText: boolean,
	family: LiteralEqualityFamily,
): string | null {
	if (isText) return isBlankText(item) ? null : TEXT_KEY;
	if (isEmptyLiteralItem(item, family)) return null;
	const id = isJsonObject(item) ? item.id : undefined;
	return isFileItemId(id) ? `id:${String(id)}` : `#${index}`;
}

/** A usable file item id: a finite number or a non-empty string. */
function isFileItemId(id: unknown): boolean {
	if (typeof id === 'number') return Number.isFinite(id);
	return typeof id === 'string' && id !== '';
}

/** The lang groups a replace saves; the plan refused a cell whose languages do not fit (conformReplacement). */
async function replacementGroups(column: PlannedColumn): Promise<Map<string, unknown[]>> {
	const lanes = await replaceLangGroups(
		groupItemsByLang(column.conform.result, column.lang),
		column,
	);
	if ('failure' in lanes) throw rowRefusal(lanes.failure, column.tipo);
	return lanes.groups;
}

/**
 * REPLACE write of a column's data (the pre-append behaviour, unchanged).
 * `prepared`: the id-prepared lang groups of a labelled iri column
 * (replaceLabelledIri); absent, the conform result's (replacementGroups).
 */
async function writeReplaceData(
	column: PlannedColumn,
	ctx: RowWriteContext,
	prepared?: ReadonlyMap<string, unknown[]>,
): Promise<void> {
	const groups = prepared ?? (await replacementGroups(column));
	const base = {
		componentTipo: column.tipo,
		sectionTipo: ctx.sectionTipo,
		sectionId: ctx.sectionId,
		userId: ctx.userId,
		bulkProcessId: ctx.bulkProcessId,
		skipModifiedStamp: ctx.skipModifiedStamp,
		modifiedStampOnly: ctx.modifiedStampOnly,
	};
	if (groups.size === 0) {
		// An explicit CLEAR (empty cell).
		await saveOrRefuse({
			...base,
			lang: column.lang,
			changedData: [{ action: 'set_data', id: null, value: [] }],
		});
	}
	for (const [lang, items] of groups) {
		await saveOrRefuse({
			...base,
			lang,
			changedData: [{ action: 'set_data', id: null, value: items }],
		});
	}
}

/**
 * APPEND write of a main column's data: one `appendImport` save per lang
 * group. An empty cell or empty lang group (`{"lg-spa":[]}`) is a NO-OP —
 * append never clears. The file-id → final-id maps of every lang save are
 * merged under the column tipo for pass 2.
 */
async function writeAppendData(
	column: PlannedColumn,
	ctx: RowWriteContext,
	langGroups?: [string, unknown[]][],
): Promise<void> {
	const groups = langGroups ?? (await appendLangGroups(column));
	if (groups.length === 0) return;
	const shared = await resolveSharedIds(column, groups, ctx);
	// Keyed by the DATA tipo: a frame's main_component_tipo names it (stored
	// data never holds an alias tipo), and pass 2 looks the map up by that.
	const idMap = appendedIdMapOf(ctx, dataTipoOf(column));
	for (const [lang, items] of groups) {
		const preallocatedIds = shared?.get(lang);
		const outcome = await saveOrRefuse({
			componentTipo: column.tipo,
			sectionTipo: ctx.sectionTipo,
			sectionId: ctx.sectionId,
			lang,
			changedData: [{ action: 'set_data', id: null, value: items }],
			userId: ctx.userId,
			bulkProcessId: ctx.bulkProcessId,
			skipModifiedStamp: ctx.skipModifiedStamp,
			modifiedStampOnly: ctx.modifiedStampOnly,
			appendImport: preallocatedIds === undefined ? true : { preallocatedIds },
		});
		mergeFirstIds(idMap, outcome.appendedIdMap);
		addSkipped(ctx, column.tipo, outcome.appendSkipped ?? 0);
	}
}

/**
 * A main column's non-empty lang groups for the append saves. A column whose
 * saves are ALL 'lg-nolan' whatever the request lang (resolver.ts
 * savesInRequestLang false: not translatable, not transliterable, not
 * component_iri) stores every item in ONE slice, so a multi-lang cell
 * collapses into ONE save of all its items: the values are appended to that
 * slice, where per-lang saves would each claim the same shared id there and
 * refuse the row. A transliterable column (with_lang_versions) keeps its
 * groups: its base and each transliteration are slices of their own.
 */
async function appendLangGroups(column: PlannedColumn): Promise<[string, unknown[]][]> {
	const groups = [...groupItemsByLang(column.conform.result, column.lang)].filter(
		([, items]) => items.length > 0,
	);
	if (groups.length < 2 || (await savesInRequestLang(column.tipo, column.model))) return groups;
	return [[column.lang, groups.flatMap(([, items]) => items)]];
}

/** The column's file-id → final-id map for pass 2, created on first use. */
function appendedIdMapOf(ctx: RowWriteContext, tipo: string): Map<string, unknown> {
	let idMap = ctx.appendedIds.get(tipo);
	if (idMap === undefined) {
		idMap = new Map();
		ctx.appendedIds.set(tipo, idMap);
	}
	return idMap;
}

/** Merge one lang save's id map: the FIRST lang to map a file id wins. */
function mergeFirstIds(
	target: Map<string, unknown>,
	source: Map<string, unknown> | undefined,
): void {
	for (const [fileId, finalId] of source ?? []) {
		if (!target.has(fileId)) target.set(fileId, finalId);
	}
}

/** A column's data write, by mode and by kind (main data vs dataframe slot). */
async function writeColumnData(column: PlannedColumn, ctx: RowWriteContext): Promise<void> {
	if (hasIriLabels(column)) {
		await writeLabelledIriColumn(column, ctx);
		return;
	}
	if (column.mode !== 'append') {
		await assertReplaceSlotSparesAppendMains(column, ctx);
		await writeReplaceData(column, ctx);
		return;
	}
	if (column.model === DATAFRAME_MODEL) {
		await writeFramesAppend(slotColumnFrames(column), ctx, column.tipo);
		return;
	}
	await writeAppendData(column, ctx);
}

// ---------------------------------------------------------------------------
// component_iri LABELS (T0-12): conform states each label as an intent
// (`conform.derivedFrames`); the row resolves it (import_iri_label.ts), saves
// the main data with every labelled item's FINAL id known, then writes one
// dd560 frame per labelled item — the editor's stored shape.
// ---------------------------------------------------------------------------

/** A column whose conform carries iri label intents. */
function hasIriLabels(column: PlannedColumn): boolean {
	return (column.conform.derivedFrames?.length ?? 0) > 0;
}

/**
 * Every labelled iri item of the ROW (each conform-clean column's label
 * intents) — what `lockLabelTexts` locks before the row writes anything. A
 * column later skipped (unauthorized) only locks a label it does not use.
 */
function rowLabelledItems(record: PlannedRecord): LabelledIriItem[] {
	return record.columns
		.filter((column) => column.conform.errors.length === 0 && hasIriLabels(column))
		.flatMap((column) => labelledItemsOf(column.conform.result, column.conform.derivedFrames));
}

/** One labelled item's frame to write: the main item it pairs with and its dd1706 record. */
interface LabelPairing {
	idKey: number;
	labelId: number;
}

/**
 * A labelled iri column: resolve the labels (a refusal — unknown label id, a
 * label the importer may not create — refuses the COLUMN: reported, nothing
 * written, never an iri written label-less), save the data by mode, then the
 * frames.
 */
async function writeLabelledIriColumn(column: PlannedColumn, ctx: RowWriteContext): Promise<void> {
	const labelled = labelledItemsOf(column.conform.result, column.conform.derivedFrames);
	const resolution = await resolveIriLabels(labelled, {
		principal: ctx.principal,
		userId: ctx.userId,
		bulkProcessId: ctx.bulkProcessId,
		componentTipo: column.tipo,
		locks: ctx.labelLocks,
	});
	if (!resolution.ok) {
		ctx.issues.cellFailed(rowIssue(ctx, column.tipo, resolution.refusal));
		ctx.columnsWritten--; // admitted, then refused here: not a written column (RCX-232)
		return;
	}
	for (const warning of resolution.warnings) {
		ctx.deferredWarnings.push(rowIssue(ctx, column.tipo, warning));
	}
	const idOf =
		column.mode === 'append'
			? await appendLabelledIri(column, ctx, labelled)
			: await replaceLabelledIri(column, ctx, labelled);
	const pairings = labelled.map(({ item }) => ({
		idKey: pairedLabelItemId(idOf, item, column),
		labelId: resolution.labelOf.get(item) as number,
	}));
	await writeLabelFrames(pairings, column, ctx);
}

/** A report line about this row's column. */
function rowIssue(ctx: RowWriteContext, tipo: string, msg: string): ImportRowIssue {
	return { section_id: ctx.sectionId, component_tipo: tipo, msg, data: null, row: ctx.row };
}

/** A labelled item's final id, or a refusal (the item did not land, so its label has nothing to frame). */
function pairedLabelItemId(
	idOf: ReadonlyMap<object, unknown>,
	item: object,
	column: PlannedColumn,
): number {
	const id = Number(idOf.get(item));
	if (Number.isSafeInteger(id) && id >= 1) return id;
	throw rowRefusal(
		`a labelled iri item of '${column.tipo}' has no stored item id to pair its label frame with`,
		column.tipo,
	);
}

/** REPLACE: pre-allocate the labelled items' ids in the row tx, then the usual per-lang replace save. */
async function replaceLabelledIri(
	column: PlannedColumn,
	ctx: RowWriteContext,
	labelled: readonly LabelledIriItem[],
): Promise<Map<object, number>> {
	const { groups, idOf } = await preallocateLabelledIds(
		groupItemsByLang(column.conform.result, column.lang),
		labelled,
		{
			table: ctx.table,
			sectionTipo: ctx.sectionTipo,
			sectionId: ctx.sectionId,
			dataTipo: dataTipoOf(column),
		},
	);
	await writeReplaceData(column, ctx, groups);
	return idOf;
}

/**
 * APPEND: a labelled item without a file id carries an import-local key
 * (`appendLabelKey`) into the append save, whose `appendedIdMap` then names its
 * final id — the new item's, or the EXISTING item's when it was a duplicate.
 */
async function appendLabelledIri(
	column: PlannedColumn,
	ctx: RowWriteContext,
	labelled: readonly LabelledIriItem[],
): Promise<Map<object, unknown>> {
	const labelledItems = new Set<object>(labelled.map(({ item }) => item));
	const keyOf = new Map<object, string>();
	const keyed = (lang: string, item: unknown, index: number): unknown => {
		if (!isJsonObject(item) || !labelledItems.has(item)) return item;
		if (isFileItemId(item.id)) {
			keyOf.set(item, String(item.id));
			return item;
		}
		const key = appendLabelKey(lang, index);
		keyOf.set(item, key);
		return { ...item, id: key };
	};
	const groups = (await appendLangGroups(column)).map(([lang, items]): [string, unknown[]] => [
		lang,
		items.map((item, index) => keyed(lang, item, index)),
	]);
	await writeAppendData(column, ctx, groups);
	const idMap = ctx.appendedIds.get(dataTipoOf(column));
	return new Map([...keyOf].map(([item, key]) => [item, idMap?.get(key)]));
}

/**
 * ONE dd560 save for every labelled item of the column (SaveRequest.frameBatch),
 * through the ENGINE with each item's pairing (main = the column's data tipo,
 * id_key = the item's final id): the insert law normalizes the frame (dd490,
 * server-stamped pairing, INT section_id, own id). REPLACE replaces each item's
 * frames only (the paired merge keeps every other item's — another language
 * slice's labels survive). APPEND merges: the same label is skipped, a DIFFERENT
 * label on a duplicate item exceeds the slot's `data_limit` and refuses the row
 * (loud).
 */
async function writeLabelFrames(
	pairings: readonly LabelPairing[],
	column: PlannedColumn,
	ctx: RowWriteContext,
): Promise<void> {
	if (pairings.length === 0) return;
	const items = pairings.map(({ idKey, labelId }) => [idKey, [labelFrame(labelId)]] as const);
	await saveOrRefuse({
		...frameBatchRequest(IRI_LABEL_SLOT, dataTipoOf(column), items, ctx),
		...(column.mode === 'append' ? { appendImport: true as const } : {}),
	});
}

/** A legacy envelope's frames, by the carrying column's mode. */
async function writeLegacyFrames(column: PlannedColumn, ctx: RowWriteContext): Promise<void> {
	// A frame with no main_component_tipo pairs with THIS column's data tipo.
	const pending = await parseLegacyFrames(column.dataframe ?? [], dataTipoOf(column), ctx);
	if (pending.length === 0) return;
	if (column.mode === 'append') {
		// A slot save through the engine, recorded as the main's COMPOSED pair
		// (the caller pairing names the main): even when the main save was a
		// no-op (every item a duplicate, no TM row), the frames are recorded.
		await writeFramesAppend(pending, ctx, column.tipo);
		return;
	}
	await writeLegacyFramesReplace(pending, ctx);
}

/**
 * MIXED MODES refuse the row (plan §5) — the STATIC half, read off the file
 * before the row's transaction opens (the stored half is
 * `assertReplaceSlotSparesAppendMains`, under the row lock):
 *
 *  - a REPLACE dataframe slot column whose frames name an APPEND main would
 *    pair new frames to the file's ids instead of the appended items';
 *  - a REPLACE column carrying a legacy `{data, dataframe}` envelope whose
 *    frames name an APPEND main of the row (the frame's `main_component_tipo`)
 *    goes through the replace frame writer, which never re-pairs through the
 *    append save's id map: the frame would land on whatever STORED item
 *    carries the file id.
 *
 * `appendMains` is every append main of the row, conform-failed ones included
 * (as `RowWriteContext.appendMains`): a failed main has no id map at all.
 */
function assertRowModesCompatible(record: PlannedRecord): void {
	const appendMains = appendMainsOf(record);
	if (appendMains.size === 0) return;
	for (const column of record.columns) {
		if (column.conform.errors.length > 0) continue;
		const slotMain = replaceSlotAppendMains(column, appendMains)[0];
		if (slotMain !== undefined) {
			throw rowRefusal(
				`the dataframe column '${column.tipo}' is in REPLACE mode while its main column '${slotMain}' is in APPEND mode — set both columns to the same mode`,
				column.tipo,
			);
		}
		const envelopeMain = replaceEnvelopeAppendMains(column, appendMains)[0];
		if (envelopeMain !== undefined) {
			throw rowRefusal(
				`the column '${column.tipo}' is in REPLACE mode while its dataframe frames pair with '${envelopeMain}', which is in APPEND mode — set both columns to the same mode`,
				column.tipo,
			);
		}
	}
}

/**
 * The tipo whose slot holds a column's DATA — the alias TARGET for a
 * component_alias column (CsvColumn.dataTipo), else the column tipo. Every
 * stored-data read, item-id allocation and frame pairing keys by it.
 */
function dataTipoOf(column: PlannedColumn): string {
	return column.dataTipo ?? column.tipo;
}

/** The row's APPEND main DATA tipos (every column, whatever its conform outcome). */
function appendMainsOf(record: PlannedRecord): Set<string> {
	return new Set(
		record.columns
			.filter((column) => column.mode === 'append' && column.model !== DATAFRAME_MODEL)
			.map(dataTipoOf),
	);
}

/**
 * The APPEND main columns a REPLACE dataframe slot column's own frames name.
 * An empty cell names none: whether its clear touches an append main's frames
 * is a question about the STORED slot, answered under the lock
 * (`assertReplaceSlotSparesAppendMains`), never presumed from the file.
 */
function replaceSlotAppendMains(column: PlannedColumn, appendMains: ReadonlySet<string>): string[] {
	if (column.model !== DATAFRAME_MODEL || column.mode !== 'replace' || !column.hasData) return [];
	const result = column.conform.result;
	const frames = Array.isArray(result) ? result.filter(isJsonObject) : [];
	return frames
		.map((frame) => frame.main_component_tipo)
		.filter((main): main is string => typeof main === 'string' && appendMains.has(main));
}

/** The APPEND mains a REPLACE column's legacy envelope frames name. */
function replaceEnvelopeAppendMains(
	column: PlannedColumn,
	appendMains: ReadonlySet<string>,
): string[] {
	if (column.mode === 'append' || !hasLegacyFrames(column)) return [];
	return (column.dataframe ?? [])
		.filter(isJsonObject)
		.map((frame) => frame.main_component_tipo)
		.filter((main): main is string => typeof main === 'string' && appendMains.has(main));
}

/**
 * MIXED MODES, the STORED half: a REPLACE write of a dataframe slot replaces
 * the WHOLE slot (an empty cell clears it), so it clashes with an append main
 * exactly when the slot already STORES frames of that main — the append keeps
 * its stored items byte-for-byte, and their frames would be wiped under them.
 * Read under the row lock (the save below re-locks the same row in the same
 * transaction). A slot holding no frame of an append main writes as always.
 */
async function assertReplaceSlotSparesAppendMains(
	column: PlannedColumn,
	ctx: RowWriteContext,
): Promise<void> {
	if (column.model !== DATAFRAME_MODEL || ctx.appendMains.size === 0) return;
	const jsonbColumn = getColumnNameByModel(DATAFRAME_MODEL) as MatrixJsonbColumn | null;
	if (jsonbColumn === null) return;
	const stored = await readMatrixKeyForUpdate(
		ctx.table,
		ctx.sectionTipo,
		ctx.sectionId,
		jsonbColumn,
		dataTipoOf(column),
	);
	const clash = (stored ?? [])
		.filter(isJsonObject)
		.map((frame) => frame.main_component_tipo)
		.find((main): main is string => typeof main === 'string' && ctx.appendMains.has(main));
	if (clash !== undefined) {
		throw rowRefusal(
			`the dataframe column '${column.tipo}' is in REPLACE mode and would overwrite the stored frames of '${clash}', which is in APPEND mode — set both columns to the same mode`,
			column.tipo,
		);
	}
}

/** The `data`-column metadata a row's audit columns imply (metadataPatchFor). */
type RowMetadata = { createdDate?: string; createdByUserId?: number };

/**
 * THE WRITE DOOR for one column (closure Step 3 req 10), as the importer: the
 * column's component of an EXISTING record through authorizeRecordAccess
 * (grammar, section floor 1, the dd128-aware pair — a CSV row naming a
 * user-manager's own dd128 record must not set their dd1725 — and the write
 * scope); of a record this row CREATES through authorizeSectionTarget (the
 * pair level). A refused column is reported and SKIPPED — never written, and
 * its metadata never applied — exactly like a column whose values were refused.
 * Anything that is not the door's refusal propagates (the row rolls back).
 */
async function columnAuthorized(
	column: PlannedColumn,
	row: number,
	ctx: RowWriteContext,
): Promise<boolean> {
	for (const { tipo, frameOf } of columnDoorTargets(column)) {
		const refusal = await componentRefusal(ctx, tipo, frameOf);
		if (refusal === null) continue;
		ctx.issues.cellFailed({
			section_id: ctx.sectionId,
			component_tipo: tipo,
			msg: refusal,
			data: null,
			row,
		});
		return false;
	}
	return !(await coveredColumnSkipped(column, row, ctx));
}

/**
 * A column whose DATA is a COVERED observer slot is reported and SKIPPED
 * (import_field_refusal.ts coveredSlotImportRefusal — the rest of the row
 * lands). A frames-only envelope writes no mirror data and passes: a mirror
 * item's frames are not derived. True when the column was skipped.
 */
async function coveredColumnSkipped(
	column: PlannedColumn,
	row: number,
	ctx: RowWriteContext,
): Promise<boolean> {
	if (!column.hasData || column.model === DATAFRAME_MODEL) return false;
	const refusal = await coveredSlotImportRefusal(column.tipo);
	if (refusal === null) return false;
	ctx.issues.cellFailed({
		section_id: ctx.sectionId,
		component_tipo: column.tipo,
		msg: refusal,
		data: null,
		row,
	});
	return true;
}

/**
 * Every (component, main) pair a column writes, as the write door must be asked
 * it: the column's own component, then each slot its legacy {data, dataframe}
 * envelope's frames name — PAIRED WITH THE FRAMES' MAIN (T0-4: a FIXED slot,
 * dd560, is judged against its main and the door refuses one asked without it).
 * A legacy frame's main is its own `main_component_tipo`, else this column's
 * data tipo (parseLegacyFrames' rule); a slot COLUMN's frames each name theirs
 * (pairableFrame refuses one that does not). `frameOf` is ignored by the door
 * for a slot that is not fixed.
 */
function columnDoorTargets(column: PlannedColumn): { tipo: string; frameOf?: FrameOf }[] {
	const targets = new Map<string, { tipo: string; frameOf?: FrameOf }>();
	for (const [tipo, mainTipo] of [
		...ownColumnPairs(column),
		...legacyFramePairs(column),
		...iriLabelPairs(column),
	]) {
		const key = `${tipo}|${mainTipo ?? ''}`;
		if (targets.has(key)) continue;
		targets.set(key, mainTipo === null ? { tipo } : { tipo, frameOf: { mainTipo } });
	}
	return [...targets.values()];
}

/** The column's own component, once per main its frames name when it is a slot column (else unpaired). */
function ownColumnPairs(column: PlannedColumn): [string, string | null][] {
	const mains = column.model === DATAFRAME_MODEL ? frameMains(conformFrames(column), null) : [];
	if (mains.length === 0) return [[column.tipo, null]];
	return mains.map((main): [string, string] => [column.tipo, main]);
}

/** A labelled iri column writes the label slot (dd560), framing its own data tipo (T0-12, T0-4). */
function iriLabelPairs(column: PlannedColumn): [string, string | null][] {
	return hasIriLabels(column) ? [[IRI_LABEL_SLOT, dataTipoOf(column)]] : [];
}

/** Each slot the column's legacy {data, dataframe} envelope frames name, with that frame's main. */
function legacyFramePairs(column: PlannedColumn): [string, string | null][] {
	const pairs: [string, string | null][] = [];
	for (const frame of column.dataframe ?? []) {
		const slot = frameSlotOf(frame);
		if (slot === null) continue;
		pairs.push([slot, frameMains([frame], dataTipoOf(column))[0] ?? null]);
	}
	return pairs;
}

/** A legacy frame's slot tipo (`from_component_tipo`), or null when it names none. */
function frameSlotOf(frame: unknown): string | null {
	const slot = isJsonObject(frame) ? frame.from_component_tipo : undefined;
	return typeof slot === 'string' && slot !== '' ? slot : null;
}

/** A slot column's conformed frames as a list (the shape slotColumnFrames reads). */
function conformFrames(column: PlannedColumn): unknown[] {
	const result = column.conform.result;
	if (Array.isArray(result)) return result;
	return result === null || result === undefined ? [] : [result];
}

/** The distinct mains a list of frames names (`fallback` for a frame naming none). */
function frameMains(frames: readonly unknown[], fallback: string | null): string[] {
	const mains = new Set<string>();
	for (const frame of frames) {
		const main = isJsonObject(frame) ? frame.main_component_tipo : undefined;
		if (typeof main === 'string' && main !== '') mains.add(main);
		else if (fallback !== null) mains.add(fallback);
	}
	return [...mains];
}

/** The door's refusal sentence for one component of the row's record, or null. */
async function componentRefusal(
	ctx: RowWriteContext,
	componentTipo: string,
	frameOf?: FrameOf,
): Promise<string | null> {
	try {
		await authorizeRowComponent(ctx, componentTipo, frameOf);
		return null;
	} catch (error) {
		if (isFieldWriteRefusal(error)) {
			return `IGNORED: not writable by the importer (${error.code}) — the column was NOT written`;
		}
		throw error;
	}
}

/** Ask the write door for one component: the section pair for a NEW row record, the record door otherwise. */
async function authorizeRowComponent(
	ctx: RowWriteContext,
	componentTipo: string,
	frameOf?: FrameOf,
): Promise<void> {
	if (ctx.isNew) {
		await authorizeSectionTarget(
			ctx.principal,
			{ section_tipo: ctx.sectionTipo, tipo: componentTipo },
			{ level: 2, door: 'import_csv.column', frameOf },
		);
		return;
	}
	await authorizeRecordAccess(
		ctx.principal,
		{ section_tipo: ctx.sectionTipo, component_tipo: componentTipo, section_id: ctx.sectionId },
		{ mode: 'write', level: 2, sectionFloor: 1, door: 'import_csv.column', frameOf },
	);
}

/**
 * PASS 1 — the main columns. Conform errors go to `failed` (the column is
 * skipped), conform warnings to `warnings`. Dataframe slot columns and legacy
 * envelope frames wait for pass 2 (returned): an append frame's id_key is
 * re-paired through its main column's save, wherever that column sits in the
 * file.
 */
async function writeRowPassOne(
	record: PlannedRecord,
	ctx: RowWriteContext,
	metadata: RowMetadata,
	publishColumn: (tipo: string) => void,
	/** Filled with the one-sided modified column(s), written last (RCX-231). */
	deferred: PlannedColumn[],
): Promise<PlannedColumn[]> {
	const audit = await admitModifiedColumns(record, ctx);
	const secondPass: PlannedColumn[] = [];
	for (const column of record.columns) {
		if (!(await admittedColumn(column, audit, record.row, ctx))) continue;
		Object.assign(metadata, metadataPatchFor(column));
		if (audit.has(column) && !ctx.skipModifiedStamp) {
			deferred.push(column);
			continue;
		}

		const isSlot = column.model === DATAFRAME_MODEL;
		if (needsPassTwo(column)) secondPass.push(column);
		// A dataframe-ONLY envelope: the component's data is not touched, only
		// its frames (pass 2). Distinct from an empty value, which CLEARS
		// (replace mode; append never clears).
		if (column.hasData && !isSlot) await writeColumnData(column, ctx);
		publishColumn(column.tipo);
	}
	return secondPass;
}

/**
 * THE MODIFIED STAMP, decided after the door (RCX-231). The file may restore the
 * modified metadata (dd197 by, dd201 date); every OTHER save of the row stamps
 * both "now, by the importer" and would overwrite it. Asked of the door and the
 * conform here, first, once (pass one reuses the answers):
 *   - BOTH written → no save of the row stamps (the file's pair stands);
 *   - ONE written → the row stamps as usual and that column is written LAST,
 *     unstamped ({@link writeDeferredModified}): the file's half lands over the
 *     stamp, the missing half is the importer's — never a previous user's;
 *   - none (absent, refused, skipped) → the row stamps as usual.
 */
async function admitModifiedColumns(
	record: PlannedRecord,
	ctx: RowWriteContext,
): Promise<Map<PlannedColumn, boolean>> {
	const answers = new Map<PlannedColumn, boolean>();
	for (const column of record.columns) {
		if (!isModifiedAuditColumn(column)) continue;
		answers.set(column, await columnWritable(column, record.row, ctx));
	}
	const written = new Set([...answers].filter(([, ok]) => ok).map(([column]) => column.tipo));
	ctx.skipModifiedStamp = written.size === 2;
	return answers;
}

function isModifiedAuditColumn(column: PlannedColumn): boolean {
	return column.tipo === AUDIT_TIPOS.modifiedDate || column.tipo === AUDIT_TIPOS.modifiedByUser;
}

/**
 * The one-sided modified column pass one deferred, written LAST and ONCE: its
 * save carries the file's half AND stamps only the OTHER half (the importer, now —
 * the missing half is the importer's even when no other save of the row stamped:
 * a row of only `section_id;dd201`, or one whose other columns were all refused or
 * unchanged) in the same update — one TM row, one activity row (review fold
 * 17be5efb3e..79bfb54068 #2; it used to be written twice, stamped then unstamped).
 * Its legacy envelope frames follow, as pass two would have written them. A no-op
 * value writes and stamps nothing: an unchanged record keeps its stamp, truthfully.
 *
 * NAMED EXEMPTION — `deferred_modified_frames_ungated` (review fold
 * 17be5efb3e..79bfb54068 #11): the frames branch below has NO gate. A frame needs a
 * dataframe slot whose main is dd197/dd201; no suite section anchors one, and the
 * audit tipos are master-ontology dd nodes a zz* scratch TLD cannot re-anchor
 * without a new slot definition (ontology authorisation). Its write path is
 * writeLegacyFrames — the same call pass two makes, gated there for every other
 * column — and the half-stamp primitive its saves carry (buildModifiedAuditWrites
 * `only`) is gated in section_record.test.ts; only its placement after the deferred
 * value is unproved.
 */
async function writeDeferredModified(
	columns: readonly PlannedColumn[],
	ctx: RowWriteContext,
	publishColumn: (tipo: string) => void,
): Promise<void> {
	for (const column of columns) {
		ctx.skipModifiedStamp = false;
		ctx.modifiedStampOnly =
			column.tipo === AUDIT_TIPOS.modifiedDate
				? AUDIT_TIPOS.modifiedByUser
				: AUDIT_TIPOS.modifiedDate;
		try {
			if (column.hasData) await writeColumnData(column, ctx);
			// its frames' saves stamp the same half only — never over the file's
			if (hasLegacyFrames(column)) await writeLegacyFrames(column, ctx);
		} finally {
			ctx.modifiedStampOnly = undefined;
		}
		publishColumn(column.tipo);
	}
}

/** The column passed the door + conform (the modified pair's answers reused); counted (RCX-232). */
async function admittedColumn(
	column: PlannedColumn,
	audit: ReadonlyMap<PlannedColumn, boolean>,
	row: number,
	ctx: RowWriteContext,
): Promise<boolean> {
	const admitted = audit.get(column) ?? (await columnWritable(column, row, ctx));
	if (admitted) ctx.columnsWritten++;
	return admitted;
}

/** Authorized for this caller, THEN conform-clean (an unauthorized column reports no conform issue). */
async function columnWritable(
	column: PlannedColumn,
	row: number,
	ctx: RowWriteContext,
): Promise<boolean> {
	return (await columnAuthorized(column, row, ctx)) && collectConformIssues(column, row, ctx);
}

/**
 * A column's conform issues into the row report: errors to `failed` (false —
 * the column is skipped), warnings to `warnings` (true — it is written).
 */
function collectConformIssues(column: PlannedColumn, row: number, ctx: RowWriteContext): boolean {
	ctx.issues.conformed(column.conform, row);
	return column.conform.errors.length === 0;
}

/** PASS 2 — dataframe slot columns, then legacy envelope frames. */
async function writeRowPassTwo(
	columns: readonly PlannedColumn[],
	ctx: RowWriteContext,
	publishColumn: (tipo: string) => void,
): Promise<void> {
	for (const column of columns) {
		if (column.model === DATAFRAME_MODEL && column.hasData) await writeColumnData(column, ctx);
		if (hasLegacyFrames(column)) await writeLegacyFrames(column, ctx);
		publishColumn(column.tipo);
	}
}

/** A dataframe slot column, or one carrying legacy envelope frames: written in pass 2. */
function needsPassTwo(column: PlannedColumn): boolean {
	return column.model === DATAFRAME_MODEL || hasLegacyFrames(column);
}

function hasLegacyFrames(column: PlannedColumn): boolean {
	return column.dataframe !== null && column.dataframe.length > 0;
}

/**
 * THE REPORT'S ROW LINES (RCY-018). A row the executor SKIPS for its key (no
 * section_id, or one that is not a record id) used to cost one `errors` line
 * each, unbounded — a 200 000-row file without a key column answered with
 * 200 000 sentences on the wire and in the job's pfile. The report lists the
 * FIRST this-many, then one line with the count of the rest: enough to find and
 * fix the pattern, bounded whatever the file.
 */
export const CSV_REPORT_ROW_LINES_MAX = REPORT_LINES_MAX;

/** The fewest lines each kind of failure keeps when both overflow (half the report). */
const CSV_REPORT_KIND_FLOOR = CSV_REPORT_ROW_LINES_MAX / 2;

/**
 * THE ONE DOOR TO THE REPORT'S ROW LINES (RDA-035). Every line is COUNTED; the
 * report lists at most CSV_REPORT_ROW_LINES_MAX failures and as many warnings.
 *
 * What happened to a ROW (rolled back, nothing of it written) is kept apart from
 * a refused CELL: one bad column fills the list in its first rows, and a record
 * that was not imported at all must still be named after it. The arrays are
 * private to the class so that no producer can add an uncounted line, and every
 * listed line is cut here (boundedIssue), whichever producer built it.
 *
 * The preflight's report (validate_import) is the same one: it answers to the same
 * bounds as the run it previews (RDA-578).
 */
export class CsvIssues {
	readonly #cells = new CappedLines<ImportRowIssue>();
	readonly #rows = new CappedLines<ImportRowIssue>();
	readonly #warnings = new CappedLines<ImportRowIssue>();

	/** A cell (or its frames) the import refused: the record keeps its previous value. */
	cellFailed(issue: ImportRowIssue): void {
		this.#cells.addBuilt(() => boundedIssue(issue));
	}

	/** A whole row that reached no record. */
	rowFailed(issue: ImportRowIssue): void {
		this.#rows.addBuilt(() => boundedIssue(issue));
	}

	cellWarning(issue: ImportRowIssue): void {
		this.#warnings.addBuilt(() => boundedIssue(issue));
	}

	/** What the conform of one cell refused, or — written all the same — flagged; its unlisted ones counted. */
	conformed(conform: ConformResult, row: number): void {
		for (const error of conform.errors) this.cellFailed({ ...error, row });
		for (const warning of conform.warnings) this.cellWarning({ ...warning, row });
		this.#warnings.addUnlisted(conform.warningsOmitted ?? 0);
	}

	get failedTotal(): number {
		return this.#cells.total + this.#rows.total;
	}

	get warningsTotal(): number {
		return this.#warnings.total;
	}

	/** The listed failures, in file order; each kind yields only the room the other leaves unused. */
	failedLines(): ImportRowIssue[] {
		const roomForRows = Math.max(
			CSV_REPORT_KIND_FLOOR,
			CSV_REPORT_ROW_LINES_MAX - this.#cells.lines.length,
		);
		const rows = this.#rows.lines.slice(0, roomForRows);
		const cells = this.#cells.lines.slice(0, CSV_REPORT_ROW_LINES_MAX - rows.length);
		return [...cells, ...rows].sort((a, b) => (a.row ?? 0) - (b.row ?? 0));
	}

	warningLines(): ImportRowIssue[] {
		return this.#warnings.lines;
	}
}

/** Everything one file's run accumulates across its plan chunks. */
interface CsvRun {
	readonly request: CsvExecuteRequest;
	readonly table: string;
	/** The ids skipped so far (the request's, or this file's own). */
	readonly explicitIds: ExplicitIdRun;
	readonly startedAt: number;
	readonly created: number[];
	readonly updated: number[];
	readonly issues: CsvIssues;
	readonly errors: string[];
	/** Rows SKIPPED for their key — the first CSV_REPORT_ROW_LINES_MAX are listed in `errors`. */
	skippedRows: number;
	/** Blank rows the planner never planned (import_csv.ts isBlankCsvRow). */
	blankRows: number;
	/** Planned rows the run took up, whatever came of them. */
	rowsReached: number;
	/** The throttled progress tick (force: publish even inside the throttle window). */
	readonly publish: (record: PlannedRecord, componentTipo: string | null, force: boolean) => void;
}

/**
 * BACKSTOP for the column resolver (tool_import_dedalo_csv refuses first): a
 * DERIVED component owns no stored value, so no imported column may write it —
 * for component_relation_children a replace would re-parent records.
 *
 * Asked of EVERY chunk before the chunk writes. That is still "before any
 * write of the file": every planned record carries every mapped column (the
 * plan's columns are the file's, row-independent), so the first planned record
 * of the file already names a derived column, and no write precedes it.
 */
function assertNoDerivedColumn(records: readonly PlannedRecord[], sectionTipo: string): void {
	const derivedColumn = records
		.flatMap((record) => record.columns)
		.find((column) => isDerivedModel(column.model));
	if (derivedColumn === undefined) return;
	const sentence = `CSV import refused: column '${derivedColumn.tipo}' (${derivedColumn.model}) is derived — computed, nothing stored to import`;
	throw new DedaloError('request.invalid', {
		message: sentence,
		publicMessage: sentence,
		coordinates: { section_tipo: sectionTipo, tipo: derivedColumn.tipo },
	});
}

/** The section's matrix table, or the refusal. */
async function matrixTableOf(sectionTipo: string): Promise<string> {
	const table = await getMatrixTableFromTipo(sectionTipo);
	if (table !== null) return table;
	throw new DedaloError('request.invalid_tipo', {
		message: `no matrix table for section '${sectionTipo}'`,
		coordinates: { section_tipo: sectionTipo },
	});
}

/** A fresh run: empty channels, the throttled progress publisher. */
function openCsvRun(request: CsvExecuteRequest, table: string): CsvRun {
	const { progress } = request;
	let lastPublish = 0;
	const run: CsvRun = {
		request,
		table,
		explicitIds: request.explicitIds ?? new ExplicitIdRun(),
		startedAt: performance.now(),
		created: [],
		updated: [],
		issues: new CsvIssues(),
		errors: [...request.errors],
		skippedRows: 0,
		blankRows: 0,
		rowsReached: 0,
		publish: (record, componentTipo, force) => {
			const now = performance.now();
			if (!force && now - lastPublish < PROGRESS_THROTTLE_MS) return;
			lastPublish = now;
			progress.publish({
				phase: 'importing',
				file: progress.file,
				file_index: progress.fileIndex,
				files_total: progress.filesTotal,
				row: record.row - 1, // the header is row 1; row N of the data is N-1
				rows_total: request.plan.rowsTotal,
				section_id: record.sectionId,
				component_label:
					componentTipo === null ? null : (progress.labels.get(componentTipo) ?? componentTipo),
				created: run.created.length,
				updated: run.updated.length,
				failed: run.issues.failedTotal,
				warnings: run.issues.warningsTotal,
			});
		},
	};
	return run;
}

/** A SKIPPED row's line — listed while under CSV_REPORT_ROW_LINES_MAX, always counted. */
function reportSkippedRow(run: CsvRun, line: string): void {
	if (run.skippedRows < CSV_REPORT_ROW_LINES_MAX) run.errors.push(line);
	run.skippedRows++;
}

/**
 * The row's record id, or null when the row is SKIPPED (reported). DATA-22: a
 * key that was PRESENT and unreadable is named exactly, so the operator sees
 * which cell to fix instead of "missing or not a number" for a cell that
 * plainly holds something.
 */
function keyedSectionId(record: PlannedRecord, run: CsvRun): number | null {
	if (record.keyError !== null) {
		reportSkippedRow(run, `Row ${record.row}: SKIPPED — ${record.keyError}`);
		return null;
	}
	if (record.sectionId === null || record.sectionId <= 0) {
		reportSkippedRow(
			run,
			`Row ${record.row}: SKIPPED — the mandatory section_id is missing or not a number`,
		);
		return null;
	}
	return record.sectionId;
}

/** The write context of one keyed row (the row runs in ONE transaction). */
function newRowContext(
	record: PlannedRecord,
	sectionId: number,
	run: CsvRun,
	isNew: boolean,
): RowWriteContext {
	const { request } = run;
	return {
		issues: run.issues,
		table: run.table,
		sectionTipo: request.sectionTipo,
		sectionId,
		userId: request.principal.userId,
		principal: request.principal,
		isNew,
		bulkProcessId: request.bulkProcessId,
		skipModifiedStamp: false,
		columnsWritten: 0,
		row: record.row,
		deferredWarnings: [],
		labelLocks: new Map(),
		appendedIds: new Map(),
		appendMains: appendMainsOf(record),
		skipped: new Map(),
	};
}

/**
 * The CREATE half of a new row, inside its transaction: the write door, the
 * counter headroom, the conflict-tolerant insert — then the row is new only if
 * it really created its record.
 */
async function createRowRecord(ctx: RowWriteContext, run: CsvRun): Promise<void> {
	const { request } = run;
	// THE WRITE DOOR (req 10): a create at the section level — refused,
	// the row rolls back and is reported like any row failure.
	await authorizeSectionTarget(
		request.principal,
		{ section_tipo: ctx.sectionTipo },
		{ level: 2, door: 'import_csv.create' },
	);
	// RCX-079: the key is USER INPUT — it may not raise the section's
	// counter past the headroom (explicit_id_guard.ts, W5's door).
	await assertExplicitIdHeadroom(ctx.table, ctx.sectionTipo, ctx.sectionId, {
		door: 'import_csv.create',
		confirmedLargeRaise: request.largeRaiseConfirmed,
		run: run.explicitIds,
	});
	// conflictTolerant: a concurrent writer may have taken the id since the
	// existence read; the insert is then a no-op. bulkProcessId: a REAL
	// insert writes the run's birth marker (tm_role 3), so a revert knows
	// this run created the record (decision D2); the no-op writes none.
	await createSectionRecord(ctx.sectionTipo, ctx.userId, new Date(), ctx.sectionId, {
		conflictTolerant: true,
		bulkProcessId: request.bulkProcessId,
	});
	// THE ROW IS NEW ONLY IF IT CREATED ITS RECORD (refuter-surviving S2,
	// 2026-10-01). The read said the id was free; a concurrent create
	// that took it made the insert a no-op, and the record is SOMEONE
	// ELSE'S — outside the importer's scope, perhaps a dd128 account. A
	// section-target grant authorizes a create only; from here every
	// column is asked as a write to THAT record (scope + the dd128-aware
	// pair), and the row is reported updated, never created.
	ctx.isNew = await bornInCurrentTransaction(ctx.table, ctx.sectionTipo, ctx.sectionId);
}

/** ONE transaction for the row: create + every component + its frames + the metadata twin. */
async function writeCsvRow(
	record: PlannedRecord,
	ctx: RowWriteContext,
	run: CsvRun,
): Promise<void> {
	assertRowModesCompatible(record);
	const metadata: RowMetadata = {};
	const publishColumn = (tipo: string): void => run.publish(record, tipo, false);
	await withTransaction(async () => {
		// FIRST, before any other lock or write of the row: every iri label
		// lock of the row, once, in sorted fold order (no crossed-order deadlock).
		ctx.labelLocks = await lockLabelTexts(rowLabelledItems(record));
		if (ctx.isNew) await createRowRecord(ctx, run);

		const deferredModified: PlannedColumn[] = [];
		const secondPass = await writeRowPassOne(
			record,
			ctx,
			metadata,
			publishColumn,
			deferredModified,
		);
		await writeRowPassTwo(secondPass, ctx, publishColumn);
		await writeDeferredModified(deferredModified, ctx, publishColumn);

		// The `data`-column twin of dd199/dd200 (see record_metadata.ts): without
		// it the edit view says 1998 and every list says "created today".
		if (metadata.createdDate !== undefined || metadata.createdByUserId !== undefined) {
			await setRecordMetadata(ctx.sectionTipo, ctx.sectionId, metadata);
		}
	});
}

/** A COMMITTED row's verdict: its deferred warnings, then created / updated / not updated. */
function settleCommittedRow(
	record: PlannedRecord,
	ctx: RowWriteContext,
	run: CsvRun,
	existing: Set<number>,
): void {
	// Duplicates an append skipped — reported only now the row COMMITTED
	// (a rolled-back row reports its failure, not what it would have skipped).
	for (const [componentTipo, count] of ctx.skipped) {
		run.issues.cellWarning(rowIssue(ctx, componentTipo, `${count} already present, not added`));
	}
	for (const warning of ctx.deferredWarnings) run.issues.cellWarning(warning);
	if (ctx.isNew) {
		run.created.push(ctx.sectionId);
		// DATA-21: a file carrying the same section_id twice must not report TWO
		// records created where one exists — the record exists from here on, and a
		// later row with this id is an update. (An APPEND column ACCUMULATES
		// instead: each repeat adds its values.) This chunk's set learns it here; a
		// later chunk reads it from the database (the row committed).
		existing.add(ctx.sectionId);
	} else if (ctx.columnsWritten === 0 && record.columns.length > 0) {
		// RCX-232: nothing of the row reached the record (every column refused
		// or skipped, reported above) — it was NOT updated, whatever committed.
		run.issues.rowFailed(
			rowIssue(
				ctx,
				'',
				`IGNORED: no column of this row was written — record ${ctx.sectionId} was not updated`,
			),
		);
	} else run.updated.push(ctx.sectionId);
}

/** One planned row: skipped for its key, or written in its own transaction and settled. */
async function executeCsvRecord(
	record: PlannedRecord,
	run: CsvRun,
	existing: Set<number>,
): Promise<void> {
	const sectionId = keyedSectionId(record, run);
	if (sectionId === null) return;
	const ctx = newRowContext(record, sectionId, run, !existing.has(sectionId));
	try {
		await writeCsvRow(record, ctx, run);
		settleCommittedRow(record, ctx, run, existing);
	} catch (error) {
		// swallow:probe row transaction rolled back and recorded via reportIssue
		// The row's transaction rolled back: the record is exactly as it was. The
		// thrown value goes to the log; the row line carries its registered body
		// (P2-23 — a driver message never reaches the report).
		run.issues.rowFailed({
			section_id: sectionId,
			component_tipo: '',
			msg: 'IGNORED: the row was rolled back',
			error: reportIssue(error, {
				subsystem: 'import_csv',
				subject: `row ${record.row}`,
				code: 'tool.action_failed',
				coordinates: { section_tipo: run.request.sectionTipo, section_id: sectionId },
			}),
			data: null,
			row: record.row,
		});
	}
	run.publish(record, null, false);
}

/**
 * One plan chunk: the backstop, ONE existence query for the chunk's keys, then
 * row by row. The existence of a key a PREVIOUS chunk created is the database's
 * answer (each row commits its own transaction), so no set of the file's ids is
 * carried between chunks.
 */
async function executeCsvChunk(chunk: CsvPlanChunk, run: CsvRun): Promise<void> {
	const { sectionTipo } = run.request;
	assertNoDerivedColumn(chunk.records, sectionTipo);
	run.blankRows += chunk.blankRows;
	const candidateIds = chunk.records
		.map((record) => record.sectionId)
		.filter((id): id is number => id !== null && id > 0);
	const existing = await readExistingSectionIds(run.table, sectionTipo, candidateIds);
	for (const record of chunk.records) {
		if (isStopped(run)) return;
		run.rowsReached++;
		await executeCsvRecord(record, run, existing);
	}
}

function isStopped(run: CsvRun): boolean {
	return run.request.signal?.aborted === true;
}

/**
 * The rows a stop left out. The blank rows of the chunks never planned are among them:
 * nothing read them, so nothing knows they are blank.
 */
function rowsNotReached(run: CsvRun): number {
	if (!isStopped(run)) return 0;
	return Math.max(0, run.request.plan.rowsTotal - run.rowsReached - run.blankRows);
}

/** The file's report: the channels, plus the two aggregate lines (skipped overflow, blank rows). */
function closeCsvRun(run: CsvRun): ImportFileReport {
	const { request } = run;
	const unlisted = run.skippedRows - CSV_REPORT_ROW_LINES_MAX;
	if (unlisted > 0) {
		run.errors.push(
			`${unlisted} more rows were SKIPPED for a missing or unreadable section_id — only the first ${CSV_REPORT_ROW_LINES_MAX} are listed above`,
		);
	}
	const notices = [...request.notices];
	if (run.blankRows > 0) {
		notices.push(`${run.blankRows} blank rows (no cell holds a value) were skipped`);
	}
	const notReached = rowsNotReached(run);
	run.errors.unshift(...stoppedImportLines(notReached, 'rows'));
	const failed = run.issues.failedLines();
	const warnings = run.issues.warningLines();
	const { failedTotal, warningsTotal } = run.issues;
	run.errors.push(
		...omittedLines(failedTotal - failed.length, failed.length, 'failed row issues'),
		...omittedLines(warningsTotal - warnings.length, warnings.length, 'row warnings'),
	);
	return {
		ok: true,
		file: request.progress.file,
		section_tipo: request.sectionTipo,
		bulk_process_id: request.bulkProcessId,
		created: run.created,
		updated: run.updated,
		failed,
		warnings,
		failed_total: failedTotal,
		warnings_total: warningsTotal,
		errors: run.errors,
		notices,
		rows_total: request.plan.rowsTotal,
		rows_not_reached: notReached,
		ms: Math.round(performance.now() - run.startedAt),
	};
}

/**
 * THE VALIDATION PASS (RCY-018): every slot / main the file's FRAMES name
 * (frameNamedTipos), walking the plan chunk by chunk and keeping only the tipo
 * names — never a planned value. The import door judges the set BEFORE its
 * dd800 mint (RCX-235: a foreign frame refuses the file whole), then walks the
 * plan a second time to write it. The second walk re-plans each chunk: the
 * conform runs twice per cell, which is the price of holding O(chunk) instead
 * of O(file) — and both walks run the ONE planner, so the frames judged are
 * exactly the frames written. A stopped job ends the walk early (CsvPlanCeiling
 * `signal`): the names are then partial, and the caller asks the signal before it mints.
 */
export async function csvPlanFrameTipos(plan: CsvPlanSource): Promise<FrameNames> {
	const named: FrameNames = { slots: new Set(), mainSlots: new Map() };
	for await (const chunk of plan.chunks()) mergeFrameNames(named, frameNamedTipos(chunk.records));
	return named;
}

/**
 * Execute one file's plan. Record identity is the CSV's own section_id column: a
 * row without one is SKIPPED (never created under a fresh counter id), and an id
 * not yet in the DB is INSERTED with that id — preserving the source system's ids
 * and the relations that point at them.
 *
 * CHUNKED (RCY-018): the plan arrives one chunk at a time (import_csv.ts
 * csvPlanSource) — planned, written, dropped — so the run holds one chunk of
 * plan whatever the file's length, and the event loop turns between chunks.
 * The write semantics are the per-ROW ones they always were: each row is one
 * transaction (all-or-nothing per row, never per file), so writing chunk by
 * chunk changes no row's outcome. The file-WHOLE refusals (columns, frames) are
 * the caller's, taken over the whole file before this runs and before the dd800
 * record exists (tool_import_dedalo_csv importFiles).
 */
export async function executeCsvImport(request: CsvExecuteRequest): Promise<ImportFileReport> {
	const run = openCsvRun(request, await matrixTableOf(request.sectionTipo));
	for await (const chunk of request.plan.chunks()) {
		if (isStopped(run)) break;
		await executeCsvChunk(chunk, run);
	}
	return closeCsvRun(run);
}
