/**
 * record_write — THE write chokepoint for key-level and column-level matrix
 * record persistence. TS re-expression of PHP section_record::save_key_data /
 * save_component_data / save / save_column (class.section_record.php:661/:805/
 * :539/:601) as stateless functions.
 *
 * Every writer that persists component keys into a matrix record MUST route
 * through persistRecordKeys (grep-gated by test/unit/section_record.test.ts):
 * that is what guarantees the PHP write contract everywhere —
 *
 *   1. AUDIT MERGE — the record's modified stamps (dd197 modified_by_user
 *      locator + dd201 modified_date) land in the SAME UPDATE statement as the
 *      component value (PHP save_component_data merges the metadata save_path
 *      before ONE update_by_key). Skipped for the Activity section and when no
 *      user is given (PHP build_modification_data :1584).
 *   2. KEY-REMOVAL SEMANTICS — value null removes the key with the exact PHP
 *      end state (oracle-verified): the column keeps '{}' after its last key,
 *      and a NULL column stays NULL (the PHP save_key_data "columns_to_delete"
 *      guard). Implemented inside updateMatrixKeysData via `#-`.
 *   3. SAVE EVENT — dependent caches invalidated after every persist
 *      (save_event.ts).
 *   3b. THE SECURITY REACTION — a write onto a USERS (dd128) or PROFILES (dd234)
 *      record drops the security caches AND, for the account-transition
 *      components, ends that account's live credentials (security/revocation.ts
 *      reactToRecordComponentWrite). It hangs off THIS chokepoint for the same
 *      reason the audit stamps do: the alternative was one door remembering.
 *      `persistRecordKeys` reached NO invalidation at all, so a password rewritten
 *      through tool_propagate_component_data, a profile restored by the time
 *      machine, or an observer mirror onto dd128 revoked nothing and left every
 *      security cache stale. Two lanes, not one: the cache clears are idempotent
 *      and ride deferPostTransaction, the revocation is destructive and rides the
 *      COMMIT-ONLY lane.
 *   3c. THE RAG SEAM — every persisted write enqueues the record for re-indexing
 *      (PHP save() :988 enqueue_index). It fires from the SAME post-write hook as
 *      the save event (P1-8 / DATA-17, 2026-09-03): before that only
 *      persistRecordColumns and one save branch fired it, so a record delete
 *      rewrote every holder's relation bag through persistRecordKeys and enqueued
 *      NONE of them — the vector store kept naming the deleted target.
 *   3d. ONE HOOK, NOT THREE REMEMBERED CALLS — `afterRecordWrite` is the single
 *      post-write obligation hook of this module: save event + security reaction
 *      + RAG event. Every writer in this module ends in it, and the two record
 *      INSERT doors that bypass this module by design (create_record.ts,
 *      duplicate_record.ts) call it too, so "which obligations does this door
 *      fire" has exactly one answer. Gated by
 *      test/unit/write_obligations_tripwire.test.ts (doors × obligations, census
 *      TOTAL over the raw matrix_write callers) + write_obligations_native.test.ts.
 *   3e. THE DERIVED WRITES (CLOSURE_PLAN Step 2 — the obligation ledger,
 *      WC-2026-09-30-record-write-obligation-ledger). The chokepoint OWNS every
 *      derived write of a record write, so no door has one to remember:
 *        - the OBSERVER cascade — every writer here declares WHAT changed
 *          (`observed`, REQUIRED on afterRecordWrite): per key, the value before
 *          (read under the row lock, in the write's transaction) and after; the
 *          ledger (obligation_ledger.ts) drains it after COMMIT;
 *        - the `relation_search` ancestor index — derived from the value in the
 *          SAME UPDATE (relations/save.ts deriveRelationSearch), under the SAVE
 *          law for every writer but the three REMOVAL doors'
 *          (persistRelationRemovalKeys);
 *        - a COVERED OBSERVER slot (a mirror) and its frames are ONE unit
 *          (pinCoveredObserverSlots): a whole-record write over a live row keeps
 *          the live unit; a NEW record's birth stores none; an undelete stores
 *          the snapshot's (its ids pair its frames) — never declared, always
 *          recomputed from truth after COMMIT, whose hop tells the slot's own
 *          observers.
 *      The four escape hatches are separate ENTRY FUNCTIONS, not flag values,
 *      so the write census can see exactly who takes them (write_obligations leg
 *      B4): the removal law (persistRelationRemovalKeys — the three removal
 *      doors), the two cascade-owned writes (persistObserverMirrorKeys — the
 *      mirror recompute alone; persistObserverResaveKeys — the observer
 *      default branch's re-save through its own save rules alone, §3f) and the
 *      component restore (persistRestoredKeys — a
 *      restored covered slot is recomputed, never propagated). A write with no
 *      observed and no indexed key pays nothing: no transaction, no extra read.
 *   3f. THE KEY SAVE RULES (portal order model, WC-2026-10-31-portal-order-model) —
 *      every key a key entry writes passes `applyKeySaveRules` BEFORE it is
 *      persisted (and before its observed `after` is declared): today ONE rule,
 *      a relation key whose component declares a per-ddo `order` is written
 *      SORTED by that order (relations/order_locators.ts sortByDeclaredOrder —
 *      the one ordering function the read path and the reconcile share);
 *      identity for every other key. Every door therefore stores the declared
 *      order: the four key entries, the whole-record restore
 *      (persistRecordColumns) and every BIRTH (writeBirth, prepareBirthColumns —
 *      create-with-values and duplicate). The atomic append REFUSES a
 *      declared-order key (a concatenation cannot sort): save_component routes
 *      such an insert to the full-array persist under its own row lock.
 *   3g. THE MACHINE-NAME RULES (ontology machine names, plan §4 —
 *      WC-2026-11-04-ontology-machine-names; machine_name_save.ts): a key write
 *      onto an ontology node record (`<tld>0`, or a localontology0 override)
 *      touching the name / flag / label / model keys runs INSIDE one transaction
 *      with its own row lock and verdict, in the MODE its entry declares
 *      (KeyWriteMode.machineNames, owner decisions D4–D7): `stage` — the user
 *      save entry (persistRecordKeys) and the atomic append COMMIT a write that
 *      introduces a STAGED kind (without_flag / required / flag_mismatch), the
 *      record registered for the post-commit `ontology.machine_name_staged`
 *      notice, and REFUSE a hard one (invalid, the D5 emptying, every override
 *      kind); `strict` — the removal and observer entries (a record delete's
 *      inverse strip of ontology6 included) refuse EVERY introduced violation
 *      (typed `ontology.machine_name_*`, 400, rolled back), as does any write
 *      run inside machine_name_save.ts withStrictMachineNameRules (the
 *      converter); `convert` — the RESTORE entries (persistRestoredKeys,
 *      persistRecordColumns, the birth) are never refused — the restored state
 *      passes through the conversion kernel (ontology/machine_name_rules.ts).
 *      Armed only on an ontology that defines ontology43 + ontology44.
 *   3h. THE LOCATOR-TARGET LAW (T1-19 / D01 —
 *      WC-2026-11-12-locator-target-deleted-refused; locator_targets.ts): a key
 *      write that ADDS a locator takes `FOR KEY SHARE` on the target row (held
 *      to COMMIT — the record delete's `FOR UPDATE` on its target conflicts) and
 *      is REFUSED (`relation.target_deleted`, 409, nothing written) when the
 *      target is a deleted record. Declared per ENTRY (KeyWriteMode.targets):
 *      `verify` — persistRecordKeys, persistObserverResaveKeys and the atomic
 *      append; `exempt` (with its reason) — the removal law, the observer
 *      mirror and the component restore. Only ADDED targets are locked (against an
 *      unlocked read, BEFORE the owner row when nothing holds it — the save
 *      door's pre-lock order); a KEPT target never is (locking it after an
 *      ambient owner lock deadlocks against its delete). The lock-mode law beside it: every writer's row lock is
 *      `FOR NO KEY UPDATE` (never conflicts with KEY SHARE); `FOR UPDATE` only
 *      where the row is deleted.
 *   3i. THE IMAGE_ID STEM RULES (T1-10 C20/C22 + RCD-37 —
 *      WC-2026-11-12-image-id-media-file-stem; media/stem_rules.ts): a write of
 *      a key a component_image names its FILES by (an image_id sibling, or its
 *      bucket sibling) is judged under the owner's row lock: the stem is held
 *      by no other record (C20) or media address (RCD-37), and is not changed
 *      while files exist under the current one (C22) — `media.stem_in_use` /
 *      `media.stem_locked`, nothing written. By EVERY entry that writes one:
 *      the key entries (writeKeys), the whole-record write (persistRecordColumns
 *      — a sibling its carried column lacks is written EMPTY, so ruled as
 *      empty) and the birth (writeBirth — judged BEFORE the insert, while the
 *      address holds no row). The atomic append never carries one (refused in
 *      assertAppendableKey). Until 2026-12-13 (RCY-061) only the key entries
 *      ruled it: a Time Machine section restore or undelete wrote a stem two
 *      live records then shared. Gate: test/unit/stem_rules_whole_record_native.test.ts.
 *   3j. ROOT'S PASSWORD IS NOT WRITTEN HERE (S07, owner ruling 2026-11-19 —
 *      WC-2026-11-21-root-password-write-refused; security/root_password_guard.ts):
 *      a write that CHANGES dd133 of the root user record (dd128/-1) is refused
 *      (`record.root_password_write_refused`, 403, nothing written) by EVERY
 *      entry — the key entries and the atomic append (a path naming the key),
 *      the whole-record write (the key's stored value differs, judged under the
 *      row lock) and the birth (the columns carry it). No principal is read: no
 *      caller is admitted, root included. The one write let through is the
 *      login-time cost upgrade (same password, re-hashed), recognised by its own
 *      scope. Gate: test/unit/root_password_write_refusal_native.test.ts.
 *   3k. A COVERED OBSERVER SLOT IS NOT HAND-EDITED (owner ruling 2026-11-27 —
 *      the dated addendum on WC-2026-09-30-record-write-obligation-ledger): a
 *      set_dato_external mirror is derived data. A hand write
 *      (persistRecordKeys) is judged under the row lock (coveredSlotWriteKept):
 *      the same items BY ADDRESS, the save path's own rewrites set aside; a
 *      pure reorder lands only on a 'stored'-order law (a 'desired'-order law
 *      owns the order) — else `record.derived_slot`, nothing is written; the
 *      atomic append and the portal unlink refuse it outright. The machinery's
 *      own doors (mirror, re-save, restore, removal law, birth) are unchanged.
 *      Gate: test/unit/covered_slot_write_refusal_native.test.ts.
 *   3l. A USERNAME NAMES ONE ACCOUNT (RCD-19 sibling —
 *      WC-2026-11-28-username-unique-on-save; username_rule.ts): a write onto a
 *      users record (dd128) that ADDS a dd132 value another dd128 record holds is
 *      refused (`resource.conflict`, 409, nothing written) by EVERY entry — the
 *      key entries (own transaction: added targets, then the owner row, then the
 *      value's claim lock), the atomic append, the whole-record write, the birth
 *      and the INSERT doors' birth judge (assertBirthLocatorTargetsLive). Login
 *      fails closed on a shared name, so a collision written was a lockout.
 *      Gate: test/unit/username_unique_save_native.test.ts.
 *   3m. THE RECOVERY EMAIL IS A CREDENTIAL (RCY-160, owner ruling E8 —
 *      WC-2026-12-13-recovery-email-current-password;
 *      security/recovery_email_change.ts): a write onto a users record (dd128)
 *      that changes dd134 is judged BEFORE it lands by every entry that can carry
 *      it — the key entries and the atomic append (the keys they name), the
 *      whole-record write (the keys whose stored value differs, under its row
 *      lock): a SELF-SERVICE change without the proven current password is
 *      refused (`auth.current_password_required` / `_throttled`, nothing
 *      written), and the previous address is captured; once the write has
 *      landed, the notice to that address is queued on the COMMIT-only lane. The
 *      transition itself (sessions, recovery codes) is §3b's. The birth is not
 *      asked (no previous address; no self-service birth).
 *      Gate: test/unit/recovery_email_change_native.test.ts.
 *   3n. ITEM COUNTERS NEVER DECREASE (RCZ-111): `meta` holds each component's
 *      item-id counter (`{<tipo>: [{count: N}]}`, the allocator's monotonic
 *      source — matrix_write.ts allocateComponentItemId). A whole-record write
 *      over a LIVE row (the Time Machine's restore of an older image) writes
 *      every counter at max(image, live), and keeps a live counter the image
 *      lacks: an older image's counter re-minted retired item ids, and a TM
 *      frame of the retired item then re-paired to the new one. Other `meta`
 *      entries are the image's. The birth has no live row to floor against.
 *      Gate: test/unit/tm_section_restore.test.ts (RCZ-111 leg).
 *   4. THE COMPONENT_IMAGE SVG ENVELOPE — a `media`-column write turns any
 *      `svg_file_data` its items carry into the .svg overlay file (PHP
 *      component_image::save → create_svg_file). It is here, and not in one
 *      save door, because PHP's hook is on the component save every door
 *      funnels through; see media/svg_overlay.ts prepareSvgEnvelopesForKeys.
 *      TWO HALVES (RCX-049 / RCY-043, WC-2026-08-09-image-svg-envelope-preserved addendum 2026-12-13):
 *      the VERDICT (every envelope refusal) runs BEFORE the row write, so a
 *      refused payload fails it with nothing written; the FILE is written only
 *      on the write's COMMIT (registerCommitAction), so a write that rolls back
 *      — every Time Machine Apply dry run, a later refusal, a caller's rollback
 *      — leaves the live overlay untouched. Every entry that writes a media bag
 *      reaches it: the key entries (writeKeys), the atomic append
 *      (persistAppendedKeyItems), the whole-record write (persistRecordColumns)
 *      and the birth (persistRecordBirth).
 *      Gate: test/unit/svg_envelope_on_commit_native.test.ts.
 *
 * The SQL itself stays in db/matrix_write.ts (updateMatrixKeysData /
 * updateMatrixRecord) — this module owns the contract, not the statements.
 *
 * NOT a class on purpose: the PHP class shape (per-request instance singleton,
 * lazy JSON decode) is PHP-runtime machinery — see section_record/index.ts for
 * the mapping of the concept onto TS.
 */

