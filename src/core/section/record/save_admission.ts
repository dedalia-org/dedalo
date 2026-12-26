/**
 * SAVE ADMISSION — pure DAG-leaf pre-delta phase helpers for
 * `saveComponentData` (`SaveUnit` context, target resolution, locks, dataframe
 * pairing narrowing, item-id law helpers, and history/result assembly).
 *
 * Runtime imports stay strictly on acyclic leaf modules (`concepts/*`,
 * `api/request_budget.ts`, `db/time_machine.ts`, `errors/dedalo_error.ts`);
 * core-knot collaborators are injected via `AdmissionPorts` so this module
 * never joins the lazy SCC knot.
 */

import { chargeRequestBudget } from '../../api/request_budget.ts';
import { dataframePairingOf } from '../../concepts/rqo.ts';
import type { DataframePairing } from '../../concepts/subdatum.ts';
import type { MatrixJsonbColumn } from '../../db/matrix.ts';
import { addressHasTimeMachineHistory } from '../../db/time_machine.ts';
import { DedaloError } from '../../errors/dedalo_error.ts';
import type { PickerConstraintReader } from '../../relations/picker_constraint.ts';
import type { ModifiedAuditTipo, WriteReceipt } from '../../section_record/index.ts';
import type { AppendMergeResult } from './append_merge.ts';
import type { beginSaveHistory } from './bulk_capture.ts';
import type { ChangedDataItem, SaveRequest, SaveResult } from './save_component.ts';

/** The language law of one save: the key's flags and the lang its items are filed in. */
export interface SaveLane {
	translatable: boolean;
	/** PHP lang-slice gate (isLangSlicedModel — shared with the temporal door). */
	langSliced: boolean;
	/**
	 * PHP's effective lang (resolver.ts effectiveSaveLang): a transliterable
	 * (with_lang_versions) component keeps the request lang like a translatable
	 * one. A translatable media key is filed in a REAL language (item_lanes.ts).
	 */
	effectiveLang: string;
}

/** Resolved ontology/storage coordinates for one component save. */
export interface SaveTargetMeta {
	model: string;
	column: MatrixJsonbColumn;
	table: string;
}

/** One component key read under the save's row lock (see applySaveComponentData). */
export interface LockedComponentKey {
	/** The stored value as the change loop consumes it: always an array. */
	items: unknown[];
	/** The stored value verbatim — `undefined` when the key (or its column) is absent. */
	image: unknown;
}

/** One `remove` the change loop applied — its dataframe consequence runs AFTER the batch. */
export interface AppliedRemove {
	targetId: number | string;
	/** The entries the remove dropped (a slot's frame entries; ignored for a main). */
	removedEntries: unknown[];
}

export type SaveHistoryHandle = Awaited<ReturnType<typeof beginSaveHistory>>;

/** Explicit context object threaded through every phase of `applySaveComponentData`. */
export interface SaveUnit {
	request: SaveRequest;
	receipt: WriteReceipt;
	model: string;
	column: MatrixJsonbColumn;
	table: string;
	lane: SaveLane;
	laneSliced: boolean;
	changedData: ChangedDataItem[];
	locked: LockedComponentKey;
	history: SaveHistoryHandle;
	preSaveItems: unknown[];
	fullSlotItems: unknown[];
	storedValue: unknown[];
	isDataframeSave: boolean;
	dataframePairing: DataframePairing | null;
	/** The save's one constraint reader (RelationInsertContext.constraints). */
	constraints: PickerConstraintReader;
	appliedRemoves: AppliedRemove[];
	/** The ids in `appliedRemoves` (String()-keyed), grown with it: save_delta.ts recordReleases. */
	releasedIds: Set<string>;
	items: unknown[];
	atomicInserts: unknown[];
	hasRemovals: boolean;
	hasReorders: boolean;
	hasReplacingInserts: boolean;
	createdSectionId: number | null;
	appendOutcome: AppendMergeResult | null;
	appendIncoming: number;
}

