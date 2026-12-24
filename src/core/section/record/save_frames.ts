/**
 * SAVE FRAMES — pure DAG-leaf dataframe batch helpers, caller-subset merge
 * wrapper, and deferred dataframe removal cascade for `saveComponentData`.
 *
 * Runtime imports stay strictly on acyclic leaf modules (`concepts/rqo.ts`,
 * `./save_admission.ts`, `./save_append.ts`, `./save_delta.ts`); core-knot
 * collaborators are injected via `FramePorts` so this module never joins the
 * lazy SCC knot.
 */

import { dataframePairingOf } from '../../concepts/rqo.ts';
import type { DataframePairing, dataframeEntryMatches } from '../../concepts/subdatum.ts';
import type { PickerConstraintReader } from '../../relations/picker_constraint.ts';
import type { AppendMergeResult } from './append_merge.ts';
import {
	type AdmissionPorts,
	type AppliedRemove,
	chargeChangeWeight,
	type SaveLane,
	stampMissingItemIds,
} from './save_admission.ts';
import {
	type AppendPorts,
	type AppendSaveContext,
	appendMergeChanged,
	appendRefusal,
	appendVerdictsOf,
	isAppendImport,
	mergeAppendForSave,
	type SiblingIdLookup,
} from './save_append.ts';
import type {
	AppendItemVerdict,
	ChangedDataItem,
	SaveRequest,
	SaveResult,
} from './save_component.ts';
import { type DeltaPorts, releasedByReplace, replaceRelationItems } from './save_delta.ts';

/** Injected core-knot collaborators for dataframe batching and removal cascades. */
export interface FramePorts {
	getModelByTipo: (tipo: string) => Promise<string | null>;
	getMatrixTableFromTipo: (sectionTipo: string) => Promise<string | null>;
	getTranslatableByTipo: (tipo: string) => Promise<boolean>;
	getNode: (tipo: string) => Promise<{ properties?: unknown } | null>;
	dataframeDeletePolicyOf: (properties: unknown) => 'unlink' | 'delete_target';
	dataframeTargetsOf: (
		entries: readonly unknown[],
	) => { section_tipo: string; section_id: number }[];
	applyDataframeDeletePolicy: (
		policy: 'delete_target',
		targets: { section_tipo: string; section_id: number }[],
		userId: number,
		bulkId: number | null,
	) => Promise<void>;
	removeDataframeDataById: (
		table: string,
		sectionTipo: string,
		sectionId: number,
		componentTipo: string,
		itemIds: readonly number[],
		userId: number,
		bulkId: number | null,
	) => Promise<void>;
	dataframeEntryMatches: typeof dataframeEntryMatches;
	mergeCallerEntries: (
		fullSlot: Record<string, unknown>[],
		subset: Record<string, unknown>[],
		caller: NonNullable<SaveRequest['callerDataframe']>,
		componentTipo: string,
	) => Record<string, unknown>[] | null;
	allocateComponentItemIds: AdmissionPorts['allocateComponentItemIds'];
	validateRelationInsertsInOrder: DeltaPorts['validateRelationInsertsInOrder'];
	adoptStoredLocatorIds: DeltaPorts['adoptStoredLocatorIds'];
	linksWithType: DeltaPorts['linksWithType'];
	appendPortsFor: (
		context: AppendSaveContext,
	) => Pick<
		AppendPorts,
		| 'getImportAppendPolicy'
		| 'mergeAppend'
		| 'literalEqualityFamilyOf'
		| 'validateRelationAppendVerdicts'
	>;
}

/**
 * THE DATAFRAME CONSEQUENCE OF THE BATCH'S REMOVES — run ONLY after every
 * change of the batch applied and the component was written.
 */
export async function cascadeAppliedRemoves(
	input: {
		model: string;
		table: string;
		sectionTipo: string;
		sectionId: number;
		componentTipo: string;
		userId: number;
		removes: readonly AppliedRemove[];
		bulkId: number | null;
	},
	ports: Pick<
		FramePorts,
		| 'getNode'
		| 'dataframeDeletePolicyOf'
		| 'dataframeTargetsOf'
		| 'applyDataframeDeletePolicy'
		| 'removeDataframeDataById'
	>,
): Promise<void> {
	if (input.removes.length === 0) return;
	if (input.model === 'component_dataframe') {
		const policy = ports.dataframeDeletePolicyOf(
			(await ports.getNode(input.componentTipo))?.properties,
		);
		if (policy === 'unlink') return;
		const entries = input.removes.flatMap((remove) => remove.removedEntries);
		await ports.applyDataframeDeletePolicy(
			policy,
			ports.dataframeTargetsOf(entries),
			input.userId,
			input.bulkId,
		);
		return;
	}
	await ports.removeDataframeDataById(
		input.table,
		input.sectionTipo,
		input.sectionId,
		input.componentTipo,
		input.removes.map((remove) => Number(remove.targetId)),
		input.userId,
		input.bulkId,
	);
}

