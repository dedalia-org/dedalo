/**
 * DATAFRAME id_key ENGINE (RELATIONS_SPEC.md §6.2) — the pairing machinery
 * connecting frame records to INDIVIDUAL data items of a main component.
 *
 * A dataframe works like any relation (it points to target section(s) and
 * stores locators in the relations bag), but each frame locator is connected
 * to ONE data item of its main component via `id_key → id`: the locator's
 * `id_key` equals the stable, server-minted `id` of the main item. The main
 * component can be ANY component — relation or literal (text, date, iri, …).
 * Frames extend the main data (uncertainty, context, qualifiers) without
 * polluting it.
 *
 * PHP references: class.component_dataframe.php (get_data :103 filtered by
 * caller, set_data :187 sibling-preserving merge + id_key stamping :205-213,
 * $test_equal_properties :82), trait.dataframe_common.php (predicate :82,
 * inline *_by_id_key API :833-960 — the value-item variant used by the
 * relation sibling-order component_number).
 *
 * The pure match predicate lives in concepts/subdatum.ts; this module holds
 * the slot read/merge algebra and the inline-value API as pure functions
 * over item arrays (the save pipeline and Phase D children order consume
 * them), plus ONE persistence helper: fixDataframeOrphanEntries, the
 * lock-and-per-key write half of the integrity fix-mode (S2-06) — and WHO MAY READ A FRAME
 * (its own header, below).
 */

import { noLongerLinked } from '../concepts/locator.ts';
import { dataframePairingOf } from '../concepts/rqo.ts';
import { canonicalizeStoredSectionId } from '../concepts/section_id.ts';
import {
	dataframeEntryKey,
	dataframeEntryMatches,
	normalizeDataframeEntry,
} from '../concepts/subdatum.ts';
import { assertMatrixTable, type MatrixRecord, readExistingSectionIds } from '../db/matrix.ts';
import { isInTransaction, registerCommitAction, sql, withTransaction } from '../db/postgres.ts';
import { DedaloError } from '../errors/dedalo_error.ts';
import {
	getContainingSectionTipo,
	getMatrixTableFromTipo,
	getModelByTipo,
	getNode,
	tipoInSectionContainment,
} from '../ontology/resolver.ts';
import { readComponentItems } from '../resolve/component_data.ts';
import { mainAnchorsSlotOn } from '../section/record/stored_members.ts';
import { cloneRecord, injectComponentData } from '../section_record/index.ts';
import { getRecordComponentPermission, type Principal } from '../security/permissions.ts';
import { SUPERUSER_ID } from '../security/superuser.ts';
import { assertSectionInWriteScope } from '../security/write_section_scope.ts';

/** The caller context one frame operation is scoped to (PHP dataframe_caller). */
export interface DataframeCaller {
	/** The main component whose item the frames extend. */
	main_component_tipo?: string;
	/** The stable id of the main data item (>= 1, server-minted). */
	id_key?: number | string;
	[extra: string]: unknown;
}

/**
 * The caller's frame subset of a slot's full data (PHP
 * component_dataframe::get_data :103): only the entries matching the caller
 * pairing predicate for this slot tipo.
 */
export function filterCallerEntries(
	slotData: Record<string, unknown>[],
	caller: DataframeCaller,
	frameTipo: string,
): Record<string, unknown>[] {
	const mainComponentTipo = caller.main_component_tipo;
	const idKey = caller.id_key;
	if (typeof mainComponentTipo !== 'string' || idKey === undefined || idKey === null) return [];
	return slotData.filter((entry) =>
		dataframeEntryMatches(entry, mainComponentTipo, idKey, frameTipo),
	);
}

/**
 * Caller-aware slot write merge (PHP component_dataframe::set_data :187):
 * a single slot tipo stores frames for ALL items of the main component on
 * the same record — a naive overwrite would erase sibling items' frames.
 *
 * Algorithm:
 * 1. siblings = every stored entry NOT matching this caller context —
 *    unconditionally preserved;
 * 2. every incoming entry is NORMALIZED to the persisted-frame contract
 *    (normalizeDataframeEntry: forced dd490 + server-authoritative
 *    from/main/id_key, string section_id, transients and legacy keys
 *    stripped);
 * 3. additions = normalized entries that are not already present — compared
 *    by test_equal_properties IDENTITY against the additions accepted so far
 *    (no sibling can equal a normalized candidate), so passing the full slot array is harmless
 *    and a double-submit collapses;
 * 4. merged = siblings + additions; empty merges normalise to null.
 *
 * Steps 2 and 3 are DEFENCE IN DEPTH: with the save path now routing through
 * validateRelationInsert, entries arrive here already normalized and deduped.
 * They are repeated because this function is the last gate before the column
 * is written, and the previous version — which stamped only entries that
 * ALREADY looked like frames, and deduped on a full JSON signature — is what
 * let unreadable, duplicated frames reach a live record. A normalizer that
 * only fixes already-correct input is not a normalizer.
 */