import { incrementCounter } from '../api/counter_store.ts';
import { canonicalEquals, canonicalJson } from '../concepts/canonical_json.ts';
import { isJsonObject } from '../concepts/guards.ts';
import { ACTIVITY_SECTION_TIPO, AUDIT_TIPOS } from '../concepts/section.ts';
import { canonicalizeStoredSectionId } from '../concepts/section_id.ts';
import { type MatrixJsonbColumn, readMatrixRecord } from '../db/matrix.ts';
import {
	appendMatrixKeyItems,
	insertMatrixRecordIfAbsent,
	type MatrixKeyWrite,
	type MatrixWriteValues,
	readMatrixKeyForUpdate,
	updateMatrixKeysData,
	updateMatrixRecord,
} from '../db/matrix_write.ts';
import { registerCommitAction, withTransaction } from '../db/postgres.ts';
import { DedaloError } from '../errors/dedalo_error.ts';
import type { PreparedSvgEnvelope } from '../media/svg_overlay.ts';
import { machineNameScope } from '../ontology/machine_name_rules.ts';
import { componentDeclaresOrder, sortByDeclaredOrder } from '../relations/order_locators.ts';
import type { RelationSearchLaw } from '../relations/save.ts';
import { auditDateItem, auditUserLocator } from '../section/record/create_record.ts';
import {
	coveredExternalObserverOrder,
	isCoveredExternalObserverTipo,
} from '../section/record/external_laws/resolvers.ts';
import type { AfterCredentialWrite } from '../security/recovery_email_change.ts';
import {
	assertAddedLocatorTargetsLive,
	locatorTargetsOf,
	lockAddedLocatorTargets,
	lockLocatorTargets,
} from './locator_targets.ts';
import {
	assertMachineNameAppend,
	assertMachineNameWrite,
	convertRestoredColumns,
	convertRestoredKeys,
	machineNameComponentsDefined,
} from './machine_name_save.ts';
import {
	assertObservedDeclared,
	enqueueObservedChange,
	isObservedTipo,
	type KeyChange,
	type ObservedDeclaration,
	type WriteReceipt,
} from './obligation_ledger.ts';
import { projectOntologyRecordLifecycle } from './ontology_projection.ts';
import { ownedCopy } from './owned_value.ts';
import { fireRagRecordEvent, fireSaveEvent } from './save_event.ts';
import { assertUsernamesFree, isUsernameKey, usernameItemsOfColumns } from './username_rule.ts';

/** The record a write targets. The table comes from the ontology (getMatrixTableFromTipo). */
export interface RecordWriteTarget {
	table: string;
	sectionTipo: string;
	sectionId: number;
}

/**
 * One component-key write (PHP save_path item {column, key} + its value).
 * value null ⇒ REMOVE the key (PHP set_key_data(null) / delete_key).
 */
export type SavePathItem = MatrixKeyWrite;

/**
 * The modified-audit stamp for a write. Pass `false` ONLY when the caller
 * legitimately owns its own stamping (e.g. it already carries dd197/dd201 in
 * the savePath) or PHP itself skips it (system/maintenance writes that must
 * not touch the modified metadata, e.g. cache regeneration).
 */
/** The two halves of the modified-audit pair — the only keys `AuditStamp.only` may name. */
export type ModifiedAuditTipo = (typeof AUDIT_TIPOS)['modifiedByUser' | 'modifiedDate'];

export type AuditStamp =
	| {
			userId: number;
			now?: Date;
			/**
			 * Stamp ONLY this half of the pair (`AUDIT_TIPOS.modifiedByUser` |
			 * `.modifiedDate`): a write that carries the OTHER half from its own source
			 * (the CSV import's one-sided modified column, RCX-231) — the missing half is
			 * the writer's, in the SAME update as the value. Absent: both halves.
			 */
			only?: ModifiedAuditTipo;
	  }
	| false;

/**
 * WHO the derived writes run as, and where the interactive caller wants the
 * drain's same-record observer data (§3e). REQUIRED on every entry: the actor of
 * a write is a fact the caller holds, and an omitted one used to default to
 * nothing at all — the compiler now makes every door name it.
 */
export interface WriteDerivation {
	/** The principal the observer recomputes are attributed to (their TM rows, stamps). */
	actor: number;
	now?: Date;
	/** Filled after COMMIT with the same-record observer data (PHP observers_data). */
	receipt?: WriteReceipt;
	/**
	 * Told the savePath AS WRITTEN — after the key save rules (§3f) — once the
	 * UPDATE landed: a door that echoes the stored value (save_component: a
	 * declared-order portal comes back sorted) reads it here instead of echoing
	 * the value it handed in. Key entries only.
	 */
	onWritten?: (written: readonly SavePathItem[]) => void;
	/**
	 * §3j — WHOLE-RECORD writes only (persistRecordColumns): on the ROOT user record
	 * (dd128/-1), keep the LIVE password (dd133) instead of writing the image's — the
	 * Time Machine whole-record restore of root (S07-Q7, owner ruling 2026-11-27,
	 * WC-2026-11-27-root-account-operator: "strip dd133, restore the rest"). Read
	 * under the row lock, so a racing operator reset is never undone. Ignored on
	 * every other target; without it a whole-record write that changes root's
	 * password is refused exactly as before.
	 */
	keepRootPassword?: true;
	/** Told the component keys `keepRootPassword` actually kept (the image differed from live). */
	onKept?: (keys: readonly string[]) => void;
}

/**
 * Build the modified-audit savePath items (PHP get_modified_section_save_path
 * mode 'update_record' → build_modification_data): dd197 user locator into
 * `relation`, dd201 virtual date into `date`. Empty for the Activity section
 * or a missing user — PHP :1584 returns {} for both.
 */
export function buildModifiedAuditWrites(sectionTipo: string, audit: AuditStamp): SavePathItem[] {
	if (audit === false || !audit.userId || sectionTipo === ACTIVITY_SECTION_TIPO) {
		return [];
	}
	const now = audit.now ?? new Date();
	const writes: SavePathItem[] = [
		{
			column: 'relation',
			key: AUDIT_TIPOS.modifiedByUser,
			value: [auditUserLocator(audit.userId, AUDIT_TIPOS.modifiedByUser)],
		},
		{
			column: 'date',
			key: AUDIT_TIPOS.modifiedDate,
			value: [auditDateItem(now)],
		},
	];
	return audit.only === undefined ? writes : modifiedHalf(writes, audit.only, sectionTipo);
}

/** The one stamp `only` names (AuditStamp.only). */
function modifiedHalf(
	writes: readonly SavePathItem[],
	only: unknown,
	sectionTipo: string,
): SavePathItem[] {
	const half = writes.filter((write) => write.key === only);
	// a value outside the pair would filter BOTH stamps away: an unstamped save that never
	// said skipModifiedStamp (review fold 15299b0d88..24b2d7e0e0 #4) — refused, typed
	if (half.length !== 1) {
		throw new DedaloError('internal.invariant', {
			message: `buildModifiedAuditWrites: 'only' must name one half of the modified pair (${AUDIT_TIPOS.modifiedByUser} | ${AUDIT_TIPOS.modifiedDate}), got '${String(only)}'`,
			coordinates: { section_tipo: sectionTipo },
		});
	}
	return half;
}

/**
 * Persist one or more component keys of a record — value(s) + modified-audit
 * stamps + the derived `relation_search` keys in ONE UPDATE, then the post-write
 * hook with the keys' before/after (§3e).
 *
 * This is the PHP save_component_data contract; with audit=false it degrades
 * to plain save_key_data.
 */
export async function persistRecordKeys(
	target: RecordWriteTarget,
	savePath: readonly SavePathItem[],
	audit: AuditStamp,
	derived: WriteDerivation,
): Promise<void> {
	await writeKeyEntry(target, savePath, audit, derived, {
		door: 'persistRecordKeys',
		law: 'save',
		ledger: true,
		// §3k — a hand write of a COVERED observer slot changes no item (a pure
		// reorder, or the same value), or it is refused (record.derived_slot).
		coveredSlots: 'refuse',
		targets: 'verify',
		// §3g — a user's component save: a staged machine-name kind commits (D4).
		machineNames: 'stage',
	});
}

/**
 * THE COMPONENT-RESTORE entry (§3e): persistRecordKeys for a door that writes a
 * key's PAST value — the Time Machine's apply_value and the bulk revert-undo's
 * key write (enumerated by write_obligations_tripwire leg B4). Identical to
 * persistRecordKeys for every key but a COVERED OBSERVER slot (a
 * set_dato_external mirror): its past value is a past DERIVATION — whoever
 * referenced the record THEN. It is written (it stands for the transaction, so
 * the frames the restore puts back pair to its items), but it is NEVER declared
 * as a change: propagated, the transient value reaches the slot's own observers
 * as truth — a phantom referencer's back-mirror would list this record again,
 * and the per-operation recompute dedup would keep it there. The slot is queued
 * instead for its recompute from truth after COMMIT (requestCoveredSlotRecompute,
 * same stamp posture), and THAT write hops with what it dropped (observers.ts
 * recomputeMirrorAndHop). Gated by obligation_ledger_native cases 14 and 14b–d.
 */
export async function persistRestoredKeys(
	target: RecordWriteTarget,
	savePath: readonly SavePathItem[],
	audit: AuditStamp,
	derived: WriteDerivation,
): Promise<void> {
	await writeKeyEntry(target, savePath, audit, derived, {
		door: 'persistRestoredKeys',
		law: 'save',
		ledger: true,
		coveredSlots: 'recompute',
		machineNames: 'convert',
		targets: {
			exempt:
				'a restore writes a PAST value verbatim (Time Machine); a locator to a since-deleted ' +
				'record is history, its repair is the D01 repair step, not a refusal of the restore',
		},
	});
}

/**
 * THE REMOVAL-LAW entry (§3e): identical to persistRecordKeys, except that EVERY
 * relation key it writes is re-indexed (P1-7 — the removal doors' law), not only
 * an autocomplete_hi one. Exactly four doors may take it — the portal locator
 * delete (relations/save.ts deletePortalLocator), the record delete's
 * inverse-reference strip and the data wipe (delete_record.ts), and the
 * dataframe orphan fix's frame strip (relations/dataframe.ts stripSlotOrphans,
 * RCX-276) — enumerated by write_obligations_tripwire leg B4.
 */
export async function persistRelationRemovalKeys(
	target: RecordWriteTarget,
	savePath: readonly SavePathItem[],
	audit: AuditStamp,
	derived: WriteDerivation,
): Promise<void> {
	await writeKeyEntry(target, savePath, audit, derived, {
		door: 'persistRelationRemovalKeys',
		law: 'removal',
		ledger: true,
		coveredSlots: 'change',
		// §3g — D7: an automated removal (a delete's inverse strip) never stages.
		machineNames: 'strict',
		targets: { exempt: 'the removal doors only remove locators: nothing is added' },
	});
}

/**
 * THE CASCADE-OWNED entry (§3e): the observer recompute's mirror write
 * (observers.ts recomputeExternalRelation). The save law applies — an `_hi`
 * mirror gets its ancestor index from what is actually STORED, a withheld
 * shrink included (CORE-2) — but NO ledger entry is made: the cascade hops the
 * written observer itself (emitCascadeHop, bounded and deduplicated), and a
 * ledger entry would re-enter it. Only the recompute may take it (leg B4).
 */
export async function persistObserverMirrorKeys(
	target: RecordWriteTarget,
	savePath: readonly SavePathItem[],
	audit: AuditStamp,
	derived: WriteDerivation,
): Promise<void> {
	await writeKeyEntry(target, savePath, audit, derived, {
		door: 'persistObserverMirrorKeys',
		law: 'save',
		ledger: false,
		coveredSlots: 'change',
		machineNames: 'strict',
		targets: {
			exempt:
				'a mirror is DERIVED from truth: a referencer deleted meanwhile triggers its own ' +
				"death recompute after the delete's COMMIT, under the mirror host's lock (self-healing)",
		},
	});
}

/**
 * THE REFRESH DOOR's mirror write (§3e, RCZ-087): the observer recompute's
 * write when the READ-level "update external data" refresh asked for it
 * (observers.ts refreshExternalMirror → recomputeExternalRelation
 * `ledgered: true`). Identical to persistObserverMirrorKeys but LEDGERED: the
 * written mirror's own observers are owed through the obligation ledger — a
 * dd1604 row in the write's transaction, drained after COMMIT, settled or
 * replayed — instead of an inline cascade hop with no record. The save path's
 * recompute keeps the cascade-owned entry: its ROOT save's obligation already
 * covers the chain, and a ledger entry would re-enter it. Only the recompute
 * may take it, and only the refresh passes the option (leg B4;
 * external_refresh_ledgered_native).
 */
export async function persistRefreshedMirrorKeys(
	target: RecordWriteTarget,
	savePath: readonly SavePathItem[],
	audit: AuditStamp,
	derived: WriteDerivation,
): Promise<void> {
	await writeKeyEntry(target, savePath, audit, derived, {
		door: 'persistRefreshedMirrorKeys',
		law: 'save',
		ledger: true,
		coveredSlots: 'change',
		machineNames: 'strict',
		targets: {
			exempt:
				'a mirror is DERIVED from truth: a referencer deleted meanwhile triggers its own ' +
				"death recompute after the delete's COMMIT, under the mirror host's lock (self-healing)",
		},
	});
}

/**
 * THE SECOND CASCADE-OWNED entry (§3e/§3f, portal order model —
 * WC-2026-10-31-portal-order-model + the dated addendum on
 * WC-2026-08-02-observer-relay-writes-nothing): the observer DEFAULT branch's
 * RE-SAVE (observers.ts resaveObserverThroughSaveRules) — an observer whose
 * stored value its OWN save rules (applyKeySaveRules — today: a declared-order
 * portal is re-sorted) would change, written back as those rules leave it.
 * The save law applies like any key write (the rules run again inside
 * writeKeys: idempotent over a value they produced); NO ledger entry: the
 * relay's own emitCascadeHop re-enters propagation for the observer, and a
 * ledger entry would dispatch it a second time. Its SECOND caller (2026-11-13,
 * WC-2026-11-13-observer-refresh-data) is the `refresh_data` perform's clear
 * (observers.ts applyRefreshDataClear): the same shape — an observer
 * re-written by its OWN edge, the dispatch hopping it itself. Only those two
 * may take it (write_obligations_tripwire leg B4 — the twin of the mirror row
 * above).
 */
export async function persistObserverResaveKeys(
	target: RecordWriteTarget,
	savePath: readonly SavePathItem[],
	audit: AuditStamp,
	derived: WriteDerivation,
): Promise<void> {
	await writeKeyEntry(target, savePath, audit, derived, {
		door: 'persistObserverResaveKeys',
		law: 'save',
		ledger: false,
		coveredSlots: 'change',
		machineNames: 'strict',
		targets: 'verify',
	});
}

interface KeyWriteMode {
	door: string;
	law: RelationSearchLaw;
	/** false = cascade-owned (no ledger entry, no before-image read). */
	ledger: boolean;
	/**
	 * What a written COVERED OBSERVER slot declares: `change` — like any key (the
	 * observer machinery's own doors: the mirror recompute, the re-save, the
	 * removal law's strip/wipe — a derivation, or a removal the death recompute
	 * re-derives); `recompute` — a restored past derivation: never propagated,
	 * recomputed after COMMIT (persistRestoredKeys); `refuse` — a HAND write
	 * (persistRecordKeys, §3k): judged under the row lock, refused
	 * (`record.derived_slot`) unless its item multiset equals the stored one.
	 */
	coveredSlots: 'change' | 'recompute' | 'refuse';
	/**
	 * §3h — whether an ADDED locator's target is locked and judged (`verify`), or
	 * the entry is exempt, with the reason stated where the census reads it.
	 */
	targets: 'verify' | { exempt: string };
	/**
	 * §3g — how the machine-name verdict applies to this entry: `stage` (a user's
	 * save: staged kinds commit, hard kinds refused), `strict` (automation, D7:
	 * every introduced violation refused), `convert` (a restore: never refused,
	 * converted). Inside withStrictMachineNameRules every `stage` is strict.
	 */
	machineNames: 'stage' | 'strict' | 'convert';
}

