/**
 * SAVE DELTA — pure DAG-leaf change-loop execution, action dispatch, item
 * gates, date `time` calculation, release accounting, literal collapse, and
 * parent-link checks for `saveComponentData`.
 *
 * Runtime imports stay strictly on acyclic leaf modules (`concepts/*`,
 * `media/file_date.ts`, `errors/dedalo_error.ts`, `security/request_context.ts`,
 * `./save_admission.ts`, `./save_append.ts`); core-knot collaborators are
 * injected via `DeltaPorts` so this module never joins the lazy SCC knot.
 */

import { isObjectLike } from '../../concepts/guards.ts';
import { adoptStoredItemIds, pairWithTranslations } from '../../concepts/item_value.ts';
import { isOtherLangItem } from '../../concepts/lang_region.ts';
import { noLongerLinked } from '../../concepts/locator.ts';
import { DedaloError } from '../../errors/dedalo_error.ts';
import { addTimeToDateItem } from '../../media/file_date.ts';
import type { assertAddedParentLinksAllowed } from '../../relations/parent_link_rule.ts';
import type {
	adoptStoredLocatorIds,
	applySortByColumn,
	applySortData,
	assertNoDeclaredOrder,
	assertSortDataKeys,
	linksWithType,
	RelationInsertContext,
	SortByColumnChange,
	SortDataChange,
	validateRelationInsert,
	validateRelationInsertsInOrder,
} from '../../relations/save.ts';
import { isSaveAction, type SaveAction } from './change_items.ts';
import type { applyItemGate } from './item_gates.ts';
import type { assertItemLaneTargets, isItemLaneKey, untaggedScope } from './item_lanes.ts';
import { type AppliedRemove, chargeChangeWeight, type SaveUnit } from './save_admission.ts';
import {
	type AppendPorts,
	type AppendSaveContext,
	appendChangeStep,
	isAppendImport,
	type SiblingIdLookup,
} from './save_append.ts';
import type { ChangedDataItem, SaveResult } from './save_component.ts';

/** Injected core-knot collaborators for change-loop execution and settlement. */
export interface DeltaPorts {
	isMonovalueModel: (model: string) => boolean;
	isItemLaneKey: typeof isItemLaneKey;
	isEmptyComponentData: (model: string, items: readonly unknown[]) => boolean;
	isImageIdSibling: (sectionTipo: string, componentTipo: string) => Promise<boolean>;
	componentDeclaresOrder: (componentTipo: string, sectionTipo: string) => Promise<boolean>;
	assertAddedParentLinksAllowed: typeof assertAddedParentLinksAllowed;
	adoptStoredLocatorIds: typeof adoptStoredLocatorIds;
	linksWithType: typeof linksWithType;
	applyAddNewElementStep: (
		unit: SaveUnit,
		change: ChangedDataItem,
	) => Promise<{ items: unknown[]; sectionId: number } | null>;
	applySortByColumn: typeof applySortByColumn;
	applySortData: typeof applySortData;
	assertNoDeclaredOrder: typeof assertNoDeclaredOrder;
	assertSortDataKeys: typeof assertSortDataKeys;
	validateRelationInsert: typeof validateRelationInsert;
	validateRelationInsertsInOrder: typeof validateRelationInsertsInOrder;
	applyItemGate: typeof applyItemGate;
	assertItemLaneTargets: typeof assertItemLaneTargets;
	untaggedScope: typeof untaggedScope;
	applyUpdate: (
		items: unknown[],
		change: ChangedDataItem,
		sliceLang: string | null,
		monovalue: boolean,
		itemLane: boolean,
	) => unknown[];
	resolveSiblingId: SiblingIdLookup;
	appendPortsFor: (
		context: AppendSaveContext,
	) => Pick<
		AppendPorts,
		| 'getImportAppendPolicy'
		| 'mergeAppend'
		| 'literalEqualityFamilyOf'
		| 'resolveAppendedIdMap'
		| 'validateRelationAppendVerdicts'
	>;
}

/** The result of applying one change in the batch loop. */
type StepOutcome = SaveResult | null;

