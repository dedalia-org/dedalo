/**
 * THE DECLARED MERGE OF TWO LINK FIELDS (move_tld, `"perform": [..., "merge_links"]`).
 *
 * Two fields may be ONE field in the new model. A definition file says so on each of their
 * entries; a record holding both then keeps both lists under the one tipo. Nothing is
 * inferred: without the declaration, or when a value is no list of links, the file is
 * refused as ever (collisions.ts judges both, by the same rules, before any write).
 *
 * THE LAW, for the list already under the target (`own`) and the one arriving:
 *  - order: `own` first, then the arriving list — over a file, the order of its entries;
 *  - a link `own` already has is not added again;
 *  - item ids: each list counted from 1, so an arriving id that `own` uses is replaced by a
 *    new one, past every id and both counters. What names the item follows: its frames
 *    (`id_key` with `main_component_tipo`) and the `meta` counter. A FRAME'S key counts as
 *    used even when its item is not there (saved before it, or left behind), so no frame
 *    ends on the other list's item. The frames of a link not added go to the one it equals;
 *  - `relation_search` is the union of both.
 *
 * A PARENT link (dd47) is not merged: the record's order among its siblings is paired to
 * the link's item id from a component that does not name its main, so it cannot follow.
 *
 * A whole-record snapshot holds the same columns and takes the same law. A field's own
 * history rows keep their values as written; {@link withoutFramesOf} says what they lose.
 */

import { isJsonObject } from '../../concepts/guards.ts';
import {
	compareLocators,
	type Locator,
	LocatorAddressSet,
	locatorAddressKey,
} from '../../concepts/locator.ts';
import { dataframeEntryKey } from '../../concepts/subdatum.ts';
import { RELATION_TYPE_PARENT } from '../../ontology/ontology_tipos.ts';

type Node = Record<string, unknown>;

/** The `perform` value that declares the merge. */
export const MERGE_LINKS = 'merge_links';

/** The columns the merge reads and writes together. */
export const MERGED_COLUMNS = ['relation', 'relation_search', 'meta'] as const;

/** The jsonpath of an item that forbids the merge ({@link isMergeableLink}, for SQL). */
export const UNMERGEABLE_ITEM_PATH = `$[*] ? (!exists(@.section_tipo) || !exists(@.section_id) || @.type == "${RELATION_TYPE_PARENT}")`;

/** One merge: what `oldTipo` holds joins what `newTipo` holds. */
export interface LinkMerge {
	oldTipo: string;
	newTipo: string;
}

function isMergeableLink(item: unknown): item is Node {
	return (
		isJsonObject(item) &&
		item.section_tipo !== undefined &&
		item.section_id !== undefined &&
		item.type !== RELATION_TYPE_PARENT
	);
}

/** A stored value as links; empty for nothing; null when it is no list of links. */
function linksOf(value: unknown): Node[] | null {
	if (value === undefined || value === null) return [];
	return Array.isArray(value) && value.every(isMergeableLink) ? value : null;
}

/** An id as its number, or null when it names no item. */
function idNumber(id: unknown): number | null {
	const number = typeof id === 'string' && id !== '' ? Number(id) : id;
	return typeof number === 'number' && Number.isFinite(number) ? number : null;
}

function isFrameOf(entry: unknown, main: string): entry is Node {
	return isJsonObject(entry) && entry.main_component_tipo === main;
}

function pairedId(frame: Node): number | null {
	return idNumber(frame.id_key ?? frame.section_id_key);
}

/** Every item id a field uses on the record: its items' and its frames'. */
function usedIds(relation: Node, links: readonly Node[], tipo: string): Set<number> {
	const frames = Object.values(relation)
		.flatMap((entries) => (Array.isArray(entries) ? entries : []))
		.filter((entry): entry is Node => isFrameOf(entry, tipo));
	const ids = [...links.map((link) => idNumber(link.id)), ...frames.map(pairedId)];
	return new Set(ids.filter((id): id is number => id !== null));
}

function itemCounter(meta: Node, tipo: string): number {
	const counter = meta[tipo];
	const first: unknown = Array.isArray(counter) ? counter[0] : null;
	return isJsonObject(first) ? (idNumber(first.count) ?? 0) : 0;
}

/** The ids of the arriving list after the merge. */
class ArrivingIds {
	readonly #after = new Map<number, number>();

	constructor(
		readonly own: ReadonlySet<number>,
		/** The highest id in use or ever counted. */
		public last: number,
	) {}

	/** The id an arriving item (or its frame) has now: its own unless the other list uses it. */
	of(id: number): number {
		const known = this.#after.get(id);
		if (known !== undefined) return known;
		if (this.own.has(id)) this.last += 1;
		const after = this.own.has(id) ? this.last : id;
		this.#after.set(id, after);
		return after;
	}

	/** The item is the same link as one `own` has. */
	same(id: number, ownId: number): void {
		this.#after.set(id, ownId);
	}
}

/** The places of `own`'s links, by the record each one names. */
function placesByAddress(own: readonly Node[]): Map<string | null, number[]> {
	const places = new Map<string | null, number[]>();
	for (const [at, link] of own.entries()) {
		const address = locatorAddressKey(link);
		places.set(address, [...(places.get(address) ?? []), at]);
	}
	return places;
}

/** Equal links: every property but the item's id and the field that holds it. */
function sameLink(one: Node, other: Node): boolean {
	return compareLocators(one as Locator, other as Locator, [], ['id', 'from_component_tipo']);
}