/** The COVERED OBSERVER slots among a savePath's relation keys (a restored past derivation). */
async function coveredSlotKeys(savePath: readonly SavePathItem[]): Promise<string[]> {
	const slots: string[] = [];
	for (const item of savePath) {
		if (item.column === 'relation' && (await isCoveredExternalObserverTipo(item.key))) {
			slots.push(item.key);
		}
	}
	return slots;
}

/** A stored or written key value as an item list (`[]` when absent / not an array). */
function asItems(value: unknown): unknown[] {
	return Array.isArray(value) ? value : [];
}

/**
 * The derived obligations of a savePath: the keys an observer watches (they need
 * a before-image) and the relation keys the law indexes. Both empty ⇒ the plain
 * write, exactly as before the ledger — no transaction, no extra read.
 */
async function planKeyObligations(
	savePath: readonly SavePathItem[],
	mode: KeyWriteMode,
): Promise<{
	observed: SavePathItem[];
	indexed: SavePathItem[];
	recomputed: string[];
	guarded: string[];
	targeted: SavePathItem[];
}> {
	// A restored covered slot is RECOMPUTED, never declared as a change (see mode.coveredSlots).
	const recomputed =
		mode.ledger && mode.coveredSlots === 'recompute' ? await coveredSlotKeys(savePath) : [];
	// §3k — a hand-written covered slot is JUDGED under the row lock.
	const guarded = mode.coveredSlots === 'refuse' ? await coveredSlotKeys(savePath) : [];
	const observed = mode.ledger ? await observedItems(savePath, recomputed) : [];
	return {
		observed,
		indexed: await indexedRelationItems(savePath, mode.law),
		recomputed,
		guarded,
		targeted: targetedItems(savePath, mode),
	};
}

/**
 * §3k — THE DERIVED-SLOT REFUSAL (owner ruling 2026-11-27, the dated addenda on
 * WC-2026-09-30-record-write-obligation-ledger). A COVERED observer slot is
 * derived data: the recompute rebuilds it from truth, so a hand edit it would
 * not keep must never land (it would silently vanish). Each guarded key's
 * value AS IT WILL BE STORED (after the save rules) is judged against the
 * stored value under the row lock by coveredSlotWriteKept, in the law's merge
 * order (EXTERNAL_LAW_ORDER): what the next recompute keeps passes; anything
 * else throws `record.derived_slot`, counted `record_derived_slot_refused`, and
 * the transaction rolls back (no value, no TM row, no activity row).
 */
async function assertGuardedKeys(
	target: RecordWriteTarget,
	guarded: readonly string[],
	savePath: readonly SavePathItem[],
	door: string,
	befores: ReadonlyMap<string, unknown[]>,
): Promise<void> {
	for (const item of savePath) {
		if (!isGuardedRelationItem(item, guarded)) continue;
		const before =
			befores.get(keySlot(item.column, item.key)) ?? (await lockedKeyImage(target, item, door));
		// A guarded key IS covered; a law that stopped classifying mid-request reads as the strict order.
		const order = (await coveredExternalObserverOrder(item.key)) ?? 'desired';
		if (coveredSlotWriteKept(before, asItems(item.value), order)) continue;
		throw derivedSlotRefusal(target, item.key, door);
	}
}

/** A save-path item writing a guarded (covered) relation key. */
function isGuardedRelationItem(item: SavePathItem, guarded: readonly string[]): boolean {
	return item.column === 'relation' && guarded.includes(item.key);
}

/**
 * Keys the save path REWRITES on every item, whatever the caller sent — never a
 * curator's statement, so never judged: `from_component_tipo` (forced to the
 * slot) and the client-only keys (`paginated_key`, `close_modal`).
 */
const DERIVED_SLOT_REWRITTEN_KEYS: readonly string[] = [
	'from_component_tipo',
	'paginated_key',
	'close_modal',
];

/**
 * Keys the save path FILLS on an item that lacks them (the item `id` stamp, the
 * relation `type`, a translatable slot's `lang`): judged only when the STORED
 * item carries one — a PHP-era item without them is not changed by the fill.
 */
const DERIVED_SLOT_FILLED_KEYS: readonly string[] = ['id', 'type', 'lang'];

/**
 * Whether a hand write of a covered slot only states what the next recompute
 * KEEPS. Items are matched by ADDRESS (section_tipo + canonical section_id —
 * the merge identity, external_laws/merge.ts mirrorKey), first occurrence each
 * (the merge keeps the first; the set_data door drops later duplicates):
 *   - the same addresses, each item unchanged (canonical bytes, the save-path
 *     keys above set aside, section_id canonical — a legacy string id is the
 *     same address) — an add, a remove, a swap or an edited item is refused;
 *   - order: a 'stored' law keeps the stored order, so a pure PERMUTATION
 *     lands; a 'desired' law rebuilds the bag in ITS order (the order is the
 *     value), so a reorder would vanish and is refused.
 */
export function coveredSlotWriteKept(
	stored: readonly unknown[],
	written: readonly unknown[],
	order: 'stored' | 'desired',
): boolean {
	const before = itemsByAddress(stored);
	const after = itemsByAddress(written);
	if (before.size !== after.size) return false;
	const afterAddresses = [...after.keys()];
	let position = 0;
	for (const [address, storedItem] of before) {
		if (!storedItemKept(address, storedItem, after, afterAddresses[position], order)) return false;
		position++;
	}
	return true;
}

/**
 * One stored item survives the write: (a 'desired' law) the written bag holds
 * its address at the same position, and the item written there is unchanged.
 */
function storedItemKept(
	address: string,
	storedItem: unknown,
	after: ReadonlyMap<string, unknown>,
	writtenAddressAtPosition: string | undefined,
	order: 'stored' | 'desired',
): boolean {
	if (order === 'desired' && writtenAddressAtPosition !== address) return false;
	const writtenItem = after.get(address);
	return writtenItem !== undefined && sameDerivedItem(storedItem, writtenItem);
}

/** A slot's items keyed by address, first occurrence each, in order. */
function itemsByAddress(items: readonly unknown[]): Map<string, unknown> {
	const byAddress = new Map<string, unknown>();
	for (const item of items) {
		const address = derivedItemAddress(item);
		if (!byAddress.has(address)) byAddress.set(address, item);
	}
	return byAddress;
}

/** The merge identity of an item (a non-locator item is its own canonical bytes). */
function derivedItemAddress(item: unknown): string {
	if (item === null || typeof item !== 'object' || Array.isArray(item)) return canonicalJson(item);
	const locator = item as { section_tipo?: unknown; section_id?: unknown };
	return `${String(locator.section_tipo)}|${String(canonicalizeStoredSectionId(locator.section_id))}`;
}

/** One stored item vs the item written at its address, the save path's own rewrites set aside. */
function sameDerivedItem(stored: unknown, written: unknown): boolean {
	if (!isJsonObject(stored) || !isJsonObject(written))
		return canonicalJson(stored) === canonicalJson(written);
	const project = (item: Record<string, unknown>) => {
		const projected: Record<string, unknown> = { ...item };
		for (const key of DERIVED_SLOT_REWRITTEN_KEYS) delete projected[key];
		for (const key of DERIVED_SLOT_FILLED_KEYS) {
			if (!Object.hasOwn(stored, key)) delete projected[key];
		}
		if ('section_id' in projected) {
			projected.section_id = canonicalizeStoredSectionId(projected.section_id);
		}
		return canonicalJson(projected);
	};
	return project(stored) === project(written);
}

/** §3k — the typed refusal of a hand write that changes a covered slot's items (counted). */
function derivedSlotRefusal(target: RecordWriteTarget, tipo: string, door: string): DedaloError {
	incrementCounter('record_derived_slot_refused');
	return new DedaloError('record.derived_slot', {
		message: `${door}: write refused to the COVERED observer slot '${tipo}' @ ${target.sectionTipo}/${target.sectionId} — derived data (recomputed from the records that reference it); only a reorder of its stored items may be written by hand, and only when its law keeps the stored order`,
		coordinates: {
			section_tipo: target.sectionTipo,
			section_id: target.sectionId,
			tipo,
		},
	});
}

/**
 * §3k at the doors that never reach writeKeys with a stored value to compare —
 * the atomic append (an append exists to ADD) and the portal unlink (a removal):
 * a covered relation key is refused outright. Exported for the unlink door
 * (relations/save.ts deletePortalLocator).
 */
export async function assertNotCoveredSlot(
	target: RecordWriteTarget,
	column: MatrixJsonbColumn,
	tipo: string,
	door: string,
): Promise<void> {
	if (column !== 'relation') return;
	if (await isCoveredExternalObserverTipo(tipo)) throw derivedSlotRefusal(target, tipo, door);
}

/**
 * §3h — the relation items whose value points at ≥1 record address, for a
 * `verify` entry (empty for an exempt one). Pure: no ontology read, so a write
 * with no locator in it keeps the transaction-less fast path.
 */
function targetedItems(savePath: readonly SavePathItem[], mode: KeyWriteMode): SavePathItem[] {
	if (mode.targets !== 'verify') return [];
	return savePath.filter(
		(item) => item.column === 'relation' && locatorTargetsOf(asItems(item.value)).length > 0,
	);
}

/**
 * §3h — the chokepoint's PRE-LOCK: `FOR KEY SHARE` on the targets each targeted
 * key ADDS over the key as STORED NOW (one unlocked record read — the owner row
 * is not locked yet when the chokepoint owns the transaction; the check re-judges
 * under the owner's lock, so a value that moved in between is still judged). A
 * KEPT target is never locked: after an ambient owner lock that is the inverted
 * order a concurrent delete of it deadlocks against (T1-19 review, gates R5/R6).
 */
async function lockAddedTargetsAhead(
	target: RecordWriteTarget,
	targeted: readonly SavePathItem[],
): Promise<void> {
	if (targeted.length === 0) return;
	const stored = await readMatrixRecord(target.table, target.sectionTipo, target.sectionId);
	const bag = plainBag(stored?.columns.relation);
	await lockAddedLocatorTargets(
		targeted.map((item) => ({ before: asItems(bag[item.key]), after: asItems(item.value) })),
	);
}

/** A stored jsonb column as a key bag ({} when absent or not an object). */
function plainBag(column: unknown): Record<string, unknown> {
	if (column === null || typeof column !== 'object' || Array.isArray(column)) return {};
	return column as Record<string, unknown>;
}

/** One before-image slot per (column, key). */
function keySlot(column: string, key: string): string {
	return `${column}\u0000${key}`;
}

/**
 * The BEFORE-IMAGE of every observed key, under the row lock (joining the
 * caller's lock when it already holds one): what an observer needs to learn
 * which records this write DROPPED. A vanished row is the S2-02 conflict,
 * before anything is written. The images are also kept by slot for §3h.
 */
async function observedChanges(
	target: RecordWriteTarget,
	observed: readonly SavePathItem[],
	door: string,
	befores: Map<string, unknown[]>,
): Promise<KeyChange[]> {
	const changes: KeyChange[] = [];
	for (const item of observed) {
		const before = await lockedKeyImage(target, item, door);
		befores.set(keySlot(item.column, item.key), before);
		changes.push({ column: item.column, tipo: item.key, before, after: asItems(item.value) });
	}
	return changes;
}

/** One key of the target row under the writer's row lock; a vanished row refuses (S2-02). */
async function lockedKeyImage(
	target: RecordWriteTarget,
	item: SavePathItem,
	door: string,
): Promise<unknown[]> {
	const before = await readMatrixKeyForUpdate(
		target.table,
		target.sectionTipo,
		target.sectionId,
		item.column,
		item.key,
	);
	if (before === null) assertRecordStillExists(0, target, door);
	return before ?? [];
}

/**
 * §3h — every targeted key's ADDED targets locked `FOR KEY SHARE` and judged
 * against its before-image (the observed read's when there was one), inside the
 * write's transaction, before its UPDATE. A deleted target THROWS.
 */
async function assertTargetedKeys(
	target: RecordWriteTarget,
	targeted: readonly SavePathItem[],
	door: string,
	befores: ReadonlyMap<string, unknown[]>,
): Promise<void> {
	for (const item of targeted) {
		const before =
			befores.get(keySlot(item.column, item.key)) ?? (await lockedKeyImage(target, item, door));
		await assertAddedLocatorTargetsLive(target, item.key, door, before, asItems(item.value));
	}
}

/** The savePath items an observer watches, minus the recomputed covered slots. */
async function observedItems(
	savePath: readonly SavePathItem[],
	recomputed: readonly string[],
): Promise<SavePathItem[]> {
	const observed: SavePathItem[] = [];
	for (const item of savePath) {
		if (recomputed.includes(item.key)) continue;
		if (await isObservedTipo(item.key)) observed.push(item);
	}
	return observed;
}

/** The relation items the `relation_search` law indexes. */
async function indexedRelationItems(
	savePath: readonly SavePathItem[],
	law: RelationSearchLaw,
): Promise<SavePathItem[]> {
	const { relationSearchLaw } = await import('../relations/save.ts');
	const indexed: SavePathItem[] = [];
	for (const item of savePath) {
		if (item.column === 'relation' && (await relationSearchLaw(item.key, law))) {
			indexed.push(item);
		}
	}
	return indexed;
}

/**
 * Whether a stored `relation_search[tipo]` disagrees with the index the SAVE law
 * derives from `value` — the READ half of the derivation, owned here with it (so
 * the law has one home): the observer recompute asks it when a mirror's value
 * already agrees, to find a mirror written before its index was (CORE-2). False
 * for a tipo the law keeps no index for; an empty derivation equals an absent key.
 */
export async function hiIndexDisagrees(
	tipo: string,
	value: readonly unknown[],
	storedIndex: unknown,
): Promise<boolean> {
	const { deriveRelationSearch } = await import('../relations/save.ts');
	const derived = await deriveRelationSearch(tipo, value, 'save');
	if (derived === null) return false;
	const stored = Array.isArray(storedIndex) ? storedIndex : [];
	return canonicalJson(stored) !== canonicalJson(derived);
}

/** The derived `relation_search` writes of the indexed keys (empty ⇒ key removed). */
async function relationSearchWrites(
	indexed: readonly SavePathItem[],
	law: RelationSearchLaw,
): Promise<SavePathItem[]> {
	const { deriveRelationSearch } = await import('../relations/save.ts');
	const writes: SavePathItem[] = [];
	for (const item of indexed) {
		const index = await deriveRelationSearch(item.key, asItems(item.value), law);
		if (index === null) continue;
		writes.push({
			column: 'relation_search',
			key: item.key,
			value: index.length > 0 ? index : null,
		});
	}
	return writes;
}

/** The relation bag of a whole-record write as one key write per parent-candidate key. */
function relationKeyWrites(relation: unknown): SavePathItem[] {
	return Object.entries(bagOf(relation)).map(([key, value]) => ({
		column: 'relation' as MatrixJsonbColumn,
		key,
		value,
	}));
}

/**
 * The cycle check of a WHOLE-RECORD write's relation bag (absent bag: nothing
 * to check) — persistRecordColumns (`replace`) and writeBirth (`birth`).
 */
