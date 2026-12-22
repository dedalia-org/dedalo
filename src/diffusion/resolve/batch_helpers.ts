/**
 * Pure/leaf batch helpers for `processBatch` in `./resolver.ts`.
 * Acyclic DAG leaf: imports only core concept/security helpers (never `./resolver.ts`).
 */

import { canonicalizeStoredSectionId, isSectionId } from '../../core/concepts/section_id.ts';
import {
	type FrontierScope,
	frontierComponentAllowed,
	frontierRecordAllowed,
	noteFrontierRefusal,
} from '../../core/security/frontier_scope.ts';
import type { Principal } from '../../core/security/permissions.ts';
import type { RecordIR } from './record_ir.ts';

/** Mutable batch output accumulator assembled across one loaded id batch. */
interface BatchAccumulator<TRow, TGraph, TSkipped, TError> {
	outRecords: RecordIR[];
	outRows: TRow[];
	outGraphs: TGraph[];
	unpublishIds: (number | string)[];
	skipped: TSkipped[];
	errors: TError[];
}

/** Allocate empty accumulator arrays for one `processBatch` invocation. */
export function createBatchAccumulator<TRow, TGraph, TSkipped, TError>(): BatchAccumulator<
	TRow,
	TGraph,
	TSkipped,
	TError
> {
	return {
		outRecords: [],
		outRows: [],
		outGraphs: [],
		unpublishIds: [],
		skipped: [],
		errors: [],
	};
}

/** Canonicalize raw ids to local matrix addresses; non-addresses are returned separately. */
export function partitionAddressedBatchIds(sectionIds: readonly (number | string)[]): {
	addressedIds: (number | string)[];
	invalidIds: (number | string)[];
} {
	const addressedIds: (number | string)[] = [];
	const invalidIds: (number | string)[] = [];
	for (const rawId of sectionIds) {
		const address = canonicalizeStoredSectionId(rawId);
		if (isSectionId(address)) addressedIds.push(address);
		else invalidIds.push(rawId);
	}
	return { addressedIds, invalidIds };
}

/** Apply diffusion frontier ACL filtering for non-admin frontier batches. */
export async function filterFrontierVisibleIds(params: {
	addressedIds: readonly (number | string)[];
	viaFrontier: boolean;
	principal: Principal | undefined;
	sectionTipo: string;
	table: string;
	onRefused: (sectionId: number | string) => void;
}): Promise<(number | string)[]> {
	const { viaFrontier, principal, addressedIds, sectionTipo, table, onRefused } = params;
	if (!viaFrontier || principal === undefined || principal.isGlobalAdmin) {
		return [...addressedIds];
	}
	const scope: FrontierScope = {
		principal,
		surface: 'diffusion',
		door: 'diffusion.frontier',
	};
	const sectionReadable = await frontierComponentAllowed(scope, {
		sectionTipo,
		componentTipo: sectionTipo,
		table,
	});
	return collectAllowedFrontierIds(scope, sectionTipo, addressedIds, sectionReadable, onRefused);
}

async function collectAllowedFrontierIds(
	scope: FrontierScope,
	sectionTipo: string,
	addressedIds: readonly (number | string)[],
	sectionReadable: boolean,
	onRefused: (sectionId: number | string) => void,
): Promise<(number | string)[]> {
	const kept: (number | string)[] = [];
	for (const sectionId of addressedIds) {
		const allowed = sectionReadable && (await frontierRecordAllowed(scope, sectionTipo, sectionId));
		if (allowed) {
			kept.push(sectionId);
			continue;
		}
		noteFrontierRefusal(scope, {
			surface: 'diffusion',
			door: 'diffusion.frontier',
			sectionTipo,
			sectionId,
			key: sectionReadable ? 'record' : 'component',
		});
		onRefused(sectionId);
	}
	return kept;
}

/** Record an unpublish tombstone for a selected/queued id absent from matrix. */
export function pushUnpublishRecord<TRow, TGraph, TSkipped, TError>(
	state: BatchAccumulator<TRow, TGraph, TSkipped, TError>,
	sectionTipo: string,
	sectionId: number | string,
): void {
	state.unpublishIds.push(sectionId);
	state.outRecords.push({
		sectionTipo,
		sectionId,
		status: 'unpublish',
		fields: new Map(),
	});
}

/** Fold one resolved RDF record into the batch accumulator. */
export function applyRdfBatchRecord<TRow, TRawGraph, TSkipped, TError>(
	state: BatchAccumulator<TRow, { sectionId: number | string; graph: TRawGraph }, TSkipped, TError>,
	sectionId: number | string,
	processed: {
		record: RecordIR;
		graph: TRawGraph | null;
		skipped?: TSkipped;
		errors: readonly TError[];
	},
): void {
	state.outRecords.push(processed.record);
	if (processed.record.status === 'unpublish') state.unpublishIds.push(sectionId);
	if (processed.graph !== null) state.outGraphs.push({ sectionId, graph: processed.graph });
	if (processed.skipped !== undefined) state.skipped.push(processed.skipped);
	state.errors.push(...processed.errors);
}

/** Fold one resolved standard (tabular) record into the batch accumulator. */
export function applyStandardBatchRecord<TRow, TGraph, TSkipped, TError>(
	state: BatchAccumulator<TRow, TGraph, TSkipped, TError>,
	sectionId: number | string,
	processed: {
		record: RecordIR;
		rows: readonly TRow[];
		skipped?: TSkipped;
		errors: readonly TError[];
	},
): void {
	state.outRecords.push(processed.record);
	if (processed.record.status === 'unpublish') state.unpublishIds.push(sectionId);
	if (processed.skipped !== undefined) state.skipped.push(processed.skipped);
	state.outRows.push(...processed.rows);
	state.errors.push(...processed.errors);
}