/** The item ids an all-empty literal collapse releases (T2-SL-4). */
function releasedByCollapse(
	storedItems: readonly unknown[],
	alreadyReleased: ReadonlySet<string>,
): AppliedRemove[] {
	const seen = new Set<string>();
	const released: AppliedRemove[] = [];
	for (const item of storedItems) {
		const id = (item as { id?: unknown } | null)?.id;
		if (!isReleaseableId(id) || seen.has(String(id)) || alreadyReleased.has(String(id))) continue;
		seen.add(String(id));
		released.push({ targetId: id, removedEntries: [] });
	}
	return released;
}

function isReleaseableId(id: unknown): id is number | string {
	return (typeof id === 'number' || typeof id === 'string') && id !== '';
}

/** What the batch has released so far: each release, and its ids as one growing Set. */
type ReleaseLedger = Pick<SaveUnit, 'appliedRemoves' | 'releasedIds'>;

/**
 * THE ONE DOOR a release enters by. The id Set grows with the list, so a change
 * pays for its OWN before and after only; rebuilt per change it cost
 * changes × everything released so far, which the budget never saw (RDA-865).
 */
function recordReleases(ledger: ReleaseLedger, releases: readonly AppliedRemove[]): void {
	for (const release of releases) {
		ledger.appliedRemoves.push(release);
		ledger.releasedIds.add(String(release.targetId));
	}
}

/** THE ONE RELEASE RULE's door (RCZ-092): a slot is not a main. */
function releasedFromMain(
	model: string,
	before: readonly unknown[],
	after: readonly unknown[],
	alreadyReleased: ReadonlySet<string>,
): AppliedRemove[] {
	if (model === 'component_dataframe') return [];
	return releasedByReplace(before, after, false, alreadyReleased);
}

/** What a replace (`set_data` / `clear`) releases (RCX-308). A slot ignores `alreadyReleased`. */
export function releasedByReplace(
	before: readonly unknown[],
	after: readonly unknown[],
	isSlot: boolean,
	alreadyReleased: ReadonlySet<string>,
): AppliedRemove[] {
	if (isSlot) {
		const unlinked = noLongerLinked(before.filter(isObjectLike), after);
		return unlinked.length === 0 ? [] : [{ targetId: 'replace', removedEntries: unlinked }];
	}
	const kept = new Set(after.map(itemIdKey).filter((key) => key !== null));
	return releasedByCollapse(
		before.filter((item) => {
			const key = itemIdKey(item);
			return key !== null && !kept.has(key);
		}),
		alreadyReleased,
	);
}

/**
 * What the batch REALLY released, judged on the value it leaves: each change records
 * what IT dropped, and a later change of the same batch may put that back (a clear
 * then a set_data, an insert under the same id). An item whose id lives in `final`
 * keeps its frames; a frame target another entry of `final` still links keeps its data.
 */
export function settledReleases(
	model: string,
	releases: readonly AppliedRemove[],
	final: readonly unknown[],
): AppliedRemove[] {
	if (releases.length === 0) return [];
	if (model !== 'component_dataframe') {
		const alive = new Set(final.map(itemIdKey));
		return releases.filter((release) => !alive.has(itemIdKey({ id: release.targetId })));
	}
	return releases.map((release) => ({
		...release,
		removedEntries: noLongerLinked(release.removedEntries, final),
	}));
}

function itemIdKey(item: unknown): string | null {
	const id = (item as { id?: unknown } | null)?.id;
	if (typeof id === 'number') return String(id);
	if (typeof id === 'string' && id !== '') return String(Number(id) || id);
	return null;
}

function resolveRemoveTargetId(
	change: { id?: number | string | null },
	coordinates: { tipo: string; section_tipo: string; section_id: number },
): number | string {
	const raw = change.id ?? null;
	const targetId = typeof raw === 'string' && /^\d+$/.test(raw) ? Number.parseInt(raw, 10) : raw;
	if (targetId === null || targetId === '') {
		throw new DedaloError('record.remove_without_id', {
			message: "saveComponentData: a 'remove' must name the item id it removes",
			publicMessage: "a 'remove' must name the item id it removes",
			coordinates,
		});
	}
	return targetId;
}

function hasItemId(item: unknown, targetId: number | string): boolean {
	const itemId = (item as { id?: number | string } | null)?.id;
	const normalized =
		typeof itemId === 'string' && /^\d+$/.test(itemId) ? Number.parseInt(itemId, 10) : itemId;
	return normalized === targetId;
}

