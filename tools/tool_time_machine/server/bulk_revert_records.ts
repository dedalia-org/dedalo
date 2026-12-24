/**
 * BULK REVERT — the RECORDS a run created or deleted (2026-09-27,
 * WC-…-bulk-revert-undo-log §2.5 steps 8-9; decisions D2 and D3).
 *
 * CASCADE RECORDS (role 4, D3). Two producers write a whole-record snapshot
 * under a bulk id. (1) A run that removed main items fired the dataframe delete
 * policy, whose only destructive value is the SOFT `delete_target`: it keeps
 * the row and wipes its data (no policy removes a frame target row —
 * WC-2026-09-29-dataframe-hard-delete-retired). (2) A revert's own D2 delete
 * of a born record (deleteIfSafe) removes the row under the REVERT's id, so a
 * revert of that revert finds a MISSING row. A missing row is UNDELETED
 * through the time machine's own undelete door (`restoreSection` — the row
 * and, from `deleted/`, the files) and reported `inexact`: the delete's media
 * move and diffusion unpublish are side effects the undelete does not replay
 * as they were (a later upload, a republish). A SOFT cascade
 * (delete_target) kept the row and wiped its data: the wiped keys are written
 * back into it (restoreWipedRecord) while the row is still as the wipe left
 * it — its COVERED OBSERVER slots included (their item ids pair the frames put
 * back beside them), though as derived state they are never judged a write since,
 * never propagated, and recomputed from truth after COMMIT (record_write.ts
 * requestCoveredSlotRecompute) — and —
 * after COMMIT, as the missing-row undelete does — the files the
 * wipe moved into `deleted/` for its media keys are moved back; a key already
 * at the state the revert PRODUCES (snapshot + its units' restores —
 * producedStateOf) is settled; any other key
 * written since is left alone and the record reported
 * `cascade_delete_not_reverted` (`kept` — the record is there, so the unit
 * re-linking it still runs); a record already back as its snapshot says is a
 * no-op (`present` — a repeat revert). An address held by ANOTHER record
 * (born there since: the generation epoch) is NOT overwritten: `cascade_delete_not_reverted`, and its
 * re-linking unit is refused.
 * COUPLED TO THE UNIT THAT RE-LINKS IT. A target is undeleted INSIDE the
 * transaction of the unit whose restore image references it (the slot whose
 * frame addressed it, the portal whose locator the delete stripped), right
 * before that unit's keys — so a unit refused for any reason rolls its
 * undelete back and the target stays deleted (never an orphan no frame
 * references), and a target that cannot come back refuses the unit (never a
 * frame restored onto a missing or foreign record). A unit whose OWN record is
 * the deleted one (a revert's D2 delete, reverted in turn) takes that marker
 * too. The record-scope search runs over existing rows, so it cannot answer
 * for a row that is not there BEFORE the restore: the scope is judged on the
 * RESTORED row, inside the undelete's transaction — for EVERY target, the one a
 * referencing unit re-links included (a locator in A says nothing about B's
 * projects: the referrer's gate never stands for the target's,
 * cross-write:r2) — and a record out of scope is rolled back, refusing the
 * unit that re-links it. Markers of one record are undone newest first (LIFO).
 * Each undelete of a missing row is ONE transaction: the insert-only row
 * restore (an address taken since is never overwritten) and a BIRTH marker
 * under the revert's bulk id carrying the restored record as its image, so
 * reverting the revert deletes it again — never one without the other.
 *
 * RECORDS BORN IN THE RUN (role 3, D2). Deleted through the delete door — its
 * own snapshot keeps the record recoverable from dd15 — only when EVERY one of:
 *   - every unit of that record reverted cleanly (a skipped key may still hold
 *     the run's data, and deleting would take it away unreviewed);
 *   - no key — the run's own included, whose clean revert put them back at
 *     their pre-run value — holds a value other than its BIRTH value (the
 *     marker's image: the defaults the INSERT carried, or the snapshot an
 *     undelete restored) — else someone else wrote to the record after it was
 *     born (a later translation of a run key included), and it is no longer
 *     the run's alone. A COVERED OBSERVER slot (a set_dato_external mirror) is
 *     never such a value: it is derived state a birth never stores
 *     (record_write.ts prepareBirthColumns) and the recompute fills;
 *   - nothing LINKS to it (an inverse locator is someone's link; the delete
 *     would strip it from their record) — a locator held in a covered observer
 *     slot is the mirror of the record's OWN edge, not a link (isReferenced);
 *   - the caller may delete in its section and scope.
 * Otherwise the empty shell stays and is reported `created_record_kept`.
 * Born records can reference each other (a run that imports a record and a
 * portal pointing at it), so the pass repeats until no more can go. Each
 * delete goes through the delete door UNDER THE REVERT'S BULK ID, so the door
 * writes the role-4 twin itself — in its own transaction, from the snapshot it
 * read under its lock, with its own stamp — and every nested cascade it runs
 * carries the revert's id too: reverting the revert undeletes all of it.
 *
 * THE VALUE GATES (C58, owner ruling 2026-11-18 — every save the same way;
 * WC-2026-11-17-tm-restore-value-gates). A role-4 snapshot is stored bytes, not
 * proof they saw the save's gates. Both restores write it gated: the missing-row
 * undelete through `restoreAbsentSectionRow` (gateReplayedColumns), a wiped key
 * through writeWipedKey (gatedSnapshotKey) — cleaned as a save cleans it, and a
 * value the gates REFUSE refuses the whole record (typed; reported `failed`
 * with the gate's code, located when the record's scope was judged). The
 * judgements follow the write: a key is "at its snapshot" when it equals the
 * snapshot's value as recorded OR as the write stores it, and the produced
 * state is asked both ways — so a record a revert restored cleaned is `present`
 * on the next revert, never "written since".
 *
 * KNOWN WINDOW: the checks read committed state and the delete door opens its
 * own transaction (its media and diffusion halves must run after COMMIT, so it
 * cannot join one of ours). A reference created in between is stripped by the
 * delete like any delete strips one — under the revert's bulk id, so the
 * revert of the revert puts it back.
 */

import { isLangSlicedKey } from '../../../src/core/components/registry.ts';
import { canonicalJson } from '../../../src/core/concepts/canonical_json.ts';
import { regionOf, restoreRegion } from '../../../src/core/concepts/lang_region.ts';
import {
	MATRIX_JSONB_COLUMNS,
	type MatrixJsonbColumn,
	readMatrixRecord,
} from '../../../src/core/db/matrix.ts';
import {
	absorbComponentItemIds,
	readMatrixKeyForUpdate,
} from '../../../src/core/db/matrix_write.ts';
import { isInTransaction, withTransaction } from '../../../src/core/db/postgres.ts';
import { recordEpoch } from '../../../src/core/db/record_generation.ts';
import {
	decodeTmImage,
	nextVisibleRowAfter,
	readTimeMachineRow,
	recordBulkBirth,
	type TimeMachineRow,
	TM_ROLE,
} from '../../../src/core/db/time_machine.ts';
import { isDedaloError, toDedaloError } from '../../../src/core/errors/index.ts';
import { reportIssue } from '../../../src/core/errors/report_issue.ts';
import {
	type AvRecordHold,
	holdRecordAvComponents,
} from '../../../src/core/media/av_component_claim.ts';
import {
	getMatrixTableFromTipo,
	getModelByTipo,
	getTranslatableByTipo,
} from '../../../src/core/ontology/resolver.ts';
import {
	historyMainsOf,
	historyStamp,
	isOwnFrame,
	mainIdentity,
	readKeyImage,
	readMainSlots,
	readMainState,
	recordMainHistory,
	type SlotImages,
	splitComposed,
} from '../../../src/core/relations/dataframe_slots.ts';
import { assertRestoredRelationKeysAllowed } from '../../../src/core/relations/restored_relation_rule.ts';
import { findInverseReferenceLocators } from '../../../src/core/search/search_related.ts';
import {
	CREATED_BY_USER,
	CREATED_DATE,
	MODIFIED_BY_USER,
	MODIFIED_DATE,
} from '../../../src/core/section/record/create_record.ts';
import { deleteRecordsThroughDoor } from '../../../src/core/section/record/delete_door.ts';
import { getExternalLaw } from '../../../src/core/section/record/external_laws/classify.ts';
import { isCoveredObserverTipo } from '../../../src/core/section/record/observers.ts';
import { gateReplayedColumns } from '../../../src/core/section/record/write_value_gates.ts';
import {
	bornComponentKeys,
	persistRestoredKeys,
	requestCoveredSlotRecompute,
} from '../../../src/core/section_record/index.ts';
import { getSectionPermissions, type Principal } from '../../../src/core/security/permissions.ts';
import { principalCanAccessRecord } from '../../../src/core/security/record_scope.ts';
import {
	authorizeRecordAccess,
	isRecordDoorRefusal,
} from '../../../src/core/security/write_door.ts';
import { composedUnitProduces } from './bulk_revert_composed.ts';
import type { RecordMarker, RevertKey, RevertUnit, RunRow } from './bulk_revert_plan.ts';
import { recordAddress, runOwnsRecordStamps } from './bulk_revert_plan.ts';
import { exactUnitProduces, type ProducedKey, type ProducedStart } from './bulk_revert_undo.ts';
import { restoreAbsentSectionRow, restoreSectionMedia } from './tool_time_machine.ts';

