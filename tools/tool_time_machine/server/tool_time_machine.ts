/**
 * tool_time_machine.apply_value — restore one historical snapshot (a
 * matrix_time_machine row, identified by its own PK `matrix_id`) back into
 * the live record (PHP tools/tool_time_machine::apply_value).
 *
 * COMPONENT branch (the client's "Apply and save" button): the TM row's data
 * overwrites the component's live value, after stripping dataframe frame
 * entries from the main data — a TM snapshot of a dataframe-paired component
 * carries BOTH the main items and dd490 frame objects, and restoring a frame
 * into the main column corrupts it (this strip applies to literal mains too,
 * not only relation models — the historical relation-only filter leaked
 * locators into literal columns). Every model, component_iri included, splits
 * by the one frame predicate (splitComposed) — an iri-key filter dropped v6
 * title-only iri items along with the frames. The stripped-out frames are NOT
 * discarded: they are replayed into their `component_dataframe` slots FIRST
 * (dataframe_restore.ts — PHP's set_time_machine_data sequence), because a
 * main restored without its frames leaves orphan pairings behind. The restore
 * then writes a fresh TM audit row carrying main + frames, so the restore
 * itself is revertible (PHP: "the new save immediately creates a fresh TM
 * entry"; component restores do NOT delete the consumed TM row). The observer
 * cascade every PHP `element->save()` fired is the write chokepoint's own
 * obligation (section_record/record_write.ts §3e — the ledger drains it after
 * COMMIT, from the before-image read under the row lock), for this branch and
 * the section branch alike.
 *
 * SECTION branch (recover a whole deleted/edited record): the TM snapshot's
 * data is a full matrix-columns object; it overwrites the live record via the
 * write chokepoint (PHP element->set_data + save()). Every component the
 * restore CHANGES on a live record asks the same write door as the component
 * branch (the dd128-aware pair — cross-write:r3); an undelete (no live row) asks
 * it for every component the image writes, after the record's scope, judged on the
 * restored row (restoreJudgedUndelete). After the restore
 * commits: the record's deleted media files are put back (restoreSectionMedia),
 * the activity row is appended, and the section's stored navigation SQO is
 * dropped from the caller's session (dropRestoredSectionSqo — a stale filter /
 * offset; best-effort, a store failure is logged, never fails the restore). The
 * restored snapshot row is KEPT as history: the recover
 * writes its own whole-record row, which supersedes it — the deleted-records
 * list offers only a record's latest snapshot, and only while the record is not
 * live (resolve/read_tm.ts deletedListPredicate;
 * WC-2026-11-22-tm-recover-consumes-deleted-listing).
 *
 * UNCOVERED SCOPE (denied loudly, never guessed): restoring a TM row whose own
 * tipo IS a `component_dataframe` slot — with or without `caller_dataframe`. No
 * supported history has one (PHP never wrote a slot row; a slot's frames ride in
 * its main's composed row), and for such a row the snapshot's dd490 entries ARE
 * the value, so the shared `splitComposed().main` would reduce it to nothing and
 * the restore would silently WIPE the slot. The door refuses instead.
 *
 * TWO LANES (WC-2026-09-27-bulk-revert-undo-log addendum): a row of a main is
 * ONE lane. The restore puts the row's OWN lane back (a language row's value
 * merged over the live other languages; an lg-nolan row's lg-nolan items) and
 * the frames AS OF the row (tm_record/lane_state.ts — the row itself when it is
 * a frame state, else the newest frame-state row below it (lg-nolan, or a v6 row
 * carrying frames); none = no frames then:
 * the main's own frames are EMPTIED; other mains' frames of a shared slot stay
 * — decision D-A). A frame of an item that existed at the row and exists no
 * more is never written back. No refusal.
 *
 * A FRAMES-ONLY row (relations/dataframe_slots.ts isFramesOnlyImage — a v6
 * slot save of a translatable main, tagged lg-nolan) restores the frames only:
 * the main stays live, and the restore's history is its one lg-nolan row.
 *
 * A frame naming a tipo that is NOT a live dataframe slot is NOT refused: PHP's
 * per-slot filter matches it nowhere either, so it restores nothing and is
 * stripped out of the main data (see dataframe_restore.ts's header).
 */

import {
	chargeRequestBudget,
	remainingRequestBudget,
} from '../../../src/core/api/request_budget.ts';
import { isDerivedModel } from '../../../src/core/components/registry.ts';
import { dbTimestamp } from '../../../src/core/db/db_timestamp.ts';
import type { MatrixJsonbColumn } from '../../../src/core/db/matrix.ts';
import { MATRIX_JSONB_COLUMNS, readMatrixRecord } from '../../../src/core/db/matrix.ts';
import {
	absorbComponentItemIds,
	lockMatrixRowsForUpdate,
	type MatrixWriteValues,
	readMatrixKeyForUpdate,
} from '../../../src/core/db/matrix_write.ts';
import { withSavepoint, withTransaction } from '../../../src/core/db/postgres.ts';
import { recordEpoch } from '../../../src/core/db/record_generation.ts';
import {
	type HistoryWeight,
	readOtherLangItemIds,
	readTimeMachineRow,
	recordTimeMachine,
	type TimeMachineRow,
	type TmCoords,
} from '../../../src/core/db/time_machine.ts';
import { DedaloError, type ErrorCode, ok, specOf } from '../../../src/core/errors/index.ts';
import { reportDegraded } from '../../../src/core/errors/swallow.ts';
import {
	type AvRecordHold,
	holdRecordAvComponents,
} from '../../../src/core/media/av_component_claim.ts';
import { restoreDeletedSectionMediaFiles } from '../../../src/core/media/file_ops.ts';
import { wireReason } from '../../../src/core/media/wire_line.ts';
import { resolveDataTipo } from '../../../src/core/ontology/alias.ts';
import {
	effectiveSaveLang,
	getColumnNameByModel,
	getMatrixTableFromTipo,
	getModelByTipo,
} from '../../../src/core/ontology/resolver.ts';
import {
	heldItemIds,
	historyStamp,
	mainIdentity,
	mainStateChanged,
	readMainState,
	recordMainHistory,
	rowSlotTipos,
} from '../../../src/core/relations/dataframe_slots.ts';
import { NOLAN } from '../../../src/core/relations/main_lanes.ts';
import { restoredRelationKeys } from '../../../src/core/relations/parent_link_rule.ts';
import { assertRestoredRelationKeysAllowed } from '../../../src/core/relations/restored_relation_rule.ts';
import { newestWholeRecordRowId } from '../../../src/core/resolve/read_tm.ts';
import {
	gateOrCollect,
	gateReplayedColumns,
	gateReplayedValue,
	REFUSED_KEY,
} from '../../../src/core/section/record/write_value_gates.ts';
import {
	bornComponentKeys,
	type ChangedKeysDoor,
	persistRecordBirth,
	persistRecordColumns,
	persistRestoredKeys,
} from '../../../src/core/section_record/index.ts';
import type { Principal } from '../../../src/core/security/permissions.ts';
import { isActorsOwnUserRecord } from '../../../src/core/security/permissions.ts';
import {
	assertRecordWriteTarget,
	principalCanAccessRecord,
} from '../../../src/core/security/record_scope.ts';
import { currentRequestContext } from '../../../src/core/security/request_context.ts';
import { dropSessionSqo } from '../../../src/core/security/session_store.ts';
import {
	authorizeRecordAccess,
	type FrameOf,
	recordIsLive,
} from '../../../src/core/security/write_door.ts';
import {
	type LaneValue,
	type RowLaneState,
	readRowLaneState,
	restoredLaneValue,
} from '../../../src/core/tm_record/lane_state.ts';
import { restorableRelationValue } from '../../../src/core/tm_record/relation_snapshot_shape.ts';
import {
	type ToolActionContext,
	type ToolResponse,
	toolRequestId,
} from '../../../src/core/tools/module.ts';
import { normalizeRestoredSectionIds } from '../../../src/core/update/transform/section_id_restore.ts';
import {
	applyDataframeRestore,
	DataframeRestoreError,
	type DataframeSlotRestore,
	type FrameSlice,
	planDataframeRestore,
} from './dataframe_restore.ts';
import { assertRestoredKeysStored } from './restore_common.ts';