/** The batch's fixed facts, or the refusal a single slot save would answer. */
export interface FrameBatchSlot {
	model: string;
	table: string;
	main: string;
	idKeys: readonly number[];
	append: boolean;
}

interface FrameItemStep {
	/** The item's frames as this change leaves them; null = unchanged. */
	frames: Record<string, unknown>[] | null;
	outcome: AppendMergeResult | null;
	removes: AppliedRemove[];
}

/** The batch save's context, shared by every item. */
export interface FrameBatchContext {
	request: SaveRequest;
	batch: FrameBatchSlot;
	lane: SaveLane;
	resolveSiblingId: SiblingIdLookup;
	/** The save's one constraint reader: the cap is judged per item, its facts read once. */
	constraints: PickerConstraintReader;
}

/** The batch's shape law (before any lock). */
export async function frameBatchSlotOf(
	request: SaveRequest,
	ports: Pick<FramePorts, 'getModelByTipo' | 'getMatrixTableFromTipo' | 'getTranslatableByTipo'>,
): Promise<FrameBatchSlot> {
	const idKeys = request.frameBatch ?? [];
	const model = await ports.getModelByTipo(request.componentTipo);
	const table = await ports.getMatrixTableFromTipo(request.sectionTipo);
	const main = frameBatchMainOf(request, idKeys);
	const shaped =
		isFrameBatchSlot(model, table, main) &&
		!(await ports.getTranslatableByTipo(request.componentTipo)) &&
		frameBatchChangesShaped(request.changedData, idKeys);
	if (!shaped) throw appendRefusal(request, 'a frame batch is one set_data per item of one main');
	return { model, table, main, idKeys, append: isAppendImport(request) } as FrameBatchSlot;
}

function isFrameBatchSlot(
	model: string | null,
	table: string | null,
	main: string | undefined,
): boolean {
	return model === 'component_dataframe' && table !== null && main !== undefined;
}

function frameBatchMainOf(request: SaveRequest, idKeys: readonly number[]): string | undefined {
	const caller = request.callerDataframe ?? null;
	const pairing = dataframePairingOf({
		main_component_tipo: caller?.main_component_tipo,
		id_key: idKeys[0],
	});
	return pairing?.main_component_tipo;
}

function frameBatchChangesShaped(
	changes: readonly ChangedDataItem[],
	idKeys: readonly number[],
): boolean {
	if (changes.length !== idKeys.length || idKeys.length === 0) return false;
	if (changes.some((change) => change.action !== 'set_data')) return false;
	return idKeys.every((idKey) => Number.isInteger(idKey) && idKey >= 1);
}

/** One main item's change, judged against that item's own frames (`subset`). */
async function applyFrameItem(
	ctx: FrameBatchContext,
	subset: Record<string, unknown>[],
	index: number,
	change: ChangedDataItem,
	ports: FramePorts,
): Promise<FrameItemStep> {
	const { request, batch } = ctx;
	const idKey = batch.idKeys[index] as number;
	chargeChangeWeight(index, subset);
	const raw = Array.isArray(change.value) ? (change.value as unknown[]) : [];
	const settled = await settleFrameItem(ctx, subset, raw, idKey, ports);
	if (settled.items === null) {
		return { frames: null, outcome: settled.outcome, removes: [] };
	}
	const frames = ports.mergeCallerEntries(
		[],
		settled.items as Record<string, unknown>[],
		{ main_component_tipo: batch.main, id_key: idKey },
		request.componentTipo,
	);
	return { frames: frames ?? [], outcome: settled.outcome, removes: settled.removes };
}

async function settleFrameItem(
	ctx: FrameBatchContext,
	subset: unknown[],
	raw: unknown[],
	idKey: number,
	ports: FramePorts,
): Promise<{
	items: unknown[] | null;
	outcome: AppendMergeResult | null;
	removes: AppliedRemove[];
}> {
	const { request, batch, lane } = ctx;
	const pairing: DataframePairing = {
		frameTipo: request.componentTipo,
		mainComponentTipo: batch.main,
		idKey,
	};
	if (batch.append) {
		const context: AppendSaveContext = {
			request,
			model: batch.model,
			column: 'relation',
			lang: lane.effectiveLang,
			langSliced: lane.langSliced,
			translatable: lane.translatable,
			dataframePairing: pairing,
			resolveSiblingId: ctx.resolveSiblingId,
			constraints: ctx.constraints,
		};
		const outcome = await mergeAppendForSave(context, subset, raw, ports.appendPortsFor(context));
		const items = appendMergeChanged(subset, outcome) ? outcome.items : null;
		return { items, outcome, removes: [] };
	}
	const items = await replaceRelationItems(
		raw,
		subset,
		{
			componentTipo: request.componentTipo,
			model: batch.model,
			hostSectionTipo: request.sectionTipo,
			hostSectionId: request.sectionId,
			translatable: lane.translatable,
			lang: lane.effectiveLang,
			pairing,
			principal: request.principal,
			attributedUserId: request.userId,
			constraints: ctx.constraints,
		},
		ports,
	);
	return { items, outcome: null, removes: releasedByReplace(subset, items, true, new Set()) };
}