/** Record-level metadata keys every record carries from birth — never "someone else's value". */
const RECORD_METADATA_KEYS: ReadonlySet<string> = new Set([
	CREATED_BY_USER,
	CREATED_DATE,
	MODIFIED_BY_USER,
	MODIFIED_DATE,
]);

/** Columns that hold record metadata or counters, not component values. */
const METADATA_COLUMNS: ReadonlySet<string> = new Set(['data', 'meta', 'relation_search']);

/** What happened to one record marker — the orchestrator maps it onto the report. */
export type RecordOutcome =
	| {
			kind: 'done';
			/**
			 * The post-COMMIT half of a landed undelete (the files moved into
			 * `deleted/`), when the row half ran inside a unit's transaction;
			 * absent when there is nothing left to do. (The observer cascade is
			 * the write chokepoint's — its ledger drains after the same COMMIT.)
			 * Resolves with the file movers' errors (empty when every file came
			 * back): the caller reports them (`media_not_restored`).
			 */
			afterCommit?: () => Promise<string[]>;
	  }
	/**
	 * The SAME record (birth identity) already holds the snapshot's values:
	 * nothing written — a repeat revert, or a record an earlier revert already
	 * brought back. Neither inexact nor a RECOVER.
	 */
	| { kind: 'present' }
	/**
	 * The SAME record holds the address, but a key was written after the wipe
	 * (or after an earlier undelete brought it back): nothing written, reported
	 * `cascade_delete_not_reverted` at the record. The record is neither
	 * missing nor foreign, so a unit re-linking it is NOT refused.
	 */
	| { kind: 'kept' }
	| { kind: 'out_of_scope' }
	/**
	 * Not brought back (or, D2, not deleted). `located`: the record's scope was
	 * judged and passed before the refusal (SEC-16) — its coordinates may ride
	 * the report. False for a MISSING row refused before its restored row could
	 * be judged (mayUndelete passes it on the section level alone).
	 */
	| {
			kind: 'refused';
			reason: 'created_record_kept' | 'cascade_delete_not_reverted';
			located: boolean;
	  };

/**
 * A record's door THREW for it. `located`: the record's scope gate had passed
 * before the throw (SEC-16). Its code is the error registry's, by the ONE
 * converter (failedOutcomeOf) — and it is there ONLY when that gate had passed
 * (owner ruling 2026-11-18, TM Q3): a throw before or inside the verdict keeps
 * nothing of the error but the log's text. wire_disclosure_tripwire pins both.
 */
export type FailedOutcome = { kind: 'failed'; detail: string; located: boolean; code?: string };

/** A born record's D2 outcome: a RecordOutcome, or the delete door THREW for it. */
export type BornOutcome = RecordOutcome | FailedOutcome;

export interface RecordContext {
	principal: Principal;
	userId: number;
	/** The request's client address: the host of the Activity row of each record deleted. */
	clientIp?: string | null;
	newBulkId: number;
	/**
	 * `keyAddress` of every component key the run wrote (RunPlan.keyAddresses):
	 * a record whose MODIFIED stamps the run owns is never stamped by a write
	 * here (runOwnsRecordStamps). Absent = the run owns none.
	 */
	keyAddresses?: ReadonlySet<string>;
	/**
	 * The revert's units per record address (RunPlan.units, newest first — the
	 * order it applies them): what a cascade record is judged against
	 * (producedStateOf). Absent = none; every key then judged by the snapshot.
	 */
	unitsByRecord?: ReadonlyMap<string, readonly RevertUnit[]>;
	/**
	 * The RECORD AV HOLDS (A1-01 review F5) the caller took BEFORE the
	 * transaction for the markers it undeletes, by `recordAddress`
	 * (holdCascadeAvComponents): the file half moves each record's files under
	 * its hold. A record without one gets the mover's own.
	 */
	avHolds?: ReadonlyMap<string, AvRecordHold>;
}

/**
 * HOLD the av components of every record these markers would bring back — or
 * throw `media.build_running` with nothing held — BEFORE the caller opens the
 * transaction that writes their rows (A1-01 review F5): a build or an upload
 * live on one of them refuses the undelete before any row comes back, and none
 * can start until the file half has moved the files back. The components: the
 * section's declared av components plus any av key the marker's image holds.
 * The caller releases them after the file halves (releaseAvHolds).
 */
export async function holdCascadeAvComponents(
	markers: readonly RecordMarker[],
): Promise<Map<string, AvRecordHold>> {
	const holds = new Map<string, AvRecordHold>();
	try {
		for (const marker of markers) {
			const address = recordAddress(marker.sectionTipo, marker.sectionId);
			if (holds.has(address)) continue;
			const image = decodeTmImage(marker.row.data, marker.row.data_absent);
			const media =
				image !== null && typeof image === 'object' ? (image as { media?: unknown }).media : null;
			holds.set(address, await holdRecordAvComponents(marker.sectionTipo, marker.sectionId, media));
		}
	} catch (error) {
		releaseAvHolds(holds);
		throw error;
	}
	return holds;
}

/** Give back every record av hold of a map (idempotent). */
export function releaseAvHolds(holds: ReadonlyMap<string, AvRecordHold>): void {
	for (const hold of holds.values()) hold.release();
}

/** The caller's av hold of a marker's record, if it took one. */
function avHoldOf(context: RecordContext, marker: RecordMarker): AvRecordHold | undefined {
	return context.avHolds?.get(recordAddress(marker.sectionTipo, marker.sectionId));
}

/** Section-level write (the delete door's level) AND the record in scope. */
async function mayRewriteRecord(marker: RecordMarker, principal: Principal): Promise<boolean> {
	return (
		(await getSectionPermissions(principal, marker.sectionTipo)) >= 2 &&
		(await principalCanAccessRecord(marker.sectionTipo, marker.sectionId, principal, 'write'))
	);
}

/**
 * The gate of an undelete, BEFORE it writes. Section-level write always. The
 * RECORD scope is the record's own when its row exists (a soft wipe kept it).
 * For a MISSING row the scope search has nothing to find, so the record scope
 * is decided AFTER the row is restored, on the restored row, inside the
 * undelete's transaction (restoreDeletedRecord) — the projects filter the
 * snapshot carries, judged by the one search predicate, never a copy of it.
 */
async function mayUndelete(
	marker: RecordMarker,
	principal: Principal,
	rowExists: boolean,
): Promise<boolean> {
	if ((await getSectionPermissions(principal, marker.sectionTipo)) < 2) return false;
	if (rowExists) {
		return principalCanAccessRecord(marker.sectionTipo, marker.sectionId, principal, 'write');
	}
	return true;
}

/**
 * Undelete or restore one record a role-4 marker names (D3): a missing row a
 * revert's D2 deleted, or a row a run's cascade wiped. The record's OWN scope
 * is always judged — on the live row when it exists, else on the restored row
 * before the transaction commits — whoever asks: a unit that re-links this
 * record by reference passed ITS record's gate, which says nothing about this
 * one's. Inside a unit's transaction the row half joins it and the file half
 * is handed back as `afterCommit`; standalone, the whole undelete runs now.
 * `onScopePassed` is told when the record's own scope verdict PASSED — also
 * when the restore then throws: the caller's catch reads it to decide whether
 * the error's code may ride the report (owner ruling 2026-11-18, TM Q3).
 */
export function undeleteCascadeRecord(
	marker: RecordMarker,
	context: RecordContext,
	onScopePassed?: () => void,
): Promise<RecordOutcome> {
	return undeleteRecord(marker, context, (restore) => restore(), onScopePassed);
}

/**
 * {@link undeleteCascadeRecord} for a member of a STANDALONE cascade group
 * (bulk_revert.ts undeleteStandaloneGroup): a typed refusal of the record's
 * restore — a LIVE row's or a MISSING row's — is that record's `failed`
 * outcome ({@link failedOnTypedRefusal}), with the refusal's code and located
 * once its scope was judged, instead of a throw the group could only pin on
 * its first member. A unit's prelude keeps the throwing door: its own catch
 * reports the refusal, located by the unit's own scope gate.
 */
export function undeleteStandaloneRecord(
	marker: RecordMarker,
	context: RecordContext,
	onScopePassed?: () => void,
): Promise<RecordOutcome | FailedOutcome> {
	return undeleteRecord(marker, context, failedOnTypedRefusal, onScopePassed);
}

/**
 * How an undelete runs its restore. `scopeJudged` answers — when asked, after
 * the restore threw — whether the record's own scope gate had PASSED by then.
 */
type RestoreRunner<F> = (
	restore: () => Promise<RecordOutcome>,
	scopeJudged: () => boolean,
) => Promise<RecordOutcome | F>;

/**
 * The undelete of one role-4 marker (see undeleteCascadeRecord). `runRestore`
 * runs the restore itself: of a row that EXISTS — its scope gate (mayUndelete)
 * passed before — or of a MISSING one, whose scope is judged on the restored
 * row, inside the restore (restoreDeletedRecord).
 */