/**
 * SECTION restore (PHP apply_value model==='section'): the snapshot is a full
 * matrix-columns object; overwrite the live record's columns through the write
 * chokepoint (PHP element->set_data + save(), which stamps the modified audit).
 * Structural 'id' is not a column; every jsonb column present in the snapshot
 * is written (including 'data' section metadata — PHP set_data replaces all).
 *
 * THE UNDELETE DOOR: also the bulk revert's (bulk_revert_records.ts) for a
 * record a revert's D2 deleted, when that revert is reverted — one restore of a whole record,
 * files included, not two. `tmId` is the snapshot row's id, for the refusal.
 *
 * `door`: the caller's write door for every component the restore CHANGES on a
 * live record (persistRecordColumns — asked behind the row lock; a throw rolls
 * the restore back), and for EVERY component an undelete's image writes
 * ({@link restoreJudgedUndelete}, after the scope verdict). apply_value passes the dd128-aware one; an engine caller
 * that already authorized the whole record passes none.
 *
 * `principal`: who the RESTORE RELATION RULE judges (relations/restored_relation_rule.ts —
 * every parent link (RCD-21 sibling) and every project / preset-owner locator
 * (RCY-073) the image adds over the live row). Absent:
 * the request's, else `userId` — never skipped.
 *
 * `scope` (RCZ-159), REQUIRED — data, never an injectable verdict: `caller`,
 * the caller judged the record's write target itself before the call (an engine
 * caller that authorized the whole record says so too); `restore`, the caller
 * found the record ABSENT — an undelete — so the record target is judged HERE,
 * of the restored row, by the direct {@link judgeRestoreTarget} call as
 * `principal`, in the restore's transaction ({@link restoreJudgedUndelete});
 * refused, nothing is restored.
 *
 * Answers the keys the restore kept as stored and the file half's errors
 * (RCZ-151 — the caller reports them; they are never swallowed).
 */
export async function restoreSection(
	snapshot: unknown,
	tmId: number,
	sectionTipo: string,
	sectionId: number,
	userId: number,
	scope: RestoreScope,
	door?: ChangedKeysDoor,
	principal?: Principal,
): Promise<{ keptKeys: readonly string[]; mediaErrors: readonly string[] }> {
	// THE RECORD AV HOLD (A1-01 review M3), BEFORE anything is written: a build,
	// upload or av operation live on an av component of the record refuses the
	// restore (media.build_running, nothing written); held through the file
	// half, released after it. An UNDELETE takes it after its scope verdict, before
	// its transaction commits: a caller who may not see the record is not told that
	// one of its components is busy (RDA-163).
	const snapshotMedia =
		snapshot !== null && typeof snapshot === 'object'
			? (snapshot as { media?: unknown }).media
			: undefined;
	const holdAv = () => holdRecordAvComponents(sectionTipo, sectionId, snapshotMedia);
	let avHold = scope.judgedBy === 'caller' ? await holdAv() : undefined;
	let keptKeys: readonly string[] = [];
	let mediaErrors: readonly string[] = [];
	try {
		const columns = await withTransaction(async () => {
			const written =
				scope.judgedBy === 'caller'
					? await restoreSectionRow(
							snapshot,
							tmId,
							sectionTipo,
							sectionId,
							userId,
							door,
							(keys) => {
								keptKeys = keys;
							},
							principal,
						)
					: await restoreJudgedUndelete(
							snapshot,
							tmId,
							sectionTipo,
							sectionId,
							userId,
							scope.principal,
							async () => {
								avHold = await holdAv();
							},
							door,
							principal,
						);
			// the recover's own row: the record as written
			await recordStoredRow(sectionTipo, sectionId, userId);
			return written;
		});
		mediaErrors = await restoreSectionMedia(sectionTipo, sectionId, columns, avHold);
	} finally {
		avHold?.release();
	}
	// The restored TM row is NOT consumed: it stays history, and the recover row
	// written above takes it off the deleted-records list (see the header). The
	// session-SQO drop is apply_value's (the caller with a session). The file
	// half's errors are the caller's to report (RCZ-151 — the bulk revert's
	// `media_not_restored`, apply_value's `tool.media_not_restored` notice).
	return { keptKeys, mediaErrors };
}

/**
 * AN UNDELETE JUDGED ON THE RESTORED ROW (RCZ-159): the record has no live row
 * for a scope search to find, so the record-target gate
 * ({@link judgeRestoreTarget}, called directly, of `judgedAs`) is asked of the
 * row as restored, in this transaction — insert-only, through
 * {@link restoreAbsentSectionRow}'s judged insert, so the verdict comes BEFORE
 * any refusal of the image itself (a value gate, the restore relation rule):
 * what a caller who may not see the record is told never depends on what its
 * history holds (SEC-16, the bulk revert's order). A refusal rolls the row
 * back. A record born at the address since the request was judged answers
 * `resource.conflict` — nothing is written over it.
 */
async function restoreJudgedUndelete(
	snapshot: unknown,
	tmId: number,
	sectionTipo: string,
	sectionId: number,
	userId: number,
	judgedAs: Principal,
	onJudged: () => Promise<void>,
	door?: ChangedKeysDoor,
	principal?: Principal,
): Promise<Partial<Record<MatrixJsonbColumn, unknown>>> {
	// THE COMPONENT DOOR ON THE BIRTH (RCZ-159 review): once a non-admin may
	// undelete, the image — ANY whole-record row of the record, not only its
	// delete snapshot — writes every component it carries, so the caller's write
	// door is asked for each (the audit stamps excepted), AFTER the scope verdict
	// (out_of_scope first, SEC-16) and in the same transaction: a refusal rolls
	// the row back. An undelete is a write of everything it restores.
	const judgeThenDoor = async (): Promise<void> => {
		await judgeRestoreTarget(judgedAs, sectionTipo, sectionId);
		await onJudged();
		if (door === undefined) return;
		const table = (await getMatrixTableFromTipo(sectionTipo)) ?? 'matrix';
		const restored = await readMatrixRecord(table, sectionTipo, sectionId);
		if (restored === null) return;
		await door(await bornComponentKeys(sectionTipo, restored.columns as MatrixWriteValues));
	};
	await judgeStateAtDelete(tmId, sectionTipo, sectionId, userId, judgedAs, principal);
	const written = await restoreAbsentSectionRow(
		snapshot,
		tmId,
		sectionTipo,
		sectionId,
		{ userId },
		userId,
		judgeThenDoor,
		principal,
	);
	if (written !== null) return written;
	throw new DedaloError('resource.conflict', {
		coordinates: { section_tipo: sectionTipo, section_id: sectionId, tm_id: tmId },
		message: 'A record was created at the address of the deleted record being recovered',
	});
}

/**
 * THE STATE THE RECORD WAS DELETED IN is judged too (RDA-603). Any whole-record row of the
 * record may be restored, and the row carries the project filter that is judged: a caller
 * naming a row from when the record was in ANOTHER project was judged on that project, and
 * took back a record that had since moved out of their scope. So when the named row is not
 * the newest one, the newest image is put back first, under a savepoint, judged as
 * `judgedAs`, and always rolled back. A global administrator's scope reads nothing of the
 * image (record_scope.ts), so nothing is asked for one. Runs in the restore's transaction,
 * before anything of the named row is read: a refusal is `perm.out_of_scope` (SEC-16).
 */
