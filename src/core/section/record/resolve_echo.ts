import { isObjectLike } from '../../concepts/guards.ts';
/**
 * RESOLVE-ONLY relation save: the shared core of every save-shaped request that
 * must NOT persist.
 *
 * Two doors need exactly this behaviour, and they must not grow two copies of it:
 *
 *  - the SEARCH-MODE relation link (`source.section_id` = 'search_<n>', a
 *    client-minted synthetic id that addresses no matrix row — the picked
 *    locator is a search FILTER, never a persisted relation);
 *  - the TEMPORAL instance (`source.is_temporal`, a tool's throwaway editable
 *    clone — see ./temporal.ts and WC-059).
 *
 * Both hold the same contract: RESOLVE the picked set so the client can render
 * a real chip, ECHO it in the canonical DataItem shape, and write NOTHING. The
 * write path would materialize the host record (createSectionRecord) — on a
 * synthetic id it throws on the NaN, and on a temporal instance it clobbers
 * whatever real record the client's sentinel id happens to name.
 *
 * What is NOT shared is how each door computes its picked set: the search door
 * merges the client's current chips with the delta (below), while a temporal
 * portal may additionally have created a target record (add_new_element). So
 * this module owns the MERGE and the ECHO; the callers own the policy.
 */

import type { ApiResult } from '../../api/response.ts';
import { buildLocatorLookupKey } from '../../concepts/locator.ts';
import type { Rqo, RqoSource } from '../../concepts/rqo.ts';
import { canonicalizeStoredSectionId } from '../../concepts/section_id.ts';
import { ok } from '../../errors/convert.ts';
import type { ApiNotice } from '../../errors/index.ts';
import { specOf } from '../../errors/registry.ts';
import { buildDataItem, type DataItem } from '../../resolve/component_data.ts';
import type { Principal } from '../../security/permissions.ts';
import { currentRequestContext } from '../../security/request_context.ts';
import { isSaveAction, type SaveAction } from './change_items.ts';
import type { ChangedDataItem } from './save_component.ts';

type Chip = Record<string, unknown>;

/**
 * The picked set while a delta is applied to it: the chips in order, addressed
 * by item id and by target pair. Every operation costs what it touches, never a
 * scan of the set (RCY-012: O(chips + changes) on a client array).
 */
class ChipSet {
	/** A removed chip leaves a hole, so the positions in the two maps stay true. */
	private slots: (Chip | null)[] = [];
	private held = 0;
	private readonly byId = new Map<string, Set<number>>();
	private readonly byKey = new Map<string, Set<number>>();

	constructor(chips: readonly Chip[]) {
		for (const chip of chips) this.append(chip);
	}

	list(): Chip[] {
		return this.slots.filter((chip) => chip !== null);
	}

	clear(): void {
		this.slots = [];
		this.held = 0;
		this.byId.clear();
		this.byKey.clear();
	}

	/** Add a chip unless its target is already picked (the locator law, S2-04/DEC-21). */
	insert(chip: Chip): void {
		if (!this.byKey.has(chipKey(chip))) this.append(chip);
	}

	removeById(id: unknown): void {
		for (const position of [...(this.byId.get(String(id)) ?? [])]) this.unset(position);
	}

	/**
	 * The position of the first item `id`. A single-value set of one answers its
	 * only item whatever `id` says: a search filter's ids are positions its echo
	 * re-stamps, not stored addresses, so a stale one must not add a second value.
	 */
	positionOf(id: unknown, singleValue: boolean): number | null {
		const named = firstPosition(this.byId.get(String(id)));
		if (named !== null || !singleValue || this.held !== 1) return named;
		return firstPosition(this.byKey.values().next().value);
	}

	/** Replace the chip at `position`, keeping its id; no change when another chip holds the target. */
	replace(position: number, chip: Chip): void {
		const holders = this.byKey.get(chipKey(chip));
		if (holders !== undefined && !holders.has(position)) return;
		const id = this.slots[position]?.id;
		this.unset(position);
		this.set(position, id === undefined ? chip : { ...chip, id });
	}

	append(chip: Chip): void {
		this.set(this.slots.length, chip);
	}

	private set(position: number, chip: Chip): void {
		this.slots[position] = chip;
		this.held++;
		if (hasId(chip)) addPosition(this.byId, String(chip.id), position);
		addPosition(this.byKey, chipKey(chip), position);
	}

	private unset(position: number): void {
		const chip = this.slots[position];
		if (chip === null || chip === undefined) return;
		this.slots[position] = null;
		this.held--;
		dropPosition(this.byId, String(chip.id), position);
		dropPosition(this.byKey, chipKey(chip), position);
	}
}