/** `items` split in ONE pass into what a remove of `targetId` keeps and what it removes. */
function splitByItemId(
	items: readonly unknown[],
	targetId: number | string,
): { kept: unknown[]; removed: unknown[] } {
	const kept: unknown[] = [];
	const removed: unknown[] = [];
	for (const item of items) (hasItemId(item, targetId) ? removed : kept).push(item);
	return { kept, removed };
}

/**
 * Literal `set_data` replace: the whole value, or the written language's items. An id-less item
 * of a translatable text is named as its translations are, the law of an `insert`
 * (adoptSiblingItemId): under a fresh id it was cut from them, and from their frames (RDF-34).
 * An ITEM lane (a media item's id is its own in every language) only keeps its stored ids.
 */
function replaceLiteralItems(
	unit: SaveUnit,
	rawItems: unknown[],
	resolveSiblingId: SiblingIdLookup,
): unknown[] {
	const stored = unit.items;
	if (!unit.laneSliced) return adoptStoredItemIds(rawItems, stored);
	const { effectiveLang, langSliced } = unit.lane;
	const otherLangs = stored.filter((item) => isOtherLangItem(item, effectiveLang));
	const ownLang = stored.filter((item) => isItemInLang(item, effectiveLang));
	const stamped = rawItems.filter(isObjectLike).map((item) => ({ ...item, lang: effectiveLang }));
	const written = langSliced
		? pairWithTranslations(stamped, ownLang, {
				items: otherLangs,
				idAt: resolveSiblingId(stored, [effectiveLang]),
			})
		: adoptStoredItemIds(stamped, ownLang);
	return [...otherLangs, ...written];
}

function isItemInLang(item: unknown, lang: string): boolean {
	return isObjectLike(item) && (item as { lang?: unknown }).lang === lang;
}

/** Relation `set_data` replace: validate in order, then adopt stored locator ids. */
export async function replaceRelationItems(
	rawItems: readonly unknown[],
	stored: unknown[],
	context: Omit<RelationInsertContext, 'existingItems' | 'storedItems'>,
	ports: Pick<
		DeltaPorts,
		'validateRelationInsertsInOrder' | 'adoptStoredLocatorIds' | 'linksWithType'
	>,
): Promise<unknown[]> {
	const elements = rawItems.filter(isObjectLike);
	const validatedItems = await ports.validateRelationInsertsInOrder(elements, {
		...context,
		existingItems: [],
		storedItems: stored,
	});
	const links = await ports.linksWithType(stored, context.componentTipo);
	return ports.adoptStoredLocatorIds(validatedItems, links, {
		translatable: context.translatable === true,
	});
}

/** Collapse result for the per-key write step. */
export interface CollapseResult {
	items: unknown[];
	rewrites: boolean;
	keyValue: (items: unknown[]) => unknown[] | null;
}

function collapseEmptyLiteral(
	input: {
		langSliced: boolean;
		model: string;
		changedData: readonly unknown[];
		items: unknown[];
		storedItems: readonly unknown[];
		ledger: ReleaseLedger;
		rewrites: boolean;
	},
	isEmptyComponentData: DeltaPorts['isEmptyComponentData'],
): CollapseResult {
	const collapsed =
		input.langSliced &&
		input.changedData.length > 0 &&
		isEmptyComponentData(input.model, input.items);
	if (!collapsed) {
		return { items: input.items, rewrites: input.rewrites, keyValue: (items) => items };
	}
	recordReleases(input.ledger, releasedByCollapse(input.storedItems, input.ledger.releasedIds));
	return { items: [], rewrites: true, keyValue: () => null };
}

async function refuseReorderOfDeclaredOrder(
	action: string,
	componentTipo: string,
	sectionTipo: string,
	sectionId: number,
	assertNoDeclaredOrder: DeltaPorts['assertNoDeclaredOrder'],
): Promise<void> {
	if (action !== 'sort_data' && action !== 'sort_by_column') return;
	await assertNoDeclaredOrder(componentTipo, action, {
		tipo: componentTipo,
		section_tipo: sectionTipo,
		section_id: sectionId,
	});
}

async function declaredOrderInserts(
	atomicInserts: readonly unknown[],
	column: string,
	componentTipo: string,
	sectionTipo: string,
	ports: Pick<DeltaPorts, 'componentDeclaresOrder' | 'isImageIdSibling'>,
): Promise<boolean> {
	if (atomicInserts.length === 0) return false;
	if (column === 'relation') return ports.componentDeclaresOrder(componentTipo, sectionTipo);
	return column !== 'media' && (await ports.isImageIdSibling(sectionTipo, componentTipo));
}