async function judgeStateAtDelete(
	tmId: number,
	sectionTipo: string,
	sectionId: number,
	userId: number,
	judgedAs: Principal,
	principal?: Principal,
): Promise<void> {
	if (judgedAs.isGlobalAdmin) return;
	const newest = await newestWholeRecordRowId(sectionTipo, sectionId);
	if (newest === null || newest === tmId) return;
	const image = (await readTimeMachineRow(newest))?.data;
	let inScope = false;
	const judgeAndUndo = async (): Promise<void> => {
		await judgeRestoreTarget(judgedAs, sectionTipo, sectionId);
		inScope = true;
		throw new DedaloError('internal.invariant', {
			message: 'the image judged for scope is never kept: its savepoint rolls back',
		});
	};
	try {
		await withSavepoint(() =>
			restoreAbsentSectionRow(
				image,
				newest,
				sectionTipo,
				sectionId,
				{ userId },
				userId,
				judgeAndUndo,
				principal,
			),
		);
	} catch (error) {
		// swallow:cleanup inScope = the verdict passed and this is judgeAndUndo's own rollback
		if (!inScope) throw error;
	}
}

/**
 * ONE WHOLE-RECORD TM ROW OF THE RECORD AS IT STANDS (tipo = section_tipo,
 * lg-nolan — the archive restore's shape), in the restore's transaction. Written
 * twice: BEFORE a live record is overwritten (its values may be in no history row:
 * an import, a migration — RDA-1708), and AFTER every restore, the recover's own
 * row. That one makes the recover revertible and listed, and
 * it is what classifies the snapshot it restored: a whole-record row followed
 * by another whole-record row is a DELETE (frame_as_of.ts wholeRowIsDelete),
 * so the deleted record's snapshot keeps previewing its frame children as of
 * the delete, never the delete_target-wiped live state.
 */
async function recordStoredRow(
	sectionTipo: string,
	sectionId: number,
	userId: number,
): Promise<void> {
	const table = (await getMatrixTableFromTipo(sectionTipo)) ?? 'matrix';
	const record = await readMatrixRecord(table, sectionTipo, sectionId);
	if (record === null) return;
	await recordTimeMachine(
		{
			sectionTipo,
			sectionId,
			componentTipo: sectionTipo,
			lang: 'lg-nolan',
			userId,
			data: { ...record.columns },
		},
		dbTimestamp(new Date()),
	);
}

/**
 * The ROW half of {@link restoreSection}: write the snapshot's jsonb columns
 * back (section ids converged, see below) and answer the snapshot's columns.
 * Through the whole-record chokepoint (section_record/record_write.ts
 * persistRecordColumns), which owns every derived write (§3e): the
 * `relation_search` index re-derived for the `_hi` keys the restore touches
 * (the snapshot's is the chain of its day), the covered observer slots kept
 * LIVE and recomputed (a snapshot's mirror is whoever referenced the record
 * THEN), and the observer cascade of every key it replaces — its before-image
 * read under the row lock. An absent row makes it an undelete (a birth at the
 * address). CORE-1 was this door writing the row and remembering none of it.
 * The image passes the save door's VALUE gates first (write_value_gates.ts
 * gateReplayedColumns): a history row is not proof its values ever saw them.
 * Joins an ambient transaction — the bulk revert undeletes a cascade target
 * (a record a revert's D2 deleted) inside the transaction of the unit that re-links it, so a refused unit rolls
 * the undelete back with it. The FILE half ({@link restoreSectionMedia}) must
 * then run after that transaction commits.
 */
export async function restoreSectionRow(
	snapshot: unknown,
	tmId: number,
	sectionTipo: string,
	sectionId: number,
	userId: number,
	door?: ChangedKeysDoor,
	onKept?: (keys: readonly string[]) => void,
	principal?: Principal,
): Promise<Partial<Record<MatrixJsonbColumn, unknown>>> {
	const image = await snapshotColumns(snapshot, tmId, sectionTipo, sectionId);
	// THE VALUE GATES (C58, WC-2026-11-17-tm-restore-value-gates): every component
	// key of the image passes the gates a save of it passes — a value they refuse
	// refuses the WHOLE restore (typed, before anything is written), a value they
	// clean is written cleaned, never raw.
	const columns = await gateReplayedColumns(image.columns);
	// ROOT'S PASSWORD IS KEPT (S07-Q7, owner ruling 2026-11-27 —
	// WC-2026-11-27-root-account-operator): a restore of the root user record
	// writes every field of the snapshot EXCEPT dd133, which stays as stored — read
	// by the chokepoint under the row lock. Inert on every other record.
	const target = { table: image.table, sectionTipo, sectionId };
	await withTransaction(async () => {
		// THE REPLACED STATE goes to the history first, read under the row's writer lock.
		await lockMatrixRowsForUpdate([target]);
		await recordStoredRow(sectionTipo, sectionId, userId);
		// THE RESTORE RELATION RULE (RCD-21 sibling + RCY-073): every parent link /
		// project / preset owner the image adds over the live row — read under its
		// lock, in this transaction.
		await assertRestoredRelationKeysAllowed(
			{ principal, userId },
			target,
			restoredRelationKeys(columns),
		);
		const writeMode = await persistRecordColumns(
			target,
			columns,
			{ userId },
			{ actor: userId, keepRootPassword: true, ...(onKept === undefined ? {} : { onKept }) },
			door,
		);
		// SEC7-002 / SEC7-007 / SEC7-011: if a concurrent delete turned this
		// update into a birth, judgeRestoreTarget MUST run on the restored row
		// inside the same transaction so an out-of-scope restore rolls back.
		if (writeMode === 'inserted' && principal !== undefined) {
			await judgeRestoreTarget(principal, sectionTipo, sectionId);
		}
	});
	return columns;
}

/**
 * The INSERT-ONLY twin of {@link restoreSectionRow}: put the snapshot back
 * ONLY where the address is empty, and answer `null` — nothing written — when
 * something stands there (a record created at that explicit id since the
 * delete). The upsert of restoreSectionRow would overwrite it. The existence
 * test IS the insert (ON CONFLICT DO NOTHING under the explicit-id advisory
 * lock), so there is no window between a check and the write. The bulk
 * revert's cascade undelete.
 *
 * `stamp: false` writes the snapshot with ITS OWN stamps — no dd197/dd201 stamp
 * of now. The bulk
 * revert's undeletes pass it: the snapshot carries its own stamps, and a run
 * may own them (a CSV import carrying dd197/dd201 columns has undo pairs on
 * those keys). Stamping "now" there made every stamp unit of the undeleted
 * record refuse `changed_since_run`, so reverting a revert was not exact.
 * `actor` is who the undelete's observer recomputes are attributed to — an
 * unstamped row still has an actor.
 *
 * THE VALUE GATES (C58, owner ruling 2026-11-18 — every save the same way, the
 * bulk revert's undelete included; WC-2026-11-17-tm-restore-value-gates): the
 * image passes {@link gateReplayedColumns} like {@link restoreSectionRow}'s —
 * every component key cleaned as a save cleans it, a value the gates refuse
 * refusing the WHOLE row (typed). A record that every gate already saw comes
 * back byte-identical.
 *
 * `judgeRestoredRow` — a verdict the caller must reach ON THE RESTORED ROW (the
 * bulk revert's record-scope check). Without it a refused image throws before
 * the insert. With it the verdict comes FIRST and the refusal after, in one
 * transaction that either rolls back ({@link judgedInsert}).
 *
 * ONE insert through the chokepoint's birth entry (persistRecordBirth): the
 * covered observer slots left out and recomputed from truth, the `_hi` index
 * re-derived from today's thesaurus (the snapshot's is the delete-time chain),
 * the record's edges declared to the observer ledger — every target's mirror
 * lists the record again (CORE-1). Answers the columns AS WRITTEN.
 *
 * THE RESTORE RELATION RULE (RCD-21 sibling + RCY-073): every parent link and
 * every project / preset-owner locator the image carries is ADDED by the birth
 * and judged for `principal` (absent: the request's, else `actor`) — a refusal
 * is one more collected refusal under a verdict.
 */