export function mergeCallerEntries(
	fullSlotData: Record<string, unknown>[],
	incoming: Record<string, unknown>[],
	caller: DataframeCaller,
	frameTipo: string,
): Record<string, unknown>[] | null {
	// ONE validity rule, shared with the read and save doors (rqo.ts). Three
	// slightly different local rules is what let a frame slip through the gaps
	// between them and land unreadable.
	const pairing = dataframePairingOf(caller);
	if (pairing === null) {
		// No usable pairing: there is nothing to scope the merge TO, so the only
		// safe answer is to leave the slot exactly as it is. Writing the incoming
		// entries would either clobber every item's frames (no caller subset to
		// replace) or store entries with no pairing key — both worse than a
		// no-op. The save door refuses this case outright; this is the backstop
		// for any other caller.
		return fullSlotData.length === 0 ? null : [...fullSlotData];
	}
	const { main_component_tipo: mainComponentTipo, id_key: idKey } = pairing;
	const siblings = fullSlotData.filter(
		(entry) => !dataframeEntryMatches(entry, mainComponentTipo, idKey, frameTipo),
	);

	// LINEAR: one keyed lookup per entry (dataframeEntryKey) — a scan of the
	// additions per entry was O(m²) on the event loop. No sibling is asked: an
	// entry equal to a normalized candidate matches the caller, so it was never a
	// sibling (pinned by dataframe_contract_tripwire).
	const present = new Set<string>();
	const additions: Record<string, unknown>[] = [];
	for (const entry of incoming) {
		const candidate = normalizeDataframeEntry(entry, { frameTipo, mainComponentTipo, idKey });
		const key = dataframeEntryKey(candidate);
		if (present.has(key)) continue;
		present.add(key);
		additions.push(candidate);
	}

	const merged = [...siblings, ...additions];
	return merged.length === 0 ? null : merged;
}

/**
 * The data columns a pairing scan reads a main's items from, in order (the
 * dataframe_control scan and the orphan fix share them).
 */
export const DATAFRAME_DATA_COLUMNS: readonly string[] = [
	'relation',
	'string',
	'date',
	'iri',
	'geo',
	'number',
	'media',
	'misc',
	'data',
];

/** The items a row holds under `mainTipo`: the first of `columns` carrying an array at that key, else null. */
export function mainItemsOf(
	row: Readonly<Record<string, unknown>>,
	mainTipo: string,
	columns: readonly string[] = DATAFRAME_DATA_COLUMNS,
): unknown[] | null {
	for (const column of columns) {
		const data = row[column];
		if (data === null || typeof data !== 'object' || Array.isArray(data)) continue;
		const items = (data as Record<string, unknown>)[mainTipo];
		if (Array.isArray(items)) return items;
	}
	return null;
}

/** A main item a frame can pair with: an object with an `id`, not itself a frame (no id_key / section_id_key). */
function isPairableItem(item: unknown): item is { id: unknown } {
	if (item === null || typeof item !== 'object') return false;
	const record = item as Record<string, unknown>;
	return (
		record.id !== undefined && record.id_key === undefined && record.section_id_key === undefined
	);
}

/** The pairing keys the main's live items hold (`String(Number(id))`). */
export function pairableItemIds(items: readonly unknown[] | null): Set<string> {
	const ids = new Set<string>();
	for (const item of items ?? []) {
		// A non-numeric id pairs nothing (as the scan's Number() compare never did).
		if (isPairableItem(item) && Number.isFinite(Number(item.id))) ids.add(String(Number(item.id)));
	}
	return ids;
}

/** A frame's pairing key, in the same form ({@link pairableItemIds}). */
export function frameKeyOf(frame: { id_key?: unknown; section_id_key?: unknown }): string {
	return String(Number(frame.id_key ?? frame.section_id_key));
}

/**
 * Every item id the main's HISTORY ever held, in any language (the Time
 * Machine's own input to its pairing law — time_machine.ts readOtherLangItemIds,
 * every row read as one lane).
 */
