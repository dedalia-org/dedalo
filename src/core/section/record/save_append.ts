/**
 * SAVE APPEND — pure DAG-leaf append-mode phase wiring
 * (`SaveRequest.appendImport`) binding the `append_merge.ts` engine to
 * `saveComponentData`, frame batches, and the verdict doors.
 *
 * Runtime imports stay strictly on `errors/dedalo_error.ts`; core-knot
 * collaborators are injected via `AppendPorts` so this module never joins
 * the lazy SCC knot.
 */

import type { ImportAppendPolicy } from '../../components/types.ts';
import type { DataframePairing } from '../../concepts/subdatum.ts';
import type { MatrixJsonbColumn } from '../../db/matrix.ts';
import { DedaloError } from '../../errors/dedalo_error.ts';
import type { PickerConstraintReader } from '../../relations/picker_constraint.ts';
import type {
	AppendMergeResult,
	literalEqualityFamilyOf,
	mergeAppend,
	RelationAppendValidator,
	resolveAppendedIdMap,
} from './append_merge.ts';
import type { AppendItemVerdict, SaveRequest, SaveResult } from './save_component.ts';

/** Injected core-knot collaborators for append-mode merging and backstop checks. */
export interface AppendPorts {
	getModelByTipo: (tipo: string) => Promise<string | null>;
	hasComponentModel: (model: string) => boolean;
	getImportAppendPolicy: (model: string) => ImportAppendPolicy;
	mergeAppend: typeof mergeAppend;
	literalEqualityFamilyOf: typeof literalEqualityFamilyOf;
	resolveAppendedIdMap: typeof resolveAppendedIdMap;
	validateRelationAppendVerdicts: RelationAppendValidator;
}

/**
 * The shared sibling item id of every lang-sliced position (`siblingIdsByPosition`).
 * It reads `items` ONCE and answers each position from that index: a caller with
 * many positions over the same items keeps the returned function.
 */
export type SiblingIdLookup = (
	items: readonly unknown[],
	skipLangs: readonly string[],
) => (position: number) => number | null;

/** What the append merge needs from the save it runs inside. */
export interface AppendSaveContext {
	request: SaveRequest;
	model: string;
	column: MatrixJsonbColumn;
	/** The effective data lang of the save. */
	lang: string;
	langSliced: boolean;
	translatable: boolean;
	dataframePairing: DataframePairing | null;
	resolveSiblingId: SiblingIdLookup;
	/** The save's one constraint reader (RelationInsertContext.constraints). */
	constraints: PickerConstraintReader;
}

/** Whether this save is an append-import save (either form of the flag). */
export function isAppendImport(request: SaveRequest): boolean {
	const flag: unknown = request.appendImport;
	return flag === true || (typeof flag === 'object' && flag !== null);
}

/** Typed `request.invalid_data` error for append refusals. */
export function appendRefusal(request: SaveRequest, why: string): DedaloError {
	return new DedaloError('request.invalid_data', {
		message: `saveComponentData: append refused for '${request.componentTipo}' — ${why}`,
		coordinates: {
			tipo: request.componentTipo,
			section_tipo: request.sectionTipo,
			section_id: request.sectionId,
		},
	});
}

/**
 * The BACKSTOP: an append save carries exactly one `set_data` change, on a
 * model whose descriptor policy is not `refuse`. Throws; no-op otherwise.
 */
export async function assertAppendImportRequest(
	request: SaveRequest,
	ports: Pick<AppendPorts, 'getModelByTipo' | 'hasComponentModel' | 'getImportAppendPolicy'>,
): Promise<void> {
	if (!isAppendImport(request)) return;
	const changes = request.changedData;
	const expected = request.frameBatch?.length ?? 1;
	if (changes.length !== expected || changes.some((change) => change.action !== 'set_data')) {
		throw appendRefusal(request, appendShapeSentence(expected));
	}
	const refusal = appendPolicyRefusal(await ports.getModelByTipo(request.componentTipo), ports);
	if (refusal !== null) throw appendRefusal(request, refusal);
}