export async function restoreAbsentSectionRow(
	snapshot: unknown,
	tmId: number,
	sectionTipo: string,
	sectionId: number,
	stamp: { userId: number } | false,
	actor: number,
	judgeRestoredRow?: () => Promise<void>,
	principal?: Principal,
): Promise<Partial<Record<MatrixJsonbColumn, unknown>> | null> {
	// SEC7-002 / SEC7-011: callers enforce ChangedKeysDoor on the restored image
	// inside judgeRestoredRow before persistRecordBirth commits the row.
	const insert = async (refusals?: DedaloError[]) => {
		const image = await snapshotColumns(snapshot, tmId, sectionTipo, sectionId, refusals);
		const columns = await gateReplayedColumns(image.columns, refusals);
		// THE RESTORE RELATION RULE (RCD-21 sibling + RCY-073): a birth adds every link it carries.
		await collectOrThrow(
			() =>
				assertRestoredRelationKeysAllowed(
					{ principal, userId: actor },
					{ table: image.table, sectionTipo, sectionId },
					restoredRelationKeys(columns),
					true,
				),
			refusals,
		);
		return (await persistRecordBirth(
			{ table: image.table, sectionTipo, sectionId },
			columns,
			stamp,
			{ actor },
		)) as Partial<Record<MatrixJsonbColumn, unknown>> | null;
	};
	if (judgeRestoredRow === undefined) return insert();
	// ONE transaction (the caller's, when it has one): the row judged below may
	// lack the keys the gates refused, and must never outlive the refusal.
	return withTransaction(() => judgedInsert(insert, judgeRestoredRow));
}

/**
 * Run a refusing check; with `refusals` (a {@link judgedInsert}) a typed refusal
 * is COLLECTED — thrown after the caller's verdict, rolling the row back — never
 * swallowed. Without it, it throws at once.
 */
async function collectOrThrow(check: () => Promise<void>, refusals?: DedaloError[]): Promise<void> {
	try {
		await check();
	} catch (error) {
		if (refusals === undefined || !(error instanceof DedaloError)) throw error;
		refusals.push(error);
	}
}

/**
 * {@link restoreAbsentSectionRow} for a caller with a VERDICT to reach on the
 * restored row — the record-scope check of the bulk revert's undelete, which
 * has nothing to search until the row exists. THE ORDER IS THE POINT: the
 * verdict is asked BEFORE a value refusal surfaces, so what the caller is told
 * about a record it may not see never depends on what that record's image
 * holds (a refusal thrown at the gate answered `failed` where the scope check
 * would have answered `out_of_scope`). So the refused keys are collected, the
 * row is inserted WITHOUT them — every key written still passed the gates —
 * `judge` is asked (it throws its own refusal), and only then is the first
 * collected refusal thrown. Either throw rolls the row back: nothing of a
 * refused image is ever committed. An address taken since answers `null`
 * before either — no row of ours was there to judge.
 */
async function judgedInsert<R>(
	insert: (refusals: DedaloError[]) => Promise<R | null>,
	judge: () => Promise<void>,
): Promise<R | null> {
	const refusals: DedaloError[] = [];
	const written = await insert(refusals);
	if (written === null) return null;
	await judge();
	const [refusal] = refusals;
	if (refusal !== undefined) throw refusal;
	return written;
}

/**
 * A TM section snapshot's jsonb columns (section ids converged), and its table.
 * `refusals`: see {@link restorableRelationColumn}.
 */
async function snapshotColumns(
	snapshot: unknown,
	tmId: number,
	sectionTipo: string,
	sectionId: number,
	refusals?: DedaloError[],
): Promise<{ table: string; columns: Partial<Record<MatrixJsonbColumn, unknown>> }> {
	const table = await getMatrixTableFromTipo(sectionTipo);
	if (table === null) {
		throw new DedaloError('request.invalid_model', {
			coordinates: { section_tipo: sectionTipo },
			message: `No matrix table for '${sectionTipo}'`,
		});
	}
	if (snapshot === null || typeof snapshot !== 'object') {
		throw new DedaloError('tool.target_not_found', {
			coordinates: { section_tipo: sectionTipo, section_id: sectionId, tm_id: tmId },
			message: 'The TM section snapshot is empty',
		});
	}
	const columns: Partial<Record<MatrixJsonbColumn, unknown>> = {};
	for (const [column, value] of Object.entries(snapshot as Record<string, unknown>)) {
		if (MATRIX_JSONB_COLUMNS.includes(column as MatrixJsonbColumn)) {
			columns[column as MatrixJsonbColumn] = value;
		}
	}
	// section_id int-canonical convergence (WC-2026-08-10-section-id-int-canonical, D6.2): TM snapshots — and any pre-migration backup restored
	// into a post-migration install — carry string-form locator addresses; a
	// verbatim write would re-inject them forever. The kernel converts what the
	// sweep would convert (external remote ids and junk pass verbatim), so
	// restores CONVERGE on the canonical form instead of undoing the sweep.
	await normalizeRestoredSectionIds(columns);
	if (columns.relation !== undefined) {
		columns.relation = await restorableRelationColumn(
			columns.relation,
			{ tm_id: tmId, section_tipo: sectionTipo, section_id: sectionId },
			refusals,
		);
	}
	return { table, columns };
}

/**
 * A whole-record snapshot's `relation` column through the relation shape gate
 * (tm_record/relation_snapshot_shape.ts), key by key: one non-locator value
 * refuses the WHOLE restore (`tool.snapshot_unrestorable`) before anything is
 * written — never a live relation key holding a non-locator. A single locator
 * object is written as `[locator]`. Absent / non-object column → verbatim.
 * With `refusals` (the judged undelete — write_value_gates.ts gateOrCollect) a
 * refused key is left out and its error collected instead of thrown.
 */
async function restorableRelationColumn(
	relation: unknown,
	row: { tm_id: number; section_tipo: string; section_id: number },
	refusals: DedaloError[] | undefined,
): Promise<unknown> {
	if (relation === null || typeof relation !== 'object' || Array.isArray(relation)) {
		return relation;
	}
	const restored: Record<string, unknown> = {};
	for (const [tipo, value] of Object.entries(relation as Record<string, unknown>)) {
		const locators = await gateOrCollect(
			() => restorableRelationValue(value, { ...row, tipo }),
			refusals,
		);
		if (locators !== REFUSED_KEY) restored[tipo] = locators;
	}
	return restored;
}

/**
 * The FILE half of {@link restoreSection} (P1-11 / LIFE-08). The delete moved
 * every managed file of every media component into its quality dir's
 * `deleted/` sub-folder — a move, never a hard delete, precisely so this step
 * can undo it. Without it the restored record's media column points at live
 * paths holding NO FILES and the restore still answers ok:true: the row is
 * back, the objects are not, and only opening the record shows it.
 *
 * POST-PERSIST (after COMMIT when the row half ran in a transaction) and
 * unwrapped, matching the delete's own post-commit half: the row must be back
 * before the files are, and a media failure must not undo a restore that
 * landed. `restoreDeletedSectionMediaFiles` never overwrites a live file — an
 * operator may have re-uploaded since, and silently replacing the newer file
 * with the pre-delete one is the one outcome nothing can undo.
 */
export async function restoreSectionMedia(
	sectionTipo: string,
	sectionId: number,
	columns: Partial<Record<MatrixJsonbColumn, unknown>>,
	avHold?: AvRecordHold,
): Promise<string[]> {
	try {
		const mediaColumn = columns.media as Record<string, unknown[]> | null | undefined;
		// Under the caller's record av hold (restoreSection took it before the
		// row half); a caller without one (the bulk revert's post-commit halves)
		// gets the mover's own — a busy av component is then reported below and
		// its files stay in deleted/, never moved under a build (A1-01 review M3).
		const outcome = await restoreDeletedSectionMediaFiles(
			sectionTipo,
			sectionId,
			mediaColumn,
			avHold === undefined ? {} : { avHold },
		);
		if (outcome.errors.length > 0) {
			console.error(
				`[tool_time_machine] media restore for ${sectionTipo}/${sectionId} reported: ${outcome.errors.join('; ')}`,
			);
		}
		return outcome.errors;
	} catch (error) {
		// Never fail a landed restore on the file half — say it loudly instead: the
		// thrown value (an fs error names a path) to the log, the error system's
		// sentence to the caller's report (P2-23).
		console.error(
			`[tool_time_machine] media restore for ${sectionTipo}/${sectionId} FAILED:`,
			error,
		);
		return [`media restore failed: ${wireReason(error)}`];
	}
}