export async function historyKnownItemIds(
	target: { sectionTipo: string; sectionId: number },
	mainTipo: string,
): Promise<Set<string>> {
	const { readOtherLangItemIds } = await import('../db/time_machine.ts');
	const ids = await readOtherLangItemIds(
		{ sectionTipo: target.sectionTipo, sectionId: target.sectionId, componentTipo: mainTipo },
		[],
		null,
		true,
	);
	return new Set([...ids].map((id) => String(Number(id))));
}

/**
 * THE ORPHAN LAW (RCX-276) — ONE definition for the integrity scan, the fix and
 * the Time Machine (relations/dataframe_slots.ts isStaleItemFrame): a frame is
 * an ORPHAN when its key names an item the main's history knew (`known`) that
 * the live main no longer holds (`held`) — that item was deleted. A key the
 * history never knew is a frame saved BEFORE its item (frame-first — the save
 * order is the curator's): legitimate, restorable, never removed.
 */
export async function isOrphanFrame(
	frame: { id_key?: unknown; section_id_key?: unknown },
	known: ReadonlySet<string>,
	held: ReadonlySet<string>,
): Promise<boolean> {
	const { isStaleItemFrame } = await import('./dataframe_slots.ts');
	return isStaleItemFrame({ id_key: frameKeyOf(frame) }, known, held);
}

/**
 * ORPHAN-FIX WRITE (S2-06, RCX-276) — the persistence half of the dataframe
 * integrity fix-mode (the dataframe_control maintenance widget's run_fix).
 *
 * The widget's scan identifies orphan frames from a TABLE SCAN snapshot that
 * can be minutes stale. Inside ONE transaction this helper:
 *
 *  1. locks the row (`FOR NO KEY UPDATE`) and reads it live;
 *  2. RE-JUDGES every scanned orphan under the lock: it must still be stored
 *     byte-identical (an entry edited since the scan is left alone) AND still
 *     be an orphan by THE ORPHAN LAW against the LIVE main and its history
 *     ({@link isOrphanFrame}) — a main item restored since the scan pairs its
 *     frame again, and a frame-first frame is never one;
 *  3. strips per slot KEY through the record-write chokepoint's REMOVAL-LAW
 *     entry (persistRelationRemovalKeys — stamps, relation_search, the
 *     post-write obligations, `actor` as the author), and
 *  4. records the main's lg-nolan frame-lane history row for each stripped
 *     slot (dataframe_slots.ts recordKeyChangeRows), like every other door that
 *     changes a frame.
 *
 * Returns the number of entries actually removed (0 when nothing still
 * qualifies or the row vanished).
 */
export async function fixDataframeOrphanEntries(
	table: string,
	sectionTipo: string,
	sectionId: number,
	orphans: readonly Record<string, unknown>[],
	actor: number,
): Promise<number> {
	if (orphans.length === 0) return 0;
	const signatures = new Set(orphans.map((entry) => JSON.stringify(entry)));
	return withTransaction(async () => {
		const target = { table, sectionTipo, sectionId };
		const row = await lockedRowColumns(target);
		if (row === null) return 0;
		const judge = orphanJudge(target, row, signatures);
		let removed = 0;
		for (const [slotTipo, entries] of Object.entries(relationBagOf(row))) {
			removed += await stripSlotOrphans(target, slotTipo, entries, judge, actor);
		}
		return removed;
	});
}

/**
 * The row's data columns read BY the locking statement itself (null = no row:
 * nothing to fix) — the re-judge sees exactly the row it holds, never a read
 * taken before (or beside) the lock. Column names are the fixed constant above.
 */
async function lockedRowColumns(target: {
	table: string;
	sectionTipo: string;
	sectionId: number;
}): Promise<Record<string, unknown> | null> {
	assertMatrixTable(target.table);
	const columns = DATAFRAME_DATA_COLUMNS.map((column) => `"${column}"`).join(', ');
	const rows = (await sql.unsafe(
		`SELECT ${columns} FROM "${target.table}" WHERE section_tipo = $1 AND section_id = $2 FOR NO KEY UPDATE`,
		[target.sectionTipo, target.sectionId],
	)) as Record<string, unknown>[];
	return rows[0] ?? null;
}

/** The row's relation bag (an object), else empty. */
function relationBagOf(row: Readonly<Record<string, unknown>>): Record<string, unknown> {
	const relation = row.relation;
	return relation !== null && typeof relation === 'object' && !Array.isArray(relation)
		? (relation as Record<string, unknown>)
		: {};
}