/** Injected collaborators from the core knot for admission/history/result steps. */
export interface AdmissionPorts {
	getModelByTipo: (tipo: string) => Promise<string | null>;
	getColumnNameByModel: (model: string) => string | null;
	isMatrixJsonbColumn: (col: string) => col is MatrixJsonbColumn;
	getMatrixTableFromTipo: (sectionTipo: string) => Promise<string | null>;
	lockLocatorTargets: (values: readonly unknown[]) => Promise<void>;
	assertFrameMainsInSection: (
		componentTipo: string,
		sectionTipo: string,
		callerMain: string | null,
		changedData: readonly unknown[],
	) => Promise<void>;
	filterCallerEntries: (
		items: Record<string, unknown>[],
		caller: NonNullable<SaveRequest['callerDataframe']>,
		componentTipo: string,
	) => unknown[];
	absorbComponentItemIds: (
		table: string,
		sectionTipo: string,
		sectionId: number,
		componentTipo: string,
		items: readonly unknown[],
	) => Promise<void>;
	allocateComponentItemIds: (
		table: string,
		sectionTipo: string,
		sectionId: number,
		componentTipo: string,
		count: number,
	) => Promise<number[]>;
	namedItemsOf: (changedData: readonly ChangedDataItem[]) => unknown[];
	introducedDuplicateIds: (
		stored: readonly unknown[],
		written: readonly unknown[],
		idAlone: boolean,
	) => string[];
	removedLocators: (before: readonly unknown[], after: readonly unknown[]) => unknown[];
	beginSaveHistory: typeof beginSaveHistory;
}

/** Resolve model, matrix column, and matrix table for one component save. */
export async function resolveSaveTargetMeta(
	componentTipo: string,
	sectionTipo: string,
	ports: Pick<
		AdmissionPorts,
		'getModelByTipo' | 'getColumnNameByModel' | 'isMatrixJsonbColumn' | 'getMatrixTableFromTipo'
	>,
): Promise<{ ok: true; meta: SaveTargetMeta } | { ok: false; message: string }> {
	const model = await ports.getModelByTipo(componentTipo);
	if (model === null) {
		return { ok: false, message: `unknown component tipo '${componentTipo}'` };
	}
	const mappedColumn = ports.getColumnNameByModel(model);
	if (mappedColumn === null || !ports.isMatrixJsonbColumn(mappedColumn)) {
		return { ok: false, message: `no matrix column for model '${model}'` };
	}
	const table = await ports.getMatrixTableFromTipo(sectionTipo);
	if (table === null) {
		return { ok: false, message: `no matrix table for section '${sectionTipo}'` };
	}
	return { ok: true, meta: { model, column: mappedColumn, table } };
}

/** The absent-row refusal (WC-2026-11-10-save-never-creates): THROWS. */
export async function refuseAbsentRecord(sectionTipo: string, sectionId: number): Promise<never> {
	const deleted = await addressHasTimeMachineHistory(sectionTipo, sectionId);
	const sentence = deleted
		? `save: record ${sectionTipo}/${sectionId} was deleted — restore it from Time Machine`
		: `save: record ${sectionTipo}/${sectionId} does not exist — create records with New`;
	throw new DedaloError('resource.not_found', {
		message: sentence,
		publicMessage: sentence,
		coordinates: {
			section_tipo: sectionTipo,
			section_id: sectionId,
			address: deleted ? 'deleted' : 'absent',
		},
	});
}

/** T1-19 — the save door's pre-lock of its relation values' targets. */
export async function preLockLinkTargets(
	column: MatrixJsonbColumn,
	changedData: readonly { value?: unknown }[],
	lockLocatorTargets: AdmissionPorts['lockLocatorTargets'],
): Promise<void> {
	if (column !== 'relation') return;
	await lockLocatorTargets(changedData.map((change) => change.value));
}

/**
 * A dataframe write names only mains of the record's own section (RCY-171).
 * Before the lock and the history capture: a refused save reads and writes nothing.
 */
export async function assertDataframeMainsAreMembers(
	model: string,
	request: SaveRequest,
	changedData: readonly unknown[],
	assertFrameMainsInSection: AdmissionPorts['assertFrameMainsInSection'],
): Promise<void> {
	if (model !== 'component_dataframe') return;
	const callerMain = dataframePairingOf(request.callerDataframe ?? null)?.main_component_tipo;
	await assertFrameMainsInSection(
		request.componentTipo,
		request.sectionTipo,
		callerMain ?? null,
		changedData,
	);
}

/** The save's modified stamp (skipModifiedStamp / modifiedStampOnly — see SaveRequest). */
export function saveAuditStamp(
	request: SaveRequest,
	userId: number,
): { userId: number; only?: ModifiedAuditTipo } | false {
	if (request.skipModifiedStamp === true) return false;
	return request.modifiedStampOnly === undefined
		? { userId }
		: { userId, only: request.modifiedStampOnly };
}