async function undeleteRecord<F>(
	marker: RecordMarker,
	context: RecordContext,
	runRestore: RestoreRunner<F>,
	onScopePassed?: () => void,
): Promise<RecordOutcome | F> {
	// Whatever the restore does — return, refuse, throw — the caller learns
	// whether the record's scope verdict had passed by then.
	const run = async (restore: () => Promise<RecordOutcome>, scopeJudged: () => boolean) => {
		try {
			return await runRestore(restore, scopeJudged);
		} finally {
			if (scopeJudged()) onScopePassed?.();
		}
	};
	const table = await getMatrixTableFromTipo(marker.sectionTipo);
	const snapshot = decodeTmImage(marker.row.data, marker.row.data_absent);
	const live =
		table === null ? null : await readMatrixRecord(table, marker.sectionTipo, marker.sectionId);
	if (!(await mayUndelete(marker, context.principal, live !== null))) {
		return { kind: 'out_of_scope' };
	}
	if (table === null || snapshot === null || typeof snapshot !== 'object') {
		// A missing row's scope is judged on the restored row — never reached here.
		return { kind: 'refused', reason: 'cascade_delete_not_reverted', located: live !== null };
	}
	if (live !== null) {
		// The row is there: a SOFT cascade (delete_target) wiped it, or the address
		// was taken again. restoreWipedRecord tells the two apart.
		return run(
			() => restoreWipedRecord(marker, table, snapshot as Record<string, unknown>, context),
			() => true,
		);
	}
	const scope = { judged: false };
	return run(
		() => restoreDeletedRecord(marker, snapshot, context, scope),
		() => scope.judged,
	);
}

/**
 * A restore that a typed engine refusal stops — the value gates' above all:
 * `tool.snapshot_credential_unrestorable` for a credential image that is
 * neither a hash nor a v6 ciphertext, `ontology.invalid_node` for a number
 * under a malformed format node, `tool.snapshot_unrestorable` for a relation
 * key that is no locator array — is that record's `failed` outcome, with the
 * refusal's code — nothing of it is kept. LOCATED exactly when the record's
 * own scope gate had passed (`scopeJudged`): always for a LIVE row (mayUndelete
 * ran before the restore); for a MISSING row once the restored row was judged
 * — which a refused image no longer prevents (tool_time_machine.ts
 * judgedInsert asks the scope BEFORE it throws the refusal, so a principal who
 * may not see the record is answered `out_of_scope`, never `failed`). Anything
 * that is not a typed refusal propagates as the failure it is.
 *
 * (!) The restore may have WRITTEN keys before the refusing one, into a
 * transaction it only JOINED (the cascade group's). The caller therefore turns
 * `failed` into a throw inside that transaction (bulk_revert.ts
 * undeleteStandaloneGroup → GroupRefused): never a half-restored record
 * committed behind a reported failure.
 */
async function failedOnTypedRefusal(
	restore: () => Promise<RecordOutcome>,
	scopeJudged: () => boolean,
): Promise<RecordOutcome | FailedOutcome> {
	try {
		return await restore();
	} catch (error) {
		if (!isDedaloError(error)) throw error;
		return failedOutcomeOf(error, scopeJudged());
	}
}

/**
 * The `failed` outcome of a thrown error: `detail` is the LOG's, `code` the ONE
 * converter's — kept only when the record's scope verdict had PASSED before the
 * throw (`located`): a throw before or inside the verdict tells the caller
 * nothing but that it failed (owner ruling 2026-11-18, TM Q3).
 *
 * P2-23: the thrown value goes to the SERVER LOG here (with the request id), and
 * `detail` is the error system's sentence for it — the outcome holds no text of
 * the value, so none can reach an entry whatever the caller does with it.
 */
function failedOutcomeOf(error: unknown, located: boolean): FailedOutcome {
	const detail = reportIssue(error, { subsystem: 'tool_time_machine' }).message;
	return located
		? { kind: 'failed', detail, located, code: toDedaloError(error).code }
		: { kind: 'failed', detail, located };
}

/** Thrown inside an undelete's transaction to roll back a row the caller may not see or write. */
class UndeleteOutOfScope extends Error {}

/**
 * The caller's verdict on a row an undelete has just restored, in its transaction:
 * the record's scope, then the write door for every component the image wrote
 * (SEC7-011 — the audit and section-info stamps are asked of nobody). A refusal of
 * EITHER half is the record's `out_of_scope`, one code for both as at the revert's
 * other doors (authorizeKeyWrite, mayWriteWipedKeys): never a `failed` entry that
 * names the record and the refused grant (RDA-284).
 */
async function judgeRestoredRow(marker: RecordMarker, principal: Principal): Promise<void> {
	const { sectionTipo, sectionId } = marker;
	if (!(await principalCanAccessRecord(sectionTipo, sectionId, principal, 'write'))) {
		throw new UndeleteOutOfScope();
	}
	const table = (await getMatrixTableFromTipo(sectionTipo)) ?? 'matrix';
	const restored = await readMatrixRecord(table, sectionTipo, sectionId);
	const written = (restored?.columns ?? {}) as Record<string, unknown>;
	try {
		for (const componentTipo of await bornComponentKeys(sectionTipo, written)) {
			await authorizeRecordAccess(
				principal,
				{ section_tipo: sectionTipo, component_tipo: componentTipo, section_id: sectionId },
				{
					mode: 'write',
					level: 2,
					sectionFloor: 1,
					door: 'tool_time_machine.bulk_revert_process',
					membership: 'caller',
					frameOf: { everyMain: true },
				},
			);
		}
	} catch (error) {
		// swallow:probe a door refusal is this record's typed out_of_scope outcome
		if (isRecordDoorRefusal(error)) throw new UndeleteOutOfScope();
		throw error;
	}
}

/**
 * The MISSING-row undelete, ONE transaction: the row (insert-only — an address
 * taken since the unlocked read is never overwritten, it refuses
 * `cascade_delete_not_reverted`), the record-scope check on the restored row
 * (always — a re-linking unit's gate never stands for it), and the BIRTH marker under the
 * revert's bulk id — so the row and its marker land together or not at all (a
 * row back without its marker could never be deleted again by reverting the
 * revert). Inside a unit's transaction all of it joins that one, and a scope
 * refusal refuses the unit, which rolls the row back with it.
 *
 * SCOPE BEFORE THE IMAGE'S OWN REFUSAL (SEC-16): the scope check is handed to
 * the restore as its verdict on the restored row, so an image the value gates
 * refuse is still judged for scope first — `out_of_scope` for a principal who
 * may not see the record, whatever its history holds; the gate's typed
 * refusal (thrown, the row rolled back) only for one who may. `scope.judged`
 * tells the caller which it was.
 */
async function restoreDeletedRecord(
	marker: RecordMarker,
	snapshot: unknown,
	context: RecordContext,
	scope: { judged: boolean },
): Promise<RecordOutcome> {
	let columns: Awaited<ReturnType<typeof restoreAbsentSectionRow>>;
	try {
		columns = await withTransaction(async () => {
			// UNSTAMPED (no dd197/dd201 stamp of now): the snapshot carries its own stamps,
			// and the run's stamp units compare against them — a "now" stamp here
			// refused every one `changed_since_run` (a revert of a revert inexact).
			// The ACTOR is still the reverting user: the birth's observer
			// recomputes (the chokepoint's ledger — CORE-1) run as them.
			const restored = await restoreAbsentSectionRow(
				snapshot,
				marker.row.id,
				marker.sectionTipo,
				marker.sectionId,
				false,
				context.userId,
				async () => {
					await judgeRestoredRow(marker, context.principal);
					scope.judged = true;
				},
				context.principal,
			);
			if (restored === null) return null;
			await recordBulkBirth({
				sectionTipo: marker.sectionTipo,
				sectionId: marker.sectionId,
				userId: context.userId,
				bulkId: context.newBulkId,
				image: restored as Record<string, unknown>,
			});
			return restored;
		});
	} catch (error) {
		if (error instanceof UndeleteOutOfScope) {
			// swallow:probe out-of-scope undelete returns typed outcome
			return { kind: 'out_of_scope' };
		}
		throw error;
	}
	// The address was taken since the unlocked read: no row of ours was judged.
	if (columns === null) {
		return { kind: 'refused', reason: 'cascade_delete_not_reverted', located: false };
	}
	const restoredColumns = columns;
	const media = () =>
		restoreSectionMedia(
			marker.sectionTipo,
			marker.sectionId,
			restoredColumns,
			avHoldOf(context, marker),
		);
	if (isInTransaction()) return { kind: 'done', afterCommit: media };
	await media();
	return { kind: 'done' };
}

/** Whether a marker is the record of the unit itself (not one it references). */
export function isOwnRecord(unit: RevertUnit, marker: RecordMarker): boolean {
	return marker.sectionTipo === unit.sectionTipo && marker.sectionId === unit.sectionId;
}

/**
 * The cascade markers each unit RE-LINKS: those whose record a restore image of
 * the unit references — a BEFORE image of an exact key (what the revert writes
 * back), every row of a legacy key — AND the unit's OWN record's: a record a
 * revert deleted (D2) carries that revert's pairs on its own keys, and those
 * keys cannot be restored onto a row that is not there, nor gated on the scope
 * of a record the search cannot find; the unit undeletes it first and judges
 * its scope on the restored row.
 *
 * NESTED CASCADES (`children`). Deleting a record T under a bulk id runs T's
 * OWN frame policies with the same id, which wipe T's frame targets T2 (soft,
 * row kept) and write a role-4 marker for T2. No unit image references T2 — only T's
 * snapshot does — so T2 is a CHILD of T: undeleted only WITH T, right after it,
 * in T's transaction, and T refuses when T2 cannot come back (never T's
 * restored frames pointing at a missing T2), while T2 never comes back without
 * T (never an orphan nothing references). Recursive: T2's own children follow
 * it. A marker a unit image references directly stays that unit's (the unit is
 * what links it). Markers neither a unit nor another marker's snapshot takes
 * are returned apart (`standalone`), each the root of its own group — as is
 * the newest of a set that only reference each other.
 *
 * All lists newest first (LIFO).
 */