async function assertRelationBagAcyclic(
	target: RecordWriteTarget,
	relation: unknown,
	mode: 'replace' | 'birth',
): Promise<void> {
	await assertParentLinkKeys(target, relationKeyWrites(relation), mode);
}

/**
 * ONT-5 — THE CYCLE CHECK of every component_relation_parent key a chokepoint
 * write carries (relations/parent.ts assertParentLinkKeysAcyclic), in the
 * writer's transaction, after its row lock, before its write: `replace` (the
 * value is the whole key), `append` (added to the stored items), `birth` (the
 * row was just inserted: every stored link is added). A write with no relation
 * key costs nothing.
 */
async function assertParentLinkKeys(
	target: RecordWriteTarget,
	writes: readonly SavePathItem[],
	mode: 'replace' | 'append' | 'birth',
): Promise<void> {
	if (!writes.some((write) => write.column === 'relation')) return;
	// CONVENTIONS §2 rationale 1 — cycle-breaking at the write chokepoint:
	// parent.ts writes THROUGH this chokepoint (persistTreeKeys).
	const { assertParentLinkKeysAcyclic } = await import('../relations/parent.ts');
	await assertParentLinkKeysAcyclic(target, writes, mode);
}

/** True when `savePath` writes a parent key (it must not take the fast path). */
async function writesParentLink(savePath: readonly SavePathItem[]): Promise<boolean> {
	if (!savePath.some((item) => item.column === 'relation')) return false;
	// CONVENTIONS §2 rationale 1 (see assertParentLinkKeys).
	const { hasParentLinkWrite } = await import('../relations/parent.ts');
	return hasParentLinkWrite(savePath);
}

/** A key write with nothing to write is a caller defect, never a no-op. */
function assertSavePathNotEmpty(
	target: RecordWriteTarget,
	savePath: readonly SavePathItem[],
	door: string,
): void {
	if (savePath.length > 0) return;
	throw new DedaloError('internal.invariant', {
		message: `${door}: empty savePath`,
		coordinates: {
			table: target.table,
			section_tipo: target.sectionTipo,
			section_id: target.sectionId,
		},
	});
}

/**
 * §4 THE SVG ENVELOPE VERDICT — before the row write, only for a write carrying
 * a media key: every envelope the write's items carry, judged and addressed,
 * nothing on disk (media/svg_overlay.ts prepareSvgEnvelopesForKeys). A refused
 * payload fails the write here, before anything is written. `record` = the
 * columns a whole-record write leaves (the path's bucket sibling is read there).
 */
async function prepareSvgEnvelopes(
	target: RecordWriteTarget,
	items: readonly { column: string; key: string; value: unknown }[],
	record?: Record<string, unknown>,
): Promise<readonly PreparedSvgEnvelope[]> {
	if (!items.some((item) => item.column === 'media')) return [];
	const { prepareSvgEnvelopesForKeys } = await import('../media/svg_overlay.ts');
	return prepareSvgEnvelopesForKeys(target, items, record);
}

/** A whole-record write's media bag as key items (the shape the envelope verdict reads). */
function mediaItemsOfColumns(
	columns: MatrixWriteValues,
): { column: string; key: string; value: unknown }[] {
	const bag = columns.media;
	if (bag === null || typeof bag !== 'object' || Array.isArray(bag)) return [];
	return Object.entries(bag as Record<string, unknown>).map(([key, value]) => ({
		column: 'media',
		key,
		value,
	}));
}

/**
 * §4 THE SVG ENVELOPE PUBLICATION (RCX-049 / RCY-043) — the judged envelopes go
 * to disk ONLY for a write that COMMITS: queued on the ambient transaction's
 * commit-only lane (discarded on ROLLBACK — a Time Machine dry run, a refusal
 * after the verdict, a caller's rollback), or written now when no transaction
 * is ambient (the transaction-less UPDATE has already committed). Called AFTER
 * the row write. A disk failure then is reported, never thrown: the row is
 * committed, and failing the answer would tell the client its save did not
 * happen (the commit lane's own rule).
 */
async function publishSvgEnvelopesOnCommit(
	target: RecordWriteTarget,
	envelopes: readonly PreparedSvgEnvelope[],
): Promise<void> {
	if (envelopes.length === 0) return;
	const publish = async (): Promise<void> => {
		const { writePreparedSvgEnvelope } = await import('../media/svg_overlay.ts');
		for (const envelope of envelopes) {
			try {
				await writePreparedSvgEnvelope(envelope);
			} catch (error) {
				console.error(
					`[record_write] svg envelope of ${target.sectionTipo}/${String(target.sectionId)} not written after COMMIT (${envelope.absolutePath}):`,
					error,
				);
			}
		}
	};
	if (!registerCommitAction(publish)) await publish();
}

/**
 * THE KEY SAVE RULES (§3f) — the ONE function every key write applies to a key
 * before it persists, exported so the observer re-save (the generalized default
 * branch) passes a stored value through exactly the rules a save would. Pure in
 * effect: reads the ontology (and, for a declared-order portal, runs the
 * system-scoped rank search over the linked records), writes nothing.
 *
 * Today ONE rule: a value whose component declares a per-ddo `order` comes back
 * SORTED by it (relations/order_locators.ts sortByDeclaredOrder); every other
 * key, a non-array value and a value with fewer than two items come back AS
 * GIVEN (the same reference — callers may compare by identity). Only relation
 * values carry locators; a literal component declares no `order`, so the gate
 * is the declaration itself.
 */
export async function applyKeySaveRules(
	target: RecordWriteTarget,
	key: string,
	value: unknown,
): Promise<unknown> {
	if (!Array.isArray(value) || value.length < 2) return value;
	const sorted = await sortByDeclaredOrder(value, key, target.sectionTipo);
	return sorted ?? value;
}

/** A savePath through the key save rules (§3f): relation keys only, others untouched. */
async function applySaveRulesToPath(
	target: RecordWriteTarget,
	savePath: readonly SavePathItem[],
): Promise<readonly SavePathItem[]> {
	if (!savePath.some((item) => item.column === 'relation')) return savePath;
	const ruled: SavePathItem[] = [];
	for (const item of savePath) {
		if (item.column !== 'relation') {
			ruled.push(item);
			continue;
		}
		const value = await applyKeySaveRules(target, item.key, item.value);
		ruled.push(value === item.value ? item : { ...item, value });
	}
	return ruled;
}

/** The relation column of a whole-record write as a keyed bag, or null when it is none. */
function relationBagOf(values: MatrixWriteValues): Record<string, unknown> | null {
	const relation = values.relation;
	if (relation === null || typeof relation !== 'object' || Array.isArray(relation)) return null;
	return relation as Record<string, unknown>;
}

/** A whole-record relation bag through the key save rules (§3f), in place. */
async function applySaveRulesToBag(
	target: RecordWriteTarget,
	values: MatrixWriteValues,
): Promise<void> {
	const bag = relationBagOf(values);
	if (bag === null) return;
	let ruled: Record<string, unknown> | null = null;
	for (const [key, value] of Object.entries(bag)) {
		const sorted = await applyKeySaveRules(target, key, value);
		if (sorted === value) continue;
		ruled ??= { ...bag };
		ruled[key] = sorted;
	}
	// A fresh bag object: the caller's columns are never mutated through it.
	if (ruled !== null) values.relation = ruled;
}

/**
 * THE KEY WRITE shared by the key entries: the key save rules (§3f), the
 * machine-name rules (§3g — only an ontology node record, in one transaction
 * with the write), then the key write proper (writeKeys): the SVG envelope
 * (§4), then — inside ONE transaction when anything derived is owed — the
 * before-image of every observed key under the row lock, ONE UPDATE carrying
 * the values, the derived index keys and the stamps, and the post-write hook
 * with the change.
 */
async function writeKeyEntry(
	target: RecordWriteTarget,
	callerPath: readonly SavePathItem[],
	audit: AuditStamp,
	derived: WriteDerivation,
	mode: KeyWriteMode,
): Promise<void> {
	const { givenPath, afterCredential } = await refuseKeyEntry(target, callerPath, mode.door);
	// 3f. THE KEY SAVE RULES — before anything reads the values: the envelope,
	//    the observed `after`, the derived index and the UPDATE all see the key
	//    as it will be STORED (a declared-order portal: sorted).
	const ruledPath = await applySaveRulesToPath(target, givenPath);
	// 3g. THE MACHINE-NAME RULES (ontology node records only — a Set lookup for
	//    every other write): checked, or for a restore converted, under the row
	//    lock inside ONE transaction with the write itself, so the verdict reads
	//    the record the UPDATE replaces and a refusal rolls everything back.
	if (await machineNameRulesApply(target, ruledPath)) {
		await withTransaction(async () => {
			// §3h — the ADDED targets' locks before the verdict's row lock (the one order).
			await lockAddedTargetsAhead(target, targetedItems(ruledPath, mode));
			const savePath = await machineNameRuledPath(target, ruledPath, mode);
			await writeKeys(target, savePath, audit, derived, mode);
		});
	} else {
		await writeUsernameRuledKeys(target, ruledPath, mode, () =>
			writeKeys(target, ruledPath, audit, derived, mode),
		);
	}
	// §3m — the recovery-email notice, queued once the write has landed (on the
	//    commit lane of its transaction).
	await afterCredential?.();
}

/**
 * writeKeyEntry's pre-write refusals, on the door's own copy of the path: an
 * empty path, root's password (§3j), the recovery-email proof (§3m — judged
 * before anything is locked). Answers the copy and what to run after the write.
 */
async function refuseKeyEntry(
	target: RecordWriteTarget,
	callerPath: readonly SavePathItem[],
	door: string,
): Promise<{ givenPath: readonly SavePathItem[]; afterCredential: AfterCredentialWrite | null }> {
	// THE COPY-ON-WRITE LAW (RCX-026, owned_value.ts): the rules below work on the
	// door's own copy — the caller's values are never written.
	const givenPath = ownedCopy(callerPath);
	assertSavePathNotEmpty(target, givenPath, door);
	const keys = givenPath.map((item) => item.key);
	// 3j. ROOT'S PASSWORD — before anything is read, locked or hashed further.
	await refuseRootPasswordChange(target, keys, door);
	const afterCredential = await judgeCredentialWrite(target, keys, door);
	return { givenPath, afterCredential };
}

/**
 * §3l — a key write that names a users record's username (dd128 dd132) runs in
 * ONE transaction with its verdict: the added targets locked first (§3h's one
 * order), then the owner row (the stored names — what the write does not ADD),
 * then the claim of every added name (username_rule.ts); a refusal rolls the
 * write back. Every other write: `write` as is.
 */
async function writeUsernameRuledKeys(
	target: RecordWriteTarget,
	savePath: readonly SavePathItem[],
	mode: KeyWriteMode,
	write: () => Promise<void>,
): Promise<void> {
	const item = savePath.find((entry) => isUsernameKey(target.sectionTipo, entry.column, entry.key));
	if (item === undefined) return write();
	await withTransaction(async () => {
		await lockAddedTargetsAhead(target, targetedItems(savePath, mode));
		const stored = await lockedKeyImage(target, item, mode.door);
		await assertUsernamesFree(target, item.value, stored, mode.door);
		await write();
	});
}

/** §3g scope: an ontology node record write the rules read, on an ontology that defines them. */
async function machineNameRulesApply(
	target: RecordWriteTarget,
	savePath: readonly SavePathItem[],
): Promise<boolean> {
	const keys = savePath.map((item) => item.key);
	if (machineNameScope(target.sectionTipo, keys) === null) return false;
	return machineNameComponentsDefined();
}

/**
 * §3g verdict, inside the write's transaction: a `convert` entry's path through
 * the conversion kernel (never refused); every other entry's path judged as
 * given in its declared mode (a refusal throws a typed `ontology.machine_name_*`;
 * a staged write commits and is registered for its notice).
 */
async function machineNameRuledPath(
	target: RecordWriteTarget,
	savePath: readonly SavePathItem[],
	mode: KeyWriteMode,
): Promise<readonly SavePathItem[]> {
	if (mode.machineNames === 'convert') return convertRestoredKeys(target, savePath, mode.door);
	await assertMachineNameWrite(target, savePath, mode.machineNames);
	return savePath;
}

/**
 * Whether a key write takes the TRANSACTION path (writeKeys): anything derived
 * or judged is owed — an observed before-image, a relation index, a locator
 * target to lock, a parent link's cycle check, an image_id stem to judge.
 */
function needsTransactionPath(
	plan: {
		observed: readonly unknown[];
		indexed: readonly unknown[];
		targeted: readonly unknown[];
		guarded: readonly unknown[];
	},
	parentLink: boolean,
	stemRuled: boolean,
): boolean {
	return (
		plan.observed.length > 0 ||
		plan.guarded.length > 0 ||
		plan.indexed.length > 0 ||
		plan.targeted.length > 0 ||
		parentLink ||
		stemRuled
	);
}

/** §3i — the stem rules over the ruled keys, inside the write's transaction (a no-op when none). */
async function assertStemRuledKeys(
	target: RecordWriteTarget,
	stemRuled: readonly import('../media/stem_rules.ts').StemRuledKey[],
	door: string,
): Promise<void> {
	if (stemRuled.length === 0) return;
	const { assertImageIdStemRules } = await import('../media/stem_rules.ts');
	await assertImageIdStemRules(target, stemRuled, door);
}

/**
 * §3i — the savePath items that write an image_id SIBLING of the target's
 * section (media/stem_rules.ts normalizeStemRuledItems), with the value as it
 * will be stored — a sibling's string items TRIMMED (the stem IS the stored
 * value, so the uniqueness probe reads what the resolver reads) — and the
 * savePath with those items in their stored form (every other item as given).
 * Dynamic import: the media subsystem reads this module's birth law.
 */
async function stemRuledPath(
	target: RecordWriteTarget,
	savePath: readonly SavePathItem[],
): Promise<{
	ruled: import('../media/stem_rules.ts').StemRuledKey[];
	savePath: readonly SavePathItem[];
}> {
	// The relation and media columns never hold a sibling (a literal component).
	if (!savePath.some((item) => item.column !== 'relation' && item.column !== 'media')) {
		return { ruled: [], savePath };
	}
	const { assertMediaBucketValues, normalizeStemRuledItems } = await import(
		'../media/stem_rules.ts'
	);
	// The media-folder path law (RCZ-124 residual) judges a SAVE only — the whole-column
	// doors below put back a value the record held.
	await assertMediaBucketValues(target.sectionTipo, savePath);
	const { items, ruled } = await normalizeStemRuledItems(target.sectionTipo, savePath);
	return { ruled, savePath: ruled.length === 0 ? savePath : items };
}

/**
 * §3i FOR THE WHOLE-COLUMN DOORS (RCY-061): the stem-ruled keys of a write that
 * REPLACES whole column bags — the whole-record write (persistRecordColumns,
 * the Time Machine section restore) and the birth (writeBirth, the undelete).
 * Every image_id sibling (and bucket sibling) whose COLUMN the write carries is
 * ruled; a sibling key absent from a carried column is written EMPTY (the column
 * is replaced), so it is ruled as `[]` — a restore that drops a stem while files
 * exist under it is C22 exactly as a save that empties it. The sibling's stored
 * form (trimmed — normalizeStemRuledItems) is written back as a NEW bag on
 * `values` (never into the caller's bag object: the archive restore judges a
 * shallow copy and rebinds only what changed), so what is stored is what the
 * probe reads. Columns the write does not carry are not touched by it and are
 * not ruled. Also asked by the archive restore (src/core/archive/restore.ts,
 * RCY-098), whose verbatim row write never reaches a persist* entry.
 */
