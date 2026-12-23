import { isObjectLike } from '../concepts/guards.ts';
/**
 * COMPONENT_RELATION_CHILDREN WRITE-THROUGH (RELATIONS_SPEC.md §6.3 addendum
 * 2026-10-02; PHP class.component_relation_children.php set_data :230 /
 * update_parent :392). WC-2026-10-02-relation-children-write-through.
 *
 * The component OWNS NO DATA (descriptor `derived: true`): its value is
 * computed per read from "who declares me as parent" (relations/children.ts).
 * A save on it is therefore A SET OF SAVES of each affected CHILD's
 * component_relation_parent — "make me your parent" for a child that joins the
 * list, "remove me as your parent" for one that leaves it — each one an
 * ordinary `saveComponentData` on the child, so every child gets what any edit
 * of its parent field gets: the FOR UPDATE row lock, the Time Machine row
 * carrying the caller's `bulkProcessId` (so a bulk revert restores it — PHP
 * dropped the bulk id here), the modified stamps, the observers and the write
 * chokepoint's obligations. The component's own matrix column is NEVER written.
 *
 * WHY (2026-09-26 → 2026-10-02). The generic engine stored the client's
 * changed_data under the children tipo in the HOST record's own relation
 * column — bytes no edit/list read consults — and answered ok:true while no
 * child changed; the echo (a read) then served the unchanged computed children.
 * Linking a child or clearing the field silently did nothing.
 * `scripts/relation_children_orphan_sweep.ts` deletes those orphan bytes.
 *
 * SEMANTICS (PHP set_data diff-sync, identity = the child RECORD):
 *  - the PREVIOUS list is the computed children (the read's own engine);
 *  - `set_data` replaces the list (null/[] empties it), `clear` empties it,
 *    `insert` appends a record locator, `remove` drops the child its VALUE
 *    names (computed child locators carry no item id — removal is BY LOCATOR,
 *    user decision 2026-09-27), `add_new_element` creates a record in the
 *    named section and makes it a child. Any other action — `sort_data`,
 *    `sort_by_column`, `update` — REFUSES (`request.invalid_data`): children
 *    order is each child's own order value, not a position in this list;
 *  - a child that LEAVES loses EVERY link of its parent component that targets
 *    this record, whatever its `type` — the same predicate the read uses to
 *    call it a child (target + from_component_tipo), so after a clear the read
 *    answers empty. PHP removed only `dd47` links, which left a mistyped link
 *    listed forever with no door able to drop it (the divergence of the WC);
 *  - a child that JOINS gets the canonical `dd47` link and, when the section
 *    declares an order component (section_map thesaurus.order), its initial
 *    sibling order paired by id_key to the new link (PHP add_parent +
 *    set_child_order): one past every sibling (children.ts nextChildOrder).
 *
 * REFUSALS ARE LOUD for a malformed or unsafe request (unsupported action, a
 * child outside this component's hierarchy, a cycle, a child the actor may not
 * write, a nested save that refuses). Two outcomes are deliberate SILENT
 * no-ops, PHP-verbatim and visible to the client as an unchanged list
 * (component_portal.link_record compares pagination.total → false): a link to
 * a record that does not exist, and a link to the record itself.
 *
 * PERMISSIONS: the dispatch door already required write on THIS component of
 * this record. Every child write additionally passes the human save door's own
 * question for the CHILD's parent component (`authorizeRecordAccess`, door
 * 'save': the dd128-aware pair + the write scope) — ALL children are asked
 * BEFORE any is written, and everything runs in ONE transaction under this
 * record's tree node lock, so a refusal or a failure leaves nothing half-done.
 * The order value rides its link (the paired dataframe of the link, as a frame
 * rides its main) and is not asked separately. Under an agent/MCP write
 * allowlist (security/write_section_scope.ts, audit RCD-30) every child's
 * section — joining (an add_new_element child included: it joins, and the
 * refusal rolls its creation back) and leaving — must be in it too.
 */