export function assignCascadeMarkers(
	units: readonly RevertUnit[],
	markers: readonly RecordMarker[],
): {
	byUnit: Map<RevertUnit, RecordMarker[]>;
	standalone: RecordMarker[];
	children: Map<RecordMarker, RecordMarker[]>;
} {
	const newestFirst = [...markers].sort(newestRowFirst);
	const index = indexMarkersByAddress(newestFirst);
	const byUnit = new Map<RevertUnit, RecordMarker[]>();
	const owned = new Set<RecordMarker>();
	for (const unit of units) {
		const addresses = new Set([recordAddressKey(unit.sectionTipo, unit.sectionId)]);
		for (const key of unit.keys) {
			for (const row of key.rows) {
				if (key.exact && row.tm_role !== TM_ROLE.before) continue;
				addReferencedAddresses(referenceImage(unit, key, row), addresses);
			}
		}
		const mine = markersAt(index, addresses);
		if (mine.length === 0) continue;
		byUnit.set(unit, mine);
		for (const marker of mine) owned.add(marker);
	}
	const { children, roots } = nestCascadeMarkers(newestFirst, owned, index);
	return { byUnit, standalone: roots, children };
}

/**
 * RCX-147: markers are matched BY ADDRESS. A record address as the locator
 * equality law reads it (compareLocators on section_tipo + section_id:
 * section_tipo strictly, section_id loosely — '7' and 7 are one record).
 */
function recordAddressKey(sectionTipo: string, sectionId: unknown): string {
	const text = String(sectionId).trim();
	const numeric = Number(text);
	const id = text !== '' && Number.isFinite(numeric) ? String(numeric) : `s:${String(sectionId)}`;
	return `${sectionTipo}\u0000${id}`;
}

/** Add the record addresses the locators (or frames) of `value` carry. */
function addReferencedAddresses(value: unknown, into: Set<string>): void {
	if (!Array.isArray(value)) return;
	for (const item of value) {
		if (item === null || typeof item !== 'object' || Array.isArray(item)) continue;
		const locator = item as { section_tipo?: unknown; section_id?: unknown };
		if (!('section_tipo' in locator) || !('section_id' in locator)) continue;
		if (typeof locator.section_tipo !== 'string') continue;
		into.add(recordAddressKey(locator.section_tipo, locator.section_id));
	}
}

function newestRowFirst(a: RecordMarker, b: RecordMarker): number {
	return b.row.id - a.row.id;
}

/** Markers by record address, each list newest first. */
function indexMarkersByAddress(newestFirst: readonly RecordMarker[]): Map<string, RecordMarker[]> {
	const index = new Map<string, RecordMarker[]>();
	for (const marker of newestFirst) {
		const key = recordAddressKey(marker.sectionTipo, marker.sectionId);
		const list = index.get(key);
		if (list === undefined) index.set(key, [marker]);
		else list.push(marker);
	}
	return index;
}

/** Every marker at one of `addresses`, newest first. */
function markersAt(
	index: ReadonlyMap<string, readonly RecordMarker[]>,
	addresses: ReadonlySet<string>,
): RecordMarker[] {
	const found: RecordMarker[] = [];
	for (const address of addresses) found.push(...(index.get(address) ?? []));
	return found.sort(newestRowFirst);
}

/**
 * What a restore image of the unit REFERENCES. A COMPOSED row carries the FULL
 * content of every slot of its main — other mains' frames in a shared slot
 * included — but the composed revert neither restores nor checks those
 * (decision D-A, `isOwnFrame`): they are the other main's unit's. So a composed
 * row references through its main part and its OWN frames only; a record
 * addressed by another main's frame is that main's unit's to re-link. Any other
 * unit's row references through its whole image.
 */
function referenceImage(unit: RevertUnit, key: RevertKey, row: RunRow): unknown {
	const mainTipo = unit.composed?.mainTipo;
	if (mainTipo === undefined || mainTipo !== key.tipo) return row.data;
	const { main, frames } = splitComposed(row.data);
	const items = Array.isArray(main) ? main : []; // only a list can hold a locator
	return [...items, ...frames.filter((frame) => isOwnFrame(frame, mainTipo))];
}

/**
 * Hang every marker no unit owns under the marker whose SNAPSHOT references
 * its record (see assignCascadeMarkers), starting from the unit-owned ones.
 * What no chain reaches becomes a root: first (newest) a marker no other free
 * marker's snapshot references, else (a reference cycle) the newest free one.
 *
 * RCX-147 — linear in the locators, never a marker × marker scan: each
 * snapshot is read once for the markers it references (by address), each
 * marker counts its FREE referencers, and placing a marker releases the ones it
 * references; the roots come from a newest-first queue of markers at zero.
 * Adoption is depth-first in newest-first order (an explicit stack: a chain of
 * tens of thousands of records is no recursion depth).
 */
function nestCascadeMarkers(
	newestFirst: readonly RecordMarker[],
	owned: ReadonlySet<RecordMarker>,
	index: ReadonlyMap<string, readonly RecordMarker[]>,
): { children: Map<RecordMarker, RecordMarker[]>; roots: RecordMarker[] } {
	const referenced = referencedMarkers(newestFirst, index);
	const children = new Map<RecordMarker, RecordMarker[]>();
	const placed = new Set<RecordMarker>();
	const freeReferencers = new Map<RecordMarker, number>(newestFirst.map((m) => [m, 0]));
	for (const targets of referenced.values()) {
		for (const target of targets)
			freeReferencers.set(target, (freeReferencers.get(target) ?? 0) + 1);
	}
	const ready = new NewestFirstQueue();
	const place = (marker: RecordMarker): void => {
		placed.add(marker);
		for (const target of referenced.get(marker) ?? []) {
			const left = (freeReferencers.get(target) ?? 0) - 1;
			freeReferencers.set(target, left);
			if (left === 0 && !placed.has(target)) ready.push(target);
		}
	};
	const adopt = (root: RecordMarker): void => {
		const stack = [root];
		while (stack.length > 0) {
			const parent = stack.pop() as RecordMarker;
			const kids = (referenced.get(parent) ?? []).filter((marker) => !placed.has(marker));
			if (kids.length === 0) continue;
			for (const kid of kids) place(kid);
			children.set(parent, kids);
			for (let i = kids.length - 1; i >= 0; i--) stack.push(kids[i] as RecordMarker);
		}
	};
	for (const marker of newestFirst) if (owned.has(marker)) place(marker);
	for (const marker of newestFirst) {
		if (freeReferencers.get(marker) === 0 && !placed.has(marker)) {
			ready.push(marker);
		}
	}
	for (const marker of newestFirst) if (owned.has(marker)) adopt(marker);
	const roots: RecordMarker[] = [];
	let cursor = 0;
	for (;;) {
		let root = ready.popUnplaced(placed);
		if (root === undefined) {
			while (cursor < newestFirst.length && placed.has(newestFirst[cursor] as RecordMarker))
				cursor++;
			if (cursor === newestFirst.length) break;
			root = newestFirst[cursor] as RecordMarker;
		}
		place(root);
		roots.push(root);
		adopt(root);
	}
	roots.sort(newestRowFirst);
	return { children, roots };
}

/**
 * The markers each marker's snapshot references (another record's, never its
 * own), newest first and each once — read from the snapshot ONCE.
 */
function referencedMarkers(
	newestFirst: readonly RecordMarker[],
	index: ReadonlyMap<string, readonly RecordMarker[]>,
): Map<RecordMarker, RecordMarker[]> {
	const referenced = new Map<RecordMarker, RecordMarker[]>();
	for (const marker of newestFirst) {
		const addresses = new Set<string>();
		for (const value of snapshotValues(marker)) addReferencedAddresses(value, addresses);
		addresses.delete(recordAddressKey(marker.sectionTipo, marker.sectionId));
		referenced.set(marker, markersAt(index, addresses));
	}
	return referenced;
}

/** A max-heap of markers by TM row id (newest first). */
class NewestFirstQueue {
	private readonly heap: RecordMarker[] = [];

	push(marker: RecordMarker): void {
		const heap = this.heap;
		heap.push(marker);
		let at = heap.length - 1;
		while (at > 0) {
			const up = (at - 1) >> 1;
			if ((heap[up] as RecordMarker).row.id >= marker.row.id) break;
			heap[at] = heap[up] as RecordMarker;
			at = up;
		}
		heap[at] = marker;
	}

	/** The newest queued marker not yet placed, or undefined. */
	popUnplaced(placed: ReadonlySet<RecordMarker>): RecordMarker | undefined {
		for (;;) {
			const top = this.pop();
			if (top === undefined || !placed.has(top)) return top;
		}
	}

	private pop(): RecordMarker | undefined {
		const heap = this.heap;
		const top = heap[0];
		const last = heap.pop();
		if (top === undefined || last === undefined || heap.length === 0) return top;
		let at = 0;
		for (;;) {
			const left = 2 * at + 1;
			if (left >= heap.length) break;
			const right = left + 1;
			const child =
				right < heap.length &&
				(heap[right] as RecordMarker).row.id > (heap[left] as RecordMarker).row.id
					? right
					: left;
			if ((heap[child] as RecordMarker).row.id <= last.row.id) break;
			heap[at] = heap[child] as RecordMarker;
			at = child;
		}
		heap[at] = last;
		return top;
	}
}