async function needsFullArrayWrite(
	changedData: readonly { action: string }[],
	rewrites: boolean,
	declaredOrder: () => Promise<boolean>,
): Promise<boolean> {
	if (rewrites || changedData.some((change) => change.action === 'update')) return true;
	return declaredOrder();
}

function toSortDataChange(change: ChangedDataItem): SortDataChange {
	const raw = change as ChangedDataItem & { source_key?: unknown; target_key?: unknown };
	return {
		value: isObjectLike(raw.value) ? raw.value : null,
		source_key: raw.source_key,
		target_key: raw.target_key,
	};
}

function toSortByColumnChange(change: ChangedDataItem): SortByColumnChange {
	const raw = change as ChangedDataItem & { component_tipo?: unknown; direction?: unknown };
	return {
		component_tipo: typeof raw.component_tipo === 'string' ? raw.component_tipo : '',
		direction: typeof raw.direction === 'string' ? raw.direction : '',
	};
}

function unitCoordinates(unit: SaveUnit): {
	tipo: string;
	section_tipo: string;
	section_id: number;
} {
	return {
		tipo: unit.request.componentTipo,
		section_tipo: unit.request.sectionTipo,
		section_id: unit.request.sectionId,
	};
}

function relationContext(
	unit: SaveUnit,
	existingItems: unknown[],
	storedItems?: unknown[],
): RelationInsertContext {
	return {
		componentTipo: unit.request.componentTipo,
		model: unit.model,
		hostSectionTipo: unit.request.sectionTipo,
		hostSectionId: unit.request.sectionId,
		translatable: unit.lane.translatable,
		lang: unit.lane.effectiveLang,
		existingItems,
		storedItems,
		pairing: unit.dataframePairing,
		principal: unit.request.principal,
		attributedUserId: unit.request.userId,
		constraints: unit.constraints,
	};
}

function applySortDataChange(
	unit: SaveUnit,
	change: ChangedDataItem,
	ports: DeltaPorts,
): StepOutcome {
	if (unit.column !== 'relation') {
		throw new DedaloError('request.invalid_data', {
			message: `saveComponentData: sort_data moves a relation's locators; ${unit.model} has none`,
			coordinates: { ...unitCoordinates(unit), action: 'sort_data' },
		});
	}
	const sortChange = toSortDataChange(change);
	ports.assertSortDataKeys(unit.items.length, sortChange, unitCoordinates(unit));
	const sorted = ports.applySortData(unit.items, sortChange);
	if (sorted === null) {
		return { ok: false, message: 'sort_data failed (locator mismatch)' };
	}
	unit.items = sorted;
	unit.hasReorders = true;
	return null;
}

async function applySortByColumnChange(
	unit: SaveUnit,
	change: ChangedDataItem,
	ports: DeltaPorts,
): Promise<StepOutcome> {
	const sorted = await ports.applySortByColumn(
		unit.items,
		toSortByColumnChange(change),
		unit.request.componentTipo,
		unit.request.sectionTipo,
	);
	if (sorted === null) {
		return { ok: false, message: 'sort_by_column failed (gate/column/direction)' };
	}
	unit.items = sorted;
	unit.hasReorders = true;
	return null;
}

async function applyAddNewElementChange(
	unit: SaveUnit,
	change: ChangedDataItem,
	ports: DeltaPorts,
): Promise<StepOutcome> {
	const outcome = await ports.applyAddNewElementStep(unit, change);
	if (outcome === null) return { ok: false, message: 'add_new_element failed' };
	unit.items = outcome.items;
	unit.createdSectionId = outcome.sectionId;
	unit.hasReorders = true;
	return null;
}

async function applySetDataChange(
	unit: SaveUnit,
	change: ChangedDataItem,
	ports: DeltaPorts,
): Promise<StepOutcome> {
	const rawItems = Array.isArray(change.value) ? (change.value as unknown[]) : [];
	if (isAppendImport(unit.request)) {
		return applyAppendSetData(unit, rawItems, ports);
	}
	const storedItemsBaseline = unit.items.slice();
	unit.items = await replaceSetDataItems(unit, rawItems, storedItemsBaseline, ports);
	const isSlot = unit.model === 'component_dataframe';
	recordReleases(
		unit,
		releasedByReplace(storedItemsBaseline, unit.items, isSlot, unit.releasedIds),
	);
	unit.hasRemovals = true;
	return null;
}