async function columnStemRuledKeys(
	target: RecordWriteTarget,
	values: MatrixWriteValues,
): Promise<{
	ruled: import('../media/stem_rules.ts').StemRuledKey[];
	columns: MatrixJsonbColumn[];
}> {
	const { imageIdSiblingsOf, imageIdBucketSiblingsOf } = await import(
		'../media/image_id_siblings.ts'
	);
	const siblings = new Map([
		...(await imageIdSiblingsOf(target.sectionTipo)),
		...(await imageIdBucketSiblingsOf(target.sectionTipo)),
	]);
	const carried = [...siblings.values()].filter((sibling) => values[sibling.column] != null);
	if (carried.length === 0) return { ruled: [], columns: [] };
	const items = carried.map((sibling) => ({
		key: sibling.tipo,
		column: sibling.column,
		value: bagOf(values[sibling.column])[sibling.tipo] ?? [],
	}));
	const { normalizeStemRuledItems } = await import('../media/stem_rules.ts');
	const { items: stored, ruled } = await normalizeStemRuledItems(target.sectionTipo, items);
	for (const item of stored) {
		const column = item.column as MatrixJsonbColumn;
		const bag = values[column] as Record<string, unknown>;
		if (bag[item.key] === undefined || Bun.deepEquals(bag[item.key], item.value)) continue;
		values[column] = { ...bag, [item.key]: item.value };
	}
	return { ruled, columns: [...new Set(carried.map((sibling) => sibling.column))] };
}

/** §3i over a whole-column write, judged under the caller's row lock / claim locks (stem_rules.ts). */
export async function assertColumnStemRules(
	target: RecordWriteTarget,
	values: MatrixWriteValues,
	door: string,
): Promise<readonly MatrixJsonbColumn[]> {
	const { ruled, columns } = await columnStemRuledKeys(target, values);
	if (ruled.length > 0) await assertStemRuledKeys(target, ruled, door);
	return columns;
}

/**
 * §3h for the two INSERT doors that bypass the chokepoint by design
 * (create_record.ts create-with-values, duplicate_record.ts — owner ruling
 * 2026-11-13 C28 a: births are judged under the same law as every save): every
 * relation key the born row carries is a key that ADDS every one of its
 * locators (nothing was stored before), so each target is locked `FOR KEY
 * SHARE` to COMMIT and a DELETED one refuses the birth
 * (`relation.target_deleted` — the insert rolls back with the counter, as a
 * `tree.cycle` refusal does). MUST run inside the insert's transaction. The
 * chokepoint's own birth entry (persistRecordBirth — an undelete, history
 * verbatim) stays exempt as persistRestoredKeys is. The same birth judge
 * carries §3l (a born users record's username is claimed — username_rule.ts),
 * so the two INSERT doors have no second rule to remember.
 */
export async function assertBirthLocatorTargetsLive(
	target: RecordWriteTarget,
	values: MatrixWriteValues,
	door: string,
): Promise<void> {
	// §3l — the born row's username (dd128 only), claimed under the insert's row lock.
	await assertUsernamesFree(target, usernameItemsOfColumns(values), undefined, door);
	const bag = relationBagOf(values);
	if (bag === null) return;
	for (const [key, value] of Object.entries(bag)) {
		await assertAddedLocatorTargetsLive(target, key, door, [], asItems(value));
	}
}

/** The key write proper, after the key save rules (§3f) and the machine-name rules (§3g). */
async function writeKeys(
	target: RecordWriteTarget,
	savePath: readonly SavePathItem[],
	audit: AuditStamp,
	derived: WriteDerivation,
	mode: KeyWriteMode,
): Promise<void> {
	// 4. COMPONENT_IMAGE SVG ENVELOPE (PHP component_image::save :119-133 →
	//    create_svg_file). The vector editor ships the drawing inside the saved
	//    item as `svg_file_data`, a TEMPORAL CONTAINER, and the SAVE is what turns
	//    it into the .svg envelope the edit view loads as an <object>; without this
	//    the annotation layers ("Capas de dibujo") existed in the database and
	//    nowhere the image itself is shown. It hangs off THIS chokepoint, not off
	//    one save door, because PHP's hook is on the component save that every door
	//    reaches. The VERDICT runs BEFORE the row write as PHP's whole hook did (a
	//    refused payload must fail the save, not follow it); the FILE is written
	//    only once the row write COMMITS (RCX-049 / RCY-043 — PHP's order let a
	//    rolled-back write, e.g. every Time Machine Apply dry run, replace the
	//    live overlay). Column-gated before the import so the hot path of every
	//    non-media write pays nothing.
	const envelopes = await prepareSvgEnvelopes(target, savePath);

	const auditWrites = buildModifiedAuditWrites(target.sectionTipo, audit);
	const touchedKeys = [...savePath, ...auditWrites].map((item) => item.key);
	const plan = await planKeyObligations(savePath, mode);
	// A parent key is never written transaction-less: its cycle check needs the
	// row lock held to COMMIT (ONT-5), so it takes the transaction path below.
	const parentLink = await writesParentLink(savePath);
	// §3i — THE IMAGE_ID STEM RULES (media/stem_rules.ts): a key that is the
	//    sibling a component_image names its FILES by takes the transaction path
	//    too — its stored value is read under the row lock and judged (unique in
	//    the section; locked while files exist under it) before the UPDATE. One
	//    cached Map lookup per key for every other write.
	const { ruled: stemRuled, savePath: storedPath } = await stemRuledPath(target, savePath);

	if (!needsTransactionPath(plan, parentLink, stemRuled.length > 0)) {
		const affected = await updateMatrixKeysData(
			target.table,
			target.sectionTipo,
			target.sectionId,
			[...storedPath, ...auditWrites],
		);
		assertRecordStillExists(affected, target, mode.door);
		await publishSvgEnvelopesOnCommit(target, envelopes);
		await afterRecordWrite(target, {
			door: mode.door,
			touchedKeys,
			rag: 'index',
			observed: mode.ledger
				? { kind: 'keys', changes: [], actor: derived.actor, now: derived.now }
				: { kind: 'cascade-owned' },
			receipt: derived.receipt,
		});
		await requestRestoredSlotRecompute(target, plan.recomputed, audit, derived);
		derived.onWritten?.(storedPath);
		return;
	}

	await withTransaction(async () => {
		// §3h — the ADDED targets' KEY SHARE locks FIRST (before the owner row's
		// lock, the save door's order; re-entered when the door already took them).
		// KEPT targets are never locked (locator_targets.ts, WHAT IS LOCKED).
		await lockAddedTargetsAhead(target, plan.targeted);
		const befores = new Map<string, unknown[]>();
		const changes = await observedChanges(target, plan.observed, mode.door, befores);
		await assertGuardedKeys(target, plan.guarded, storedPath, mode.door, befores);
		await assertTargetedKeys(target, plan.targeted, mode.door, befores);
		if (parentLink) await assertParentLinkKeys(target, savePath, 'replace');
		await assertStemRuledKeys(target, stemRuled, mode.door);
		const indexWrites = await relationSearchWrites(plan.indexed, mode.law);
		const affected = await updateMatrixKeysData(
			target.table,
			target.sectionTipo,
			target.sectionId,
			[...storedPath, ...indexWrites, ...auditWrites],
		);
		assertRecordStillExists(affected, target, mode.door);
		await publishSvgEnvelopesOnCommit(target, envelopes);
		await afterRecordWrite(target, {
			door: mode.door,
			touchedKeys,
			rag: 'index',
			observed: mode.ledger
				? { kind: 'keys', changes, actor: derived.actor, now: derived.now }
				: { kind: 'cascade-owned' },
			receipt: derived.receipt,
		});
		await requestRestoredSlotRecompute(target, plan.recomputed, audit, derived);
	});
	derived.onWritten?.(storedPath);
}

/**
 * The restored covered slots' recompute (persistRestoredKeys): queued on the
 * ledger in the write's own transaction, drained after its COMMIT — with the
 * write's stamp posture (a restore whose run owns the stamps leaves them).
 */
async function requestRestoredSlotRecompute(
	target: RecordWriteTarget,
	slots: readonly string[],
	audit: AuditStamp,
	derived: WriteDerivation,
): Promise<void> {
	if (slots.length === 0) return;
	await requestCoveredSlotRecompute(
		target,
		audit,
		{ actor: derived.actor, now: derived.now },
		slots,
	);
}

/**
 * THE ATOMIC-APPEND entry (saveComponentData's pure-insert branch): the items
 * are CONCATENATED inside the UPDATE (`COALESCE(col->key,'[]') || $n`, so two
 * concurrent inserts both survive — a deliberate divergence from the
 * read-modify-write shape), then ONE UPDATE carries the modified stamps and the
 * derived `relation_search` of the key AS STORED (read back under the row lock
 * the append took), then the hook — whose before-image is the stored value minus
 * the appended items (an append removes nothing by construction).
 */
export async function persistAppendedKeyItems(
	target: RecordWriteTarget,
	column: MatrixJsonbColumn,
	key: string,
	callerInserts: readonly unknown[],
	audit: AuditStamp,
	derived: WriteDerivation,
): Promise<void> {
	// THE COPY-ON-WRITE LAW (RCX-026, owned_value.ts).
	const inserts = ownedCopy(callerInserts);
	await refuseRootPasswordChange(target, [key], 'persistAppendedKeyItems');
	// §3m — the appended key is the key the append changes.
	const afterCredential = await judgeCredentialWrite(target, [key], 'persistAppendedKeyItems');
	// §3k — an append ADDS: a covered observer slot is never appended to by hand.
	await assertNotCoveredSlot(target, column, key, 'persistAppendedKeyItems');
	await assertAppendableKey(target, column, key);
	// §4 — the appended items' envelopes: judged now, written on the COMMIT.
	const envelopes = await prepareSvgEnvelopes(target, [{ column, key, value: inserts }]);
	await withTransaction(async () => {
		// Commit-only lane: discarded with any rollback below.
		await publishSvgEnvelopesOnCommit(target, envelopes);
		// §3h — the inserts' targets locked FIRST, before anything locks the row.
		const targeted = await lockAppendTargets(column, inserts);
		// §3g — the machine-name rules over the stored value plus the inserts; the
		//    append is a user's component save (save_component), so it stages (D4).
		await assertMachineNameAppend(target, column, key, inserts, 'stage');
		await assertParentLinkKeys(target, [{ column, key, value: inserts }], 'append');
		const appended = await appendMatrixKeyItems(
			target.table,
			target.sectionTipo,
			target.sectionId,
			column,
			key,
			inserts,
		);
		assertRecordStillExists(appended, target, 'persistAppendedKeyItems');
		// §3l — an appended username is an added one (the append's UPDATE holds the row).
		if (isUsernameKey(target.sectionTipo, column, key)) {
			await assertUsernamesFree(target, inserts, undefined, 'persistAppendedKeyItems');
		}
		const { changes, indexWrites } = await appendDerivations(
			target,
			column,
			key,
			inserts,
			targeted,
		);
		const auditWrites = buildModifiedAuditWrites(target.sectionTipo, audit);
		const writes = [...indexWrites, ...auditWrites];
		if (writes.length > 0) {
			const affected = await updateMatrixKeysData(
				target.table,
				target.sectionTipo,
				target.sectionId,
				writes,
			);
			assertRecordStillExists(affected, target, 'persistAppendedKeyItems');
		}
		await afterRecordWrite(target, {
			door: 'persistAppendedKeyItems',
			touchedKeys: [key, ...auditWrites.map((write) => write.key)],
			rag: 'index',
			observed: { kind: 'keys', changes, actor: derived.actor, now: derived.now },
			receipt: derived.receipt,
		});
		await afterCredential?.();
	});
}

/** §3h — the append's targets locked before the row (true when the inserts carry any). */
async function lockAppendTargets(
	column: MatrixJsonbColumn,
	inserts: readonly unknown[],
): Promise<boolean> {
	if (column !== 'relation' || locatorTargetsOf(inserts).length === 0) return false;
	await lockLocatorTargets([inserts]);
	return true;
}

/**
 * The append's derived obligations over the key AS STORED (read back under the
 * row lock the append's UPDATE took): §3h — the added targets judged; the
 * observer change (before = stored minus the appended items); the
 * `relation_search` index. Nothing owed ⇒ no read.
 */
async function appendDerivations(
	target: RecordWriteTarget,
	column: MatrixJsonbColumn,
	key: string,
	inserts: readonly unknown[],
	targeted: boolean,
): Promise<{ changes: KeyChange[]; indexWrites: SavePathItem[] }> {
	const plan = await planKeyObligations([{ column, key, value: null }], {
		door: 'persistAppendedKeyItems',
		law: 'save',
		ledger: true,
		coveredSlots: 'change',
		targets: 'verify',
		// §3g — the append's own verdict ran already (assertMachineNameAppend, 'stage').
		machineNames: 'stage',
	});
	if (plan.observed.length === 0 && plan.indexed.length === 0 && !targeted) {
		return { changes: [], indexWrites: [] };
	}
	const stored = await lockedKeyImage(
		target,
		{ column, key, value: null },
		'persistAppendedKeyItems',
	);
	const before = withoutAppended(stored, inserts);
	if (targeted) {
		await assertAddedLocatorTargetsLive(target, key, 'persistAppendedKeyItems', before, stored);
	}
	const changes: KeyChange[] =
		plan.observed.length > 0 ? [{ column, tipo: key, before, after: stored }] : [];
	const indexWrites = await relationSearchWrites(
		plan.indexed.map((indexed) => ({ ...indexed, value: stored })),
		'save',
	);
	return { changes, indexWrites };
}

/**
 * §3f — the atomic append REFUSES a key the save rules would rewrite: a
 * concatenation inside the UPDATE cannot sort, and an append that skipped the
 * rule would store a declared-order portal out of order. Not a client fault: the
 * one caller (save_component's pure-insert branch) routes such a key to the
 * full-array persist itself, so reaching here is a programming error.
 */
async function assertAppendableKey(
	target: RecordWriteTarget,
	column: MatrixJsonbColumn,
	key: string,
): Promise<void> {
	if (column === 'relation') {
		if (!(await componentDeclaresOrder(key, target.sectionTipo))) return;
		throw new DedaloError('internal.invariant', {
			message: `persistAppendedKeyItems: '${key}' declares an order — a declared-order key is never appended atomically (route it to persistRecordKeys)`,
			coordinates: {
				table: target.table,
				section_tipo: target.sectionTipo,
				section_id: target.sectionId,
				tipo: key,
				reason: 'declared_order',
			},
		});
	}
	// §3i — an image_id SIBLING is judged against its stored value (the stem
	// rules read it under the row lock and compare); an append cannot, so the
	// save door routes it to the full-array persist (save_component.ts
	// stemRuledInserts) and reaching here is the same programming error.
	if (column === 'media') return;
	const { isImageIdSibling } = await import('../media/stem_rules.ts');
	if (!(await isImageIdSibling(target.sectionTipo, key))) return;
	throw new DedaloError('internal.invariant', {
		message: `persistAppendedKeyItems: '${key}' is an image_id sibling — a stem-ruled key is never appended atomically (route it to persistRecordKeys)`,
		coordinates: {
			table: target.table,
			section_tipo: target.sectionTipo,
			section_id: target.sectionId,
			tipo: key,
			reason: 'image_id_sibling',
		},
	});
}