/** Every component value of a marker's whole-record snapshot (metadata columns aside). */
function snapshotValues(marker: RecordMarker): unknown[] {
	const snapshot = decodeTmImage(marker.row.data, marker.row.data_absent);
	if (snapshot === null || typeof snapshot !== 'object') return [];
	const values: unknown[] = [];
	for (const column of MATRIX_JSONB_COLUMNS) {
		if (METADATA_COLUMNS.has(column)) continue;
		const bag = (snapshot as Record<string, unknown>)[column];
		if (bag !== null && typeof bag === 'object') values.push(...Object.values(bag));
	}
	return values;
}

/**
 * A marker's CASCADE GROUP: itself, then its nested children, each before its
 * own (parent first — the order an undelete must follow, and the order a
 * group lands or rolls back in, together).
 */
export function cascadeGroup(
	marker: RecordMarker,
	children: ReadonlyMap<RecordMarker, readonly RecordMarker[]>,
): RecordMarker[] {
	const group: RecordMarker[] = [marker];
	for (const child of children.get(marker) ?? []) group.push(...cascadeGroup(child, children));
	return group;
}

/** One key a soft-cascade restore writes back. */
export interface WipedKey {
	column: MatrixJsonbColumn;
	tipo: string;
	model: string;
	/** The live (wiped) value; `undefined` = absent. */
	live: unknown;
	/** The pre-wipe value; `undefined` = absent. */
	value: unknown;
}

/**
 * Whether the record living at the marker's address now was BORN AFTER the
 * delete snapshot — the address taken again. Judged by the generation epoch
 * (record_generation.ts, the P0-14 discriminator): only a create at an explicit
 * id can reuse an address, and that door opens an epoch above every row the
 * dead record left; the revert's own undelete (insertMatrixRecordIfAbsent)
 * opens none. NOT `data.created_date` + `created_by_user_id`: both are
 * rewritable (the CSV importer's dd199/dd200 columns, a revert's metadata twin)
 * and one-second coarse, so they both forged "same" and faked "foreign"
 * (2026-09-27 review finding).
 */
async function isRebornSince(marker: RecordMarker): Promise<boolean> {
	return (await recordEpoch(marker.sectionTipo, marker.sectionId)) > marker.row.id;
}

/** The value of one key of a column bag (`undefined` = absent). */
function keyOf(columns: Record<string, unknown>, column: string, tipo: string): unknown {
	const bag = columns[column];
	return bag !== null && typeof bag === 'object'
		? (bag as Record<string, unknown>)[tipo]
		: undefined;
}

/**
 * The key's first visible history row after row `afterId`, or null when there
 * is none or the next row of the record is not this key's (a section-level row).
 */
async function nextKeyRow(
	marker: RecordMarker,
	tipo: string,
	afterId: number,
): Promise<TimeMachineRow | null> {
	const coords = {
		sectionTipo: marker.sectionTipo,
		sectionId: marker.sectionId,
		componentTipo: tipo,
	};
	const rowId = await nextVisibleRowAfter(coords, afterId);
	if (rowId === null) return null;
	const row = await readTimeMachineRow(rowId);
	return row !== null && row.tipo === tipo ? row : null;
}

/**
 * THE VALUE THE WIPE ITSELF WROTE into one key (WC-2026-11-10-wipe-filter-user-default),
 * or `undefined` when its history row cannot be found.
 *
 * deleteSectionData writes the role-4 twin (`marker.row`) FIRST, then, in the
 * same transaction, the key's history: an optional BACKFILL row (the pre-wipe
 * value, when the key had no visible history) and the wipe's own row (the value
 * it left). Row ids follow that order (one record's writes serialise behind its
 * FOR UPDATE lock), so the wipe's row is the key's first visible row after the
 * twin — or the one after it, when that first row is the backfill (it holds
 * the snapshot's value; a wipe that changed nothing never reaches here).
 */
async function wipeWrittenValue(
	marker: RecordMarker,
	tipo: string,
	snapshotValue: unknown,
): Promise<unknown> {
	// deleteSectionData skips an EMPTY key: a record wiped with no filter got
	// none from the wipe, so any row after the twin is someone else's write.
	if (isEmptyValue(snapshotValue)) return undefined;
	let row = await nextKeyRow(marker, tipo, marker.row.id);
	if (row !== null && canonicalJson(row.data) === canonicalJson(snapshotValue)) {
		row = await nextKeyRow(marker, tipo, row.id);
	}
	return row === null ? undefined : row.data;
}

/**
 * Whether a live key is still in the state the wipe left it. Every key a wipe
 * EMPTIES is recognised by being empty. The one key it FILLS — component_filter,
 * the wiper's default projects with a fresh counter id (wipedComponentValue) —
 * is a function of who wiped and when, so it is never recomputed here: it is
 * compared with what the wipe wrote, read back from the wipe's own history row.
 * That also recognises a PRE-FIX wipe (its row holds the old constant). No row
 * → not recognised: the key reads as written since, and the record is kept —
 * never a guess.
 */
async function isWipedState(
	live: unknown,
	model: string,
	tipo: string,
	marker: RecordMarker,
	snapshotValue: unknown,
): Promise<boolean> {
	if (isEmptyValue(live)) return true;
	if (model !== 'component_filter') return false;
	const written = await wipeWrittenValue(marker, tipo, snapshotValue);
	return written !== undefined && canonicalJson(live) === canonicalJson(written);
}

/** The state a revert PRODUCES on one record, per key (producedStateOf). */
interface ProducedState {
	/** Whether this key is settled: covered by the revert's units, and live already at the produced value. */
	settled: (column: MatrixJsonbColumn, tipo: string, live: unknown) => boolean;
}

/**
 * THE STATE THE REVERT PRODUCES on a cascade record (2026-09-29, the repeat
 * revert `kept` defect — WC-2026-09-27-bulk-revert-undo-log addendum).
 *
 * A role-4 snapshot is only where the revert STARTS for the record: a
 * revert's D2 snapshots a born record AFTER clearing the run's keys, a run's
 * cascade wipe snapshots the run's value. What the revert LEAVES is the
 * snapshot with every one of its units on this record applied, in the order
 * it applies them (newest first). Judged against the bare snapshot, every key
 * a unit had put back read as a foreign write on a repeat revert.
 *
 * A key is SETTLED — nothing to put back and no write since — when a unit of
 * the revert covers it and its live value equals the PRODUCED value: the
 * snapshot with each covering unit's restore placed over it, by the units'
 * own writers (restoreLane / restoreMain / restoreSlot), compared with the
 * unit's OWN equality (ProducedKey.same — strict for an exact key). Per LANE: a sliced
 * key's other languages stay the snapshot's, so a curator's write in a
 * language the run did not touch is still a write since. A live value equal
 * to the produced one is, by construction, one every covering unit finds
 * `unchanged` (its lane at its earliest BEFORE) — this judgement and the unit
 * that runs next agree without a second law.
 * A unit the producers do not cover (a legacy key; a log it cannot plan)
 * leaves its keys UNDECIDED, and a key no unit covers (the run never wrote
 * it, or its rows were unplanned) is judged against the snapshot as before.
 * The check runs BEFORE the wiped-state test: a run key whose pre-run value is
 * empty reads as "wiped" once its unit emptied it.
 */
async function producedStateOf(
	marker: RecordMarker,
	context: RecordContext,
	snapshot: Record<string, unknown>,
): Promise<ProducedState> {
	const units =
		context.unitsByRecord?.get(recordAddress(marker.sectionTipo, marker.sectionId)) ?? [];
	// Asked BOTH ways (the value gates, see the header): the snapshot and every
	// unit's restore as recorded, and as the write stores them.
	const passes = [
		await producedPass(units, snapshot, false),
		await producedPass(units, snapshot, true),
	];
	return {
		settled: (column, tipo, liveValue) =>
			passes.some((pass) => {
				const key = pass.produced.get(producedAt(column, tipo));
				return key !== undefined && !pass.undecided.has(tipo) && key.same(liveValue, key.value);
			}),
	};
}

/** A produced key's address in a pass. */
const producedAt = (column: string, tipo: string): string => `${column}|${tipo}`;

/** One reading of what the revert's units leave on a record (producedStateOf). */
interface ProducedPass {
	produced: Map<string, ProducedKey>;
	/** Tipos of a unit the producers do not cover: never settled. */
	undecided: Set<string>;
}

/**
 * The units' restores placed over the snapshot, in the order the revert
 * applies them. `asWritten`: the snapshot's keys and each restored region as
 * the WRITE stores them (the value gates), `false` = as recorded.
 */
async function producedPass(
	units: readonly RevertUnit[],
	snapshot: Record<string, unknown>,
	asWritten: boolean,
): Promise<ProducedPass> {
	const pass: ProducedPass = { produced: new Map(), undecided: new Set() };
	const startOf: ProducedStart = async (column, tipo) => {
		const placed = pass.produced.get(producedAt(column, tipo));
		if (placed !== undefined) return placed.value;
		const recorded = keyOf(snapshot, column, tipo);
		return asWritten ? judgedSnapshotKey(column, tipo, recorded) : recorded;
	};
	for (const unit of units) {
		const result =
			unit.composed !== null
				? await composedUnitProduces(unit, startOf, asWritten)
				: await exactUnitProduces(unit, startOf, asWritten);
		if (result === null) {
			for (const key of unit.keys) pass.undecided.add(key.tipo);
			for (const slot of unit.slotTipos) pass.undecided.add(slot);
			continue;
		}
		for (const key of result) pass.produced.set(producedAt(key.column, key.tipo), key);
	}
	return pass;
}