import { chargeRequestBudget } from '../api/request_budget.ts';
import { compareLocators, type Locator } from '../concepts/locator.ts';
import { readMatrixRecord } from '../db/matrix.ts';
import { lockMatrixRowsForUpdate } from '../db/matrix_write.ts';
import { acquireNodeLock, deferPostTransaction, withTransaction } from '../db/postgres.ts';
import { DedaloError } from '../errors/dedalo_error.ts';
import { DATA_NOLAN, RELATION_TYPE_PARENT } from '../ontology/ontology_tipos.ts';
import { getMatrixTableFromTipo } from '../ontology/resolver.ts';
import {
	type ChangedDataItem,
	type SaveRequest,
	type SaveResult,
	saveComponentData,
} from '../section/record/save_component.ts';
import type { Principal } from '../security/permissions.ts';
import { currentPrincipal } from '../security/request_context.ts';
import { authorizeRecordAccess } from '../security/write_door.ts';
import { assertSectionInWriteScope } from '../security/write_section_scope.ts';
import { invalidateNode } from '../ts_object/ts_object.ts';
import {
	getChildren,
	getComponentOrderTipo,
	getParentTipo,
	getRelatedParentTipo,
	nextChildOrder,
} from './children.ts';
import { isAncestor } from './parent.ts';
import { applyAddNewElement } from './save.ts';

/** A child record address (PHP in_array_locator identity: section_tipo + section_id). */
export interface ChildRef {
	section_tipo: string;
	section_id: number;
}

/** What the write-through needs about the host record and its pair. */
export interface HostContext {
	request: SaveRequest;
	componentTipo: string;
	sectionTipo: string;
	sectionId: number;
	/** The paired component_relation_parent tipo (on the children). */
	parentTipo: string;
	/** The host's matrix table — the read searches children only there. */
	table: string;
}

/** The door name a write-section scope refusal carries. */
const CHILDREN_WRITE_DOOR = 'component_relation_children write';

/** The locator properties that address a record. */
const RECORD_ADDRESS = ['section_tipo', 'section_id'] as const;

function childKey(child: ChildRef): string {
	return `${child.section_tipo}_${child.section_id}`;
}

/**
 * A client locator naming a record → its address, or null when it does not
 * name one (no section_tipo, or a section_id that is not a positive integer).
 */
export function toChildRef(value: unknown): ChildRef | null {
	if (value === null || typeof value !== 'object') return null;
	const locator = value as { section_tipo?: unknown; section_id?: unknown };
	const id = positiveId(locator.section_id);
	if (typeof locator.section_tipo !== 'string' || locator.section_tipo === '' || id === null) {
		return null;
	}
	return { section_tipo: locator.section_tipo, section_id: id };
}

/** A positive integer record id, or null. */
function positiveId(value: unknown): number | null {
	const id = Number(value);
	return Number.isInteger(id) && id > 0 ? id : null;
}

function invalidData(host: HostContext, reason: string): DedaloError {
	return new DedaloError('request.invalid_data', {
		message: `component_relation_children write: ${reason}`,
		publicMessage: reason,
		coordinates: {
			tipo: host.componentTipo,
			section_tipo: host.sectionTipo,
			section_id: host.sectionId,
		},
	});
}

/** One `set_data` value → the desired list (null/undefined empties it). */
function setDataList(host: HostContext, value: unknown): ChildRef[] {
	if (value === null || value === undefined) return [];
	if (!Array.isArray(value)) {
		throw invalidData(host, "'set_data' needs an array of record locators (or null)");
	}
	return value.map((item) => {
		const ref = toChildRef(item);
		if (ref === null) {
			throw invalidData(host, "'set_data' holds a value that is not a record locator");
		}
		return ref;
	});
}