/** The under-lock verdict on one stored entry: scanned (byte-identical) AND still an orphan. */
function orphanJudge(
	target: { sectionTipo: string; sectionId: number },
	row: Readonly<Record<string, unknown>>,
	signatures: ReadonlySet<string>,
): (entry: unknown) => Promise<boolean> {
	const known = new Map<string, Set<string>>();
	return async (entry) => {
		if (!signatures.has(JSON.stringify(entry))) return false;
		const frame = entry as { main_component_tipo?: unknown; id_key?: unknown };
		const mainTipo = String(frame.main_component_tipo);
		const knownIds = known.get(mainTipo) ?? (await historyKnownItemIds(target, mainTipo));
		known.set(mainTipo, knownIds);
		return isOrphanFrame(frame, knownIds, pairableItemIds(mainItemsOf(row, mainTipo)));
	};
}

/** Strip one slot key's judged orphans through the chokepoint + the main's frame-lane history row. */
async function stripSlotOrphans(
	target: { table: string; sectionTipo: string; sectionId: number },
	slotTipo: string,
	entries: unknown,
	judge: (entry: unknown) => Promise<boolean>,
	actor: number,
): Promise<number> {
	if (!Array.isArray(entries)) return 0;
	const kept: unknown[] = [];
	for (const entry of entries) {
		if (!(await judge(entry))) kept.push(entry);
	}
	const removed = entries.length - kept.length;
	if (removed === 0) return 0;
	// CONVENTIONS §2 rationale 1 (cycle): the chokepoint and the history layer
	// reach the relation family this module sits in.
	const { persistRelationRemovalKeys } = await import('../section_record/index.ts');
	const { historyStamp, recordKeyChangeRows } = await import('./dataframe_slots.ts');
	await persistRelationRemovalKeys(
		target,
		[{ column: 'relation', key: slotTipo, value: kept.length > 0 ? kept : null }],
		{ userId: actor },
		{ actor },
	);
	await recordKeyChangeRows(
		target,
		slotTipo,
		{ before: entries, after: kept, requestLang: 'lg-nolan' },
		historyStamp(actor, null),
	);
	return removed;
}

// ---------------------------------------------------------------------------
// INLINE id_key VALUE API (PHP trait.dataframe_common.php :833-960) — the
// dataframe contract applied to INLINE VALUE ITEMS of a non-locator
// component (e.g. the relation sibling-order component_number): every value
// item pairs with ONE item of its main component by id_key. On the value
// side the pairing key is the item's own `id` (set EQUAL to id_key, never
// auto-allocated — PHP add_value_by_id_key :872); frame LOCATORS carry the
// separate `id_key` field. These are pure array functions; callers persist
// the returned arrays themselves. MUST NOT be used on component_dataframe
// slots (they store locators, not inline items — PHP :802 guard).
// ---------------------------------------------------------------------------

/** Inline items paired with the given main item id (PHP get_data_by_id_key :833). */
export function getInlineDataByIdKey(
	items: readonly { id?: number | string }[],
	idKey: number,
): { id?: number | string }[] {
	return items.filter((item) => item.id !== undefined && Number(item.id) === idKey);
}

/**
 * Append a new inline value item paired by id_key (PHP add_value_by_id_key
 * :864): the item's `id` is set to id_key DIRECTLY — the pairing contract
 * requires the value item's id to equal the parent-link locator's item id.
 */
export function addInlineValueByIdKey(
	items: readonly unknown[],
	value: unknown,
	idKey: number,
): unknown[] {
	return [...items, { value, id: idKey }];
}

/** Remove every inline item paired with id_key (PHP remove_by_id_key :887). */
export function removeInlineByIdKey<T extends { id?: number | string }>(
	items: readonly T[],
	idKey: number,
): T[] {
	// Generic in the item shape so callers get back exactly what they passed
	// (the paired `value`, dataframe fields, etc. survive) — this is a pure
	// filter, so it never rewrites items.
	return items.filter((item) => !(item.id !== undefined && Number(item.id) === idKey));
}

/** The first paired inline item's value (PHP get_value_by_id_key). */
export function getInlineValueByIdKey(
	items: readonly { id?: number | string; value?: unknown }[],
	idKey: number,
): unknown {
	const matched = getInlineDataByIdKey(items, idKey) as { value?: unknown }[];
	return matched[0]?.value ?? null;
}

/**
 * Replace the paired inline item's value (PHP update_value_by_id_key):
 * updates the first match in place; no match appends a fresh paired item.
 */