/**
 * The pre-save snapshot the removed-set diff (result.removedItems) compares against: the
 * full slot for a relation column, nothing for a literal.
 */
function observerDiffSnapshot(column: string, items: unknown[]): unknown[] {
	return column === 'relation' ? [...items] : [];
}

/** Narrow a dataframe save to the caller's frame subset and validate its pairing. */
export function resolveSaveDataframeContext(
	model: string,
	componentTipo: string,
	callerDataframe: SaveRequest['callerDataframe'],
	items: unknown[],
	filterCallerEntries: AdmissionPorts['filterCallerEntries'],
):
	| {
			ok: true;
			isDataframeSave: boolean;
			fullSlotItems: unknown[];
			subsetItems: unknown[];
			dataframePairing: DataframePairing | null;
	  }
	| { ok: false; message: string } {
	const caller = callerDataframe ?? null;
	const isDataframeSave = model === 'component_dataframe' && caller !== null;
	const fullSlotItems = items;
	if (!isDataframeSave) {
		return {
			ok: true,
			isDataframeSave: false,
			fullSlotItems,
			subsetItems: items,
			dataframePairing: null,
		};
	}
	const validPairing = dataframePairingOf(caller);
	if (validPairing === null) {
		return {
			ok: false,
			message:
				'dataframe save refused: source.caller_dataframe needs main_component_tipo + an integer id_key >= 1',
		};
	}
	const subsetItems = filterCallerEntries(
		items as Record<string, unknown>[],
		caller,
		componentTipo,
	);
	return {
		ok: true,
		isDataframeSave: true,
		fullSlotItems,
		subsetItems,
		dataframePairing: {
			frameTipo: componentTipo,
			mainComponentTipo: validPairing.main_component_tipo,
			idKey: validPairing.id_key,
		},
	};
}

/** Absorb stored + named item ids into the slot counter before any allocation. */
export async function absorbSaveItemIds(
	table: string,
	request: SaveRequest,
	changedData: readonly ChangedDataItem[],
	stored: readonly unknown[],
	isAppend: boolean,
	ports: Pick<AdmissionPorts, 'namedItemsOf' | 'absorbComponentItemIds'>,
): Promise<void> {
	const named = isAppend ? [] : ports.namedItemsOf(changedData);
	const { sectionTipo, sectionId, componentTipo } = request;
	await ports.absorbComponentItemIds(table, sectionTipo, sectionId, componentTipo, [
		...stored,
		...named,
	]);
}

/** Typed `request.invalid_data` error for the item-id law. */
export function itemIdLawError(
	request: SaveRequest,
	model: string | null,
	why: string,
): DedaloError {
	const message = `${model ?? 'unknown model'} '${request.componentTipo}': ${why}`;
	return new DedaloError('request.invalid_data', {
		message: `saveComponentData: ${message}`,
		publicMessage: message,
		coordinates: {
			tipo: request.componentTipo,
			model: model ?? 'unknown',
			section_tipo: request.sectionTipo,
			section_id: request.sectionId,
		},
	});
}

/**
 * LEG B of the item-id law: the value about to be written holds no (lang, id)
 * pair twice that the stored value did not already hold twice — no id twice
 * at all on an item-lane key (`idAlone`).
 */
export function assertNoIntroducedDuplicateIds(
	request: SaveRequest,
	model: string,
	stored: readonly unknown[],
	written: readonly unknown[] | null,
	idAlone: boolean,
	introducedDuplicateIds: AdmissionPorts['introducedDuplicateIds'],
): void {
	if (written === null) return;
	const introduced = introducedDuplicateIds(stored, written, idAlone);
	if (introduced.length === 0) return;
	throw itemIdLawError(
		request,
		model,
		`two items would hold one id (${introduced.join(', ')}); each item keeps its own id`,
	);
}

/** An object item with no id (undefined, null or ''): the id stamp gives it one. */
function isIdLessItem(item: unknown): boolean {
	if (item === null || typeof item !== 'object') return false;
	const id = (item as { id?: unknown }).id;
	return id === undefined || id === null || id === '';
}