async function applyAppendSetData(
	unit: SaveUnit,
	rawItems: unknown[],
	ports: DeltaPorts,
): Promise<StepOutcome> {
	const context: AppendSaveContext = {
		request: unit.request,
		model: unit.model,
		column: unit.column,
		lang: unit.lane.effectiveLang,
		langSliced: unit.lane.langSliced,
		translatable: unit.lane.translatable,
		dataframePairing: unit.dataframePairing,
		constraints: unit.constraints,
		resolveSiblingId: ports.resolveSiblingId,
	};
	const step = await appendChangeStep(
		context,
		unit.items,
		rawItems,
		unit.storedValue,
		ports.appendPortsFor(context),
	);
	unit.appendOutcome = step.outcome;
	unit.appendIncoming = rawItems.length;
	if (step.noop !== null) return step.noop;
	unit.items = step.outcome.items;
	unit.hasRemovals = true;
	return null;
}

function replaceSetDataItems(
	unit: SaveUnit,
	rawItems: unknown[],
	storedItemsBaseline: unknown[],
	ports: DeltaPorts,
): Promise<unknown[]> | unknown[] {
	if (unit.column === 'relation') {
		return replaceRelationItems(rawItems, storedItemsBaseline, relationContext(unit, []), ports);
	}
	return replaceLiteralItems(unit, rawItems, ports.resolveSiblingId);
}

function applyClearChange(unit: SaveUnit): StepOutcome {
	const isSlot = unit.model === 'component_dataframe';
	recordReleases(unit, releasedByReplace(unit.items, [], isSlot, unit.releasedIds));
	unit.hasRemovals = true;
	unit.items = [];
	return null;
}

function applyRemoveChange(unit: SaveUnit, change: ChangedDataItem): StepOutcome {
	unit.hasRemovals = true;
	const targetId = resolveRemoveTargetId(change, unitCoordinates(unit));
	const { kept, removed } = splitByItemId(unit.items, targetId);
	unit.items = withoutRemovedSections(unit, kept, removed);
	if (removed.length === 0) {
		return { ok: false, message: `remove: no item with id ${targetId}` };
	}
	recordReleases(unit, [{ targetId, removedEntries: removed }]);
	return null;
}

function stampChangeLang(unit: SaveUnit, change: ChangedDataItem): void {
	if (change.value === null || typeof change.value !== 'object') return;
	const target = change.value as { lang?: string };
	if (unit.laneSliced) {
		target.lang = unit.lane.effectiveLang;
	} else if (unit.lane.translatable && target.lang === undefined) {
		target.lang = unit.request.lang;
	}
}

async function resolveInsertValue(
	unit: SaveUnit,
	change: ChangedDataItem,
	ports: DeltaPorts,
): Promise<Record<string, unknown> | null> {
	let value = change.value;
	if (value === null || typeof value !== 'object') {
		throw new DedaloError('request.invalid_data', {
			message: 'saveComponentData: insert value must be an object item',
			coordinates: unitCoordinates(unit),
		});
	}
	if (unit.column === 'relation') {
		const validated = await ports.validateRelationInsert(
			value as Record<string, unknown>,
			relationContext(unit, unit.items),
		);
		if (validated === null) return null;
		value = validated;
	}
	const item = value as Record<string, unknown>;
	adoptSiblingItemId(unit, change, item, ports);
	return item;
}

function isNullishId(id: unknown): boolean {
	return id === undefined || id === null;
}

/**
 * The id an insert shares with its translations (PHP get_id_from_key). An item
 * left without one is numbered with every other id-less item of the save, in ONE
 * counter statement, before the write (save_admission.ts stampMissingItemIds):
 * minted here, each insert cost an UPDATE of the record row (RDA-039).
 */
function adoptSiblingItemId(
	unit: SaveUnit,
	change: ChangedDataItem,
	item: Record<string, unknown>,
	ports: DeltaPorts,
): void {
	if (!unit.lane.langSliced || isNullishId(change.key)) return;
	const siblingIdAt = ports.resolveSiblingId(unit.items, [unit.lane.effectiveLang]);
	const resolved = siblingIdAt(Number(change.key));
	if (resolved !== null) item.id = resolved;
}