/** The record an `insert` / `remove` names in its value — refused when it names none. */
function namedChild(host: HostContext, change: ChangedDataItem): ChildRef {
	const ref = toChildRef(change.value);
	if (ref !== null) return ref;
	throw invalidData(
		host,
		change.action === 'remove'
			? "'remove' must name the child record in its value (children are removed by locator; they carry no item ids)"
			: "'insert' needs a record locator as its value",
	);
}

/** One action applied to the working list (PHP set_data's `$data`). */
type ChangeApplier = (
	host: HostContext,
	desired: DesiredChildren,
	change: ChangedDataItem,
	created: number[],
) => Promise<void>;

/** The actions a children save accepts — every other one refuses (see the header). */
const CHANGE_APPLIERS: Readonly<Record<string, ChangeApplier>> = {
	set_data: async (host, desired, change) => desired.replace(setDataList(host, change.value)),
	clear: async (_host, desired) => desired.replace([]),
	insert: async (host, desired, change) => desired.append(namedChild(host, change)),
	remove: async (host, desired, change) => desired.remove(childKey(namedChild(host, change))),
	add_new_element: async (host, desired, change, created) => {
		const child = await createChildRecord(host, String(change.value ?? ''));
		created.push(child.section_id);
		desired.append(child);
	},
};

/**
 * The working list of a children save, LINEAR in what the changes carry
 * (RCZ-004, class K1): an append-only array with tombstones and an index of
 * each record address's positions, so a `remove` costs the entries it removes,
 * not a copy of the whole list — one set_data of 150 000 locators plus 2 000
 * removes was 2 000 whole-list filters (seconds of blocked event loop, before
 * any child is authorized).
 */
class DesiredChildren {
	#entries: (ChildRef | null)[] = [];
	#positions = new Map<string, number[]>();

	constructor(initial: readonly ChildRef[]) {
		this.replace(initial);
	}

	/** The whole list replaced (set_data / clear). */
	replace(children: readonly ChildRef[]): void {
		this.#entries = [];
		this.#positions = new Map();
		for (const child of children) this.append(child);
	}