function appendShapeSentence(expected: number): string {
	return expected === 1
		? 'an append save carries exactly one set_data change'
		: `a frame batch append carries exactly ${expected} set_data changes, one per item`;
}

function appendPolicyRefusal(
	model: string | null,
	ports: Pick<AppendPorts, 'hasComponentModel' | 'getImportAppendPolicy'>,
): string | null {
	if (model === null || !ports.hasComponentModel(model)) {
		return `no component descriptor for model '${String(model)}'`;
	}
	const policy = ports.getImportAppendPolicy(model);
	return typeof policy === 'object' ? policy.refuse : null;
}

/** The merge, bound to this save: policy, equality family, insert law. */
export function mergeAppendForSave(
	context: AppendSaveContext,
	stored: unknown[],
	incoming: unknown[],
	ports: Pick<
		AppendPorts,
		| 'getImportAppendPolicy'
		| 'mergeAppend'
		| 'literalEqualityFamilyOf'
		| 'validateRelationAppendVerdicts'
	>,
): Promise<AppendMergeResult> {
	const options = context.request.appendImport;
	return ports.mergeAppend({
		policy: ports.getImportAppendPolicy(context.model),
		family:
			context.column === 'relation' ? 'relation' : ports.literalEqualityFamilyOf(context.model),
		stored,
		incoming,
		lang: context.lang,
		langSliced: context.langSliced,
		preallocatedIds: typeof options === 'object' ? options.preallocatedIds : undefined,
		siblingIdAt: context.langSliced ? context.resolveSiblingId(stored, [context.lang]) : undefined,
		validateRelation: ports.validateRelationAppendVerdicts,
		componentTipo: context.request.componentTipo,
	});
}

/** Whether an append merge changed anything (by reference or id-map plan). */
export function appendMergeChanged(
	stored: readonly unknown[],
	outcome: AppendMergeResult,
): boolean {
	if (outcome.items.length !== stored.length) return true;
	if (outcome.items.some((item, index) => item !== stored[index])) return true;
	return outcome.idMapPlan.some((entry) => entry.target.kind === 'new');
}

/** One append `set_data` change: the merge, and — for a no-op — the finished result. */
export async function appendChangeStep(
	context: AppendSaveContext,
	stored: unknown[],
	incoming: unknown[],
	storedValue: unknown[],
	ports: Pick<
		AppendPorts,
		| 'getImportAppendPolicy'
		| 'mergeAppend'
		| 'literalEqualityFamilyOf'
		| 'resolveAppendedIdMap'
		| 'validateRelationAppendVerdicts'
	>,
): Promise<{ outcome: AppendMergeResult; noop: SaveResult | null }> {
	const outcome = await mergeAppendForSave(context, stored, incoming, ports);
	if (appendMergeChanged(stored, outcome)) return { outcome, noop: null };
	const noop: SaveResult = { ok: true, message: 'ok', data: storedValue };
	attachAppendOutcome(noop, outcome, incoming.length, ports.resolveAppendedIdMap);
	return { outcome, noop };
}

/** The append save's internal outputs — never on the wire. */
export function attachAppendOutcome(
	result: SaveResult,
	outcome: AppendMergeResult | null,
	incomingCount: number,
	resolveIdMap: typeof resolveAppendedIdMap,
): void {
	if (outcome === null) return;
	result.appendedIdMap = resolveIdMap(outcome.idMapPlan);
	result.appendSkipped = outcome.skipped.filter((skip) => skip.reason === 'duplicate').length;
	result.appendVerdicts = appendVerdictsOf(outcome, incomingCount);
}

/** Every incoming item's verdict (`count` incoming items): `added` unless skipped. */
export function appendVerdictsOf(outcome: AppendMergeResult, count: number): AppendItemVerdict[] {
	const verdicts: AppendItemVerdict[] = Array.from({ length: count }, () => 'added');
	for (const skip of outcome.skipped) verdicts[skip.index] = skip.reason;
	return verdicts;
}