/**
 * The frame plan of a restored row. The row is the FULL state of the main and
 * all its dataframes: every slot it is silent about was empty then, and is
 * emptied — the live record's slots of the main included (rowSlotTipos). Read
 * behind the caller's row lock. An unplaceable frame refuses the restore; the
 * refusal sentence names slot tipos — LOG-only (the code's disclosure is
 * 'operator'), never echoed on the wire.
 */
async function planRowFrames(
	tipo: string,
	snapshot: unknown,
	target: { table: string; sectionTipo: string; sectionId: number },
): Promise<DataframeSlotRestore[]> {
	try {
		return await planDataframeRestore(tipo, snapshot, await rowSlotTipos(tipo, [snapshot], target));
	} catch (error) {
		if (!(error instanceof DataframeRestoreError)) throw error;
		throw new DedaloError('engine.uncovered_scope', {
			cause: error,
			coordinates: { tipo, section_tipo: target.sectionTipo },
			message: error.message,
		});
	}
}

/**
 * Append the RECOVER SECTION / RECOVER COMPONENT activity row (dd42 codes
 * 13/14, PHP tool_time_machine :99 / :213 / :419).
 *
 * (!) The WHERE tipo is the SECTION tipo for BOTH — including a component
 * restore, whose own tipo goes unused. That is PHP's behaviour at all three
 * call sites, not an oversight here.
 */
async function logRecoverActivity(
	context: ToolActionContext,
	what: 'RECOVER SECTION' | 'RECOVER COMPONENT',
	payload: Record<string, unknown>,
	sectionTipo: string,
): Promise<void> {
	const { logActivity, hostFromClientIp } = await import(
		'../../../src/core/api/handlers/activity_log.ts'
	);
	await logActivity({
		what,
		tipo: sectionTipo,
		userId: context.userId,
		host: hostFromClientIp(context.clientIp),
		data: payload,
	});
}

/**
 * After a section restore COMMITTED and its activity row is written: forget the
 * section's stored navigation SQO (PHP unset of
 * $_SESSION['dedalo']['config']['sqo'][section_tipo], T2 O16-03), so the next
 * list read does not carry a filter / offset the restore made stale. A
 * background or session-less caller has none to drop.
 *
 * Best-effort BY CONTRACT (PHP's unset cannot fail; here the session store can,
 * e.g. SQLite busy past its timeout): the stored SQO is a navigation
 * convenience, so a failed drop is LOGGED and the caller still gets ok for the
 * restore that landed — the degraded outcome is the stale filter / offset kept
 * until the user changes it. Never a reason to answer an error for committed
 * data, nor to lose the audit row (written before this runs).
 */
function dropRestoredSectionSqo(sectionTipo: string): void {
	const session = currentRequestContext()?.session;
	if (session === undefined || session === null) return;
	try {
		dropSessionSqo(session, sectionTipo);
	} catch (error) {
		reportDegraded('tool_time_machine', 'drop_session_sqo_failed', error);
	}
}

/** A snapshot with its section ids int-canonical (WC-2026-08-10 D6.2). */
async function canonicalImage(data: unknown): Promise<unknown> {
	const container = { value: data };
	await normalizeRestoredSectionIds(container);
	return container.value;
}

/**
 * The frame scope of a row restore (dataframe_restore.ts FrameSlice): no live
 * frame is kept (the frame state as of the row replaces this main's frames),
 * and a recorded frame is STALE — never written back — when its item existed
 * in any language at the row OR at the frame-state row the frames came from
 * (time_machine.ts readOtherLangItemIds, every lane, the frame-first proof at
 * each row) and the restored value no longer holds it. The second row matters
 * for a frameless PHP language row that dropped the only framed item: its
 * frames come from an older row that still held the item — judged at the
 * restored row alone, the item is "proven absent" and its frame would come
 * back as an orphan. A frame saved before its item comes back.
 */
async function rowFrameSlice(
	coords: TmCoords,
	rows: { rowId: number; frameRowId: number | null },
	restoredValue: unknown,
	sliced: boolean,
): Promise<FrameSlice> {
	const known = await readOtherLangItemIds(coords, [], rows.rowId, !sliced, HISTORY_WEIGHT);
	if (rows.frameRowId !== null && rows.frameRowId !== rows.rowId) {
		for (const id of await readOtherLangItemIds(
			coords,
			[],
			rows.frameRowId,
			!sliced,
			HISTORY_WEIGHT,
		))
			known.add(id);
	}
	return { survivorIds: new Set(), otherLangIds: known, heldIds: heldItemIds(restoredValue) };
}

/**
 * The frame slice a row restore's plan needs, or null when it needs none. The
 * slice reads the key's whole history, and only a RECORDED frame consults it
 * (the stale-item test; a null slice keeps no live frame, exactly as the
 * slice's empty survivor set does): a plan with no recorded frame never reads
 * it (RCZ-045 — it was evaluated eagerly, so every restore, dry_run and
 * frameless ones included, paid the history pass).
 */
async function planFrameSlice(
	framePlan: readonly DataframeSlotRestore[],
	coords: TmCoords,
	rows: { rowId: number; frameRowId: number | null },
	restoredValue: unknown,
	sliced: boolean,
): Promise<FrameSlice | null> {
	if (!framePlan.some((restore) => restore.frames.length > 0)) return null;
	return rowFrameSlice(coords, rows, restoredValue, sliced);
}

/**
 * THE HISTORY WEIGHT of a restore (RCZ-045): every visible TM row x item of the
 * key the frame pairing law reads is charged to the request's work budget, and
 * no more than the budget covers is read (RDA-286), so a seeded history is a
 * typed `request.budget_exceeded`, never an unbounded read or pass under the
 * row lock.
 */
const HISTORY_WEIGHT: HistoryWeight = {
	remaining: remainingRequestBudget,
	charge: (rowsRead) => chargeRequestBudget(rowsRead, 'tool_time_machine.apply_value.history'),
};

/**
 * A row's lane state with its OWN lane value through the save door's value
 * gates (C58, WC-2026-11-17-tm-restore-value-gates; write_value_gates.ts
 * gateReplayedValue). ONLY the lane the row speaks for: the live other
 * languages it is merged over (restoredLaneValue) are not this restore's to
 * rewrite, and the frames are the slots' own values (dataframe_restore.ts
 * gates them). A row that restores no value has none to gate.
 */
async function gatedLaneState(
	state: RowLaneState,
	model: string,
	tipo: string,
): Promise<RowLaneState> {
	if (!state.own.recorded) return state;
	const value = await gateReplayedValue(model, tipo, state.own.value);
	return { ...state, own: { ...state.own, value } };
}

/**
 * Who judged the record target of a whole-record restore ({@link restoreSection}):
 * the caller, before the call — or the restore itself, of the row an UNDELETE
 * puts back, in its transaction (RCZ-159). Data, never a callable:
 * the gate is a direct call either way (tool_permission_census_tripwire's
 * direct-call rule).
 */
export type RestoreScope = { judgedBy: 'caller' } | { judgedBy: 'restore'; principal: Principal };

/**
 * THE RECORD TARGET GATE of a whole-record restore: the save door's
 * non-positive-id refusal (assertRecordWriteTarget), with the account's OWN
 * record as its one exception, as at every write door.
 */