function hasId(chip: Chip): boolean {
	return chip.id !== undefined && chip.id !== null && chip.id !== '';
}

function firstPosition(positions: ReadonlySet<number> | undefined): number | null {
	return positions?.values().next().value ?? null;
}

function addPosition(index: Map<string, Set<number>>, key: string, position: number): void {
	const positions = index.get(key);
	if (positions === undefined) index.set(key, new Set([position]));
	else positions.add(position);
}

function dropPosition(index: Map<string, Set<number>>, key: string, position: number): void {
	const positions = index.get(key);
	positions?.delete(position);
	if (positions?.size === 0) index.delete(key);
}

type ChipChange = (chips: ChipSet, change: ChangedDataItem, monovalue: boolean) => void;

/** `update`: the item it names (its own id, else its value's) is replaced, or the value is added. */
const updateChip: ChipChange = (chips, change, monovalue) => {
	if (!isObjectLike(change.value)) return;
	const position = chips.positionOf(change.id ?? change.value.id, monovalue);
	if (position === null) chips.insert(change.value);
	else chips.replace(position, change.value);
};

/** `insert`: a single-value model holds one item, so its insert replaces the set. */
const insertChip: ChipChange = (chips, change, monovalue) => {
	if (!isObjectLike(change.value)) return;
	if (monovalue) chips.clear();
	chips.insert(change.value);
};

/** `set_data`: the set AS SENT, like the persisted replace; the insert law judges it after. */
const replaceChips: ChipChange = (chips, change) => {
	chips.clear();
	const values = Array.isArray(change.value) ? change.value : [];
	for (const value of values.filter(isObjectLike)) chips.append(value);
};

/**
 * What each action does to the picked set: the persisted door's meaning
 * (save_delta.ts ACTION_HANDLERS), exhaustive over the actions a save applies.
 * `add_new_element` is the temporal door's own write, after the merge; a reorder
 * reaches no resolve-only door (the temporal door refuses it, and a search
 * filter has no order), so the set stands.
 */
const CHIP_CHANGES: Readonly<Record<SaveAction, ChipChange | null>> = {
	insert: insertChip,
	update: updateChip,
	set_data: replaceChips,
	remove: (chips, change) => {
		if (change.id !== undefined && change.id !== null) chips.removeById(change.id);
	},
	// The EXPLICIT wipe empties the BASE, not just the client's page: on a durable
	// temporal instance the base is the scratch row.
	clear: (chips) => chips.clear(),
	add_new_element: null,
	sort_data: null,
	sort_by_column: null,
};

/**
 * Reconcile the CURRENT chips with the delta the client sent (PHP has no twin:
 * its save persisted and re-read), change by change, in order.
 *
 * The client ships `clone(self.data)`, its current entries, PLUS the delta. The
 * echo becomes the client's next `self.data` verbatim, so an action skipped here
 * is an edit lost: a select or a radio button sends every choice as an `update`,
 * and while this applied only insert, remove and clear, the second choice of an
 * import form answered 200 and kept the first (RDA-046).
 *
 * The base may ALREADY hold the delta (the client applies it before it saves):
 * every action gives the same set applied to either state.
 *
 * `monovalue`: the component's model holds one item (isMonovalueModel).
 */
export function mergeRelationChips(
	currentChips: Record<string, unknown>[],
	changedData: ChangedDataItem[],
	monovalue: boolean,
): Record<string, unknown>[] {
	const chips = new ChipSet(currentChips);
	for (const change of changedData) {
		if (isSaveAction(change.action)) CHIP_CHANGES[change.action]?.(chips, change, monovalue);
	}
	return chips.list();
}

/** A chip's membership key over the target pair (isLocatorInArray's key). */
function chipKey(chip: Record<string, unknown>): string {
	return buildLocatorLookupKey(chip as never, CHIP_KEY_PROPERTIES);
}

const CHIP_KEY_PROPERTIES = ['section_tipo', 'section_id'] as const;

/** Read the client's current chips out of the save payload (entries, or value). */
export function currentChipsFromPayload(payload: {
	entries?: unknown;
	value?: unknown;
}): Record<string, unknown>[] {
	const raw = Array.isArray(payload.entries)
		? (payload.entries as Record<string, unknown>[])
		: Array.isArray(payload.value)
			? (payload.value as Record<string, unknown>[])
			: [];
	return raw.filter(isObjectLike);
}

/**
 * One page with the whole set. The client's link_record duplicate-check reads pagination.total
 * and requires it to exceed the pre-insert count (component_portal.js:1063).
 */
function wholeSetPagination(total: number): { total: number; limit: number; offset: number } {
	return { total, limit: total, offset: 0 };
}

