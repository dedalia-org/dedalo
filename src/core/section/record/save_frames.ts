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
import type { DataframePairing } from '../../concepts/subdatum.ts';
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
		targetId: number,
		userId: number,
		bulkId: number | null,
	) => Promise<void>;
	filterCallerEntries: AdmissionPorts['filterCallerEntries'];
	mergeCallerEntries: (
		fullSlot: Record<string, unknown>[],
		subset: Record<string, unknown>[],
		caller: NonNullable<SaveRequest['callerDataframe']>,
		componentTipo: string,
	) => Record<string, unknown>[] | null;
	allocateComponentItemId: AdmissionPorts['allocateComponentItemId'];
	validateRelationInsertsInOrder: DeltaPorts['validateRelationInsertsInOrder'];
	adoptStoredLocatorIds: DeltaPorts['adoptStoredLocatorIds'];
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
	for (const remove of input.removes) {
		await ports.removeDataframeDataById(
			input.table,
			input.sectionTipo,
			input.sectionId,
			input.componentTipo,
			Number(remove.targetId),
			input.userId,
			input.bulkId,
		);
	}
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
	slot: unknown[];
	changed: boolean;
	outcome: AppendMergeResult | null;
	removes: AppliedRemove[];
}

/** The batch save's context, shared by every item. */
export interface FrameBatchContext {
	request: SaveRequest;
	batch: FrameBatchSlot;
	lane: SaveLane;
	resolveSiblingId: SiblingIdLookup;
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

async function applyFrameItem(
	ctx: FrameBatchContext,
	slot: unknown[],
	index: number,
	change: ChangedDataItem,
	ports: FramePorts,
): Promise<FrameItemStep> {
	const { request, batch } = ctx;
	const idKey = batch.idKeys[index] as number;
	const caller = { main_component_tipo: batch.main, id_key: idKey };
	const subset = ports.filterCallerEntries(
		slot as Record<string, unknown>[],
		caller,
		request.componentTipo,
	);
	chargeChangeWeight(index, subset);
	const raw = Array.isArray(change.value) ? (change.value as unknown[]) : [];
	const settled = await settleFrameItem(ctx, subset, raw, idKey, ports);
	if (settled.items === null) {
		return { slot, changed: false, outcome: settled.outcome, removes: [] };
	}
	await stampMissingItemIds(
		{
			table: batch.table,
			sectionTipo: request.sectionTipo,
			sectionId: request.sectionId,
			componentTipo: request.componentTipo,
		},
		settled.items,
		ports.allocateComponentItemId,
	);
	const merged = ports.mergeCallerEntries(
		slot as Record<string, unknown>[],
		settled.items as Record<string, unknown>[],
		caller,
		request.componentTipo,
	);
	return { slot: merged ?? [], changed: true, outcome: settled.outcome, removes: settled.removes };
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
		},
		ports,
	);
	return { items, outcome: null, removes: releasedByReplace(subset, items, true, []) };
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

/** Every item of the batch, in order, on the working slot. */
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
	let slot = stored;
	let changed = false;
	const outcomes: (AppendMergeResult | null)[] = [];
	const removes: AppliedRemove[] = [];
	for (const [index, change] of changedData.entries()) {
		const step = await applyFrameItem(ctx, slot, index, change, ports);
		slot = step.slot;
		changed ||= step.changed;
		outcomes.push(step.outcome);
		removes.push(...step.removes);
	}
	return { slot, changed, outcomes, removes };
}
