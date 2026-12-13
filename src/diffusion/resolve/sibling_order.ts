/**
 * map_parent_to_norder (PHP diffusion_fn :197-258): a record's 0-based position
 * among its parent's ORDERED children (the v6 norder column). Uses the shared
 * relations engine (getParents / getChildren) — the same sibling-order pipeline
 * the thesaurus tree renders with. No parent / not found → 0.
 *
 * MEMOIZED PER PARENT PER RUN (RCX-201). Each sibling of a publication used to
 * load its parent's WHOLE ordered child list again — and getChildren
 * sibling-orders in process, one record read per child when the section_map
 * declares a thesaurus order — so publishing a parent's n children cost n²
 * record reads. The ordered child keys are now loaded ONCE per parent per run,
 * held in the run's weight-bounded LocatorRunMemo (entries AND total keys are
 * bounded; an evicted parent is reloaded, never wrong), and a position is a
 * Map lookup. The position index of each ordered list lives on the SAME run
 * memo (SiblingOrderMemo.positions — keyed by the list's identity, dropped with
 * it), never in module state (review S2: module_state_tripwire).
 */

import type { MatrixRecord } from '../../core/db/matrix.ts';
import { type ChildLocator, getChildren } from '../../core/relations/children.ts';
import { getParents } from '../../core/relations/parent.ts';
import { LocatorRunMemo } from './locator_memo.ts';

/** The relations reads norder depends on (injectable for the gate). */
export interface SiblingOrderReads {
	parentsOf: (
		sectionId: number | string,
		sectionTipo: string,
	) => Promise<readonly { section_tipo?: unknown; section_id?: unknown }[]>;
	childrenOf: (
		sectionId: number | string,
		sectionTipo: string,
	) => Promise<readonly Pick<ChildLocator, 'section_tipo' | 'section_id'>[]>;
}

const ENGINE_READS: SiblingOrderReads = {
	parentsOf: (sectionId, sectionTipo) => getParents(sectionId, sectionTipo),
	childrenOf: (sectionId, sectionTipo) => getChildren(sectionId, sectionTipo),
};

const childKey = (sectionTipo: string, sectionId: number | string): string =>
	`${sectionTipo}|${Number(sectionId)}`;

/**
 * The run's norder memo: the ordered child keys per parent (the bounded
 * LocatorRunMemo) plus each list's position index, built once per list.
 * One per RunContext; a bare call gets a throwaway one.
 */
export class SiblingOrderMemo extends LocatorRunMemo<string> {
	readonly positions = new WeakMap<string[], Map<string, number>>();
}

/** First position per key of an ordered key list, built once per list (per run). */
function positionIndex(memo: SiblingOrderMemo, order: string[]): Map<string, number> {
	const positionsOf = memo.positions;
	let index = positionsOf.get(order);
	if (index === undefined) {
		index = new Map();
		for (let position = 0; position < order.length; position++) {
			const key = order[position] as string;
			if (!index.has(key)) index.set(key, position);
		}
		positionsOf.set(order, index);
	}
	return index;
}

/** The parent's ordered child keys: memo hit, else ONE engine read. */
async function orderedChildKeys(
	memo: SiblingOrderMemo,
	reads: SiblingOrderReads,
	parentTipo: string,
	parentId: number | string,
): Promise<string[]> {
	const memoKey = childKey(parentTipo, parentId);
	const cached = memo.get(memoKey);
	if (cached !== undefined) return cached;
	const children = await reads.childrenOf(parentId, parentTipo);
	const order = children.map((child) => childKey(child.section_tipo, child.section_id));
	memo.set(memoKey, order);
	return order;
}

/** `record`'s norder; `memo` is the run's (RunContext) — a bare call gets a throwaway one. */
export async function mapParentToNorder(
	record: MatrixRecord,
	memo: SiblingOrderMemo = new SiblingOrderMemo(),
	reads: SiblingOrderReads = ENGINE_READS,
): Promise<number> {
	const parents = await reads.parentsOf(record.section_id, record.section_tipo);
	const parent = parents.find(
		(locator) =>
			typeof locator?.section_tipo === 'string' &&
			locator.section_id !== undefined &&
			locator.section_id !== null,
	);
	if (parent === undefined) return 0;
	const order = await orderedChildKeys(
		memo,
		reads,
		parent.section_tipo as string,
		parent.section_id as number | string,
	);
	return positionIndex(memo, order).get(childKey(record.section_tipo, record.section_id)) ?? 0;
}