async function judgeRestoreTarget(
	principal: Principal,
	sectionTipo: string,
	sectionId: number,
): Promise<void> {
	await assertRecordWriteTarget(
		sectionTipo,
		sectionId,
		principal,
		'tool_time_machine.apply_value',
		{
			selfServiceAccountWrite: isActorsOwnUserRecord(principal, sectionTipo, sectionId),
		},
	);
}

/**
 * RECOVER, NEVER OVERWRITE (`expect_absent`, RDA-1730): the deleted-records list offers a
 * record as deleted, and a list left open still offers it after somebody recovered and
 * edited it. The caller says the record must be absent; live, it answers what a record born
 * during the request does (restoreJudgedUndelete) — nothing is written over it.
 */
function assertAbsentAsExpected(expected: boolean, absent: boolean, tmRow: TimeMachineRow): void {
	if (!expected || absent) return;
	const { section_tipo, section_id, id } = tmRow;
	throw new DedaloError('resource.conflict', {
		coordinates: { section_tipo, section_id, tm_id: id },
		message: 'The record to recover is not deleted any more',
	});
}

/**
 * The SECTION branch of {@link toolTimeMachineApplyValue}: overwrite the whole
 * record from the snapshot columns (or put a deleted record back).
 * `scopeDeferred`: the record was absent when the request was judged, so its
 * write scope is judged on the RESTORED row inside the restore's transaction
 * (RCZ-159) — refused, nothing is restored.
 */
async function applySectionRestore(
	context: ToolActionContext,
	tmRow: TimeMachineRow,
	sectionTipo: string,
	sectionId: number,
	matrixId: unknown,
	scopeDeferred: boolean,
): Promise<ToolResponse> {
	// THE RECORD TARGET of a whole-record restore, asked whatever it changes. The
	// per-record scope above runs for a positive id only and the component door
	// below is asked per CHANGED key — so a restore of root (dd128/-1) that changes
	// nothing (a snapshot equal to live, or one differing only in the password the
	// chokepoint keeps, S07-Q7) reached the write with no gate at all: a non-root
	// caller stamped its modified-by on root and ended every root session. The
	// non-positive-id refusal is the save door's (assertRecordWriteTarget); the
	// account's OWN record is its one exception, as at every write door. For an
	// UNDELETE (`scopeDeferred`) restoreSection asks it itself, of the RESTORED row,
	// in the restore's transaction (RCZ-159): there is no live row to judge before it.
	if (!scopeDeferred) await judgeRestoreTarget(context.principal, sectionTipo, sectionId);
	// THE WRITE DOOR of every component the restore CHANGES (cross-write:r3):
	// the declarative 'tipo' gate read the (section, section) pair, which names
	// no component — so on dd128 the own-record downgrade never applied, and a
	// user-manager wrote their own old profile / admin flag back through a
	// whole-record row. Asked behind the row lock, before anything is written;
	// a refusal rolls the restore back. An unchanged key is never asked.
	const door: ChangedKeysDoor = async (componentTipos) => {
		for (const componentTipo of componentTipos) {
			// A whole-record restore rewrites a fixed slot (dd560) for EVERY main
			// of the section declaring it — bound by all of them (T0-4).
			await authorizeComponentWrite(context, sectionTipo, sectionId, componentTipo, {
				everyMain: true,
			});
		}
	};
	// Throws on refusal (the dispatch catch converts), so the activity row is
	// appended only for a restore that actually landed.
	const { keptKeys, mediaErrors } = await restoreSection(
		tmRow.data,
		tmRow.id,
		sectionTipo,
		sectionId,
		context.userId,
		scopeDeferred ? { judgedBy: 'restore', principal: context.principal } : { judgedBy: 'caller' },
		door,
		context.principal,
	);
	await logRecoverActivity(
		context,
		'RECOVER SECTION',
		{
			msg: 'Recovered section record from time machine',
			section_id: sectionId,
			section_tipo: sectionTipo,
			top_id: sectionId,
			top_tipo: sectionTipo,
			table: (await getMatrixTableFromTipo(sectionTipo)) ?? 'matrix',
			tm_id: matrixId,
			// S07-Q7: the keys the restore left as stored (root's password) — names only.
			...(keptKeys.length === 0 ? {} : { kept_keys: [...keptKeys] }),
		},
		sectionTipo,
	);
	dropRestoredSectionSqo(sectionTipo);
	return ok(true, {
		requestId: toolRequestId(context),
		notices: sectionRestoreNotices(keptKeys, mediaErrors),
	});
}

/**
 * The notices of a landed whole-record restore (ERRORS_SPEC §3): root's
 * password kept (S07-Q7), and media the file half could not put back
 * (RCZ-151 — the row is back, some files stayed in deleted/: said, never an
 * ok:true with nothing; the mover's own text holds absolute paths, so it
 * stays in the log). Undefined when there is nothing to say.
 */
function sectionRestoreNotices(
	keptKeys: readonly string[],
	mediaErrors: readonly string[],
): { code: ErrorCode; label_key: string; retryable: boolean }[] | undefined {
	const codes: ErrorCode[] = [];
	if (keptKeys.length > 0) codes.push('record.root_password_kept');
	if (mediaErrors.length > 0) codes.push('tool.media_not_restored');
	if (codes.length === 0) return undefined;
	return codes.map((code) => {
		const { label_key, retryable } = specOf(code);
		return { code, label_key, retryable };
	});
}

/**
 * The TM row `matrixId` names, proven to be the target's own. `onRefused` runs before
 * either refusal, so a caller who may not see the record is answered that first.
 */
async function readTargetTimeMachineRow(
	matrixId: unknown,
	target: { sectionTipo: string; sectionId: number; tipo: string },
	onRefused: () => Promise<void>,
): Promise<NonNullable<Awaited<ReturnType<typeof readTimeMachineRow>>>> {
	const { sectionTipo, sectionId, tipo } = target;
	// TM row lookup — matrix_id is the PK of matrix_time_machine (shared reader).
	const tmRow = await readTimeMachineRow(Number(matrixId));
	if (tmRow === null) {
		await onRefused();
		throw new DedaloError('tool.target_not_found', {
			coordinates: { tm_id: String(matrixId) },
			message: `TM row not found: ${String(matrixId)}`,
		});
	}
	// The snapshot must belong to the requested target — a mismatched matrix_id
	// would restore another record's history into this one.
	//
	// (!) The address is NOT enough (P0-14). Where a section_id was re-minted, a
	// DEAD record's snapshots carry the living record's exact coordinates, so
	// this check passed and the restore wrote the dead record's values in with
	// ok:true. The record's generation epoch is the second half of its identity:
	// rows below it belong to whoever held the address before.
	const epoch = await recordEpoch(sectionTipo, sectionId);
	if (
		tmRow.section_tipo !== sectionTipo ||
		tmRow.section_id !== sectionId ||
		tmRow.tipo !== tipo ||
		tmRow.id < epoch
	) {
		await onRefused();
		throw new DedaloError('request.invalid_options', {
			publicMessage: 'matrix_id does not belong to the requested target',
			coordinates: { tm_id: String(matrixId), section_tipo: sectionTipo, tipo },
		});
	}
	return tmRow;
}

/**
 * A TM row that is not this record's leaves nothing to judge an undelete on: whoever may
 * not see every record is told what an out-of-scope one answers, not that it is gone.
 */
async function refuseUnseenRecord(
	context: ToolActionContext,
	scopeDeferred: boolean,
	sectionTipo: string,
	sectionId: number,
): Promise<void> {
	if (scopeDeferred) await assertRecordInWriteScope(context, sectionTipo, sectionId);
}

/**
 * SEC-024 §9.4 — the PER-RECORD write scope of apply_value (PHP
 * security::assert_record_in_user_scope): refused → perm.out_of_scope.
 */
async function assertRecordInWriteScope(
	context: ToolActionContext,
	sectionTipo: string,
	sectionId: number,
): Promise<void> {
	if (await principalCanAccessRecord(sectionTipo, sectionId, context.principal, 'write')) return;
	throw new DedaloError('perm.out_of_scope', {
		coordinates: { section_tipo: sectionTipo, section_id: sectionId },
	});
}