/**
 * One snapshot key AS THE RESTORE STORES IT: through the save's value gates
 * (write_value_gates.ts gateReplayedColumns — the key's own model and column
 * decide; a tipo the ontology no longer knows is verbatim). Throws the gate's
 * typed refusal.
 */
async function gatedSnapshotKey(column: string, tipo: string, value: unknown): Promise<unknown> {
	const gated = await gateReplayedColumns({ [column]: { [tipo]: value } });
	return (gated[column] as Record<string, unknown>)[tipo];
}

/**
 * {@link gatedSnapshotKey} for a JUDGEMENT: a value the gates refuse is judged
 * as recorded — the write (writeWipedKey) is what refuses it, and only when
 * the key must be written at all.
 */
async function judgedSnapshotKey(column: string, tipo: string, value: unknown): Promise<unknown> {
	try {
		return await gatedSnapshotKey(column, tipo, value);
	} catch (error) {
		if (isDedaloError(error)) {
			// swallow:probe gate refusal judged as recorded value
			return value;
		}
		throw error;
	}
}

/**
 * What stands between a live row of the SAME record (the caller checked the
 * generation) and its snapshot: the wiped keys to put back, and whether a
 * key holds a value neither the snapshot, the wipe, nor the revert's own units
 * leave (`written`: a write after the wipe, or after an earlier undelete brought
 * the record back — see producedStateOf).
 */
async function wipedKeysOf(
	marker: RecordMarker,
	context: RecordContext,
	snapshot: Record<string, unknown>,
	live: Record<string, unknown>,
): Promise<{ keys: WipedKey[]; written: boolean }> {
	const keys: WipedKey[] = [];
	const state = await producedStateOf(marker, context, snapshot);
	for (const column of MATRIX_JSONB_COLUMNS) {
		if (METADATA_COLUMNS.has(column)) continue;
		const tipos = new Set([
			...Object.keys((snapshot[column] as object | null) ?? {}),
			...Object.keys((live[column] as object | null) ?? {}),
		]);
		for (const tipo of tipos) {
			if (RECORD_METADATA_KEYS.has(tipo)) continue;
			const value = keyOf(snapshot, column, tipo);
			const liveValue = keyOf(live, column, tipo);
			// At its snapshot — as recorded, or as the restore stores it (the value gates).
			if (await atSnapshot(column, tipo, value, liveValue)) continue;
			// Already at the state the revert produces: its units find it unchanged.
			if (state.settled(column, tipo, liveValue)) continue;
			// A COVERED OBSERVER slot is derived state ("who references me", or a
			// copy law's projection of the record's own pointer/text — the S7
			// tag locators included): never judged a write since (the recompute
			// writes it whenever what it derives from moves). It IS put back from the snapshot — its item ids are the
			// pairing keys of the frames the restore puts back beside it (the
			// covered UNIT, record_write.ts §3e: a recompute into the wiped-empty
			// slot minted fresh ids and re-paired every frame onto another
			// referencer) — through the COMPONENT-RESTORE entry, which never
			// propagates it and recomputes it from truth after COMMIT (a referencer
			// that left is dropped there, with its frame).
			if (column === 'relation' && (await isCoveredObserverTipo(tipo))) {
				if (isEmptyValue(value)) continue; // nothing to bring back: the recompute fills it
				keys.push({
					column,
					tipo,
					model: (await getModelByTipo(tipo)) ?? '',
					live: liveValue,
					value,
				});
				continue;
			}
			const model = (await getModelByTipo(tipo)) ?? '';
			if (!(await isWipedState(liveValue, model, tipo, marker, value))) {
				return { keys, written: true };
			}
			if (isEmptyValue(value)) continue; // nothing to bring back
			keys.push({ column, tipo, model, live: liveValue, value });
		}
	}
	return { keys, written: false };
}

/**
 * Whether a live key holds its snapshot's value: the bytes the snapshot
 * recorded, or what the restore writes for them (judgedSnapshotKey — a record
 * an earlier revert restored holds the second).
 */
async function atSnapshot(
	column: string,
	tipo: string,
	value: unknown,
	liveValue: unknown,
): Promise<boolean> {
	const liveText = canonicalJson(liveValue);
	if (canonicalJson(value) === liveText) return true;
	return canonicalJson(await judgedSnapshotKey(column, tipo, value)) === liveText;
}

/**
 * A wiped key's restored value as SEQUENTIAL per-language saves would leave it
 * (the shape the undo log's revert undoes, LIFO over the language regions):
 * each language's region is placed over the state the PREVIOUS language left,
 * never all over the one pre-write state — a lang-less orphan belongs to EVERY
 * language's region, so independent placements would all claim the same
 * orphans. An unsliced key, or a non-array value, is one whole-key step. The
 * undo PAIRS are not cut here: recordWipedHistory writes them, tagged by
 * mainIdentity (lg-nolan for every unsliced main whatever its ontology flag, a
 * translatable sliced main's data lang); deleteSectionData's own wipe row
 * takes its lane in recordWipeHistory.
 */
function wipedKeyState(key: WipedKey, sliced: boolean): unknown {
	if (!sliced || !Array.isArray(key.value)) return key.value;
	let state = key.live;
	// A key whose items name no language is one step over the lang-less region
	// (in every language's region, so the lane named here never changes it).
	for (const lang of itemLangs([key.live, key.value], 'lg-nolan')) {
		state = restoreRegion(state, lang, regionOf(key.value, lang, true), true);
	}
	return state;
}

/**
 * The stamp posture of a soft-cascade restore's writes: none when the run owns
 * the record's modified stamps (their own units restore them —
 * runOwnsRecordStamps), the reverting user's otherwise.
 */
function stampsOf(marker: RecordMarker, context: RecordContext): { userId: number } | false {
	return runOwnsRecordStamps(
		context.keyAddresses ?? new Set(),
		marker.sectionTipo,
		marker.sectionId,
	)
		? false
		: { userId: context.userId };
}

/**
 * Write one wiped key back (its undo pairs are recordWipedHistory's). What is
 * written is the END state of the sequential steps (wipedKeyState) — the
 * pre-wipe items, with each language region placed as its own save would place
 * it — so the key and its pairs agree byte for byte. Exported for the
 * parent-link rule gate's direct leg (parent_link_rule_doors_native J); the
 * revert's only caller is restoreWipedRecord.
 */
export async function writeWipedKey(
	marker: RecordMarker,
	table: string,
	key: WipedKey,
	context: RecordContext,
): Promise<unknown> {
	const target = { table, sectionTipo: marker.sectionTipo, sectionId: marker.sectionId };
	// THE VALUE GATES (see the header): the pre-wipe value as a save stores it —
	// a refusal throws here and rolls the whole record's restore back.
	const value = await gatedSnapshotKey(key.column, key.tipo, key.value);
	const written = wipedKeyState(
		{ ...key, value },
		key.model !== '' && isLangSlicedKey(key.model, await getTranslatableByTipo(key.tipo)),
	);
	// The chokepoint owns the key's derived writes (its COMPONENT-RESTORE entry —
	// this IS a restore): the save law's relation_search (the wipe removed the
	// key's ancestors) in the same UPDATE, and the observer cascade — the ledger
	// drains it after the unit's COMMIT; a covered observer slot is never
	// propagated, it is recomputed from truth (record_write.ts persistRestoredKeys).
	const savePath = [{ column: key.column, key: key.tipo, value: written }];
	// THE RESTORE RELATION RULE (relations/restored_relation_rule.ts: parent links RCD-21 + added locators RCY-073) — under the record's lock.
	await assertRestoredRelationKeysAllowed(context, target, savePath);
	await persistRestoredKeys(target, savePath, stampsOf(marker, context), {
		actor: context.userId,
	});
	const items = Array.isArray(written) ? written : [];
	await absorbComponentItemIds(table, marker.sectionTipo, marker.sectionId, key.tipo, items);
	return written;
}

const DATAFRAME_MODEL = 'component_dataframe';

/**
 * Whether the write door admits every wiped key a soft-cascade restore would
 * write (RCX-145): grammar, section floor 1, the dd128-aware pair, the write
 * scope — a dataframe slot judged against every main it pairs (T0-4). A
 * permission refusal is `false`; anything else propagates as the failure it is.
 */
async function mayWriteWipedKeys(
	marker: RecordMarker,
	keys: readonly WipedKey[],
	principal: Principal,
): Promise<boolean> {
	for (const key of keys) {
		try {
			await authorizeRecordAccess(
				principal,
				{
					section_tipo: marker.sectionTipo,
					component_tipo: key.tipo,
					section_id: marker.sectionId,
				},
				{
					mode: 'write',
					level: 2,
					sectionFloor: 1,
					door: 'tool_time_machine.bulk_revert_process',
					// a whole-record image: exempt from the key membership law by the TM
					// decision (restore_common.ts header), so step 4b is not asked here either
					membership: 'caller',
					...(key.model === DATAFRAME_MODEL ? { frameOf: { everyMain: true } } : {}),
				},
			);
		} catch (error) {
			if (isRecordDoorRefusal(error)) {
				// swallow:probe record door refusal returns false
				return false;
			}
			throw error;
		}
	}
	return true;
}