/** Stamp a fresh per-component counter id onto every id-less object item, in ONE allocation. */
export async function stampMissingItemIds(
	target: { table: string; sectionTipo: string; sectionId: number; componentTipo: string },
	items: unknown[],
	allocateComponentItemIds: AdmissionPorts['allocateComponentItemIds'],
): Promise<void> {
	// A Set: one object listed twice is one item, and takes one id.
	const idLess = [...new Set(items.filter(isIdLessItem))] as { id: number }[];
	const ids = await allocateComponentItemIds(
		target.table,
		target.sectionTipo,
		target.sectionId,
		target.componentTipo,
		idLess.length,
	);
	for (const [index, item] of idLess.entries()) item.id = ids[index] as number;
}

/** The per-key write's echo: the value AS STORED, or the given items when none reported. */
export function writtenKeyEcho(key: string): {
	capture: (written: readonly { key: string; value: unknown }[]) => void;
	valueOr: (given: unknown[]) => unknown[];
} {
	let value: unknown;
	return {
		capture: (written) => {
			value = written.find((item) => item.key === key)?.value;
		},
		valueOr: (given) => (Array.isArray(value) ? value : given),
	};
}

/** THE CHANGE-LOOP WEIGHT (RCY-012): bound quadratic batches with the request budget. */
export function chargeChangeWeight(position: number, items: readonly unknown[]): void {
	if (position > 0) chargeRequestBudget(items.length, 'save_component.change_weight');
}

/** Open the save's history capture under the row lock. */
export function openSaveHistory(
	input: {
		request: SaveRequest;
		table: string;
		column: MatrixJsonbColumn;
		model: string;
		lane: SaveLane;
		lockedImage: unknown;
		callerMain: string | null;
	},
	beginSaveHistory: AdmissionPorts['beginSaveHistory'],
): Promise<SaveHistoryHandle> {
	const { request, table, column, model, lane, lockedImage, callerMain } = input;
	return beginSaveHistory({
		bulkProcessId: request.bulkProcessId,
		target: { table, sectionTipo: request.sectionTipo, sectionId: request.sectionId },
		column,
		componentTipo: request.componentTipo,
		model,
		translatable: lane.translatable,
		lang: lane.effectiveLang,
		requestLang: request.lang,
		userId: request.userId,
		lockedImage,
		callerMain,
	});
}

/** Build the initial `SaveUnit` from admitted target/lock/history/dataframe inputs. */
export function createSaveUnit(input: {
	request: SaveRequest;
	receipt: WriteReceipt;
	meta: SaveTargetMeta;
	lane: SaveLane;
	laneSliced: boolean;
	changedData: ChangedDataItem[];
	locked: LockedComponentKey;
	history: SaveHistoryHandle;
	isDataframeSave: boolean;
	fullSlotItems: unknown[];
	subsetItems: unknown[];
	dataframePairing: DataframePairing | null;
	constraints: PickerConstraintReader;
}): SaveUnit {
	const storedValue = input.isDataframeSave ? input.fullSlotItems : input.subsetItems;
	return {
		request: input.request,
		receipt: input.receipt,
		model: input.meta.model,
		column: input.meta.column,
		table: input.meta.table,
		lane: input.lane,
		laneSliced: input.laneSliced,
		changedData: input.changedData,
		locked: input.locked,
		history: input.history,
		preSaveItems: observerDiffSnapshot(input.meta.column, input.locked.items),
		fullSlotItems: input.fullSlotItems,
		storedValue,
		isDataframeSave: input.isDataframeSave,
		dataframePairing: input.dataframePairing,
		constraints: input.constraints,
		appliedRemoves: [],
		releasedIds: new Set(),
		items: input.subsetItems,
		atomicInserts: [],
		hasRemovals: false,
		hasReorders: false,
		hasReplacingInserts: false,
		createdSectionId: null,
		appendOutcome: null,
		appendIncoming: 0,
	};
}

/** Build the final `SaveResult` with `created_section_id` and `removedItems` attached. */
export function buildSaveResult(
	items: unknown[],
	createdSectionId: number | null,
	preSaveItems: unknown[],
	removedLocators: AdmissionPorts['removedLocators'],
): SaveResult {
	const result: SaveResult = { ok: true, message: 'ok', data: items };
	if (createdSectionId !== null) {
		result.created_section_id = createdSectionId;
	}
	const removed = removedLocators(preSaveItems, items);
	if (removed.length > 0) result.removedItems = removed;
	return result;
}