/**
 * apply_value's write door for ONE component of the target record (the main,
 * or a dataframe slot its restore writes): write, level 2, section floor 1,
 * the dd128-aware pair, the write scope. THROWS the door's perm.* refusal —
 * inside the restore's transaction, which rolls back with it.
 */
async function authorizeComponentWrite(
	context: ToolActionContext,
	sectionTipo: string,
	sectionId: number,
	componentTipo: string,
	frameOf?: FrameOf,
): Promise<void> {
	await authorizeRecordAccess(
		context.principal,
		{ section_tipo: sectionTipo, component_tipo: componentTipo, section_id: sectionId },
		{
			mode: 'write',
			level: 2,
			sectionFloor: 1,
			door: 'tool_time_machine.apply_value',
			// Step 4b is asked by the restore's own law (assertRestoredKeysStored):
			// a removal / shrink of a foreign key is served, an alias resolved.
			membership: 'caller',
			// A FIXED dataframe slot (dd560) is judged against its main (T0-4).
			...(frameOf === undefined ? {} : { frameOf }),
		},
	);
}

/**
 * A restore that changes nothing writes nothing (history records changes, not clicks), and a
 * dry run never writes: thrown inside the transaction so every write rolls back.
 */
class RolledBack extends Error {
	constructor(
		readonly changed: boolean,
		readonly own: LaneValue,
	) {
		super('tool_time_machine.apply_value rolled back');
	}
}

/**
 * What apply_value restores: a whole record, or a component that STORES a value. Asked
 * before the record or the row is read, so no answer depends on them.
 */
function assertRestorableTarget(tipo: string, model: string, dryRun: boolean): void {
	if (model === 'section') {
		// dry_run is a COMPONENT-restore probe only. Refused here (RDA-715): after the row
		// was read, the refusal told an out-of-scope caller that the row was the record's.
		if (!dryRun) return;
		throw new DedaloError('request.invalid_options', {
			publicMessage: 'dry_run is not supported for a section restore',
		});
	}
	// A DERIVED component owns no stored value (RDA-761): restored, its old locators went
	// into the live relation column, where the inverse searches count them.
	if (model.startsWith('component_') && !isDerivedModel(model)) return;
	throw new DedaloError('request.invalid_model', {
		coordinates: { tipo, model },
		message: `apply_value for model '${model}' is not restorable`,
		publicMessage: 'This field has no stored value to restore',
	});
}