/**
 * The picked locators as the component's data item, unresolved. Canonical emission
 * (WC-2026-08-10-section-id-int-canonical): a record address goes out as an INT; an external
 * remote id ('001338683', 'Q42') and a synthetic token survive VERBATIM — which is exactly what
 * canonicalizeStoredSectionId does, and why the blanket String() cast (PHP class.locator.php
 * set_section_id) is gone rather than inverted into a blanket Number().
 */
export function pickedDataItem(
	source: RqoSource,
	picked: readonly Record<string, unknown>[],
	mode: string,
): DataItem {
	const item = buildDataItem(
		source.tipo as string,
		source.section_tipo as string,
		source.section_id ?? null,
		mode,
		source.lang ?? 'lg-nolan',
		picked.map((locator) =>
			locator.section_id !== undefined && locator.section_id !== null
				? { ...locator, section_id: canonicalizeStoredSectionId(locator.section_id) }
				: locator,
		),
	);
	return Object.assign(item, { pagination: wholeSetPagination(picked.length) });
}

/** The notice of a save that was stored and could not be read back (RDA-659, both save doors). */
export function savedAnswerIncompleteNotice(): ApiNotice {
	const code = 'record.saved_answer_incomplete';
	const { label_key, retryable } = specOf(code);
	return { code, label_key, retryable };
}

/**
 * Resolve a picked locator set into the response the client's relation widget
 * expects — chips with labels, plus the context — WITHOUT writing anything.
 *
 * `mode` is stamped on the fallback DataItem only (the resolved main item keeps
 * whatever resolveSearchData emitted): 'search' for the search door, 'edit' for
 * a temporal clone. `keepItemIds`: the echo carries the ids the items hold (a staged
 * set, whose stored row addresses them); without it they are positions, 1..n.
 */
export async function resolveRelationEcho(options: {
	rqo: Rqo;
	principal: Principal;
	picked: Record<string, unknown>[];
	mode: string;
	keepItemIds?: boolean;
}): Promise<ApiResult> {
	const { rqo, principal, mode, keepItemIds = false } = options;
	const source = rqo.source ?? {};
	// Strip the echo-only stamps — resolveSearchData stamps the ids it emits.
	const picked = options.picked.map(({ id, paginated_key: _paginatedKey, ...locator }) =>
		keepItemIds ? { ...locator, id } : locator,
	);
	const resolveRqo = {
		...rqo,
		source: { ...source, action: 'resolve_data', value: picked },
	} as typeof rqo;
	const { resolveSearchDataEmission, buildGetDataContext } = await import('../read.ts');
	// The EMISSION variant: its notices (a record cycle, a depth-bound stop, a
	// refused deep 'self') ride this envelope exactly as resolve_data's do.
	const produced = await resolveSearchDataEmission(resolveRqo, principal, { keepItemIds });
	const { items: resolved, nodes } = produced;
	// resolveSearchData emits the main item with a NULL record identity
	// (synthetic record — read.ts expandPortal stamp), so match by tipo only and
	// RE-STAMP the caller's id: the client picks its item by comparing the
	// stringified record id against its own (component_common.js:400).
	// The resolved entries carry the canonical locator form. The old law here
	// ("echo the string cast or the @> containment misses every string-stored
	// locator") is REPEALED by WC-2026-08-10-section-id-int-canonical: search
	// probes now try BOTH typed forms (search/containment.ts), so the echo is
	// free to carry the canonical int and no longer has to pin the wire to the
	// storage type of the moment.
	let mainItem = resolved.find(
		(item) =>
			(item as { tipo?: string }).tipo === source.tipo &&
			(item as { section_tipo?: string }).section_tipo === source.section_tipo,
	);
	if (mainItem !== undefined) {
		(mainItem as { section_id?: unknown }).section_id = source.section_id;
	} else {
		mainItem = pickedDataItem(source, picked, mode);
		resolved.unshift(mainItem);
	}
	(mainItem as { pagination?: unknown }).pagination = wholeSetPagination(picked.length);
	// The context is serialised from the SAME nodes the data was emitted from
	// (section/node_contexts.ts); `resolved` IS produced.items (a synthesized
	// main item was unshifted into it above and has no node — the main entry
	// comes from produced.mainNode, never from an item).
	const context = await buildGetDataContext(resolveRqo, produced, principal);
	// Read AFTER the context build: its main node may resolve in the caller's
	// mode into the SAME registry (getDataMainNodeFor), and a notice that
	// resolution adds rides this envelope too (read_facade reads them there).
	const notices = nodes.responseNotices();
	return {
		status: 200,
		body: ok(
			{ context, data: resolved },
			{ requestId: currentRequestContext()?.requestId ?? '', notices },
		),
	};
}