export function updateInlineValueByIdKey(
	items: readonly { id?: number | string; value?: unknown }[],
	value: unknown,
	idKey: number,
): unknown[] {
	let updated = false;
	const result = items.map((item) => {
		if (!updated && item.id !== undefined && Number(item.id) === idKey) {
			updated = true;
			return { ...item, value };
		}
		return item;
	});
	return updated ? result : addInlineValueByIdKey(items, value, idKey);
}

/**
 * DELETE POLICY of a dataframe SLOT (2026-09-06,
 * WC-2026-09-06-dataframe-delete-policy-on-slot; hard value retired
 * 2026-09-29). What happens to a frame's
 * TARGET record when its pairing locator leaves the slot — on EITHER door:
 * the main-item cascade (removeDataframeDataById) and the direct frame
 * removal (the dataframe modal's Delete button → `action:'remove'` on the
 * slot itself).
 *
 * The policy is a fact about the SLOT and its target section (a frame-private
 * `rsc1242` rating is meaningless unlinked; a shared target is not), so it is
 * read from the slot node's properties, never from the main's — a main with
 * two frames may want two answers. Until this entry the engine read
 * `dataframe.delete_policy` from the MAIN node, which no shipped node ever
 * carried, while the docs and the resolver tripline put it on the slot.
 *
 * - `unlink`        — locators leave; the target survives (default).
 * - `delete_target` — soft: deleteSectionData, row kept, components emptied,
 *                     recoverable from Time Machine. The PHP opt-in.
 *
 * THERE IS NO HARD VALUE (2026-09-29,
 * WC-2026-09-29-dataframe-hard-delete-retired). A frame target is never
 * removed as a row: a past state of the main renders its frame through the
 * target, so a deleted target makes Time Machine lie about history. That is
 * why v6 RETIRED `properties.hard_delete: true` on purpose — its client branch
 * was commented out with "REMOVED because time machine needs to show the
 * previous state, so, never deletes it". The key stays on ~58 slot nodes and
 * is INERT (RETIRED_PROPERTY_KEYS, ontology/property_census.ts); the
 * 2026-09-06 entry that read it as a hard delete misread that retirement.
 * Anything but `delete_target` — `hard_delete`, a `delete_target_record`
 * written in that window, a typo — is `unlink`: an unknown spelling never
 * destroys data.
 */
export type DataframeDeletePolicy = 'unlink' | 'delete_target';

export function dataframeDeletePolicyOf(slotProperties: unknown): DataframeDeletePolicy {
	if (slotProperties === null || typeof slotProperties !== 'object') return 'unlink';
	const properties = slotProperties as { dataframe?: { delete_policy?: unknown } | null };
	return properties.dataframe?.delete_policy === 'delete_target' ? 'delete_target' : 'unlink';
}

/** A frame target lifted from a stored slot entry, its id in canonical (int) form. */
export interface DataframeTarget {
	section_tipo: string;
	section_id: number;
}

/**
 * The targets of the given slot entries. An entry without an address, or whose
 * stored id is not a record address (an unswept legacy string that does not
 * convert, an external id), OWNS no record: it is left alone under every
 * policy and SAID so — a destructive policy that silently passed over an
 * entry would be the narrowing the project forbids.
 */
export function dataframeTargetsOf(entries: readonly unknown[]): DataframeTarget[] {
	const targets: DataframeTarget[] = [];
	for (const entry of entries) {
		if (entry === null || typeof entry !== 'object') continue;
		const { section_tipo, section_id } = entry as { section_tipo?: unknown; section_id?: unknown };
		const id = canonicalizeStoredSectionId(section_id);
		if (typeof section_tipo !== 'string' || typeof id !== 'number') {
			console.error(
				`dataframeTargetsOf: frame entry ${JSON.stringify(entry)} names no record address — left alone under every delete policy`,
			);
			continue;
		}
		targets.push({ section_tipo, section_id: id });
	}
	return targets;
}