export async function toolTimeMachineApplyValue(context: ToolActionContext): Promise<ToolResponse> {
	const { options, userId } = context;
	const sectionTipo = String(options.section_tipo ?? '');
	const sectionId = Number(options.section_id ?? 0);
	const requestedTipo = String(options.tipo ?? '');
	const lang = String(options.lang ?? 'lg-nolan');
	const matrixId = options.matrix_id;

	if (sectionTipo === '' || requestedTipo === '' || matrixId === null || matrixId === undefined) {
		throw new DedaloError('request.invalid_options', {
			publicMessage: 'section_tipo, tipo and matrix_id are required',
		});
	}

	const model = await getModelByTipo(requestedTipo);
	if (model === null) {
		throw new DedaloError('request.invalid_tipo', { coordinates: { tipo: requestedTipo } });
	}
	// A component_alias stores and audits under its TARGET (WC-020): everything below reads
	// and writes there; the write door still judges the component the caller named (RDA-218).
	const tipo = await resolveDataTipo(requestedTipo);
	assertRestorableTarget(tipo, model, options.dry_run === true);
	// SEC-024 §9.4 — PER-RECORD scope. The declarative module gate ('tipo',
	// level 2) authorizes the (section_tipo, tipo) SCHEMA pair; it says nothing
	// about the caller-supplied section_id, and the TM row lookup applies no
	// projects filter of its own. Without this a level-2 user restores a
	// historical snapshot into a record outside their filter_by_projects scope
	// (PHP asserts security::assert_record_in_user_scope here — it was the ONLY
	// gate of the two that this port dropped). PHP skips it for an empty
	// section_id; so do we — the TM target match below refuses those anyway.
	//
	// AN UNDELETE IS JUDGED ON THE RESTORED ROW (RCZ-159): a deleted record has
	// no live row for the scope search to find, so asked here it refused every
	// non-admin recover. A whole-record restore of an ABSENT record defers the
	// question to the restore's own transaction (restoreSection's verdict), as
	// the bulk revert's undelete does: refused, the row rolls back.
	const scopeDeferred = model === 'section' && !(await recordIsLive(sectionTipo, sectionId));
	if (sectionId > 0 && !scopeDeferred)
		await assertRecordInWriteScope(context, sectionTipo, sectionId);
	if (options.caller_dataframe !== null && options.caller_dataframe !== undefined) {
		// Dataframe SLOT restore is uncovered scope (no fixture to gate it).
		throw new DedaloError('engine.uncovered_scope', {
			coordinates: { tipo, section_tipo: sectionTipo },
			message: 'apply_value with caller_dataframe is uncovered scope on this server (ledgered)',
		});
	}

	const tmRow = await readTargetTimeMachineRow(matrixId, { sectionTipo, sectionId, tipo }, () =>
		refuseUnseenRecord(context, scopeDeferred, sectionTipo, sectionId),
	);

	// SECTION restore: overwrite the whole record from the snapshot columns.
	if (model === 'section') {
		assertAbsentAsExpected(options.expect_absent === true, scopeDeferred, tmRow);
		return applySectionRestore(context, tmRow, sectionTipo, sectionId, matrixId, scopeDeferred);
	}

	// COMPONENT restore.
	if (model === 'component_dataframe') {
		// See the header: the shared preview/restore strip empties a slot's own
		// snapshot, so restoring it would silently delete the slot.
		throw new DedaloError('engine.uncovered_scope', {
			coordinates: { tipo, model },
			message:
				`apply_value on a component_dataframe slot ('${tipo}') is uncovered scope on this ` +
				'server: the shared time-machine strip would write an empty slot (ledgered)',
		});
	}

	// THE WRITE DOOR of the MAIN (cross-write:r2): the declarative 'tipo' gate
	// reads the raw (section, tipo) pair; the door adds the dd128 own-record
	// rule and the write scope (the non-positive-id refusal ahead of the admin
	// bypass). Each slot the restore writes asks the same door, below.
	await authorizeComponentWrite(context, sectionTipo, sectionId, requestedTipo);

	// int-canonical convergence on the WHOLE snapshot (D6.2 — see restoreSection),
	// BEFORE the strip and the frame plan below: the frames replayed into the
	// slots are stored addresses too, so normalizing only the main would write
	// the main int-form and its frames string-form — half a convergence, and the
	// legacy form re-injected on exactly the rows the sweep just fixed.
	const canonicalRow = { ...tmRow, data: await canonicalImage(tmRow.data) };
	// THE RELATION SHAPE GATE (WC-2026-10-24-tm-malformed-relation-cell): a
	// relation snapshot that is not a locator array (a pre-v6 bare id, label
	// strings…) is REFUSED before anything is locked or written — restored, it
	// would put a non-locator into the live relation column. No conversion.
	if (getColumnNameByModel(model) === 'relation') {
		canonicalRow.data = restorableRelationValue(canonicalRow.data, {
			tm_id: tmRow.id,
			section_tipo: sectionTipo,
			section_id: sectionId,
			tipo,
		});
	}

	// Overwrite the live component value.
	const column = getColumnNameByModel(model);
	const table = await getMatrixTableFromTipo(sectionTipo);
	if (column === null || table === null) {
		throw new DedaloError('request.invalid_model', {
			coordinates: { model, section_tipo: sectionTipo },
			message: `No matrix column/table for '${model}' / '${sectionTipo}'`,
		});
	}
	const writeTarget = { table, sectionTipo, sectionId };
	// THE LANE LAW of this main (relations/main_lanes.ts, built by registry.ts
	// `keyLaneLaw` inside mainIdentity): the write engine's own region law
	// (`isLangSlicedKey` — a lang-sliced class, PHP supports_translation &&
	// !is_relation, or a translatable media key) — never the ontology `translatable` flag alone, which
	// mis-slices an ontology-non-translatable input_text (it slices on the
	// `lg-nolan` the engine normalizes it to) — and, for a SLICED model only, the
	// translatable flag, which decides whether the lg-nolan lane holds a value.
	// An unsliced main (every relation) has one lane, lg-nolan (main_lanes.ts
	// laneLaw, decision 2026-09-29).
	const identity = await mainIdentity(tipo, lang);
	// The request's effective lang — the save path's rule (resolver.ts
	// effectiveSaveLang). Only the FALLBACK for a pre-migration row with no
	// `lang`: the lane a restore speaks for is the ROW's own (DATA-03 — a caller
	// may hand a Spanish row with `lang: lg-eng`; tagging the restore with the
	// request lang filed it in a timeline the restore did not touch).
	const fallbackLang = await effectiveSaveLang(tipo, model, lang);

	// What the restore WRITES, computed under the row lock below.
	let restoredValue: unknown = null;

	// `dry_run`: the SAME restore, always rolled back, answering whether it would change
	// anything (WC-2026-11-10-tm-restore-unchanged-notice) and WHAT — the picked row's own
	// lane, and whether the row restores a value or only frames: the overwrite confirm the
	// client opens next names that (RDA-1457).
	const dryRun = options.dry_run === true;
	const outcome = await withTransaction(async () => {
		// THE ROW LOCK, FIRST AND UNCONDITIONALLY (P1-9 / DATA-30): everything the
		// plan depends on is read INSIDE the transaction and BEHIND the lock.
		await readMatrixKeyForUpdate(table, sectionTipo, sectionId, column as MatrixJsonbColumn, tipo);
		// THE STATE AT THE ROW (two lanes — tm_record/lane_state.ts, the reader
		// the preview shares): the row's own lane value, and the frame state AS OF
		// the row (the row itself when it is one — an lg-nolan row, a PHP row
		// carrying frames — else the newest frame-state row below it: lg-nolan,
		// or a v6 row carrying frames).
		// THE VALUE GATES (C58): the row's OWN lane value passes the gates a save
		// of it passes, before anything is written — refused or cleaned, never raw.
		const state = await gatedLaneState(
			await readRowLaneState({
				coords: { sectionTipo, sectionId, componentTipo: tipo },
				row: canonicalRow,
				law: identity,
				fallbackLang,
			}),
			model,
			tipo,
		);
		// The FRAME half (PHP apply_value :277-333), planned behind the lock and
		// before anything is written, so an unplaceable frame refuses the whole
		// restore instead of leaving the record half-restored.
		const frameImage = await canonicalImage(state.frameImage);
		const framePlan = await planRowFrames(tipo, frameImage, writeTarget);
		// Read like-for-like with `after` (same slot list), so the no-op test compares equal sets.
		const planSlots = framePlan.map((restore) => restore.slotTipo);
		const before = await readMainState(writeTarget, identity, planSlots);
		restoredValue = restoredLaneValue(before.value, state, identity);
		// Frames FIRST (PHP restores the slots before saving the main) — THIS
		// main's frames only (a shared slot's other mains stay live, as the
		// preview shows them): the frame state as of the row, minus the frame of
		// an item that existed then and no longer exists in any language
		// (dataframe_slots.ts isStaleItemFrame) — never an orphan.
		await applyDataframeRestore(
			writeTarget,
			tipo,
			framePlan,
			await planFrameSlice(
				framePlan,
				{ sectionTipo, sectionId, componentTipo: tipo },
				{ rowId: tmRow.id, frameRowId: state.frameRowId },
				restoredValue,
				identity.sliced,
			),
			userId,
			// THE WRITE DOOR of each slot the restore writes (cross-write:r2): the
			// module gate authorized the MAIN pair only — a slot is its own
			// component, never written on the main's grant.
			(slotTipo) =>
				authorizeComponentWrite(context, sectionTipo, sectionId, slotTipo, {
					mainTipo: requestedTipo,
				}),
		);
		// Chokepoint write, the COMPONENT-RESTORE entry: restored value + the
		// record's modified stamps + the save law's relation_search in one update
		// (PHP: apply_value restores via element->save(), which stamps, indexes
		// and — post-commit, through the ledger — propagates to the observers,
		// diffed against what is WRITTEN: fed the slice, it would report every
		// surviving sibling language as a removed target). A COVERED OBSERVER
		// MIRROR's history row is a past DERIVATION: its value (and the frames
		// paired to its items) stands for this transaction, is never propagated,
		// and the slot converges on truth after COMMIT — a referencer that left
		// since is never written back as a phantom (record_write §3e).
		const savePath = [{ column: column as MatrixJsonbColumn, key: tipo, value: restoredValue }];
		// THE RESTORE RELATION RULE (relations/restored_relation_rule.ts — parent
		// links RCD-21, added locators RCY-073): every link the restore adds over the
		// locked live key — a stale row (before a regraft, a grant change) is judged.
		await assertRestoredRelationKeysAllowed(
			{ principal: context.principal, userId },
			writeTarget,
			savePath,
		);
		// THE SECTION-MEMBERSHIP LAW (restore_common.ts, RCD-50 TM twin): a value
		// under a key the record's section does not store is never written back.
		await assertRestoredKeysStored(writeTarget, savePath);
		await persistRestoredKeys(writeTarget, savePath, { userId }, { actor: userId });
		// Restored items carry explicit ids; raise the counter so a later insert
		// cannot mint a duplicate (PHP raises on every set_data). For a
		// dataframe-paired main this is load-bearing: a duplicated main item id
		// would make two items answer to the same frame `id_key`.
		await absorbComponentItemIds(
			table,
			sectionTipo,
			sectionId,
			tipo,
			Array.isArray(restoredValue) ? restoredValue : [],
		);
		// Fresh TM audit for the restore itself (PHP: the component save creates a
		// new TM entry; the consumed row is kept), through the capture's own writer
		// (relations/dataframe_slots.ts recordMainHistory — two lanes): the
		// restored lane's row (its value only — one row is one language), and the
		// lg-nolan row (lg-nolan value + every slot's frames after the restore)
		// when the restore changed it — so reverting the restore brings the frames
		// back with it. A frames-only restore's door lane is the frame lane.
		const after = await readMainState(writeTarget, identity, planSlots);
		const laneIdentity = { ...identity, lang: state.own.recorded ? state.rowLane : NOLAN };
		const changed = mainStateChanged(before, after, laneIdentity);
		if (dryRun || !changed) throw new RolledBack(changed, state.own);
		await recordMainHistory(
			writeTarget,
			laneIdentity,
			{ before, after },
			historyStamp(userId, null),
		);
		return null;
	}).catch((error) => {
		if (error instanceof RolledBack) return error;
		throw error;
	});
	if (outcome !== null) {
		// Still a success (the record holds the asked state), with a coded notice so the user
		// learns nothing was (or would be) written (ERRORS_SPEC §3 notices).
		const code = 'tool.restore_unchanged' as const;
		const { label_key, retryable } = specOf(code);
		const notices = outcome.changed ? undefined : [{ code, label_key, retryable }];
		const { changed, own } = outcome;
		const data = dryRun ? { changed, lang: own.lane, restores_value: own.recorded } : true;
		return ok(data, { requestId: toolRequestId(context), notices });
	}
	await logRecoverActivity(
		context,
		'RECOVER COMPONENT',
		{
			msg: 'Recovered component data from time machine',
			model,
			section_id: sectionId,
			section_tipo: sectionTipo,
			table,
			tm_id: matrixId,
		},
		sectionTipo,
	);

	return ok(true, { requestId: toolRequestId(context) });
}