/**
 * The stored items minus ONE occurrence of each appended item. Matched on
 * CANONICAL JSON: jsonb re-orders an object's keys, so the stored twin of an
 * appended item never serializes like the item the caller built.
 */
function withoutAppended(stored: readonly unknown[], inserts: readonly unknown[]): unknown[] {
	const pending = new Map<string, number>();
	for (const insert of inserts) {
		const key = canonicalJson(insert);
		pending.set(key, (pending.get(key) ?? 0) + 1);
	}
	return stored.filter((entry) => {
		const key = canonicalJson(entry);
		const left = pending.get(key) ?? 0;
		if (left > 0) pending.set(key, left - 1);
		return left === 0;
	});
}

/**
 * The downstream obligations of ONE persisted record write (§3, §3b, §3c, §3e).
 *
 * `touchedKeys` — the component tipos the write landed on (the security reaction
 * decides on them; the audit stamps may ride along, they are inert there).
 * `rag` — `'index'` for a write that changed record CONTENT; `null` for a write
 * that touched only the modified stamps (persistModifiedStamp), whose data door
 * fires its own index event — stated by the caller, never defaulted, so the
 * tripwire can pin every null.
 * `door` — the writer's name, threaded into the revocation log line.
 * `observed` — WHAT changed, for the observer cascade (obligation_ledger.ts);
 * REQUIRED, like `rag`: a writer states `none` with its reason rather than
 * omitting it.
 * `receipt` — where the interactive caller collects the same-record observer data.
 */
export interface RecordWriteObligations {
	door: string;
	touchedKeys: readonly string[];
	rag: 'index' | null;
	observed: ObservedDeclaration;
	receipt?: WriteReceipt;
}

/**
 * THE post-write hook (§3d). Order is load-bearing and mirrors the pre-hook
 * order of the callers it replaced: the cache fan-out first (deferred to
 * COMMIT/ROLLBACK under an ambient transaction — save_event.ts), then the
 * security reaction (idempotent clears on the deferred lane, the revocation on
 * the COMMIT-ONLY lane), then the RAG seam (best-effort; the enqueue joins the
 * ambient transaction so a rolled-back write leaves no marker), then the
 * observer obligation (§3e — queued on the COMMIT-ONLY lane, or drained inline
 * with no transaction). None of the first three may fail the write: each
 * swallows and logs its own failure. The ledger only refuses a write whose
 * transaction already settled (a leaked continuation).
 */
export async function afterRecordWrite(
	target: RecordWriteTarget,
	obligations: RecordWriteObligations,
): Promise<void> {
	// FIRST, before any fan-out: a caller that declared no observer change is a
	// typed refusal naming its door, never a TypeError from inside the ledger.
	assertObservedDeclared(target, obligations.observed, obligations.door);
	await fireSaveEvent(target.sectionTipo);
	await reactToSecurityWrite(target, obligations.touchedKeys, obligations.door);
	if (obligations.rag !== null) {
		await fireRagRecordEvent({
			kind: obligations.rag,
			sectionTipo: target.sectionTipo,
			sectionId: target.sectionId,
		});
	}
	await enqueueObservedChange(
		target,
		obligations.observed,
		obligations.receipt,
		obligations.touchedKeys,
	);
}

/**
 * §3n — floor every item counter the whole-record `values` writes at the LIVE
 * row's (see the header): a `meta` the write names (null included — it would
 * clear every counter) becomes the image's entries with each counter at
 * max(image, live), plus every live counter the image lacks. A write that
 * names no `meta` leaves the stored one as it is.
 */
function floorItemCounters(values: MatrixWriteValues, liveColumns: Record<string, unknown>): void {
	if (!('meta' in values)) return;
	const liveMeta = plainObjectOrNull(liveColumns.meta);
	if (liveMeta === null) return;
	const floored: Record<string, unknown> = { ...(plainObjectOrNull(values.meta) ?? {}) };
	for (const [key, liveEntry] of Object.entries(liveMeta)) {
		if (liveCounterWins(liveEntry, floored[key])) floored[key] = liveEntry;
	}
	values.meta = floored;
}

/** A plain object (not null, not an array), or null. */
function plainObjectOrNull(value: unknown): Record<string, unknown> | null {
	return value !== null && typeof value === 'object' && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: null;
}

/** Does a LIVE counter entry beat the image's (a live counter the image lacks or holds lower)? */
function liveCounterWins(liveEntry: unknown, imageEntry: unknown): boolean {
	const liveCount = itemCounterOf(liveEntry);
	if (liveCount === null) return false;
	const imageCount = itemCounterOf(imageEntry);
	return imageCount === null || imageCount < liveCount;
}

/** The `count` of one `meta` counter entry (`[{count: N}]`), or null when it is none. */
function itemCounterOf(entry: unknown): number | null {
	if (!Array.isArray(entry)) return null;
	const count = Number((entry[0] as { count?: unknown } | undefined)?.count);
	return Number.isFinite(count) ? count : null;
}

/**
 * §3j — is the target the root user record (dd128/-1)? Two compares, no import.
 * `Number(...)`: the id is a number by type, but a door that forwards a wire
 * value unparsed would hand over '-1' — which the SQL addresses all the same.
 */
function isRootUserTarget(target: RecordWriteTarget): boolean {
	return Number(target.sectionId) === -1 && target.sectionTipo === 'dd128';
}

/**
 * §3j — refuse a write that changes root's password (dd133 among `changedKeys`
 * of the root user record). Every other target returns at once; the rule itself
 * lives in security/root_password_guard.ts (dynamic import: only a write onto
 * the root record pays it, and the security layer stays out of this module's
 * static graph, as the reaction below does).
 */
async function refuseRootPasswordChange(
	target: RecordWriteTarget,
	changedKeys: readonly string[],
	door: string,
): Promise<void> {
	if (!isRootUserTarget(target)) return;
	const { refuseRootPasswordWrite } = await import('../security/root_password_guard.ts');
	refuseRootPasswordWrite(target, changedKeys, door);
}

/**
 * §3j for a COLUMN write: the keys whose stored value `values` changes against
 * `liveColumns` (a birth: `{}` — every key carried is a change). The diff is
 * computed for the root record only.
 */
async function refuseRootPasswordColumns(
	target: RecordWriteTarget,
	values: MatrixWriteValues,
	liveColumns: Record<string, unknown>,
	door: string,
): Promise<void> {
	if (!isRootUserTarget(target)) return;
	await refuseRootPasswordChange(target, changedComponentKeys(values, liveColumns), door);
}

/**
 * §3m — judge a users-record write that may change the recovery email
 * (security/recovery_email_change.ts — dynamic import: only a dd128 write pays
 * it). Answers what to run once the write has landed, or null.
 */
async function judgeCredentialWrite(
	target: RecordWriteTarget,
	changedKeys: readonly string[],
	door: string,
	liveColumns?: Record<string, unknown>,
): Promise<AfterCredentialWrite | null> {
	if (target.sectionTipo !== 'dd128') return null;
	const { judgeAccountCredentialWrite } = await import('../security/recovery_email_change.ts');
	return judgeAccountCredentialWrite(target, changedKeys, door, liveColumns);
}

/** §3m for the whole-record write: the keys whose stored value `values` changes. */
async function judgeCredentialColumns(
	target: RecordWriteTarget,
	values: MatrixWriteValues,
	liveColumns: Record<string, unknown>,
): Promise<AfterCredentialWrite | null> {
	if (target.sectionTipo !== 'dd128') return null;
	const changed = changedComponentKeys(values, liveColumns);
	return judgeCredentialWrite(target, changed, 'persistRecordColumns', liveColumns);
}

/**
 * §3j — the Time Machine whole-record restore of root (`derived.keepRootPassword`):
 * replace the image's dd133 with the LIVE one (or drop the key when live has none),
 * so the restore writes every other field and leaves the password as stored. Mutates
 * `values` (the chokepoint's own copy). Answers the kept keys: `['dd133']` when the
 * image differed from live, else `[]`. A write whose image carries no `string` column
 * leaves that column untouched — nothing to keep.
 */
function keepLiveRootPassword(
	target: RecordWriteTarget,
	values: MatrixWriteValues,
	liveColumns: Record<string, unknown>,
	derived: WriteDerivation,
): readonly string[] {
	if (derived.keepRootPassword !== true || !isRootUserTarget(target)) return [];
	if (!('string' in values)) return [];
	const image = bagOf(values.string);
	const live = bagOf(liveColumns.string);
	const differs =
		JSON.stringify(image[ROOT_PASSWORD_KEY]) !== JSON.stringify(live[ROOT_PASSWORD_KEY]);
	if (!differs) return [];
	const kept: Record<string, unknown> = { ...image };
	if (ROOT_PASSWORD_KEY in live) kept[ROOT_PASSWORD_KEY] = live[ROOT_PASSWORD_KEY];
	else delete kept[ROOT_PASSWORD_KEY];
	values.string = kept as MatrixWriteValues['string'];
	return [ROOT_PASSWORD_KEY];
}

/** Tell the caller (`derived.onKept`) which keys §3j kept — only when it kept any. */
function notifyKept(derived: WriteDerivation, keptKeys: readonly string[]): void {
	if (keptKeys.length > 0) derived.onKept?.(keptKeys);
}

/** dd133 — the password key §3j keeps on a whole-record restore of root. */
const ROOT_PASSWORD_KEY = 'dd133';

/**
 * The security sections. A plain tipo compare so the hot path of every ordinary write
 * pays two string comparisons and nothing else — no import, no allocation. The tipos
 * are re-asserted against `security/revocation.ts` by
 * test/unit/dd128_write_census_tripwire.test.ts, so the two copies cannot drift.
 */
const SECURITY_REACTIVE_SECTIONS: ReadonlySet<string> = new Set(['dd128', 'dd234']);

/**
 * Fire the security reaction for the components this write touched (see §3b above).
 *
 * Best-effort and never rethrows: the row is already written by the time this runs, so
 * turning a revocation failure into a failed save would roll back an edit the operator
 * would simply repeat — and the revocation itself already logs loudly. It is also the
 * reason the door name is passed down: an operator reading `[revocation] dd128/dd133
 * write (persistRecordKeys)` can tell which door ended the sessions.
 */
async function reactToSecurityWrite(
	target: RecordWriteTarget,
	componentTipos: readonly string[],
	door: string,
): Promise<void> {
	if (!SECURITY_REACTIVE_SECTIONS.has(target.sectionTipo)) return;
	try {
		const { reactToRecordComponentWrite } = await import('../security/revocation.ts');
		await reactToRecordComponentWrite(target.sectionTipo, target.sectionId, componentTipos, door);
	} catch (error) {
		console.error(
			`[record_write] the security reaction failed after ${door} on ${target.sectionTipo}/${String(target.sectionId)} — sessions, media markers or security caches may be stale:`,
			error,
		);
	}
}

/**
 * S2-02 consumer-side fail-loud: an UPDATE matching 0 rows means the record was
 * deleted (or never existed) — a save racing a delete used to no-op with
 * `ok:true`, silently discarding the user's data. Throw instead so the API
 * surfaces the conflict and nothing pretends the write landed.
 */
function assertRecordStillExists(
	affected: number,
	target: RecordWriteTarget,
	caller: string,
): void {
	if (affected === 0) {
		throw new DedaloError('resource.conflict', {
			message: `${caller}: record ${target.sectionTipo}/${target.sectionId} not found in ${target.table} — it was deleted concurrently (or never existed); the write did not land`,
			coordinates: {
				table: target.table,
				section_tipo: target.sectionTipo,
				section_id: target.sectionId,
				caller,
			},
		});
	}
}

/**
 * Persist ONLY the modified-audit stamps (PHP update_modified_section_data,
 * class.section_record.php:1530) — used by writers that refresh a record's
 * dd197/dd201 once after several unstamped key writes (the delete pipeline's
 * owners, the data wipe). No-op for the Activity section / missing user
 * (PHP :1584).
 */
export async function persistModifiedStamp(
	target: RecordWriteTarget,
	audit: Exclude<AuditStamp, false>,
): Promise<void> {
	const writes = buildModifiedAuditWrites(target.sectionTipo, audit);
	if (writes.length === 0) return;
	const affected = await updateMatrixKeysData(
		target.table,
		target.sectionTipo,
		target.sectionId,
		writes,
	);
	assertRecordStillExists(affected, target, 'persistModifiedStamp');
	// rag: null — a stamp-only write. The DATA door that called this (the delete
	// pipeline, the data wipe) fires the index event for the content it wrote;
	// firing it twice here would only dedupe in the queue. Pinned as the one null
	// cell of the obligations matrix. Nothing observable changed either.
	await afterRecordWrite(target, {
		door: 'persistModifiedStamp',
		touchedKeys: [],
		rag: null,
		observed: { kind: 'none', reason: 'stamp-only' },
	});
}

/** A jsonb column value as a key bag (`{}` when null / absent / not an object). */
function bagOf(value: unknown): Record<string, unknown> {
	return value !== null && value !== undefined && typeof value === 'object' && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: {};
}

/**
 * Merge the modified stamps into the column objects of a whole-record write (the
 * caller passes the FULL intended content of any column it includes).
 */
function mergeAuditStamps(values: MatrixWriteValues, sectionTipo: string, audit: AuditStamp): void {
	for (const write of buildModifiedAuditWrites(sectionTipo, audit)) {
		const bag = { ...bagOf(values[write.column]) };
		bag[write.key] = write.value;
		values[write.column] = bag;
	}
}

/** Every component tipo inside the column bags of a whole-record write. */
function columnKeys(values: MatrixWriteValues): string[] {
	return Object.values(values).flatMap((bag) =>
		bag !== null && bag !== undefined && typeof bag === 'object' ? Object.keys(bag) : [],
	);
}

/**
 * THE COVERED UNIT (§3e): a COVERED OBSERVER slot (a set_dato_external mirror —
 * DERIVED state, "who references me") AND the frames its dataframe slots hold
 * for it. The two are one unit of meaning: a frame pairs with a mirror ITEM by
 * `id_key → id`, and the recompute keeps the id of every referencer still
 * present (its order-preserving merge) but mints fresh ids — 1..N in reference
 * order — into an EMPTY mirror. So a write that keeps or drops the main without
 * its frames re-pairs a curator's frame onto ANOTHER referencer the moment the
 * recompute runs. Every whole-record law below moves the unit whole.
 *
 * The slots of the unit: the main's declared dataframe slots ∪ every key of
 * either bag holding one of its frames (relations/dataframe_slots.ts
 * slotsFromBag — the slot set of every TM reader). Within a slot only the
 * MAIN's frames move (isOwnFrame — a shared slot's other mains' frames stay as
 * written); a slot left with nothing is removed.
 */