/** The post-COMMIT file work of a restore, answering its warnings. */
type AfterCommitWork = () => Promise<string[]>;

/** One main whose history a soft-cascade restore records, with its state before the writes. */
interface WipedMain {
	tipo: string;
	/** The main's own wiped key, when the restore writes it. */
	key: WipedKey | null;
	/** The main's value and slots BEFORE any write (its pairs' BEFORE side). */
	before: { value: unknown; slots: SlotImages };
}

/**
 * The MAINS whose history the restore records (two lanes — a slot never gets a
 * pair of its own): every wiped non-slot key, and the main(s) each wiped SLOT
 * key belongs to (dataframe_slots.ts attributeSlotMains). Their state is read
 * BEFORE any write (each pair's BEFORE side).
 */
async function wipedMainsOf(
	marker: RecordMarker,
	table: string,
	keys: readonly WipedKey[],
): Promise<WipedMain[]> {
	const target = { table, sectionTipo: marker.sectionTipo, sectionId: marker.sectionId };
	const extras = new Map<string, string[]>();
	for (const key of keys) {
		if (key.model !== DATAFRAME_MODEL) {
			extras.set(key.tipo, extras.get(key.tipo) ?? []);
			continue;
		}
		const mains = await historyMainsOf(key.tipo, {
			before: key.live,
			after: key.value,
			callerMain: null,
			requestLang: 'lg-nolan',
			// Inverse of the wipe door (orphan 'skip'): frames no main owns come
			// back with the slot (writeWipedKey) and, like the wipe, record no history.
			orphan: 'skip',
		});
		for (const main of mains) extras.set(main.tipo, [...(extras.get(main.tipo) ?? []), key.tipo]);
	}
	const mains: WipedMain[] = [];
	for (const [tipo, slotExtras] of extras) {
		const own = keys.find((key) => key.tipo === tipo);
		const slots = await readMainSlots(target, tipo, slotExtras);
		const value = own !== undefined ? own.live : await mainValueNow(target, tipo);
		mains.push({ tipo, key: own ?? null, before: { value, slots } });
	}
	return mains;
}

/** A main's stored value now (its model's column), `undefined` when absent or unmapped. */
async function mainValueNow(
	target: { table: string; sectionTipo: string; sectionId: number },
	tipo: string,
): Promise<unknown> {
	const identity = await mainIdentity(tipo, 'lg-nolan');
	return readKeyImage(target, identity.column, identity.tipo);
}

/**
 * A wiped main's lane identity (mainIdentity). A key whose model the ontology
 * no longer resolves (`model` '') is recorded as one unsliced, non-translatable
 * value in the lg-nolan lane, where the wipe it undoes stood.
 */
async function wipedMainIdentity(main: WipedMain): Promise<{
	tipo: string;
	column: MatrixJsonbColumn;
	sliced: boolean;
	translatable: boolean;
	lang: string;
}> {
	if (main.key !== null && main.key.model === '') {
		const { tipo, column } = main.key;
		return { tipo, column, sliced: false, translatable: false, lang: 'lg-nolan' };
	}
	return mainIdentity(main.tipo, 'lg-nolan');
}

/**
 * The restore's undo pairs under the revert's bulk id, per MAIN, two lanes
 * (dataframe_slots.ts recordMainPairs): the lg-nolan pair (the lg-nolan value
 * + every slot's frames) FIRST, then one pair per language lane it put back,
 * each cut from the state the previous step left. The AFTER side is re-read
 * from the row.
 */
async function recordWipedHistory(
	marker: RecordMarker,
	table: string,
	mains: readonly WipedMain[],
	context: RecordContext,
): Promise<void> {
	const target = { table, sectionTipo: marker.sectionTipo, sectionId: marker.sectionId };
	const stamp = historyStamp(context.userId, context.newBulkId);
	for (const main of mains) {
		const identity = await wipedMainIdentity(main);
		const after = await readMainState(target, identity, main.before.slots.slots);
		await recordMainHistory(target, identity, { before: main.before, after }, stamp);
	}
}

/**
 * The post-COMMIT half of a soft-cascade restore: the FILES. (The observer
 * cascade of the keys put back is the write chokepoint's — its ledger drained
 * it after the unit's COMMIT, CLOSURE_PLAN Step 2.) The wipe (deleteSectionData)
 * moved every emptied media component's files into `deleted/` after its
 * commit; putting the media keys back without them left the record pointing at
 * live paths that hold nothing. The same file door the missing-row undelete
 * uses (restoreSectionMedia → restoreDeletedSectionMediaFiles), fed only the
 * media keys this restore wrote back.
 */
function wipedRecordAfterCommit(
	marker: RecordMarker,
	restored: readonly { key: WipedKey; written: unknown }[],
	avHold: AvRecordHold | undefined,
): AfterCommitWork {
	const media: Record<string, unknown> = {};
	for (const { key, written } of restored) {
		if (key.column === 'media') media[key.tipo] = written;
	}
	return async () => {
		if (Object.keys(media).length === 0) return [];
		return await restoreSectionMedia(marker.sectionTipo, marker.sectionId, { media }, avHold);
	};
}

/** The languages the items of some values name (`fallback` when none). */
function itemLangs(values: readonly unknown[], fallback: string): string[] {
	const langs = new Set<string>();
	for (const value of values) {
		for (const item of Array.isArray(value) ? value : []) {
			const lang = (item as { lang?: unknown } | null)?.lang;
			if (typeof lang === 'string' && lang !== '') langs.add(lang);
		}
	}
	return langs.size === 0 ? [fallback] : [...langs];
}

/**
 * The row is THERE: a SOFT cascade (delete_target → deleteSectionData) kept it
 * and wiped its components, or an earlier revert already undeleted it, or the
 * address was taken again. The role-4 twin is the pre-delete record. Behind
 * the row lock, all-or-nothing:
 *   - another record born at the address since (its generation epoch is above
 *     the snapshot — the address taken again): `refused`
 *     `cascade_delete_not_reverted` — the ONE case that refuses a unit
 *     re-linking it (its link would land on a foreign record);
 *   - the same record, a key neither the snapshot, the wipe nor the revert's
 *     produced state (producedStateOf) explains: `kept`,
 *     nothing written (the write is someone's);
 *   - the same record with nothing to put back: `present` (a repeat revert
 *     stays `unchanged`);
 *   - else every wiped key is put back: `done`, reported `inexact`
 *     (cascade_undelete) by the caller; its media keys' files come back from
 *     `deleted/` after commit (wipedRecordAfterCommit) — a diffusion unpublish
 *     is not replayed.
 */
async function restoreWipedRecord(
	marker: RecordMarker,
	table: string,
	snapshot: Record<string, unknown>,
	context: RecordContext,
): Promise<RecordOutcome> {
	const outcome: RecordOutcome = await withTransaction(async (): Promise<RecordOutcome> => {
		const locked = await readMatrixKeyForUpdate(
			table,
			marker.sectionTipo,
			marker.sectionId,
			'data',
			CREATED_DATE,
		);
		const record =
			locked === null ? null : await readMatrixRecord(table, marker.sectionTipo, marker.sectionId);
		if (record === null || (await isRebornSince(marker))) {
			return { kind: 'refused', reason: 'cascade_delete_not_reverted', located: true } as const;
		}
		const { keys, written } = await wipedKeysOf(marker, context, snapshot, record.columns);
		if (written) return { kind: 'kept' } as const;
		// THE WRITE DOOR, per component the restore will write (RCX-145) — the
		// question every other revert writer asks (bulk_revert_undo.ts
		// authorizeKeyWrite), under the record's lock, before anything is queued
		// or written: a refusal is the record's `out_of_scope`, nothing changed.
		if (!(await mayWriteWipedKeys(marker, keys, context.principal))) {
			return { kind: 'out_of_scope' } as const;
		}
		// The record is (or is now put) back at its snapshot: EVERY covered observer
		// slot the section declares is recomputed from truth after COMMIT (the
		// census the wipe shares) — the ones the snapshot carried are also written
		// back with their frames (wipedKeysOf), the rest the wipe left empty.
		await requestCoveredSlotRecompute(
			{ table, sectionTipo: marker.sectionTipo, sectionId: marker.sectionId },
			stampsOf(marker, context),
			{ actor: context.userId },
		);
		if (keys.length === 0) return { kind: 'present' } as const;
		const mains = await wipedMainsOf(marker, table, keys);
		const restored: { key: WipedKey; written: unknown }[] = [];
		for (const key of keys) {
			restored.push({ key, written: await writeWipedKey(marker, table, key, context) });
		}
		await recordWipedHistory(marker, table, mains, context);
		return {
			kind: 'done',
			afterCommit: wipedRecordAfterCommit(marker, restored, avHoldOf(context, marker)),
		};
	});
	if (outcome.kind === 'done' && outcome.afterCommit !== undefined && !isInTransaction()) {
		await outcome.afterCommit();
		return { kind: 'done' };
	}
	return outcome;
}

/** A stored value that holds nothing. */
function isEmptyValue(value: unknown): boolean {
	if (value === null || value === undefined || value === '') return true;
	if (Array.isArray(value)) return value.length === 0;
	return typeof value === 'object' && Object.keys(value as object).length === 0;
}

/** The birth image of a birth marker (its jsonb columns), or `{}` when it carries none. */
function birthImageOf(marker: RecordMarker): Record<string, unknown> {
	const image = decodeTmImage(marker.row.data, marker.row.data_absent);
	return image !== null && typeof image === 'object' ? (image as Record<string, unknown>) : {};
}

