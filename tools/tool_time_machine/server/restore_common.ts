/**
 * Shared restore primitives for the two time-machine WRITE doors
 * (`apply_value` and `bulk_revert_process`).
 *
 * Both doors deliberately bypass `saveComponentData` — only the direct path
 * (the write chokepoint + a time-machine writer: recordTimeMachine for
 * apply_value, the undo-log pair `recordBulkPair` for the bulk revert) can
 * replay a stored image without the save pipeline's defaults firing.
 *
 * WHAT THE BYPASS NO LONGER COSTS (CLOSURE_PLAN Step 2, the obligation ledger):
 * the side effects PHP's `component_common::save()` performed — the observer
 * cascade (`propagate_to_observers`, class.component_common.php:2147) and the
 * `relation_search` index — used to be reproduced here, door by door, and the
 * doors that forgot them left mirrors stale (audit 2026-08, P2; CORE-1). They
 * are now obligations of the write chokepoint itself
 * (section_record/record_write.ts §3e): every restore write declares its
 * before/after to the ledger, and the index is derived in the same UPDATE. The
 * removed-set rule lives with the ledger (obligation_ledger.ts
 * removedLocators); this module keeps only the stored-items reader.
 *
 * WHAT THE BYPASS MUST STILL ASK (RCD-21 sibling, WC-2026-11-28-tm-restore-parent-link-rule):
 * the relation insert door's ADDED-LINK laws — principal judgements the
 * chokepoint cannot make: the PARENT-LINK RULE and (RCY-073,
 * WC-2026-12-13-tm-restore-added-locators) the ADDED-RELATION-LOCATORS RULE
 * (project membership, preset owner). Every restore write of these doors (each
 * `persistRestoredKeys` key write, the whole-record `persistRecordColumns` /
 * `persistRecordBirth` of tool_time_machine.ts) is preceded, in its transaction,
 * by relations/restored_relation_rule.ts assertRestoredRelationKeysAllowed with
 * the keys it puts back (gate test/unit/parent_link_rule_doors_native.test.ts, whose census
 * counts one judgement per restore write).
 *
 * AND THE SAVE DOOR'S SECTION-MEMBERSHIP LAW (RCD-50 TM twin,
 * WC-2026-11-28-save-section-membership addendum): every KEY restore
 * (apply_value's component restore, the bulk unit's writeRevertedKey and
 * writeComposedUnit) asks assertRestoredKeysStored with the keys it writes,
 * beside the parent-link judgement — a history row of a component the record's
 * section does not store (a legacy foreign key) is never written back as a
 * value: `request.invalid_data`, the transaction rolls back, no TM row. A key
 * write REMOVING such a key (null — an absent image) is served: absence is no
 * data of nothing. So is a SHRINK of it — every item written is an item the
 * locked live key already holds (a multiset: a duplicate is new data), e.g. a
 * language lane removed while the others stay: it removes, it adds nothing.
 * A member alias whose own node is malformed (resolveDataTipo throws
 * `ontology.invalid_node`) is no door — its own saves are refused where it is
 * resolved, and it must not turn an unrelated key's refusal into its error
 * (stored_members.ts isComponentTipo's reasoning). NOT asked of a whole-record IMAGE (persistRecordColumns /
 * persistRecordBirth, the wiped record's writeWipedKey): the record's own past
 * image is put back as it was, and refusing a legacy key in it would make the
 * record unrecoverable. Gate test/unit/tm_restore_section_membership_native.test.ts.
 */

import type { MatrixJsonbColumn } from '../../../src/core/db/matrix.ts';
import { readMatrixRecord } from '../../../src/core/db/matrix.ts';
import { DedaloError } from '../../../src/core/errors/dedalo_error.ts';
import { resolveDataTipo } from '../../../src/core/ontology/alias.ts';
import { getNode } from '../../../src/core/ontology/resolver.ts';
import {
	assertSectionStoresTipo,
	isSectionStoredTipo,
	sectionStoredTipos,
} from '../../../src/core/section/record/stored_members.ts';
import type { RecordWriteTarget, SavePathItem } from '../../../src/core/section_record/index.ts';

/** The stored items of one component key (`[]` when the record or key is absent). */
export async function readComponentItems(
	table: string,
	sectionTipo: string,
	sectionId: number,
	column: string,
	componentTipo: string,
): Promise<unknown[]> {
	const record = await readMatrixRecord(table, sectionTipo, sectionId);
	const bag = record?.columns[column as MatrixJsonbColumn];
	if (bag === null || bag === undefined || typeof bag !== 'object') return [];
	const value = (bag as Record<string, unknown>)[componentTipo];
	if (value === null || value === undefined) return [];
	return Array.isArray(value) ? value : [value];
}

/**
 * The member ALIASES of `sectionTipo` whose data lands under `key` — a stored
 * key reached only through a component_alias door (the alias is the member,
 * its target's tipo is the key the record carries).
 */
async function aliasDoorsOf(sectionTipo: string, key: string): Promise<string[]> {
	const doors: string[] = [];
	for (const member of await sectionStoredTipos(sectionTipo)) {
		// The NODE's model (stored_members.ts isComponentTipo's reasoning).
		if ((await getNode(member))?.model !== 'component_alias') continue;
		if ((await aliasDataTipo(member)) === key) doors.push(member);
	}
	return doors;
}

/** An alias member's data tipo; null when its node is malformed (no door — see the header). */
async function aliasDataTipo(member: string): Promise<string | null> {
	try {
		return await resolveDataTipo(member);
	} catch (error) {
		if (error instanceof DedaloError && error.code === 'ontology.invalid_node') {
			// swallow:probe malformed alias node returns null
			return null;
		}
		throw error;
	}
}

/**
 * A SHRINK: every written item deep-equals a distinct item the live key holds
 * (read inside the restore's transaction, under its lock) — the write adds nothing.
 */
async function isShrinkOfLive(target: RecordWriteTarget, write: SavePathItem): Promise<boolean> {
	const live = await readComponentItems(
		target.table,
		target.sectionTipo,
		target.sectionId,
		write.column,
		write.key,
	);
	const written = Array.isArray(write.value) ? write.value : [write.value];
	const unmatched = [...live];
	for (const item of written) {
		const at = unmatched.findIndex((candidate) => Bun.deepEquals(candidate, item, true));
		if (at === -1) return false;
		unmatched.splice(at, 1);
	}
	return true;
}

/**
 * THE MEMBERSHIP LAW OF A KEY RESTORE (see the header): refuse a write of a
 * VALUE under a key the target record's section does not store (nor reaches
 * through a member alias). A removal (null) or a shrink of the live key passes. Throws the save door's
 * `request.invalid_data` — inside the restore's transaction, which rolls back.
 */
export async function assertRestoredKeysStored(
	target: RecordWriteTarget,
	savePath: readonly SavePathItem[],
): Promise<void> {
	for (const write of savePath) {
		if (write.value === null || write.value === undefined) continue;
		if (await isSectionStoredTipo(target.sectionTipo, write.key)) continue;
		if (await isShrinkOfLive(target, write)) continue;
		const doors = await aliasDoorsOf(target.sectionTipo, write.key);
		await assertSectionStoresTipo(target.sectionTipo, [write.key, ...doors], target.sectionId);
	}
}