async function coveredUnitSlots(
	main: string,
	written: Record<string, unknown>,
	source: Record<string, unknown>,
): Promise<string[]> {
	const { slotsFromBag } = await import('../relations/dataframe_slots.ts');
	const slots = new Set((await slotsFromBag(main, written)).slots);
	for (const slot of (await slotsFromBag(main, source)).slots) slots.add(slot);
	return [...slots];
}

/**
 * Set a covered unit inside `relation` (in place) to its image in `source`: the
 * main to `source[main]` (absent ⇒ removed), and in every slot of the unit the
 * main's own frames to the ones `source` holds (none ⇒ dropped). `source` `{}`
 * DROPS the unit (a birth of a NEW record: nothing references it yet).
 */
async function setCoveredUnit(
	relation: Record<string, unknown>,
	main: string,
	source: Record<string, unknown>,
): Promise<void> {
	const { isFrameEntry, isOwnFrame, restoreSlot } = await import('../relations/dataframe_slots.ts');
	const ownFrames = (value: unknown): unknown[] =>
		(Array.isArray(value) ? value : []).filter(
			(entry) => isFrameEntry(entry) && isOwnFrame(entry, main),
		);
	for (const slot of await coveredUnitSlots(main, relation, source)) {
		if (slot === main) continue;
		const next = restoreSlot(relation[slot], main, ownFrames(source[slot]));
		if (next.length > 0) relation[slot] = next;
		else delete relation[slot];
	}
	if (main in source) relation[main] = source[main];
	else delete relation[main];
}

/** The COVERED OBSERVER slots among a relation bag's keys (and `extra` keys). */
async function coveredSlotsOf(
	relation: Record<string, unknown>,
	extra: Record<string, unknown> = {},
): Promise<string[]> {
	const covered: string[] = [];
	for (const tipo of new Set([...Object.keys(relation), ...Object.keys(extra)])) {
		if (await isCoveredExternalObserverTipo(tipo)) covered.push(tipo);
	}
	return covered;
}

/**
 * The COVERED UNITS of a whole-record write over a LIVE row never come from the
 * caller (§3e): a mirror is DERIVED state, and a snapshot's copy of it is
 * whatever the referencers were THEN — a restored term brought its phantom
 * referencers back verbatim (CORE-1, case 9). Each unit keeps its LIVE image —
 * the main AND its frames, so every frame still pairs with the live item it was
 * written for (a live main beside the snapshot's frames re-paired them) — and
 * the main is queued for a recompute from truth. `relation` untouched by the
 * write ⇒ nothing to pin. Returns the pinned mains.
 */
export async function pinCoveredObserverSlots(
	values: MatrixWriteValues,
	live: Record<string, unknown>,
): Promise<string[]> {
	if (!('relation' in values)) return [];
	const relation = { ...bagOf(values.relation) };
	const pinned = await coveredSlotsOf(relation, live);
	if (pinned.length === 0) return [];
	for (const main of pinned) await setCoveredUnit(relation, main, live);
	values.relation = relation;
	return pinned;
}

/**
 * The COVERED UNITS of a NEW record's birth (create, duplicate) are DROPPED,
 * main and frames: a stored copy is never the new record's truth — an
 * `inverse_search` mirror is empty by construction (nothing can reference a
 * record that does not exist yet; a duplicate's copy of it, and the frames on
 * it, are the SOURCE's referencers'), a copy law's (`source_overwrite`,
 * `observed_data`) is recomputed from the record's own data after the insert
 * (ownDataCoveredSlots), and a create's `dato_default` on a covered slot is a
 * phantom (case 7d). Frames left behind
 * would pair with the ids the first recompute mints (1..N): a frame of the
 * source's referencer landing on the clone's. In place. Returns the dropped
 * mains (each still recomputed after the insert).
 */
export async function dropCoveredObserverUnits(
	values: MatrixWriteValues,
	/** Covered mains whose frames may be present WITHOUT the main (a door that already left the main out). */
	knownMains: readonly string[] = [],
): Promise<string[]> {
	if (!('relation' in values)) return [];
	const relation = { ...bagOf(values.relation) };
	const dropped = [...new Set([...(await coveredSlotsOf(relation)), ...knownMains])];
	if (dropped.length === 0) return [];
	for (const main of dropped) await setCoveredUnit(relation, main, {});
	values.relation = relation;
	return dropped;
}

/**
 * THE INDEX OF A WHOLE-RECORD WRITE (§3e). Untouched when no `_hi` key is in
 * play — the column is written exactly as the caller gave it (or not at all).
 * Otherwise every `_hi` key of the old relation, the new relation and the base
 * index is RE-DERIVED from the new relation value (absent or empty ⇒ the key
 * goes): the base is the caller's index, else the live one — a snapshot taken
 * before the index existed (PHP-era history) carries none, and falling back to
 * `{}` would silently drop every other key.
 */
export async function rederiveHiIndex(
	values: MatrixWriteValues,
	liveColumns: Record<string, unknown> | null,
): Promise<void> {
	if (!('relation' in values)) return;
	const relation = bagOf(values.relation);
	const base = hiIndexBase(values, liveColumns);
	const candidates = new Set([
		...Object.keys(relation),
		...Object.keys(bagOf(liveColumns?.relation)),
		...Object.keys(base),
	]);
	if (!(await rederiveIndexedKeys(candidates, relation, base))) return;
	values.relation_search = Object.keys(base).length > 0 ? base : null;
}

/** The index a whole-record write re-derives ONTO: the caller's, else the live one (a copy). */
function hiIndexBase(
	values: MatrixWriteValues,
	liveColumns: Record<string, unknown> | null,
): Record<string, unknown> {
	return {
		...bagOf(
			values.relation_search !== undefined
				? values.relation_search
				: liveColumns === null
					? undefined
					: liveColumns.relation_search,
		),
	};
}

/**
 * Re-derive, IN PLACE on `base`, every candidate key the save law indexes
 * (absent or empty ⇒ the key goes). True when any candidate was indexed.
 */
async function rederiveIndexedKeys(
	candidates: ReadonlySet<string>,
	relation: Record<string, unknown>,
	base: Record<string, unknown>,
): Promise<boolean> {
	const { relationSearchLaw, deriveRelationSearch } = await import('../relations/save.ts');
	let touched = false;
	for (const tipo of candidates) {
		if (!(await relationSearchLaw(tipo, 'save'))) continue;
		touched = true;
		const index = await deriveRelationSearch(tipo, relation[tipo], 'save');
		if (index !== null && index.length > 0) base[tipo] = index;
		else delete base[tipo];
	}
	return touched;
}

/** The before/after of every key in the written columns (the ledger keeps the observed ones). */
function wholeRecordChanges(
	values: MatrixWriteValues,
	liveColumns: Record<string, unknown>,
	pinned: readonly string[],
): KeyChange[] {
	const changes: KeyChange[] = [];
	for (const [column, value] of Object.entries(values)) {
		if (column === 'relation_search' || column === 'data' || column === 'meta') continue;
		changes.push(...columnKeyChanges(column, bagOf(liveColumns[column]), bagOf(value), pinned));
	}
	return changes;
}

/** The before/after of every key of ONE written column (pinned covered slots of `relation` skipped). */
function columnKeyChanges(
	column: string,
	before: Record<string, unknown>,
	after: Record<string, unknown>,
	pinned: readonly string[],
): KeyChange[] {
	const changes: KeyChange[] = [];
	for (const tipo of new Set([...Object.keys(before), ...Object.keys(after)])) {
		if (column === 'relation' && pinned.includes(tipo)) continue;
		changes.push({ column, tipo, before: asItems(before[tipo]), after: asItems(after[tipo]) });
	}
	return changes;
}

/**
 * A whole-record write's door (persistRecordColumns): every component tipo the
 * write changes, asked once; THROWS to refuse.
 */
export type ChangedKeysDoor = (componentTipos: readonly string[]) => Promise<void>;

/**
 * Every component tipo whose stored value `values` CHANGES against the live row:
 * each key of each written column bag present on either side and not equal
 * (canonical JSON — key order is not a change). The non-component columns are
 * skipped like wholeRecordChanges skips them (`relation_search` is derived,
 * `data` / `meta` are record metadata). A covered observer slot was pinned to its
 * live value before this runs, so it is never reported. Sorted, unique.
 */
function changedComponentKeys(
	values: MatrixWriteValues,
	liveColumns: Record<string, unknown>,
): string[] {
	const changed = new Set<string>();
	for (const [column, value] of Object.entries(values)) {
		if (NON_COMPONENT_COLUMNS.has(column)) continue;
		for (const tipo of changedBagKeys(bagOf(liveColumns[column]), bagOf(value))) {
			changed.add(tipo);
		}
	}
	return [...changed].sort();
}

/**
 * Every component key a BIRTH writes (an undelete's image — no live row to
 * diff against), minus the SECTION-INFO elements (dd196): the four audit stamps
 * the birth writes itself, and the publication stamps every PHP-era published
 * record holds (dd271, dd1223-dd1225). The engine writes those, no section owns
 * them and no profile can grant them, so they are never the caller's to
 * authorize: asked, they refused the undelete to everyone but root (RDA-057).
 * RCZ-159 review: the undelete asks its caller's write door with the rest — a
 * historical image writes every one of them.
 */
export async function bornComponentKeys(
	sectionTipo: string,
	values: MatrixWriteValues,
): Promise<string[]> {
	const { isSectionInfoElement } = await import('../security/permissions.ts');
	const stamps = new Set<string>(Object.values(AUDIT_TIPOS));
	const asked: string[] = [];
	for (const tipo of changedComponentKeys(values, {})) {
		if (!stamps.has(tipo) && !(await isSectionInfoElement(sectionTipo, tipo))) asked.push(tipo);
	}
	return asked;
}

/** The written columns that hold no component (changedComponentKeys skips them). */
const NON_COMPONENT_COLUMNS: ReadonlySet<string> = new Set(['relation_search', 'data', 'meta']);

/** The keys of one column bag present on either side whose values differ (canonical JSON). */
function changedBagKeys(before: Record<string, unknown>, after: Record<string, unknown>): string[] {
	return [...new Set([...Object.keys(before), ...Object.keys(after)])].filter(
		(tipo) => !canonicalEquals(before[tipo] ?? null, after[tipo] ?? null),
	);
}

/**
 * Ask a whole-record write's door (persistRecordColumns) with what the CALLER's
 * columns change. The modified stamps the chokepoint merges after this overwrite
 * whatever the caller's columns hold there (an older snapshot's differ from the
 * live ones): never the caller's to authorize, never asked. No door: nothing asked.
 */
async function askChangedKeysDoor(
	door: ChangedKeysDoor | undefined,
	target: RecordWriteTarget,
	audit: AuditStamp,
	values: MatrixWriteValues,
	liveColumns: Record<string, unknown>,
): Promise<void> {
	if (door === undefined) return;
	const stamped = new Set(buildModifiedAuditWrites(target.sectionTipo, audit).map((w) => w.key));
	await door(changedComponentKeys(values, liveColumns).filter((tipo) => !stamped.has(tipo)));
}

/**
 * Persist whole columns of a record (PHP save / save_column / the create()
 * update mode; the TM full-record restore path). Columns not present in
 * `columns` are untouched; a column set to null becomes SQL NULL.
 *
 * When an audit stamp is given, the dd197/dd201 modified items are MERGED into
 * the provided `relation`/`date` column objects so everything lands in the one
 * upsert — the caller must therefore pass the FULL intended content of any
 * column it includes (whole-column writes replace, they do not patch).
 *
 * UNDER THE ROW LOCK, in one transaction (§3e): the live row is read first — the
 * before-image of every key the write replaces, the base of the derived index,
 * the live value of each covered observer slot. An ABSENT row makes the write a
 * BIRTH at that address (an undelete: the same record continuing, so no
 * generation epoch) — `'inserted'`; a row that appears under a racing insert is
 * then replaced under its lock like any live one.
 *
 * Ends in afterRecordWrite like every writer here (save event, security
 * reaction, the RAG 'index' seam — PHP save() :564 enqueues the record for
 * re-indexing on every full save — and the observer ledger).
 *
 * `door` (cross-write:r3): the caller's WRITE DOOR, asked under the row lock and
 * before the update with every component tipo whose stored value this write
 * CHANGES ({@link changedComponentKeys}) — what a whole-record restore writes is
 * decided here, behind the lock, so no caller can judge a stale image. A throw
 * rolls the write back. A BIRTH (absent row: an undelete) never asks it — a
 * record lifecycle effect, authorized at the section like a create or a delete.
 * The chokepoint itself authorizes nothing (no principal): a door that writes on
 * a principal's behalf passes one.
 */
async function lockOrInsertRecordRow(
	target: RecordWriteTarget,
	columns: MatrixWriteValues,
	audit: AuditStamp,
	derived: WriteDerivation,
	door: ChangedKeysDoor | undefined,
): Promise<Record<string, unknown> | null> {
	if ((await lockRecordRow(target)) === null) {
		// SEC7-002 / SEC7-007 / SEC7-011: if a concurrent delete removed the row
		// before we took the lock, falling into writeBirth MUST still enforce
		// the caller's ChangedKeysDoor on every component key the snapshot carries.
		// The keys of a BIRTH: this write no longer has a live row to differ from.
		await door?.(await bornComponentKeys(target.sectionTipo, columns));
		if ((await writeBirth(target, columns, audit, derived, 'persistRecordColumns')) !== null) {
			return null;
		}
		// A row landed at the address between the lock probe and the insert:
		// it is live now, and replaced under its own lock like any other.
		if ((await lockRecordRow(target)) === null) {
			assertRecordStillExists(0, target, 'persistRecordColumns');
		}
	}
	const live = (await readMatrixRecord(target.table, target.sectionTipo, target.sectionId))
		?.columns as Record<string, unknown> | undefined;
	if (live === undefined) assertRecordStillExists(0, target, 'persistRecordColumns');
	return live ?? {};
}