/**
 * Apply a slot's delete policy to the targets its removed entries addressed.
 *
 * WHEN IT RUNS — after the unlink is COMMITTED, never before. Both doors call
 * this from inside an ambient transaction (the component save, the portal
 * unlink, the whole-record delete), and a target delete is not a statement
 * that can share that transaction: `deleteSectionData` snapshots, empties
 * every component, then moves the emptied media components' files — an
 * irreversible step. Run inline inside the save's transaction it would
 * happen BEFORE the save committed, and a later failure of the same save
 * would roll the data and the locator back while the files sat under
 * `deleted/`.
 * So inside an ambient transaction the deletes are queued on the COMMIT-ONLY
 * lane (registerCommitAction): they run after COMMIT, with no ambient
 * transaction, each delete opening its own — and on ROLLBACK the queue is
 * discarded, so a target is never deleted while a locator still points at it.
 * With no ambient transaction (a script, a test) they run right here.
 *
 * FAILURE POSTURE. The write grant on every target section is asked BEFORE
 * queueing (assertFrameTargetWriteGrant) and refuses the whole request. A
 * target whose wipe still fails after commit (infrastructure, a refusal
 * deep inside the delete engine) is logged and the loop continues (PHP
 * remove_dataframe_data_by_id): the unlink has already been committed, so
 * what remains is an orphan target — survivable, reclaimable by maintenance —
 * never a dangling locator and never a poisoned transaction. The wire cannot
 * carry that failure: the response envelope was built by then, so the client
 * grammar is "unlinked; the target's wipe follows the commit".
 *
 * BULK RUNS (WC …-bulk-revert-undo-log, M1). A save carrying a bulk id passes
 * it here, and the data wipe is handed it: it writes a role-4 twin of its
 * whole-record snapshot carrying the run id (time_machine.ts
 * recordBulkCascadeDelete), so the run's revert can find, restore and report
 * what its cascade emptied. The media moves stay irreversible — the revert
 * reports them as inexact (decision D3). A nested cascade (a wiped target's
 * own `delete_target` frames) carries the same id.
 */
export async function applyDataframeDeletePolicy(
	policy: DataframeDeletePolicy,
	targets: readonly DataframeTarget[],
	userId: number,
	bulkProcessId: number | null = null,
): Promise<void> {
	if (policy === 'unlink' || targets.length === 0) return;
	await assertFrameTargetWriteGrant(policy, targets, userId);
	const run = (): Promise<void> => deleteDataframeTargets(policy, targets, userId, bulkProcessId);
	if (isInTransaction() && registerCommitAction(run)) return;
	await run();
}

/**
 * THE WRITE GRANT ON THE TARGET SECTION (2026-09-21). Every door that reaches
 * this applier was authorized on the HOST — the slot component's level, or
 * the host section's — and no request names the frame target's section, so
 * without this check a curator holding level 1 (read-only) on the frame
 * section would delete its records through the modal's Delete button. Same
 * shape as the duplicate door's re-mint (duplicate_record.ts): the level on
 * the target section is asked, and refused rather than downgraded or skipped
 * — a refused unlink is recoverable, a record deleted in a section the
 * curator cannot write is not. Asked BEFORE anything is queued and inside the
 * caller's transaction, so the refusal rolls the unlink back with it and the
 * wire answers `perm.denied`; the superuser resolves to level 3.
 */
async function assertFrameTargetWriteGrant(
	policy: DataframeDeletePolicy,
	targets: readonly DataframeTarget[],
	userId: number,
): Promise<void> {
	// CONVENTIONS §2 rationale 1 (cycle): security/permissions.ts reaches the
	// resolver and the matrix, which the relation family sits above.
	const { getSectionPermissions, resolvePrincipal } = await import('../security/permissions.ts');
	const principal = await resolvePrincipal(userId);
	for (const sectionTipo of new Set(targets.map((target) => target.section_tipo))) {
		// THE WRITE-SECTION SCOPE (audit RCD-30 sibling,
		// WC-2026-11-28-write-scope-inverse-frames): an MCP/agent write names the
		// HOST; the frame target's section is discovered here. Under an allowlist
		// that lacks it the request is refused before anything is queued.
		assertSectionInWriteScope(sectionTipo, 'applyDataframeDeletePolicy');
		if ((await getSectionPermissions(principal, sectionTipo)) < 2) {
			throw new DedaloError('perm.denied', {
				message:
					`dataframe delete policy '${policy}': user ${userId} holds no write grant ` +
					`(level 2) on the frame target section '${sectionTipo}' — the frame is not unlinked`,
				coordinates: {
					target_section_tipo: sectionTipo,
					required: 2,
					operation: policy,
				},
			});
		}
		await assertFrameTargetsInRecordScope(policy, principal, sectionTipo, targets);
	}
}

/**
 * THE RECORD SCOPE OF THE TARGETS (RCX-127): the section grant alone let an
 * editor empty frame-target records of projects they cannot see. Every
 * EXISTING target must be a record the actor may reach (the one predicate,
 * security/record_scope.ts scopeRecords: grant + projects + record ACL;
 * unrestricted global admins unscoped, a global admin's own dd478 allow-list
 * binds them — RCY-163) — one out-of-scope target refuses the whole unlink, as the
 * section check does. A dangling target (no row) has nothing to wipe and is
 * never refused (a locator may name a missing record).
 */