/** `own`, then every arriving link it does not have. */
function joinedLinks(own: readonly Node[], arriving: readonly Node[], ids: ArrivingIds): Node[] {
	const joined = [...own];
	const places = placesByAddress(own);
	for (const item of arriving) {
		const id = idNumber(item.id);
		const near = places.get(locatorAddressKey(item)) ?? [];
		const twin = near.find((at) => sameLink(own[at] as Node, item));
		if (twin === undefined) joined.push(id === null ? item : { ...item, id: ids.of(id) });
		else if (id !== null) joined[twin] = twinWithId(joined[twin] as Node, id, ids);
	}
	return joined;
}

/** The kept link of two equal ones: the dropped one's frames find it by its id. */
function twinWithId(kept: Node, droppedId: number, ids: ArrivingIds): Node {
	const keptId = idNumber(kept.id);
	if (keptId === null) return { ...kept, id: ids.of(droppedId) };
	ids.same(droppedId, keptId);
	return kept;
}

/** A frame of the arriving field, on the merged one. */
function movedFrame(frame: Node, newTipo: string, ids: ArrivingIds): Node {
	const paired = pairedId(frame);
	const moved: Node = { ...frame, main_component_tipo: newTipo };
	if (paired !== null) moved[frame.id_key == null ? 'section_id_key' : 'id_key'] = ids.of(paired);
	return moved;
}

/** A frame's identity, its legacy pairing key included. */
function frameKey(frame: Node): string {
	return dataframeEntryKey({ ...frame, id_key: pairedId(frame) });
}

/** One slot with the arriving field's frames on the merged one, none stored twice. */
function movedFrames(entries: unknown, move: LinkMerge, ids: ArrivingIds): unknown {
	if (!Array.isArray(entries) || !entries.some((entry) => isFrameOf(entry, move.oldTipo)))
		return entries;
	const held = new Set(
		entries.filter((entry): entry is Node => isFrameOf(entry, move.newTipo)).map(frameKey),
	);
	return entries.flatMap((entry) => {
		if (!isFrameOf(entry, move.oldTipo)) return [entry];
		const moved = movedFrame(entry, move.newTipo, ids);
		const key = frameKey(moved);
		if (held.has(key)) return [];
		held.add(key);
		return [moved];
	});
}

function without(columns: Node, key: string): Node {
	return Object.fromEntries(Object.entries(columns).filter(([one]) => one !== key));
}

/** The union of two search indexes, or `search` itself when it does not hold both. */
function joinedSearch(search: unknown, { oldTipo, newTipo }: LinkMerge): unknown {
	if (!isJsonObject(search)) return search;
	const own = search[newTipo];
	const arriving = search[oldTipo];
	if (!Array.isArray(own) || !Array.isArray(arriving)) return search;
	const held = new LocatorAddressSet(own);
	const added = arriving.filter((entry) => !held.has(entry));
	return { ...without(search, oldTipo), [newTipo]: [...own, ...added] };
}

/** What the two fields hold on one record. */
interface MergeSides {
	own: Node[];
	arriving: Node[];
	ownIds: Set<number>;
	arrivingIds: Set<number>;
}

/** Both sides, or null when there are not two lists to make one of. */
function mergeSides(relation: Node, { oldTipo, newTipo }: LinkMerge): MergeSides | null {
	const own = linksOf(relation[newTipo]);
	const arriving = linksOf(relation[oldTipo]);
	if (own === null || arriving === null) return null;
	const ownIds = usedIds(relation, own, newTipo);
	const arrivingIds = usedIds(relation, arriving, oldTipo);
	const holds = (links: Node[], ids: Set<number>): boolean => links.length > 0 || ids.size > 0;
	return holds(own, ownIds) && holds(arriving, arrivingIds)
		? { own, arriving, ownIds, arrivingIds }
		: null;
}

/**
 * A record's columns (or a snapshot's) with the two link fields made one; the same object
 * when it does not hold both. The arriving tipo stays named inside the links it brought
 * (`from_component_tipo`): the entry's own rename, which runs next, is what renames it.
 */
export function mergeLinkColumns(columns: Node, move: LinkMerge): Node {
	const { oldTipo, newTipo } = move;
	const relation = isJsonObject(columns.relation) ? columns.relation : {};
	const sides = mergeSides(relation, move);
	if (sides === null) return columns;
	const meta = isJsonObject(columns.meta) ? columns.meta : {};
	const counters = [itemCounter(meta, newTipo), itemCounter(meta, oldTipo)];
	const last = Math.max(...counters, ...sides.ownIds, ...sides.arrivingIds);
	const ids = new ArrivingIds(sides.ownIds, last);
	const links = joinedLinks(sides.own, sides.arriving, ids);
	const slots = Object.entries(without(relation, oldTipo)).map(([key, entries]) => [
		key,
		movedFrames(entries, move, ids),
	]);
	return {
		...columns,
		relation: { ...Object.fromEntries(slots), [newTipo]: links },
		relation_search: joinedSearch(columns.relation_search, move),
		meta: { ...without(meta, oldTipo), [newTipo]: [{ count: ids.last }] },
	};
}

/**
 * One history row of a merged field, without the OTHER field's frames. A row records every
 * frame of a slot two fields share, and a restore reads only its own field's — told apart
 * by the name that both now have. The other field's own rows record them.
 */
export function withoutFramesOf(data: unknown, otherTipo: string): unknown {
	return Array.isArray(data) ? data.filter((entry) => !isFrameOf(entry, otherTipo)) : data;
}