/**
 * Whether a record holds any value other than the one it was BORN with (the
 * marker's image — see recordBulkBirth), in ANY key — the run's own included.
 * After a clean revert every run key is back at its pre-run value, which for a
 * record born in the run IS its birth value; so a run key that still differs
 * was written by someone else. Exempting run keys by address (language-blind)
 * missed exactly that: a curator's later translation of a run-written sliced
 * key sits outside the run's language region, survives the revert untouched —
 * and the delete then took it away unreviewed.
 */
async function holdsForeignValue(
	marker: RecordMarker,
	columns: Record<string, unknown>,
): Promise<boolean> {
	const birth = birthImageOf(marker);
	for (const column of MATRIX_JSONB_COLUMNS) {
		if (METADATA_COLUMNS.has(column)) continue;
		const bag = columns[column];
		if (bag === null || bag === undefined || typeof bag !== 'object') continue;
		for (const [tipo, value] of Object.entries(bag as Record<string, unknown>)) {
			if (RECORD_METADATA_KEYS.has(tipo) || isEmptyValue(value)) continue;
			if (canonicalJson(value) === canonicalJson(keyOf(birth, column, tipo))) continue;
			// A COVERED OBSERVER slot is derived state, never anyone's write: a birth
			// stores none (record_write.ts prepareBirthColumns) and the recompute
			// fills it — from whoever references the record (a referencer is the
			// `referenced` deferral's business, not a foreign value), or for a copy
			// law from the record's own pointer/text (whose own key is the foreign
			// value when someone else wrote it).
			if (column === 'relation' && (await isCoveredObserverTipo(tipo))) continue;
			return true;
		}
	}
	return false;
}

/**
 * Whether any record LINKS to this one. A locator held in a COVERED OBSERVER
 * slot is not a link when it only RE-STATES an indexed edge: an
 * `inverse_search` mirror is the mirror of THIS record's own edge ("who
 * references me" on the record it points at), a `source_overwrite` slot a copy
 * of another record's bag (whose own locator is the link, found as its own
 * hit) — derived state the delete strips and the recompute re-derives. Counted
 * as a link the mirror deadlocked D2 once the undelete propagated (CORE-1): an
 * undeleted term and its undeleted referencer each "referenced" the other — the
 * referencer by its link, the term by its mirror of that link — and neither
 * could ever be deleted. An `observed_data` slot (the locators of its record's
 * text tags) IS a link: the tag lives in a text value, which no relation index
 * holds, so the slot is the edge's only indexed witness — discounted, a record a
 * tag still points at was deleted under it.
 */
async function isReferenced(marker: RecordMarker): Promise<boolean> {
	const hits = await findInverseReferenceLocators(
		[{ section_tipo: marker.sectionTipo, section_id: marker.sectionId }],
		{ limit: false },
	);
	for (const hit of hits) {
		const from = hit.locator_data.from_component_tipo;
		if (typeof from !== 'string' || !(await isRestatedEdgeSlot(from))) return true;
	}
	return false;
}

/**
 * A covered observer slot whose locators re-state an indexed edge (see
 * isReferenced). Exported for covered_slot_consumers_native only.
 */
export async function isRestatedEdgeSlot(tipo: string): Promise<boolean> {
	if (!(await isCoveredObserverTipo(tipo))) return false;
	return (await getExternalLaw(tipo)).kind !== 'observed_data';
}

/**
 * Delete one born record if it is safe (see the header). `null` means "not
 * yet": it is referenced, and a later pass may find it free.
 *
 * Both checks run INSIDE the delete's transaction, behind its row lock (the
 * door's `precondition`): checked outside it, a save or a new link committing
 * between the check and the lock was deleted with the record and reported as
 * a clean D2 delete.
 */
async function deleteIfSafe(
	marker: RecordMarker,
	context: RecordContext,
): Promise<RecordOutcome | null> {
	// THE ONE DELETE DOOR (RCX-143, delete_door.ts): the Activity DELETE row, the
	// security-cache drop and the revocation seam come with it, and a registry
	// record is never uninstalled by a revert (refused `registry_record`). Under
	// the REVERT's bulk id: the engine writes the role-4 twin in its own
	// transaction, from its locked snapshot, and its nested cascades carry the id.
	const outcome = await deleteRecordsThroughDoor({
		principal: context.principal,
		sectionTipo: marker.sectionTipo,
		targets: [marker.sectionId],
		mode: 'delete_record',
		deleteWithChildren: false,
		clientIp: context.clientIp,
		revocationReason: 'bulk revert of a created record',
		engine: {
			bulkProcessId: context.newBulkId,
			precondition: async (snapshot) => {
				if (await holdsForeignValue(marker, snapshot)) return 'foreign';
				return (await isReferenced(marker)) ? 'referenced' : null;
			},
		},
	});
	// A child still linked is a reference too: not yet.
	if (outcome.notDeleted.length > 0) return null;
	const refused = outcome.refused.get(marker.sectionId);
	if (refused === 'referenced') return null;
	if (refused !== undefined) {
		return { kind: 'refused', reason: 'created_record_kept', located: true };
	}
	return { kind: 'done' };
}

/**
 * One D2 step for one marker, with a throw (a DB error, the delete door's
 * perm.denied…) turned into THIS marker's `failed` outcome: one record's failure never
 * aborts the other born records' deletes, nor drops the outcomes already
 * reached (the report must name every marker).
 */
async function failedOnThrow(
	marker: RecordMarker,
	located: boolean,
	step: () => Promise<BornOutcome | null>,
): Promise<BornOutcome | null> {
	try {
		return await step();
	} catch (error) {
		const failed = failedOutcomeOf(error, located);
		console.error(
			`[bulk_revert] delete of born record ${marker.sectionTipo}/${marker.sectionId}: ${failed.detail}`,
		);
		return failed;
	}
}

/**
 * Whether a marker's record has a row now. A section with no matrix table is
 * NOT proven gone (true): its marker takes the ordinary path, whose door fails
 * it loudly, never a silent "already at pre-run state".
 */
async function rowExists(marker: RecordMarker): Promise<boolean> {
	const table = await getMatrixTableFromTipo(marker.sectionTipo);
	if (table === null) return true;
	return (await readMatrixRecord(table, marker.sectionTipo, marker.sectionId)) !== null;
}

/**
 * The records born in the run whose row is GONE — at their PRE-RUN state,
 * non-existence, whatever removed them: a previous revert's D2 delete (a repeat
 * revert), a curator's delete (also of a record the run's own cascade had
 * wiped — its role-4 marker then points at a gone row). One rule for both: nothing is undeleted, their keys
 * are unchanged, their D2 step is a no-op (`present`), and no record-scope
 * search runs for them (it searches existing rows, so it could never see one;
 * a non-admin would read every such unit `out_of_scope`). Their role-4
 * cascade markers are dropped from the plan: undeleting a record only to
 * delete it again under D2 moved its files, unpublished it, and wrote RECOVER
 * and TM rows on every repeat revert.
 */
export async function goneBornAddresses(births: readonly RecordMarker[]): Promise<Set<string>> {
	const gone = new Set<string>();
	for (const marker of births) {
		if (!(await rowExists(marker))) gone.add(recordAddress(marker.sectionTipo, marker.sectionId));
	}
	return gone;
}

/** D2's gate for one born record: an outcome decided before any delete, or null (pending). */
async function bornGate(
	marker: RecordMarker,
	context: RecordContext,
	blocked: ReadonlySet<string>,
): Promise<BornOutcome | null> {
	// Gone = already at its pre-run state (goneBornAddresses): nothing to delete,
	// and no scope to judge on a row that is not there.
	if (!(await rowExists(marker))) return { kind: 'present' };
	if (!(await mayRewriteRecord(marker, context.principal))) return { kind: 'out_of_scope' };
	if (blocked.has(recordAddress(marker.sectionTipo, marker.sectionId))) {
		return { kind: 'refused', reason: 'created_record_kept', located: true };
	}
	return null;
}

/**
 * Delete the records born in the run where it is safe (D2). `blocked` holds
 * the record addresses with a unit that did not revert cleanly. Returns one
 * outcome per birth marker, in marker order.
 */
export async function deleteBornRecords(
	births: readonly RecordMarker[],
	context: RecordContext,
	blocked: ReadonlySet<string>,
): Promise<Map<RecordMarker, BornOutcome>> {
	const outcomes = new Map<RecordMarker, BornOutcome>();
	let pending: RecordMarker[] = [];
	for (const marker of births) {
		const gated = await failedOnThrow(marker, false, () => bornGate(marker, context, blocked));
		if (gated === null) pending.push(marker);
		else outcomes.set(marker, gated);
	}
	// Repeat while a pass frees something: a born record referenced only by
	// another born record becomes free once that one is gone.
	let progressed = true;
	while (pending.length > 0 && progressed) {
		const next: RecordMarker[] = [];
		for (const marker of pending) {
			const outcome = await failedOnThrow(marker, true, () => deleteIfSafe(marker, context));
			if (outcome === null) next.push(marker);
			else outcomes.set(marker, outcome);
		}
		progressed = next.length < pending.length;
		pending = next;
	}
	for (const marker of pending)
		outcomes.set(marker, { kind: 'refused', reason: 'created_record_kept', located: true });
	return outcomes;
}