async function assertFrameTargetsInRecordScope(
	policy: DataframeDeletePolicy,
	principal: Principal,
	sectionTipo: string,
	targets: readonly DataframeTarget[],
): Promise<void> {
	// a global admin is unscoped EXCEPT by their own dd478 list (RCY-163): with
	// one, scopeRecords applies it
	const { globalAdminAllowList } = await import('../security/filter_records.ts');
	if ((await globalAdminAllowList(principal))?.unrestricted === true) return;
	const ids = targets
		.filter((target) => target.section_tipo === sectionTipo)
		.map((target) => target.section_id);
	// CONVENTIONS §2 rationale 1 (cycle): security/record_scope.ts reaches the
	// search assembler, which reaches the relation family this module sits in.
	const { scopeRecords } = await import('../security/record_scope.ts');
	const table = await getMatrixTableFromTipo(sectionTipo);
	const existing =
		table === null ? [] : [...(await readExistingSectionIds(table, sectionTipo, ids))];
	const reachable = new Set(await scopeRecords(principal, sectionTipo, existing));
	const outside = existing.find((id) => !reachable.has(id));
	if (outside === undefined) return;
	throw new DedaloError('perm.denied', {
		message:
			`dataframe delete policy '${policy}': user ${principal.userId} may not reach the frame ` +
			`target ${sectionTipo}/${outside} (record scope) — the frame is not unlinked`,
		coordinates: { target_section_tipo: sectionTipo, operation: policy },
	});
}

/** The wipes themselves — one owned transaction per target, log-and-continue. */
async function deleteDataframeTargets(
	policy: DataframeDeletePolicy,
	targets: readonly DataframeTarget[],
	userId: number,
	bulkProcessId: number | null,
): Promise<void> {
	// CONVENTIONS §2 rationale 1 (cycle): delete_record.ts reaches
	// relations/save.ts (removeDataframeDataById), which imports this module.
	const { deleteSectionData } = await import('../section/record/delete_record.ts');
	for (const target of targets) {
		try {
			// Called BY NAME: the dd128 write census derives its door list from
			// the call spelling. NEVER deleteSectionRecord here — a frame target
			// row is never removed (see dataframeDeletePolicyOf).
			// `undefined` keeps the door's own `now` default.
			await deleteSectionData(target.section_tipo, target.section_id, userId, undefined, {
				bulkProcessId,
			});
		} catch (error) {
			console.error(
				`applyDataframeDeletePolicy: ${policy} failed for ${target.section_tipo}/${String(target.section_id)} — the target survives as an orphan:`,
				error,
			);
		}
	}
}

/** A relation key's delete policy: `unlink` for a component that is no dataframe slot. */
async function slotDeletePolicy(tipo: string): Promise<DataframeDeletePolicy> {
	const node = await getNode(tipo);
	return node?.model === 'component_dataframe'
		? dataframeDeletePolicyOf(node.properties)
		: 'unlink';
}

/**
 * THE WHOLE-RECORD DOOR: when a record is deleted outright, every dataframe
 * slot it carried loses its frames with the row — and each slot's policy
 * still applies to the targets those frames addressed (a `delete_target`
 * slot must not keep its frame-private data because the curator deleted the
 * coin instead of the valuation). Called by deleteSectionRecord with the
 * snapshot's `relation` bag, inside its transaction; the deletes queue on the
 * commit lane like every other door. `keptBag` is what the record still holds in
 * those slots (a data wipe on a virtual section leaves the frames of the mains it
 * hides): a target one of them links is not released (noLongerLinked).
 */
export async function applyOwnFramePolicies(
	relationBag: unknown,
	keptBag: Readonly<Record<string, readonly unknown[]>>,
	userId: number,
	bulkProcessId: number | null = null,
): Promise<void> {
	if (relationBag === null || typeof relationBag !== 'object') return;
	for (const [slotTipo, entries] of Object.entries(relationBag as Record<string, unknown>)) {
		if (!Array.isArray(entries) || entries.length === 0) continue;
		const policy = await slotDeletePolicy(slotTipo);
		if (policy === 'unlink') continue;
		const released = noLongerLinked(entries, keptBag[slotTipo] ?? []);
		await applyDataframeDeletePolicy(policy, dataframeTargetsOf(released), userId, bulkProcessId);
	}
}