	append(child: ChildRef): void {
		const key = childKey(child);
		const at = this.#positions.get(key);
		if (at === undefined) this.#positions.set(key, [this.#entries.length]);
		else at.push(this.#entries.length);
		this.#entries.push(child);
	}

	/** Every entry at this record address removed (the old `filter`). */
	remove(key: string): void {
		for (const at of this.#positions.get(key) ?? []) this.#entries[at] = null;
		this.#positions.delete(key);
	}

	/** The surviving entries in order, de-duplicated by record address (first wins). */
	list(): ChildRef[] {
		const seen = new Set<string>();
		const out: ChildRef[] = [];
		for (const child of this.#entries) {
			if (child === null) continue;
			const key = childKey(child);
			if (seen.has(key)) continue;
			seen.add(key);
			out.push(child);
		}
		return out;
	}
}

/** One change applied to the working list; an unsupported action refuses. */
function applyChange(
	host: HostContext,
	desired: DesiredChildren,
	change: ChangedDataItem,
	created: number[],
): Promise<void> {
	const applier = Object.hasOwn(CHANGE_APPLIERS, change.action)
		? CHANGE_APPLIERS[change.action]
		: undefined;
	if (applier === undefined) {
		throw invalidData(
			host,
			`action '${String(change.action)}' is not supported on a children field (use set_data, clear, insert, remove by locator or add_new_element; the children order is each child's own order value)`,
		);
	}
	return applier(host, desired, change, created);
}

/** Apply every change in order; de-duplicate by record address (first wins). */
export async function desiredChildren(
	host: HostContext,
	previous: ChildRef[],
	created: number[],
): Promise<ChildRef[]> {
	const desired = new DesiredChildren(previous);
	for (const change of host.request.changedData) {
		await applyChange(host, desired, change, created);
	}
	return desired.list();
}

/**
 * The child must hold THIS parent component, in THIS table — the read searches
 * only there, so a link written anywhere else would be a write no read shows.
 */
async function assertChildSection(host: HostContext, sectionTipo: string): Promise<void> {
	const table = await getMatrixTableFromTipo(sectionTipo);
	if (table === host.table && (await getParentTipo(sectionTipo)) === host.parentTipo) return;
	throw invalidData(
		host,
		`${sectionTipo} cannot hold a child of ${host.sectionTipo}: it does not carry the parent component ${host.parentTipo} in ${host.table}`,
	);
}

/** add_new_element: a fresh record of the named section (host project filter inherited). */
async function createChildRecord(host: HostContext, targetSectionTipo: string): Promise<ChildRef> {
	if (targetSectionTipo === '') {
		throw invalidData(host, "'add_new_element' needs the section to create the child in");
	}
	await assertChildSection(host, targetSectionTipo);
	// T0-2: the New-button predicate on the target runs inside, BEFORE the insert;
	// assertChildSection above IS this door's membership ('structural').
	const outcome = await applyAddNewElement(
		[],
		targetSectionTipo,
		host.componentTipo,
		host.sectionTipo,
		host.sectionId,
		{ access: { mode: 'create', principal: actorOf(host), membership: 'structural' } },
	);
	if (outcome === null) {
		throw new DedaloError('record.save_failed', {
			message: `component_relation_children write: no record could be created in ${targetSectionTipo}`,
			coordinates: { section_tipo: targetSectionTipo },
		});
	}
	return { section_tipo: targetSectionTipo, section_id: outcome.sectionId };
}

/**
 * The children the save NAMES anew (not previously linked, not the host): only
 * the STRUCTURAL check here — a foreign section refuses — never a probe of the
 * record itself. Each is authorized before {@link joiningChildren} looks at it.
 */
async function namedChildren(
	host: HostContext,
	desired: ChildRef[],
	previousKeys: ReadonlySet<string>,
): Promise<ChildRef[]> {
	const named: ChildRef[] = [];
	for (const child of desired) {
		if (previousKeys.has(childKey(child))) continue;
		if (isHost(host, { ...child })) continue;
		await assertChildSection(host, child.section_tipo);
		named.push(child);
	}
	return named;
}

/**
 * The joining children among the AUTHORIZED named ones (RCX-311: existence and
 * ancestry are answered only to a caller already judged on each child — before,
 * a missing / ancestor / out-of-scope record answered three different ways): a
 * missing record is a silent no-op (PHP), a link that would close a cycle
 * refuses with `tree.cycle`.
 */
async function joiningChildren(host: HostContext, authorized: ChildRef[]): Promise<ChildRef[]> {
	const joining: ChildRef[] = [];
	for (const child of authorized) {
		if ((await readRow(host, child)) === null) {
			continue;
		}
		// The child may not be an ancestor of its new parent.
		if (await isAncestor(child.section_tipo, child.section_id, host.sectionTipo, host.sectionId)) {
			throw new DedaloError('tree.cycle', {
				coordinates: {
					section_tipo: child.section_tipo,
					section_id: child.section_id,
					new_parent_section_tipo: host.sectionTipo,
					new_parent_section_id: host.sectionId,
				},
			});
		}
		joining.push(child);
	}
	return joining;
}

/** The request principal, or the request-context backstop (leaf doors). */
function actorOf(host: HostContext): Principal {
	const principal = host.request.principal ?? currentPrincipal();
	if (principal !== undefined) return principal;
	throw new DedaloError('perm.denied', {
		message:
			'component_relation_children write: no actor — each child write is authorized per child and cannot run anonymously',
		coordinates: { section_tipo: host.sectionTipo, tipo: host.componentTipo },
	});
}

/**
 * Every child is asked of the human save door BEFORE any is written — and of the
 * request's write-section scope (audit RCD-30): an agent allowlisted to the
 * host's section may not re-parent a child that lives in another one.
 */
async function authorizeChildren(
	host: HostContext,
	principal: Principal,
	children: readonly ChildRef[],
): Promise<void> {
	for (const child of children) assertSectionInWriteScope(child.section_tipo, CHILDREN_WRITE_DOOR);
	for (const child of children) {
		await authorizeRecordAccess(
			principal,
			{
				section_tipo: child.section_tipo,
				component_tipo: host.parentTipo,
				section_id: child.section_id,
			},
			{ mode: 'write', level: 2, sectionFloor: 0, door: 'save' },
		);
	}
}

/** One nested save on a child; a refusal throws so the whole write rolls back. */
async function saveOnChild(
	host: HostContext,
	principal: Principal,
	child: ChildRef,
	componentTipo: string,
	changedData: ChangedDataItem[],
): Promise<void> {
	const outcome = await saveComponentData({
		componentTipo,
		sectionTipo: child.section_tipo,
		sectionId: child.section_id,
		// The parent link and its order value are non-translatable: whatever lang
		// the children request carried, the child keys live in the no-lang slice.
		lang: DATA_NOLAN,
		changedData,
		userId: principal.userId,
		principal,
		bulkProcessId: host.request.bulkProcessId,
		saveTm: host.request.saveTm,
	});
	if (outcome.ok) return;
	throw new DedaloError('record.save_failed', {
		message: `component_relation_children write: the save of ${componentTipo} on ${child.section_tipo}/${child.section_id} was refused: ${outcome.message}`,
		coordinates: {
			section_tipo: child.section_tipo,
			section_id: child.section_id,
			tipo: componentTipo,
		},
	});
}

/**
 * One row of the host's table, read DIRECTLY (never the read-scoped memo):
 * this runs inside the write transaction and must see what the nested saves
 * just wrote.
 */
function readRow(host: HostContext, ref: ChildRef) {
	return readMatrixRecord(host.table, ref.section_tipo, ref.section_id);
}

/** A stored relation/number key of a child, read inside the transaction. */
async function storedItems(
	host: HostContext,
	child: ChildRef,
	column: 'relation' | 'number',
	tipo: string,
): Promise<Record<string, unknown>[]> {
	const record = await readRow(host, child);
	const bag = record?.columns[column] as Record<string, unknown> | null | undefined;
	const value = bag?.[tipo];
	return Array.isArray(value) ? value.filter(isObjectLike) : [];
}

/** Does this stored parent link point at the host record? (the read's own predicate) */
function targetsHost(host: HostContext, link: Record<string, unknown>): boolean {
	return isHost(host, link as Locator);
}

/** Is this locator the host record? (the locator law: section_tipo + loose section_id) */
function isHost(host: HostContext, locator: Locator): boolean {
	return compareLocators(
		locator,
		{ section_tipo: host.sectionTipo, section_id: host.sectionId } as Locator,
		RECORD_ADDRESS,
	);
}

function hasItemId(item: Record<string, unknown>): boolean {
	const id = Number(item.id);
	return Number.isInteger(id) && id > 0;
}

/**
 * Lock the child rows this save rewrites (`FOR NO KEY UPDATE`, the writer's
 * lock, in lockMatrixRowsForUpdate's one global order), BEFORE the first read
 * of any of them. RCY-167: unlinkChild builds a PHP-era id-less removal as a
 * `set_data` of the links that stay — a REPLACE of the whole parent key. Built
 * from an unlocked read, a parent-link edit on that child committed between the
 * read and the nested save's own row lock (a tree move B → C, which locks B and
 * C, never this host; an edit-form save adding a parent) was silently
 * overwritten by the stale array — both saves answered ok. Under the lock the
 * read IS the value the replace is applied to (held to COMMIT: the nested saves
 * run in this transaction).
 */
async function lockChildRows(host: HostContext, children: readonly ChildRef[]): Promise<void> {
	await lockMatrixRowsForUpdate(
		children.map((child) => ({
			table: host.table,
			sectionTipo: child.section_tipo,
			sectionId: child.section_id,
		})),
	);
}

/**
 * REMOVE ME AS YOUR PARENT — every link of the child's parent component that
 * targets this record, whatever its type, plus the order value paired to it.
 * By item id; a PHP-era link without one is dropped by a `set_data` of the
 * links that stay (the only shape that can name it) — read UNDER the child's
 * row lock (saveRelationChildren → lockChildRows, RCY-167), so the replace
 * never carries a stale array.
 */
async function unlinkChild(
	host: HostContext,
	principal: Principal,
	orderTipo: string | null,
	child: ChildRef,
): Promise<void> {
	const links = await storedItems(host, child, 'relation', host.parentTipo);
	const leaving = links.filter((link) => targetsHost(host, link));
	if (leaving.length === 0) return;
	if (orderTipo !== null) {
		const orderIds = new Set(
			(await storedItems(host, child, 'number', orderTipo)).map((item) => Number(item.id)),
		);
		const paired = leaving.filter((link) => hasItemId(link) && orderIds.has(Number(link.id)));
		if (paired.length > 0) {
			await saveOnChild(
				host,
				principal,
				child,
				orderTipo,
				paired.map((link) => ({ action: 'remove', id: Number(link.id), value: null })),
			);
		}
	}
	const changes: ChangedDataItem[] = leaving.every(hasItemId)
		? leaving.map((link) => ({ action: 'remove', id: Number(link.id), value: null }))
		: [
				{
					action: 'set_data',
					id: null,
					value: links.filter((link) => !targetsHost(host, link)),
				},
			];
	await saveOnChild(host, principal, child, host.parentTipo, changes);
}

/**
 * MAKE ME YOUR PARENT — the canonical dd47 link through the child's own parent
 * component, then (when the section orders its children) the initial sibling
 * order paired to the new link's item id: `nextOrder`, one past every sibling
 * (children.ts nextChildOrder), read BEFORE the link lands.
 */
async function linkChild(
	host: HostContext,
	principal: Principal,
	orderTipo: string | null,
	child: ChildRef,
	nextOrder: number,
): Promise<void> {
	await saveOnChild(host, principal, child, host.parentTipo, [
		{
			action: 'insert',
			id: null,
			value: {
				type: RELATION_TYPE_PARENT,
				section_tipo: host.sectionTipo,
				section_id: host.sectionId,
				from_component_tipo: host.parentTipo,
			},
		},
	]);
	if (orderTipo === null) return;
	const link = (await storedItems(host, child, 'relation', host.parentTipo)).find(
		(item) => targetsHost(host, item) && item.type === RELATION_TYPE_PARENT && hasItemId(item),
	);
	if (link === undefined) {
		throw new DedaloError('tree.node_write_failed', {
			message: `component_relation_children write: the parent link of ${child.section_tipo}/${child.section_id} to ${host.sectionTipo}/${host.sectionId} has no item id to pair its order with`,
			coordinates: { section_tipo: child.section_tipo, section_id: child.section_id },
		});
	}
	const idKey = Number(link.id);
	await saveOnChild(host, principal, child, orderTipo, [
		{ action: 'update', id: idKey, value: { id: idKey, value: nextOrder } },
	]);
}

/**
 * Link every joining child in turn. The first order is read ONCE, under the host's
 * node lock, and the next children follow it: asked per child, M joining a parent of
 * H read and sorted M×H siblings (RDA-194).
 */
async function linkChildren(
	host: HostContext,
	principal: Principal,
	orderTipo: string | null,
	joining: readonly ChildRef[],
): Promise<void> {
	const [first] = joining;
	if (first === undefined) return;
	const start =
		orderTipo === null ? 0 : await nextChildOrder(host.sectionId, host.sectionTipo, first);
	for (const [index, child] of joining.entries()) {
		await linkChild(host, principal, orderTipo, child, start + index);
	}
}

/** The host context, or a loud refusal when the pair or the table is missing. */
async function hostContext(request: SaveRequest): Promise<HostContext> {
	const { componentTipo, sectionTipo } = request;
	const parentTipo = await getRelatedParentTipo(componentTipo, sectionTipo);
	if (parentTipo === null) {
		throw new DedaloError('tree.parent_unresolved', {
			message: `component_relation_children write: no component_relation_parent is related to ${componentTipo} in ${sectionTipo}`,
			coordinates: { section_tipo: sectionTipo, tipo: componentTipo },
		});
	}
	const table = await getMatrixTableFromTipo(sectionTipo);
	if (table === null) {
		throw new DedaloError('request.invalid_tipo', {
			message: `component_relation_children write: no matrix table for section '${sectionTipo}'`,
			coordinates: { section_tipo: sectionTipo },
		});
	}
	return {
		request,
		componentTipo,
		sectionTipo,
		sectionId: Number(request.sectionId),
		parentTipo,
		table,
	};
}

async function computedChildren(host: HostContext): Promise<ChildRef[]> {
	return (await getChildren(host.sectionId, host.sectionTipo, host.componentTipo)).map((child) => ({
		section_tipo: child.section_tipo,
		section_id: Number(child.section_id),
	}));
}

/**
 * The write-through. Entry point from saveComponentData (after its
 * pre-transaction gates) for a save addressed to a component_relation_children.
 */
export async function saveRelationChildren(request: SaveRequest): Promise<SaveResult> {
	const host = await hostContext(request);
	if (request.callerDataframe != null) {
		throw invalidData(host, 'a children field carries no dataframe');
	}
	const touched: ChildRef[] = [];
	const created: number[] = [];
	await withTransaction(async () => {
		// One writer at a time per parent node (the tree's own lock key), so two
		// concurrent children saves cannot each diff against a stale list.
		await acquireNodeLock(host.sectionTipo, host.sectionId);
		if (
			(await readRow(host, { section_tipo: host.sectionTipo, section_id: host.sectionId })) === null
		) {
			throw invalidData(host, `${host.sectionTipo}/${host.sectionId} does not exist`);
		}
		const previous = await computedChildren(host);
		const previousKeys = new Set(previous.map(childKey));
		const desired = await desiredChildren(host, previous, created);
		const desiredKeys = new Set(desired.map(childKey));
		const leaving = previous.filter((child) => !desiredKeys.has(childKey(child)));
		const named = await namedChildren(host, desired, previousKeys);

		// Judge every child BEFORE probing any (RCX-311): existence and ancestry
		// are never answered to a caller not entitled to the record.
		const principal = actorOf(host);
		await authorizeChildren(host, principal, [...leaving, ...named]);
		const joining = await joiningChildren(host, named);

		// RCY-167: every child row this save rewrites is locked BEFORE any of
		// them is read (one global order, no lock-order inversion between two
		// children saves sharing children) — see lockChildRows.
		await lockChildRows(host, [...leaving, ...joining]);
		// One nested save per child, whatever the request spelled (`set_data: []`
		// names none and unlinks them all).
		chargeRequestBudget(leaving.length + joining.length, 'relation_children.write');
		const orderTipo = await getComponentOrderTipo(host.sectionTipo);
		for (const child of leaving) {
			await unlinkChild(host, principal, orderTipo, child);
			touched.push(child);
		}
		await linkChildren(host, principal, orderTipo, joining);
		touched.push(...joining);

		// Tree caches: this node's children and every touched child's own node.
		// Replayed on commit AND rollback — an idempotent clear, the house lane.
		const invalidateAll = (): void => {
			invalidateNode(host.sectionTipo, host.sectionId);
			for (const child of touched) invalidateNode(child.section_tipo, child.section_id);
		};
		if (!deferPostTransaction(invalidateAll)) invalidateAll();
	});

	const result: SaveResult = {
		ok: true,
		message: `children of ${host.sectionTipo}/${host.sectionId} written through ${host.parentTipo} (${touched.length} child record(s) changed)`,
		data: await getChildren(host.sectionId, host.sectionTipo, host.componentTipo),
	};
	if (created.length > 0) result.created_section_id = created[created.length - 1];
	return result;
}