export async function persistRecordColumns(
	target: RecordWriteTarget,
	callerColumns: MatrixWriteValues,
	audit: AuditStamp,
	derived: WriteDerivation,
	door?: ChangedKeysDoor,
): Promise<'updated' | 'inserted'> {
	// THE COPY-ON-WRITE LAW (RCX-026, owned_value.ts).
	const columns = ownedCopy(callerColumns);
	if (
		Object.keys(columns).length === 0 &&
		buildModifiedAuditWrites(target.sectionTipo, audit).length === 0
	) {
		throw new DedaloError('internal.invariant', {
			message: 'persistRecordColumns: empty columns payload',
			coordinates: {
				table: target.table,
				section_tipo: target.sectionTipo,
				section_id: target.sectionId,
			},
		});
	}
	// §4 — the envelope verdict before the write, its file on the write's COMMIT.
	const envelopes = await prepareSvgEnvelopes(target, mediaItemsOfColumns(columns), columns);
	return withTransaction(async () => {
		// Commit-only lane: discarded with any rollback below (dry run, refusal).
		await publishSvgEnvelopesOnCommit(target, envelopes);
		const liveColumns = await lockOrInsertRecordRow(target, columns, audit, derived, door);
		if (liveColumns === null) return 'inserted';
		await assertRelationBagAcyclic(target, columns.relation, 'replace');
		const values: MatrixWriteValues = { ...columns };
		// §3i — THE STEM RULES (RCY-061): a whole-record restore that changes an
		//    image_id stem (or its bucket) is judged as a save that does — C22
		//    against the LIVE row under this lock, C20 / the address claim under
		//    the value's claim lock. A restore is otherwise never refused; this is
		//    the files' integrity, which no restore may trade away.
		await assertColumnStemRules(target, values, 'persistRecordColumns');
		// §3n — the image never lowers an item counter of the live row.
		floorItemCounters(values, liveColumns);
		// §3f — a restored relation bag stores every declared-order key sorted.
		await applySaveRulesToBag(target, values);
		// §3g — a restore is never refused: an ontology node's legacy name is
		// converted into the shape the node has now (machine_name_save.ts).
		await convertRestoredColumns(target, values, liveColumns, 'persistRecordColumns');
		const pinned = await pinCoveredObserverSlots(values, bagOf(liveColumns.relation));
		await rederiveHiIndex(values, liveColumns);
		// 3j. ROOT'S PASSWORD — judged against the LIVE row, under its lock: a
		//    whole-record write that leaves dd133 as stored is not a password write.
		//    The Time Machine's restore of root keeps the live one (S07-Q7) first.
		const keptKeys = keepLiveRootPassword(target, values, liveColumns, derived);
		await refuseRootPasswordColumns(target, values, liveColumns, 'persistRecordColumns');
		// §3m — the recovery email the image changes, judged against the LIVE row.
		const afterCredential = await judgeCredentialColumns(target, values, liveColumns);
		// §3l — the names the image ADDS against the live row, under its lock.
		await assertUsernamesFree(
			target,
			usernameItemsOfColumns(values),
			usernameItemsOfColumns(liveColumns),
			'persistRecordColumns',
		);
		await askChangedKeysDoor(door, target, audit, values, liveColumns);
		mergeAuditStamps(values, target.sectionTipo, audit);
		const changes = wholeRecordChanges(values, liveColumns, pinned);
		await updateMatrixRecord(target.table, target.sectionTipo, target.sectionId, values);
		// The WHOLE-COLUMN door — the Time Machine's full-record restore. Its keys are the
		// component tipos inside each column bag, so a restore that puts back an old dd133
		// or flips dd131 is an account transition exactly like a per-key save, and used to
		// be the one shape that reached nothing at all.
		await afterRecordWrite(target, {
			door: 'persistRecordColumns',
			touchedKeys: columnKeys(values),
			rag: 'index',
			observed: {
				kind: 'replace',
				changes,
				selfRecompute: pinned,
				actor: derived.actor,
				now: derived.now,
			},
			receipt: derived.receipt,
		});
		await afterCredential?.();
		notifyKept(derived, keptKeys);
		return 'updated';
	});
}

/**
 * The row lock of a whole-record write (any tipo-grammar key works: the lock is
 * the row's). `null` = no row at the address.
 */
async function lockRecordRow(target: RecordWriteTarget): Promise<unknown[] | null> {
	return readMatrixKeyForUpdate(
		target.table,
		target.sectionTipo,
		target.sectionId,
		'date',
		AUDIT_TIPOS.modifiedDate,
	);
}

/**
 * THE INSERT-IF-ABSENT entry — a record BIRTH at a known address (the undelete:
 * the time machine's and the bulk revert's). Answers the columns AS WRITTEN, or
 * `null` — nothing written — when a row stands at the address (never
 * overwritten: a record created there since the delete is someone else's).
 *
 * What it writes (§3e), in ONE insert: the columns as given — its COVERED
 * UNITS included, the snapshot's mirror beside the frames that pair with it —
 * the `_hi` index re-derived from today's thesaurus (the snapshot's is the
 * delete-time chain), and the stamps unless `audit` is false (a verbatim
 * undelete). The record CONTINUES at its address, so its mirror ids are the
 * pairing keys of its frames: written back, every referencer still present
 * keeps its id (and its frame) through the recompute's merge; dropped, the
 * recompute minted fresh ids 1..N and each frame landed on another referencer.
 * The snapshot's mirror is a past DERIVATION, so it is never DECLARED: the
 * birth's edges exclude every covered slot (a phantom referencer must not reach
 * the mirror's own observers), and every covered slot the section declares is
 * recomputed from truth after COMMIT — its hop then tells those observers
 * (obligation_ledger.ts drainEntry). The hook declares the rest as a birth:
 * every edge the record carries is new to its targets' mirrors. Never reads the
 * row back — inside the caller's transaction it would only see what it just
 * wrote.
 */
export async function persistRecordBirth(
	target: RecordWriteTarget,
	columns: MatrixWriteValues,
	audit: AuditStamp,
	derived: WriteDerivation,
): Promise<MatrixWriteValues | null> {
	// §4 — the envelope verdict before the write, its file on the write's COMMIT
	// (an answer of null — a row already stands there — wrote nothing, so its
	// envelopes are not published either).
	const envelopes = await prepareSvgEnvelopes(target, mediaItemsOfColumns(columns), columns);
	return withTransaction(async () => {
		const written = await writeBirth(target, columns, audit, derived, 'persistRecordBirth');
		if (written !== null) await publishSvgEnvelopesOnCommit(target, envelopes);
		return written;
	});
}

/**
 * THE BIRTH COLUMNS (§3e) — what every NEW record stores, whichever door
 * inserts it: its covered units LEFT OUT, main and frames
 * (dropCoveredObserverUnits — nothing references a new record; each main is
 * recomputed from truth — the returned tipos) and the
 * `_hi` ancestor index RE-DERIVED from the relation the row will actually
 * carry (the base index given in `values.relation_search` is kept for every
 * other key; an `_hi` key whose relation value is absent loses its index). In
 * place; no read, no write. Shared by the chokepoint's own birth entry and the
 * two INSERT doors that bypass it by design (create_record.ts,
 * duplicate_record.ts) — a clone that copied its source's index verbatim while
 * dropping the mirror it indexes stored an index for a value it did not hold,
 * and a broader-term search matched it.
 */
export async function prepareBirthColumns(
	values: MatrixWriteValues,
	sectionTipo?: string,
): Promise<string[]> {
	const dropped = await dropCoveredObserverUnits(values);
	// §3f — a birth stores every declared-order key sorted (create-with-values,
	// duplicate). The host section, when the caller does not name it, is each
	// component's ontology ancestor (order_locators.ts sortByDeclaredOrder).
	await applySaveRulesToBag({ table: '', sectionTipo: sectionTipo ?? '', sectionId: 0 }, values);
	await rederiveHiIndex(values, null);
	return dropped;
}

/**
 * Every COVERED OBSERVER slot a section DECLARES (the one section census —
 * section/record/declared_components.ts: own ∪ real subtree, crossing nested
 * sections; the wipe's scope is filtered from it, so wipe ⊆ recompute), whatever
 * a given row stores. A record that
 * CONTINUES at its address after a gap (an undelete, a wiped record restored)
 * may have referencers that re-appeared while it was gone — a referencer
 * undeleted first carries its locator onto the missing record — so its mirrors
 * are recomputed from truth by DECLARATION, not only the keys its snapshot
 * happened to carry (a snapshot taken after its last referencer left has none).
 */
async function declaredCoveredSlots(sectionTipo: string): Promise<string[]> {
	const { declaredSectionComponents } = await import('../section/record/declared_components.ts');
	const slots: string[] = [];
	for (const component of await declaredSectionComponents(sectionTipo)) {
		if (await isCoveredExternalObserverTipo(component.tipo)) slots.push(component.tipo);
	}
	return slots;
}

/**
 * THE COVERED SLOTS OF A VERBATIM WHOLE-ROW WRITE (the archive restore — it
 * binds the archive's bytes and never reaches persist*): every covered slot the
 * row's relation bag carries ∪ every one its section declares — the set the
 * chokepoint's own birth recomputes (writeBirth). A mirror is derived state: the
 * archive's copy is whoever referenced the record THEN, so these slots are
 * recomputed from truth after COMMIT (selfRecompute) and are never edges.
 */
export async function wholeRowCoveredSlots(
	sectionTipo: string,
	relation: unknown,
): Promise<string[]> {
	return [
		...new Set([
			...(await coveredSlotsOf(bagOf(relation))),
			...(await declaredCoveredSlots(sectionTipo)),
		]),
	];
}

/**
 * The COVERED OBSERVER slots a section declares whose value law reads the
 * RECORD'S OWN DATA (external_laws/: `source_overwrite` — the copy of the bag
 * its own pointer names; `observed_data` — the locators of its own text's
 * tags), by declaration. A NEW record born carrying data (a duplicate copies
 * its source's pointer and text) is NOT empty by construction there: only the
 * `inverse_search` mirror ("who references me") is — nothing can reference a
 * record that does not exist yet. So a birth that copies data recomputes these
 * slots from truth after its insert (its selfRecompute), never inherits the
 * source's stored copy (dropped with the other covered units). Refused laws are
 * not covered (isCoveredObserverTipo), so they never reach the list.
 */
export async function ownDataCoveredSlots(sectionTipo: string): Promise<string[]> {
	const { getExternalLaw } = await import('../section/record/external_laws/classify.ts');
	const slots: string[] = [];
	for (const slot of await declaredCoveredSlots(sectionTipo)) {
		const law = await getExternalLaw(slot);
		if (law.kind === 'source_overwrite' || law.kind === 'observed_data') slots.push(slot);
	}
	return slots;
}

/**
 * THE COVERED-SLOT RECOMPUTE entry (§3e): nothing is written — the record's
 * COVERED OBSERVER slots are queued for a recompute from truth after the
 * caller's COMMIT (inline with no transaction). A mirror is derived state, so a
 * restore never leaves one as its history said it was — the snapshot's copy is
 * whoever referenced the record THEN. Two kinds of door take it (enumerated by
 * write_obligations_tripwire leg B4):
 *   - a door that puts a record's keys back one by one and never passes a
 *     whole-record entry (the bulk revert's soft-cascade restore): EVERY slot
 *     the section declares (`only` omitted — the census the wipe shares);
 *   - the COMPONENT-RESTORE entry (persistRestoredKeys — the Time Machine's
 *     apply_value of a mirror's history row, the bulk revert-undo's key write,
 *     the soft-cascade restore's key write), for the covered slots it wrote:
 *     `only` = exactly those (each already proved covered by
 *     isCoveredObserverTipo — never narrowed by the census, which a slot it
 *     misses would leave written and never recomputed). The restored value
 *     stands for the transaction — its dataframe frames pair to its items, and
 *     the items that still reference the record keep their ids (the
 *     recompute's order-preserving merge), so their frames survive — and
 *     converges on truth after COMMIT: a phantom referencer is dropped with its
 *     frame, and the recompute's hop tells the slot's own observers.
 */
export async function requestCoveredSlotRecompute(
	target: RecordWriteTarget,
	audit: AuditStamp,
	derived: WriteDerivation,
	only?: readonly string[],
): Promise<void> {
	const slots = only === undefined ? await declaredCoveredSlots(target.sectionTipo) : [...only];
	if (slots.length === 0) return;
	await enqueueObservedChange(target, {
		kind: 'recompute',
		slots,
		// The caller's stamp posture: a restore that leaves the record's stamps
		// alone (its run owns them) has its mirrors recomputed without them too.
		verbatim: audit === false,
		actor: derived.actor,
		now: derived.now,
	});
}

/** The birth write shared by persistRecordBirth and persistRecordColumns' absent-row path. */
async function writeBirth(
	target: RecordWriteTarget,
	columns: MatrixWriteValues,
	audit: AuditStamp,
	derived: WriteDerivation,
	door: string,
): Promise<MatrixWriteValues | null> {
	// THE COPY-ON-WRITE LAW (RCX-026, owned_value.ts): a deep copy — the born-sorted
	// rule below reorders arrays in place.
	const values: MatrixWriteValues = ownedCopy(columns);
	// 3j. ROOT'S PASSWORD — a birth at root's address may not carry one (nothing
	//    is stored to compare with: every key the columns hold is a change).
	await refuseRootPasswordColumns(target, values, {}, door);
	// §3f — every declared-order key is born sorted (the index below is derived
	// from the bag as stored).
	await applySaveRulesToBag(target, values);
	// §3g — an undelete is a restore: converted, never refused (machine_name_save.ts).
	await convertRestoredColumns(target, values, null, door);
	// The covered units stand as given (see persistRecordBirth); only the index
	// is re-derived from what the row carries.
	const kept = await coveredSlotsOf(bagOf(values.relation));
	await rederiveHiIndex(values, null);
	// A birth at a KNOWN address is a record continuing there (an undelete): its
	// mirrors are recomputed by declaration, not only the slots its snapshot held
	// (declaredCoveredSlots) — and never declared as edges (the ledger excludes
	// every selfRecompute slot from a birth's changes).
	const selfRecompute = [
		...new Set([...kept, ...(await declaredCoveredSlots(target.sectionTipo))]),
	];
	mergeAuditStamps(values, target.sectionTipo, audit);
	// §3i — THE STEM RULES of a birth (RCY-061): judged BEFORE the insert, while
	//    the address holds no row (a judge after it would read the born value as
	//    "stored" and see no change). C20 / the address claim, under the value's
	//    claim lock, so a stem another live record took while this one was gone is
	//    refused (media.stem_in_use) instead of shared; C22 against files left live
	//    under the identifier. A concurrent birth at the address loses the insert.
	await assertColumnStemRules(target, values, door);
	if (
		!(await insertMatrixRecordIfAbsent(
			target.table,
			target.sectionTipo,
			target.sectionId,
			values as Partial<Record<MatrixJsonbColumn, unknown>>,
		))
	) {
		return null;
	}
	await assertRelationBagAcyclic(target, values.relation, 'birth');
	// §3l — a born username (an undelete of a user) is claimed under the insert's row lock.
	await assertUsernamesFree(target, usernameItemsOfColumns(values), undefined, door);
	// THE ONTOLOGY NODE comes back with its record (ONT-3): an undelete of a
	// `<tld>0` record re-projects `<tld><id>` (only into a projected tld, never
	// into another tld's namespace), an override's undelete re-projects the node
	// it overrides — HERE, inside the birth's transaction (not the post-COMMIT
	// ledger drain): a rolled-back undelete takes its node with it, and no drift
	// window follows the commit. Every door that births at a known address
	// passes here (TM undelete, bulk revert); create/duplicate do not (PHP parity).
	// Any other section answers 'none' without touching the database.
	await projectOntologyRecordLifecycle(
		target.sectionTipo,
		target.sectionId,
		'birth',
		values.relation,
	);
	await afterRecordWrite(target, {
		door,
		touchedKeys: columnKeys(values),
		rag: 'index',
		observed: {
			kind: 'birth',
			columns: values,
			selfRecompute,
			// No stamps merged = the snapshot's own kept: a VERBATIM birth, whose
			// covered-slot recomputes must not stamp it either (obligation_ledger.ts).
			verbatim: audit === false,
			actor: derived.actor,
			now: derived.now,
		},
		receipt: derived.receipt,
	});
	return values;
}