/** The batch's per-item outcomes folded into the result. */
export function attachFrameBatchOutcome(
	result: SaveResult,
	request: SaveRequest,
	outcomes: readonly (AppendMergeResult | null)[],
): void {
	if (!isAppendImport(request)) return;
	const verdicts: AppendItemVerdict[] = [];
	let skipped = 0;
	outcomes.forEach((outcome, index) => {
		if (outcome === null) return;
		const value = request.changedData[index]?.value;
		const count = Array.isArray(value) ? value.length : 0;
		verdicts.push(...appendVerdictsOf(outcome, count));
		skipped += outcome.skipped.filter((skip) => skip.reason === 'duplicate').length;
	});
	result.appendVerdicts = verdicts;
	result.appendSkipped = skipped;
}

/**
 * Every item of the batch, in order, on the working slot.
 *
 * LINEAR: the stored slot is split ONCE into each batch item's frames. Filtering
 * and re-merging the whole slot per item was O(items × slot) (the RCZ-004 class).
 * The written slot is what the item-by-item merge gave: every entry of an
 * unchanged item (or of no item of the batch) in its stored order, then each
 * changed item's frames, in the order the items last changed.
 */
export async function applyFrameItems(
	ctx: FrameBatchContext,
	stored: unknown[],
	changedData: readonly ChangedDataItem[],
	ports: FramePorts,
): Promise<{
	slot: unknown[];
	changed: boolean;
	outcomes: (AppendMergeResult | null)[];
	removes: AppliedRemove[];
}> {
	const itemOf = (entry: unknown) => framedItemOf(ctx, entry, ports.dataframeEntryMatches);
	const storedFrames = framesByItem(stored, itemOf);
	const changedFrames = new Map<number, Record<string, unknown>[]>();
	const outcomes: (AppendMergeResult | null)[] = [];
	const removes: AppliedRemove[] = [];
	for (const [index, change] of changedData.entries()) {
		const idKey = ctx.batch.idKeys[index] as number;
		const subset = changedFrames.get(idKey) ?? storedFrames.get(idKey) ?? [];
		const step = await applyFrameItem(ctx, subset, index, change, ports);
		if (step.frames !== null) {
			changedFrames.delete(idKey); // re-inserted last: the item's frames move to the end
			changedFrames.set(idKey, step.frames);
		}
		outcomes.push(step.outcome);
		removes.push(...step.removes);
	}
	const untouched = stored.filter((entry) => {
		const idKey = itemOf(entry);
		return idKey === null || !changedFrames.has(idKey);
	});
	// The changed frames' missing ids, once for the whole batch: an allocation per
	// main item rewrote the record row per item (RDA-039).
	const written = [...changedFrames.values()].flat();
	const { request } = ctx;
	await stampMissingItemIds(
		{
			table: ctx.batch.table,
			sectionTipo: request.sectionTipo,
			sectionId: request.sectionId,
			componentTipo: request.componentTipo,
		},
		written,
		ports.allocateComponentItemIds,
	);
	return {
		slot: [...untouched, ...written],
		changed: changedFrames.size > 0,
		outcomes,
		removes,
	};
}

/** The main item a slot entry frames for this batch, or null when it frames none of its main. */
function framedItemOf(
	ctx: FrameBatchContext,
	entry: unknown,
	matches: FramePorts['dataframeEntryMatches'],
): number | null {
	const frame = entry as { id_key?: number | string } | null;
	const idKey = Number(frame?.id_key);
	return matches(frame, ctx.batch.main, idKey, ctx.request.componentTipo) ? idKey : null;
}

/** The slot's entries of this batch's main, by the item they frame, in stored order. */
function framesByItem(
	stored: readonly unknown[],
	itemOf: (entry: unknown) => number | null,
): Map<number, Record<string, unknown>[]> {
	const byItem = new Map<number, Record<string, unknown>[]>();
	for (const entry of stored) {
		const idKey = itemOf(entry);
		if (idKey === null) continue;
		const frames = byItem.get(idKey) ?? [];
		frames.push(entry as Record<string, unknown>);
		byItem.set(idKey, frames);
	}
	return byItem;
}