async function applyInsertChange(
	unit: SaveUnit,
	change: ChangedDataItem,
	ports: DeltaPorts,
): Promise<StepOutcome> {
	stampChangeLang(unit, change);
	const item = await resolveInsertValue(unit, change, ports);
	if (item === null) return null;
	if (ports.isMonovalueModel(unit.model)) {
		unit.items = unit.laneSliced
			? [...unit.items.filter((entry) => isOtherLangItem(entry, unit.lane.effectiveLang)), item]
			: [item];
		unit.hasReplacingInserts = true;
		return null;
	}
	unit.atomicInserts.push(item);
	unit.items = [...unit.items, item];
	return null;
}

/** One entry of a user's Records filter (component_filter_records). */
type SectionEntry = { id?: unknown; tipo?: unknown } | null | undefined;

/** Whether `unit` is a Records filter: the component that holds ONE entry per section. */
function holdsOneEntryPerSection(unit: SaveUnit): boolean {
	return unit.model === 'component_filter_records';
}

/** The entry an update is about: the one its id names, else the first one of its section; -1: none. */
function sectionEntryPosition(entries: readonly SectionEntry[], change: ChangedDataItem): number {
	const value = change.value as SectionEntry;
	const id = change.id ?? value?.id;
	const named = isNullishId(id) ? -1 : entries.findIndex((entry) => hasItemId(entry, Number(id)));
	return named === -1 ? entries.findIndex((entry) => entry?.tipo === value?.tipo) : named;
}

/**
 * An update of a user's Records filter REPLACES the entry of its section, keeping its id,
 * and drops any other entry stored for that section. A second one was enforced TOGETHER
 * with the first while the form shows only the first, so the list a curator narrowed kept
 * the ids just taken out (RDA-901). Null: not that case.
 */
function replacedSectionEntry(unit: SaveUnit, change: ChangedDataItem): unknown[] | null {
	const value = change.value as SectionEntry;
	if (!holdsOneEntryPerSection(unit) || typeof value?.tipo !== 'string') return null;
	const entries = unit.items as SectionEntry[];
	const at = sectionEntryPosition(entries, change);
	if (at === -1) return null;
	const settled = entries.map((entry, position) =>
		position === at ? { ...value, id: entries[at]?.id } : entry,
	);
	return settled.filter((entry, position) => position === at || entry?.tipo !== value.tipo);
}

/** A remove from a user's Records filter takes every entry of the section it removes (RDA-901). */
function withoutRemovedSections(
	unit: SaveUnit,
	kept: unknown[],
	removed: readonly unknown[],
): unknown[] {
	if (!holdsOneEntryPerSection(unit)) return kept;
	const sections = new Set((removed as SectionEntry[]).map((entry) => entry?.tipo));
	return (kept as SectionEntry[]).filter((entry) => !sections.has(entry?.tipo));
}

function updatedItems(unit: SaveUnit, change: ChangedDataItem, ports: DeltaPorts): unknown[] {
	return ports.applyUpdate(
		unit.items,
		change,
		unit.laneSliced ? unit.lane.effectiveLang : null,
		ports.isMonovalueModel(unit.model),
		ports.isItemLaneKey(unit.model, unit.lane.translatable),
	);
}

async function applyUpdateChange(
	unit: SaveUnit,
	change: ChangedDataItem,
	ports: DeltaPorts,
): Promise<StepOutcome> {
	stampChangeLang(unit, change);
	let effectiveChange = change;
	if (unit.column === 'relation' && isObjectLike(change.value)) {
		const validated = await validateRelationUpdate(unit, change, ports);
		if (validated === null) return null;
		effectiveChange = { ...change, value: validated };
	}
	const before = unit.items;
	unit.items =
		replacedSectionEntry(unit, effectiveChange) ?? updatedItems(unit, effectiveChange, ports);
	// A frame re-pointed at another record unlinks its old target, as a remove does
	// (a main's own update is settled by id in finalizeDeltaState).
	if (unit.model === 'component_dataframe') {
		recordReleases(unit, releasedByReplace(before, unit.items, true, unit.releasedIds));
	}
	return null;
}

function validateRelationUpdate(
	unit: SaveUnit,
	change: ChangedDataItem,
	ports: DeltaPorts,
): Promise<Record<string, unknown> | null> {
	const value = change.value as Record<string, unknown>;
	const targetId = value.id ?? change.id ?? null;
	const otherItems = unit.items.filter((item) => isDifferentItemId(item, targetId));
	return ports.validateRelationInsert(value, relationContext(unit, otherItems));
}