// ---------------------------------------------------------------------------
// WHO MAY READ A FRAME — its main's reader (SEC7-095, RDA-133/135/226).
//
// A component_dataframe slot stores the frames of every main that uses it, side by
// side. A frame says something about ONE item of its main (its target, the id_key of the
// item), so a reader who may not read the main may not read the frame, whatever they hold
// on the slot. One rule for every door that reads the slot itself: the direct get_data
// (paired and whole), the slot as a column of a section read, the slot as a column of the
// Time Machine list, whose row carries the frames of its main as of that moment, and the
// stored bag as the raw doors serve it (read_raw, the raw record view — RDA-183).
//
// THE MAIN IS JUDGED WHERE IT LIVES. Grants are keyed (section, component). A main usually
// is a component of the section that stores the frame; a SIBLING-ANCHORED slot keeps its
// frames on another section's record at the same id (stored_members.ts mainAnchorsSlotOn),
// and there the pair (frame section, main) has no grant for anybody.
// ---------------------------------------------------------------------------

const SLOT_MODEL = 'component_dataframe';

/** The section whose grant answers for `mainTipo` when its frames sit on `frameSection`. */
async function sectionOfFrameMain(
	mainTipo: string,
	slotTipo: string,
	frameSection: string,
): Promise<string> {
	if (await tipoInSectionContainment(mainTipo, frameSection)) return frameSection;
	if (!(await mainAnchorsSlotOn(mainTipo, slotTipo, frameSection))) return frameSection;
	return (await getContainingSectionTipo(mainTipo)) ?? frameSection;
}

/** The principal's level on the main of a frame stored on `frameSection`/`recordId`. */
export async function frameMainLevel(
	principal: Principal,
	frame: { section: string; slotTipo: string; recordId: number | string | null },
	mainTipo: string,
): Promise<number> {
	return getRecordComponentPermission(
		principal,
		await sectionOfFrameMain(mainTipo, frame.slotTipo, frame.section),
		mainTipo,
		frame.recordId,
	);
}

/**
 * The record with a slot's bag narrowed to the frames whose main the principal may read
 * (a CLONE when anything is withheld: the record is shared). A frame naming no main is
 * attributable to no component, so it is withheld too. `section`/`recordId` address the
 * record the bag belongs to (a Time Machine cell's subject, not its dd15 row). No
 * principal = an internal read, unfiltered; the superuser reads every main. A global admin is
 * judged by their profile like everyone (RDA-655), as the paired read of the slot is.
 */
export async function withReadableFrames(
	record: MatrixRecord,
	frame: { section: string; slotTipo: string; recordId: number | string | null },
	principal: Principal | undefined,
): Promise<MatrixRecord> {
	const entries = readComponentItems(record, frame.slotTipo, SLOT_MODEL) ?? [];
	const kept = await readableFrames(entries, frame, principal);
	if (kept.length === entries.length) return record;
	const narrowed = cloneRecord(record);
	injectComponentData(narrowed, frame.slotTipo, SLOT_MODEL, kept);
	return narrowed;
}

/** The frames of one slot's stored bag whose main the principal may read, in order. */
async function readableFrames(
	entries: readonly unknown[],
	frame: { section: string; slotTipo: string; recordId: number | string | null },
	principal: Principal | undefined,
): Promise<readonly unknown[]> {
	if (principal === undefined || principal.userId === SUPERUSER_ID) return entries;
	const readable = new Set<unknown>();
	const mains = new Set(entries.map(mainOfFrame).filter((main) => typeof main === 'string'));
	for (const main of mains) {
		if ((await frameMainLevel(principal, frame, main)) >= 1) readable.add(main);
	}
	return entries.filter((entry) => readable.has(mainOfFrame(entry)));
}

function mainOfFrame(entry: unknown): unknown {
	return (entry as { main_component_tipo?: unknown } | null)?.main_component_tipo;
}

/**
 * One stored relation slice as a RAW door serves it (read_raw, the raw record view): a
 * dataframe slot's is narrowed as {@link withReadableFrames} does; any other is itself.
 */
export async function readableSlice(
	slice: unknown,
	frame: { section: string; slotTipo: string; recordId: number | string | null },
	principal: Principal | undefined,
): Promise<unknown> {
	if (!Array.isArray(slice) || (await getModelByTipo(frame.slotTipo)) !== SLOT_MODEL) return slice;
	return readableFrames(slice, frame, principal);
}