function isDifferentItemId(item: unknown, targetId: unknown): boolean {
	const itemId = (item as { id?: unknown } | null)?.id;
	return targetId === null || itemId === undefined || String(itemId) !== String(targetId);
}

type ActionHandler = (
	unit: SaveUnit,
	change: ChangedDataItem,
	ports: DeltaPorts,
) => Promise<StepOutcome> | StepOutcome;

const ACTION_HANDLERS: Record<SaveAction, ActionHandler> = {
	sort_data: applySortDataChange,
	sort_by_column: applySortByColumnChange,
	add_new_element: applyAddNewElementChange,
	set_data: applySetDataChange,
	clear: applyClearChange,
	remove: applyRemoveChange,
	insert: applyInsertChange,
	update: applyUpdateChange,
};

function assertKnownAction(unit: SaveUnit, action: string): SaveAction {
	if (!isSaveAction(action)) {
		throw new DedaloError('request.invalid_data', {
			message: `saveComponentData: action '${action}' not implemented yet (Phase 5 uncovered scope)`,
			coordinates: { ...unitCoordinates(unit), action },
		});
	}
	return action;
}

/** Run the item-lane check, untagged scope, and every change in `unit.changedData`. */
export async function applyDeltaLoop(
	unit: SaveUnit,
	ports: DeltaPorts,
): Promise<SaveResult | null> {
	ports.assertItemLaneTargets(
		{
			model: unit.model,
			translatable: unit.lane.translatable,
			lane: unit.lane.effectiveLang,
		},
		unit.items,
		unit.changedData,
		unitCoordinates(unit),
	);
	const untagged = ports.untaggedScope(unit.model, unit.lane.translatable);
	let position = 0;
	for (const change of unit.changedData) {
		unit.items = untagged.begin(change.action, unit.items);
		chargeChangeWeight(position++, unit.items);
		const action = assertKnownAction(unit, change.action);
		await refuseReorderOfDeclaredOrder(
			action,
			unit.request.componentTipo,
			unit.request.sectionTipo,
			unit.request.sectionId,
			ports.assertNoDeclaredOrder,
		);
		const stop = await ACTION_HANDLERS[action](unit, change, ports);
		if (stop !== null) return stop;
	}
	unit.items = untagged.end(unit.items);
	return null;
}

function applyDateTimes(model: string, items: unknown[]): void {
	if (model !== 'component_date') return;
	for (const item of items) addTimeToDateItem(item);
}

/** Post-loop settlement: item gate, date times, release accounting, collapse, parent-link rule. */
export async function finalizeDeltaState(
	unit: SaveUnit,
	ports: DeltaPorts,
): Promise<{ collapse: CollapseResult; hasUpdates: boolean }> {
	unit.items = await ports.applyItemGate(unit.model, unit.items, unit.storedValue, {
		table: unit.table,
		sectionTipo: unit.request.sectionTipo,
		sectionId: unit.request.sectionId,
		componentTipo: unit.request.componentTipo,
	});
	applyDateTimes(unit.model, unit.items);
	recordReleases(
		unit,
		releasedFromMain(unit.model, unit.storedValue, unit.items, unit.releasedIds),
	);
	const collapse = collapseEmptyLiteral(
		{
			langSliced: unit.lane.langSliced,
			model: unit.model,
			changedData: unit.changedData,
			items: unit.items,
			storedItems: unit.storedValue,
			ledger: unit,
			rewrites: unit.hasRemovals || unit.hasReorders || unit.hasReplacingInserts,
		},
		ports.isEmptyComponentData,
	);
	unit.items = collapse.items;
	await ports.assertAddedParentLinksAllowed({
		model: unit.model,
		componentTipo: unit.request.componentTipo,
		sectionTipo: unit.request.sectionTipo,
		sectionId: unit.request.sectionId,
		principal: unit.request.principal,
		userId: unit.request.userId,
		before: unit.storedValue,
		after: unit.items,
	});
	const hasUpdates = await needsFullArrayWrite(unit.changedData, collapse.rewrites, () =>
		declaredOrderInserts(
			unit.atomicInserts,
			unit.column,
			unit.request.componentTipo,
			unit.request.sectionTipo,
			ports,
		),
	);
	return { collapse, hasUpdates };
}
