/**
 * files_info write-back (Media R1 tail). After a mutating media op
 * (build_version / rotate / delete_version), refresh the stored media item's
 * files_info in the matrix so the DB is immediately consistent instead of waiting
 * for the next component save.
 *
 * THE ONE MEDIA-KEY WRITER (CLOSURE_PLAN Step 2: TOOLS-5,
 * WC-2026-09-30-media-key-locked-transform). Every write of a `media[tipo]` array
 * outside the component save is a LOCKED TRANSFORM (transformStoredMediaItems):
 * the stored items are read under the row's `FOR UPDATE` lock and the caller's
 * pure function decides, from THOSE items, what to write. A door that did its
 * file work first and then wrote the array it had read before (tool_update_cache,
 * the files_info reconcile sweep, the duplicate's media refresh) silently
 * reverted anything a curator committed in between — an upload's name keys, a
 * second item. The private `writeItems` has exactly one caller, the transform
 * (write_obligations_tripwire leg B4).
 *
 * A REFRESH (`persistScannedFilesInfo`, the reconcile: files_info reflects the
 * filesystem, not user data) uses the per-key jsonb write (`writeItems`) WITHOUT a
 * Time Machine entry or the save obligations — PHP re-derives files_info by scanning
 * on every read/save, so the stored copy is a cache, not authoritative history.
 * An UPLOAD (`persistUploadedMedia`, `options.audit`) is a user edit (owner ruling
 * 2026-12-06): it writes the save path's Time Machine history (the run's undo-log
 * pair inside a run) and goes through the record chokepoint (`writeAuditedItems` →
 * persistRecordKeys: modified stamps, save event, observers). The live-scanned value the tools
 * already return to the client is unchanged; this only keeps the stored cache in
 * step. `persistScannedFilesInfo` never creates items — a component with no
 * stored media item is left untouched (nothing to refresh). Minting one is the
 * job of `persistUploadedMedia` below, reached only from an INGEST or the
 * operator's explicit sync_files reconcile; a passive scan must never do it.
 *
 * ONE EXCEPTION, and it is NOT metadata: when the DELETE that emptied the record
 * takes its LAST media file, the same locked write clears the drawing that
 * belonged to that picture (`lib_data` → null, `svg_file_data` dropped) as an
 * AUDITED save in the same transaction (the save path's history, with its
 * save-before backfill, and every save obligation — RCY-065). The layers are
 * scholarship, not a cache — hence the audit. See
 * `reconcileStoredFilesInfo` options and the SVG-envelope lifecycle policy in
 * engineering/MEDIA_SPEC.md.
 */

import { config } from '../../../config/config.ts';
import { canonicalEquals } from '../../concepts/canonical_json.ts';
import type { MediaTypeSpec } from '../../concepts/media.ts';
import type { MatrixJsonbColumn } from '../../db/matrix.ts';
import {
	absorbComponentItemIds,
	allocateComponentItemIds,
	readMatrixKeyForUpdate,
	updateMatrixKeysData,
} from '../../db/matrix_write.ts';
import {
	isInTransaction,
	MAINTENANCE_LOCK_TIMEOUT,
	sql,
	sqlStateOf,
	withTransaction,
} from '../../db/postgres.ts';
import { DedaloError } from '../../errors/dedalo_error.ts';
import {
	effectiveSaveLang,
	getMatrixTableFromTipo,
	getModelByTipo,
	getTranslatableByTipo,
} from '../../ontology/resolver.ts';
import { readKeyImage } from '../../relations/dataframe_slots.ts';
import { NOLAN } from '../../relations/main_lanes.ts';
import { currentDataLang } from '../../resolve/request_lang.ts';
import {
	beginSaveHistory,
	finishSaveHistory,
	type SaveHistory,
} from '../../section/record/bulk_capture.ts';
import { persistRecordKeys } from '../../section_record/record_write.ts';
import { type DdDate, ddDateFromMtime, type FileInfoEntry } from '../files_info.ts';
import {
	applyProvenanceRepair,
	mediaItemTargetIndex,
	type ProvenanceRepair,
	type ProvenanceTarget,
} from '../provenance_repair.ts';

const MEDIA_COLUMN: MatrixJsonbColumn = 'media';

export interface StoredMediaItem {
	id?: number;
	lang?: string | null;
	files_info?: unknown;
	[key: string]: unknown;
}

/**
 * Merge fresh files_info into the stored items whose lang matches the operated
 * identity. `lang === null` (non-translatable media) updates every item; a lang
 * updates only items with that lang (or lang-less items). Returns whether any
 * item changed so the caller can skip a no-op DB write.
 *
 * `resetDrawing` is the DELETE-TIME half of the SVG-envelope policy: the delete
 * that removed the record's LAST media file also clears the drawing that belonged
 * to that picture (`lib_data` → null, `svg_file_data` dropped). The prior drawing
 * is a Time Machine version; the caller that sets this flag must audit the clear.
 */
export function mergeFilesInfoIntoItems(
	items: readonly StoredMediaItem[],
	lang: string | null,
	freshFilesInfo: readonly FileInfoEntry[],
	resetDrawing = false,
): { items: StoredMediaItem[]; changed: boolean } {
	if (items.length === 0) return { items: [...items], changed: false };
	let changed = false;
	const updated = items.map((item) => {
		const itemLang = item.lang ?? null;
		if (lang !== null && itemLang !== null && itemLang !== lang) return item;
		changed = true;
		if (!resetDrawing) return { ...item, files_info: freshFilesInfo };
		const cleared: StoredMediaItem = { ...item, files_info: freshFilesInfo, lib_data: null };
		Reflect.deleteProperty(cleared, 'svg_file_data');
		return cleared;
	});
	return { items: updated, changed };
}

/** What a reconcile actually did to the stored value. */
export type FilesInfoReconcileAction =
	/** An existing item's files_info was refreshed. */
	| 'refreshed'
	/** The component had NO item and one was minted from the scan (repair only). */
	| 'created'
	/** Nothing to write: no item to refresh, or nothing found on disk. */
	| 'noop'
	/**
	 * The RECORD is not there — deleted mid-flight, or a section with no matrix
	 * table. Distinct from 'noop' on purpose: "nothing needed doing" and "the
	 * thing you asked about does not exist" must not report the same to an
	 * operator (S2-02 fail-loud). A 'noop' guard alone can never see this.
	 */
	| 'missing';

/**
 * What a locked transform decides for the items it was handed: the items to
 * WRITE, or a reason to write nothing — `noop` (already current) or `held` (the
 * transform refused a change it may not make here, e.g. a shrink).
 *
 * WHAT MAY RUN UNDER THE LOCK. The row lock is held while it runs, so it is
 * SYNCHRONOUS (by type; at run time a "decision" that is not an item array — a
 * promise — is refused `internal.invariant` before anything reads it
 * (assertSyncDecision), rolled back, nothing written) — no
 * await, no network, no file WRITE.
 * The ONE file work allowed is the bounded, read-only STAT of the locked items'
 * own files: repair.ts rescanMediaItems, one stat per quality × extension of each
 * item. That is deliberate — the rescan must judge the items AS THEY STAND UNDER
 * THE LOCK (their lang and scan cues: an upload that committed meanwhile renamed
 * the original), which a scan done before the lock, from a snapshot, cannot.
 * Everything slower — derivative regeneration, a copy, a move — is the half that
 * runs BEFORE the lock, keyed by identity (repair.ts regenerateMediaDerivatives).
 */
export type MediaItemsTransform = (
	locked: readonly StoredMediaItem[],
) => { write: StoredMediaItem[] } | { skip: 'noop' | 'held' };

/** What one locked transform did. */
export interface MediaItemsTransformResult {
	/**
	 * `written` — the transform's items were written; `noop`/`held` — it chose not
	 * to write (or wrote what was already there, which is a noop); `missing` — the
	 * record (or its section's table) is not there; `locked` — the row lock could
	 * not be had within the lock timeout (SQLSTATE 55P03), nothing written.
	 */
	action: 'written' | 'noop' | 'held' | 'missing' | 'locked';
	/** Rows the UPDATE touched — 1 on a write, 0 otherwise. */
	affected: number;
	/** The items as written (`written` only). */
	items?: StoredMediaItem[];
}

/**
 * How a transform's row-lock WAIT is bounded — declared by every caller:
 *  - `per-record`: a door that visits MANY records (tool_update_cache, the
 *    files_info sweep) bounds each wait itself, on whatever pool it runs — the
 *    request pool bounds no lock wait as a lock wait (DB_STATEMENT_TIMEOUT_MS,
 *    default 60000, 0 = wait forever, cancels it as a STATEMENT timeout, which
 *    no per-record outcome classifies). `SET LOCAL lock_timeout` to the
 *    maintenance bound (MAINTENANCE_LOCK_TIMEOUT) — or, under a request ceiling
 *    shorter than that, to half the ceiling, so the WAIT always ends first, as
 *    55P03 — makes one held row the `locked` outcome of that record alone.
 *  - `request`: one record a caller is waiting for (an upload, a write-back, the
 *    duplicate's refresh of its own clone) waits under the caller's own bounds.
 */
export interface MediaTransformOptions {
	lockWait: 'per-record' | 'request';
	/**
	 * Post-write hook, run INSIDE the same transaction after the row was written.
	 * The delete-time drawing reset uses it to append the cleared value to the
	 * Time Machine atomically with the media-key write. Never runs on a noop.
	 */
	onWrite?: (items: readonly StoredMediaItem[]) => Promise<void>;
	/**
	 * Record the write in the Time Machine through the SAVE PATH's history
	 * (section/record/bulk_capture.ts — the same lanes, pairs and save-before
	 * backfill as a component save): inside a run (`bulkProcessId`) the undo-log
	 * pair attributed to it, else the ordinary visible row. Owner ruling
	 * 2026-12-06: an upload's write-back is user data — a run's revert must be
	 * able to undo it (WC-2026-12-06-import-files-bulk-run addendum).
	 */
	audit?: MediaWriteAudit;
}

/** Who writes a media key, and in which run (null: none). */
export interface MediaWriteAudit {
	userId: number;
	bulkProcessId: number | null;
}

/**
 * The per-record lock-wait bound, in ms: the maintenance bound, below any
 * request ceiling (`ceiling` = the request pool's statement_timeout, 0 = none).
 */
export function perRecordLockWaitMs(ceiling: number = config.ops.dbStatementTimeoutMs): number {
	const maintenance = parseDurationMs(MAINTENANCE_LOCK_TIMEOUT);
	return ceiling > 0 ? Math.max(1, Math.min(maintenance, Math.floor(ceiling / 2))) : maintenance;
}

/** The decision a transform returned, refused unless it is a synchronous one. */
function assertSyncDecision(
	decision: ReturnType<MediaItemsTransform>,
): ReturnType<MediaItemsTransform> {
	if ('skip' in decision || Array.isArray(decision.write)) return decision;
	throw new DedaloError('internal.invariant', {
		message:
			'files_info_persist: a transform returned no synchronous decision (an async transform?)',
	});
}

function parseDurationMs(duration: string): number {
	const match = /^(\d+)(ms|s)$/.exec(duration);
	if (match === null) {
		throw new DedaloError('internal.invariant', {
			message: `files_info_persist: MAINTENANCE_LOCK_TIMEOUT '${duration}' is not an ms/s duration`,
		});
	}
	return Number(match[1]) * (match[2] === 's' ? 1000 : 1);
}

/**
 * THE LOCKED TRANSFORM — read `media[componentTipo]` under the row lock, hand it
 * to `transform`, write what it returns in the same transaction. The one door to
 * `writeItems`.
 *
 * REFUSED inside a caller's transaction: the row lock would then be held to the
 * caller's COMMIT — for a sweep, the whole run. Each call is its own short unit.
 * A lock timeout is per record (`locked`), never an escape that aborts a sweep;
 * a sweep declares `lockWait: 'per-record'` so the wait HAS a timeout on every
 * pool (MediaTransformOptions).
 */
export async function transformStoredMediaItems(
	target: { sectionTipo: string; sectionId: number; componentTipo: string; lang?: string | null },
	transform: MediaItemsTransform,
	options: MediaTransformOptions,
): Promise<MediaItemsTransformResult> {
	if (isInTransaction()) {
		throw new DedaloError('internal.invariant', {
			message: `transformStoredMediaItems: refusing to run inside a caller's transaction — the row lock on ${target.sectionTipo}/${target.sectionId} would be held to that transaction's COMMIT; call it outside one`,
			coordinates: {
				section_tipo: target.sectionTipo,
				section_id: target.sectionId,
				component_tipo: target.componentTipo,
			},
		});
	}
	const table = await getMatrixTableFromTipo(target.sectionTipo);
	if (table === null) return { action: 'missing', affected: 0 };
	try {
		return await withTransaction(async (): Promise<MediaItemsTransformResult> => {
			if (options.lockWait === 'per-record') await setPerRecordLockWait();
			const stored = await readMatrixKeyForUpdate(
				table,
				target.sectionTipo,
				target.sectionId,
				MEDIA_COLUMN,
				target.componentTipo,
			);
			if (stored === null) return { action: 'missing', affected: 0 }; // row gone
			const locked = stored as StoredMediaItem[];
			const decision = assertSyncDecision(transform(locked));
			if ('skip' in decision) return { action: decision.skip, affected: 0 };
			// "the transform wrote what was already stored" is a noop (key order ignored)
			if (canonicalEquals(decision.write, locked)) return { action: 'noop', affected: 0 };
			const write = await mintIntroducedItemIds(table, target, locked, decision.write);
			const history = await beginMediaHistory(table, target, options.audit);
			const affected =
				options.audit === undefined
					? await writeItems(table, target, write)
					: await writeAuditedItems(table, target, write, options.audit);
			if (affected === 0) return { action: 'missing', affected: 0 };
			if (history !== null) await finishSaveHistory(history, { saveTm: true, now: new Date() });
			await runPostWriteHook(options, write);
			return { action: 'written', affected, items: write };
		});
	} catch (error) {
		if (isLockTimeout(error)) return { action: 'locked', affected: 0 };
		throw error;
	}
}

/**
 * THE ITEM-ID LAW at the media door (RCX-309): an item the transform INTRODUCES —
 * an id that no locked item carries (an upload's first item of a language, a
 * reconcile creating the item of an empty key) — is numbered from the component's
 * item COUNTER (allocateComponentItemIds, the save path's door), never from the ids
 * that happen to survive: `max(stored) + 1` handed a retired id (an item deleted,
 * its frames or its Time Machine history still naming it) to new content. Where a
 * record's counter lags its data (an upload before this door, a TM restore that
 * absorbs only its after-image) the LOCKED ids are absorbed first, so the counter
 * itself rises past them and every minted id is the counter's own — never an id
 * above it that a later allocation could hand out again (the import doors' order:
 * absorb, then allocate). Items the lock already holds keep their ids.
 */
async function mintIntroducedItemIds(
	table: string,
	target: { sectionTipo: string; sectionId: number; componentTipo: string },
	locked: readonly StoredMediaItem[],
	write: readonly StoredMediaItem[],
): Promise<StoredMediaItem[]> {
	const known = new Set(locked.map((item) => item.id).filter(isItemId));
	const introduced = write.filter((item) => !(isItemId(item.id) && known.has(item.id)));
	if (introduced.length > 0) {
		await absorbComponentItemIds(
			table,
			target.sectionTipo,
			target.sectionId,
			target.componentTipo,
			locked,
		);
	}
	const ids = await allocateComponentItemIds(
		table,
		target.sectionTipo,
		target.sectionId,
		target.componentTipo,
		introduced.length,
	);
	const minted = new Map(introduced.map((item, index) => [item, ids[index] as number]));
	return write.map((item) => {
		const id = minted.get(item);
		return id === undefined ? item : { ...item, id };
	});
}

function isItemId(id: unknown): id is number {
	return typeof id === 'number' && Number.isSafeInteger(id);
}

/** The save-path history of an audited media write, opened under the row lock (null: unaudited). */
async function beginMediaHistory(
	table: string,
	target: { sectionTipo: string; sectionId: number; componentTipo: string; lang?: string | null },
	audit: MediaWriteAudit | undefined,
): Promise<SaveHistory | null> {
	if (audit === undefined) return null;
	const model = (await getModelByTipo(target.componentTipo)) ?? '';
	const translatable = await getTranslatableByTipo(target.componentTipo);
	// The door lane of the write: the item's own language for a translatable media
	// key (its lanes — registry.ts isLangSlicedKey); a write naming none (a doorless
	// audited write) files in the request's data language, as a lang-less save does.
	const lang = target.lang ?? (translatable ? currentDataLang() : NOLAN);
	const slot = { table, sectionTipo: target.sectionTipo, sectionId: target.sectionId };
	return beginSaveHistory({
		bulkProcessId: audit.bulkProcessId,
		target: slot,
		column: MEDIA_COLUMN,
		componentTipo: target.componentTipo,
		model,
		translatable,
		lang: await effectiveSaveLang(target.componentTipo, model, lang),
		requestLang: lang,
		userId: audit.userId,
		lockedImage: await readKeyImage(slot, MEDIA_COLUMN, target.componentTipo),
		callerMain: null,
	});
}

/**
 * The transform's post-write hook, run INSIDE the same transaction (a failed
 * audit row rolls the media key back with it). Absent = nothing to do.
 */
async function runPostWriteHook(
	options: MediaTransformOptions,
	items: readonly StoredMediaItem[],
): Promise<void> {
	if (options.onWrite !== undefined) await options.onWrite(items);
}

/** `SET LOCAL lock_timeout` to the per-record bound — inside the caller's own transaction. */
async function setPerRecordLockWait(): Promise<void> {
	await sql.unsafe(`SET LOCAL lock_timeout = '${perRecordLockWaitMs()}ms'`, []);
}

/**
 * THE PER-RECORD LOCK-WAIT UNIT for a sweep's row-locked work that is not a
 * media-key transform (T0-11: the PDF transcription's fill_empty save): its own
 * REQUEST-pool transaction whose lock waits are bounded by perRecordLockWaitMs —
 * the same unit transformStoredMediaItems runs in. A lock not granted in time
 * surfaces as the caller's error (isLockTimeout → `locked`), never a stalled
 * sweep. REFUSED inside a caller's transaction: the `SET LOCAL` would bind the
 * caller's whole transaction, and the row lock would be held to its COMMIT.
 */
export async function withPerRecordLockWait<T>(work: () => Promise<T>): Promise<T> {
	if (isInTransaction()) {
		throw new DedaloError('internal.invariant', {
			message:
				"withPerRecordLockWait: refusing to run inside a caller's transaction — its SET LOCAL lock_timeout would bind that transaction; call it outside one",
		});
	}
	return await withTransaction(async () => {
		await setPerRecordLockWait();
		return await work();
	});
}

/** The row lock was not granted within the wait (raw SQLSTATE 55P03, or its typed twin). */
export function isLockTimeout(error: unknown): boolean {
	if (sqlStateOf(error) === '55P03') return true;
	return error instanceof DedaloError && error.code === 'db.lock_timeout';
}

export interface FilesInfoReconcileResult {
	action: FilesInfoReconcileAction;
	/** Rows the UPDATE touched — 1 on a real write, 0 otherwise. */
	affected: number;
}

/**
 * Throw when the reconcile found no record. Shared by every caller so the five
 * media write-back sites have ONE failure posture: the tool handlers turn the
 * throw into their `fail(...)` response instead of each inventing a check (or,
 * as they did, silently reporting a write that never happened).
 */
export function assertRecordPresent(
	outcome: FilesInfoReconcileResult,
	target: { sectionTipo: string; sectionId: number },
): FilesInfoReconcileResult {
	if (outcome.action === 'missing') {
		throw new DedaloError('resource.not_found', {
			message: `media write-back: record ${target.sectionTipo}/${target.sectionId} no longer exists — nothing was written`,
			publicMessage: 'media write-back: the record no longer exists — nothing was written',
			coordinates: { section_tipo: target.sectionTipo, section_id: target.sectionId },
		});
	}
	return outcome;
}

/**
 * Reconcile a component's stored media items against a FRESH DISK SCAN — the
 * single writer for every files_info write-back (tool mutations, the AV
 * job-completion write-back, the sync_files repair).
 *
 * ONE LOCKED transaction: the stored items are re-read here under a `FOR UPDATE`
 * row lock and written in the same transaction. Callers must NOT hand in a
 * snapshot — theirs is always stale by the time the write lands (an AV
 * transcode ends minutes after its request; a tool's own persist can commit
 * between a request's read and its write), and because the write replaces the
 * WHOLE component key, a stale snapshot silently reverts whatever another
 * session committed on it.
 *
 * NEVER mints: a component with no stored item is left alone. That is the
 * passive-scan rule — a background or incidental scan must not resurrect media
 * someone removed. Minting is a DIFFERENT, deliberately differently-named entry
 * point (repairStoredFilesInfo) rather than a boolean anyone can flip on this
 * one: the two have different blast radii and should not look alike at a call
 * site.
 */
export async function reconcileStoredFilesInfo(
	input: FilesInfoReconcileInput,
	options: ReconcileOptions = {},
): Promise<FilesInfoReconcileResult> {
	return await runReconcile(input, false, options);
}

export interface FilesInfoReconcileInput {
	sectionTipo: string;
	sectionId: number;
	componentTipo: string;
	lang: string | null;
	freshFilesInfo: readonly FileInfoEntry[];
}

/**
 * The DELETE-TIME drawing reset (bug 2026-10-23, rsc29_rsc170_463941). The
 * envelope file and the drawing are one thing: when the delete removes the
 * record's LAST media file, the layers that belonged to that picture must go with
 * it, or the next upload loads the old vectors over the new image. The clear is a
 * curated-value change, so it is an AUDITED save in the same locked transaction:
 * beginSaveHistory/finishSaveHistory (a drawing with no visible history is recorded
 * BEFORE the clear) and persistRecordKeys (RCY-065).
 */
export interface ReconcileOptions {
	/** Clear `lib_data`/`svg_file_data` on the matching language item(s). */
	resetDrawing?: boolean;
	/** The acting user — the Time Machine row's author. Required with resetDrawing. */
	auditUserId?: number;
}

/**
 * The provenance repair a regenerate door resolved before the lock
 * (provenance_repair.ts), applied by the repair UNDER it — after the mint or the
 * merge, to the item of the target lang, filling only absent keys.
 */
export interface ReconcileProvenance {
	repair: ProvenanceRepair | null;
	target: ProvenanceTarget;
}

/**
 * The OPERATOR'S REPAIR — reconcile, and MINT the stored item when the component
 * has none and the scan found files.
 *
 * Exactly what PHP update_component_data_files_info (:3748) did unconditionally
 * on save: `{files_info}` from scratch, no provenance keys, when the data is
 * empty and files exist. Reachable only from tool_media_versions' explicit
 * sync_files action — an operator looking at THIS record's unsync warning. Do
 * not call it from a scan, a job, or an ingest.
 */
export async function repairStoredFilesInfo(
	input: FilesInfoReconcileInput,
	provenance: ReconcileProvenance | null = null,
): Promise<FilesInfoReconcileResult> {
	// NEVER a drawing reset: sync_files repairs a stale index, it does not delete
	// a curator's layers (see ReconcileOptions).
	return await runReconcile(input, true, {}, provenance);
}

/**
 * Resolve the drawing reset's audit identity, or null when this reconcile is not
 * a reset. Throws when a reset carries no author: the clear is a curated-value
 * change and must be audited.
 */
function drawingAuditFor(
	input: FilesInfoReconcileInput,
	options: ReconcileOptions,
): { userId: number } | null {
	if (options.resetDrawing !== true) return null;
	if (typeof options.auditUserId !== 'number') {
		throw new DedaloError('internal.invariant', {
			message:
				'reconcileStoredFilesInfo: resetDrawing requires auditUserId — the drawing clear must be audited',
			coordinates: {
				section_tipo: input.sectionTipo,
				section_id: input.sectionId,
				component_tipo: input.componentTipo,
			},
		});
	}
	return { userId: options.auditUserId };
}

async function runReconcile(
	input: FilesInfoReconcileInput,
	allowCreate: boolean,
	options: ReconcileOptions,
	provenance: ReconcileProvenance | null = null,
): Promise<FilesInfoReconcileResult> {
	const resetDrawing = options.resetDrawing === true;
	const drawingAudit = drawingAuditFor(input, options);

	let decided: FilesInfoReconcileAction = 'noop';
	const outcome = await transformStoredMediaItems(
		input,
		(items) => {
			if (items.length === 0) {
				if (!allowCreate || input.freshFilesInfo.length === 0) return { skip: 'noop' };
				decided = 'created';
				const minted = buildUploadedMediaItems({
					lang: input.lang,
					existingItems: [],
					filesInfo: input.freshFilesInfo,
					nameKeys: null, // provenance is unknown to a scan — PHP writes files_info alone
				});
				// …and then PHP's regenerate step 1 runs on the minted item too.
				return { write: withProvenance(minted, provenance).items };
			}
			const merged = mergeFilesInfoIntoItems(items, input.lang, input.freshFilesInfo, resetDrawing);
			const repaired = withProvenance(merged.items, provenance);
			if (!merged.changed && !repaired.changed) return { skip: 'noop' };
			decided = 'refreshed';
			return { write: repaired.items };
		},
		{
			lockWait: 'request',
			// THE RESET IS A USER EDIT (RCY-065): the layers are scholarship, so the clear
			// goes through the AUDITED branch — beginSaveHistory/finishSaveHistory (with the
			// save-before backfill: a drawing that has no visible history is recorded BEFORE
			// it is cleared, so it stays restorable) and persistRecordKeys (every save
			// obligation). A hand-written after-only TM row left an unversioned drawing
			// unrecoverable.
			...(drawingAudit === null
				? {}
				: { audit: { userId: drawingAudit.userId, bulkProcessId: null } }),
		},
	);
	if (outcome.action === 'missing') return { action: 'missing', affected: 0 };
	if (outcome.action === 'locked') {
		// A write-back is one record the caller is looking at: the timeout is the
		// caller's failure to report, not a silent noop.
		throw new DedaloError('db.lock_timeout', {
			message: `media write-back: the row of ${input.sectionTipo}/${input.sectionId} stayed locked past the lock timeout — nothing was written`,
			coordinates: { section_tipo: input.sectionTipo, section_id: input.sectionId },
		});
	}
	if (outcome.action !== 'written') return { action: 'noop', affected: 0 };
	return { action: decided, affected: outcome.affected };
}

/** The provenance repair on the locked items, when the door resolved one. */
function withProvenance(
	items: StoredMediaItem[],
	provenance: ReconcileProvenance | null,
): { items: StoredMediaItem[]; changed: boolean } {
	if (provenance === null) return { items, changed: false };
	return applyProvenanceRepair(items, provenance.repair, provenance.target);
}

/**
 * THE AUDITED media write (owner ruling 2026-12-06): an upload is a user edit, so it
 * carries EVERY save obligation, not only its Time Machine row — it is written
 * through the record chokepoint (`persistRecordKeys`): the dd197/dd201 modified
 * stamps in the SAME UPDATE, then afterRecordWrite (save event, security reaction,
 * RAG enqueue, the observed before/after read under the row lock this transform
 * already holds). Inside the transform's transaction, so a failed obligation rolls
 * the media key back with it. The unaudited refreshes stay on `writeItems` (a cache).
 */
async function writeAuditedItems(
	table: string,
	target: { sectionTipo: string; sectionId: number; componentTipo: string },
	items: readonly StoredMediaItem[],
	audit: MediaWriteAudit,
): Promise<number> {
	const now = new Date();
	// Every save the same way (C58, T1-14 census): the value gates see the items
	// a user upload writes, as a save would — for a media model they are the
	// identity today; the call is what keeps a future media gate from being skipped.
	const { gateComponentItems } = await import('../../section/record/write_value_gates.ts');
	const model = (await getModelByTipo(target.componentTipo)) ?? '';
	const gated = await gateComponentItems(model, target.componentTipo, items);
	await persistRecordKeys(
		{ table, sectionTipo: target.sectionTipo, sectionId: target.sectionId },
		[{ column: MEDIA_COLUMN, key: target.componentTipo, value: gated }],
		{ userId: audit.userId, now },
		{ actor: audit.userId, now },
	);
	return 1; // persistRecordKeys throws when no row was written (resource.conflict)
}

/**
 * The UNAUDITED media-key write — a files_info refresh (a cache: no Time Machine
 * row, no save obligation): `media -> <componentTipo>` = items.
 */
async function writeItems(
	table: string,
	target: { sectionTipo: string; sectionId: number; componentTipo: string },
	items: readonly StoredMediaItem[],
): Promise<number> {
	return await updateMatrixKeysData(table, target.sectionTipo, target.sectionId, [
		{ column: MEDIA_COLUMN, key: target.componentTipo, value: items },
	]);
}

/**
 * Which name-key trio an ingest stamps on the stored item, mirroring PHP
 * component_image::process_uploaded_file (:778): the tier the file actually
 * landed in decides. 'original' → original_file_name/_normalized_name/_upload_date,
 * 'modified' → the modified_* twins (the retouched tier), and null → NEITHER,
 * which is both PHP's behaviour for any other target quality and the shape
 * update_component_data_files_info (:3756) creates when it mints a data item
 * from scratch for files it found on disk.
 */
export type MediaNameKeys = 'original' | 'modified' | null;

/**
 * The name trio a given TARGET QUALITY stamps (PHP component_image::
 * process_uploaded_file :778-791 — an if/else-if over get_original_quality() /
 * get_modified_quality(), with no else). The modified tier is an IMAGE concept
 * (the retouched quality); every other type only ever stamps 'original'.
 */
export function nameKeysForQuality(
	spec: MediaTypeSpec,
	quality: string | null | undefined,
): MediaNameKeys {
	const target = quality == null || quality === '' ? spec.originalQuality : quality;
	if (target === spec.originalQuality) return 'original';
	if (spec.model === 'component_image' && target === config.media.imageQualityRetouched) {
		return 'modified';
	}
	return null;
}

/** The pure inputs of the item build (no record identity — see UploadedMediaInput). */
export interface UploadedMediaItemsInput {
	lang: string | null;
	existingItems: readonly StoredMediaItem[];
	filesInfo: readonly FileInfoEntry[];
	/** The uploaded file's own name; required unless nameKeys is null. */
	originalFileName?: string;
	/** The stored `<media identifier>.<ext>`; required unless nameKeys is null. */
	originalNormalizedName?: string;
	uploadDate?: DdDate;
	/** Defaults to 'original' — the tier every plain upload lands in. */
	nameKeys?: MediaNameKeys;
}

/**
 * The item list an upload/repair writes — the whole decision, DB-free so it can
 * be gated directly. Throws when a caller asks to stamp provenance without the
 * names: a programming error, not a data condition, and half a trio is worse
 * than none.
 */
export function buildUploadedMediaItems(input: UploadedMediaItemsInput): StoredMediaItem[] {
	const nameKeys = input.nameKeys === undefined ? 'original' : input.nameKeys;
	if (
		nameKeys !== null &&
		(input.originalFileName === undefined || input.originalNormalizedName === undefined)
	) {
		throw new Error(`persistUploadedMedia: nameKeys '${nameKeys}' requires the file names`);
	}

	// `svg_file_data` is the drawing's TEMPORAL CONTAINER (the save path turns it
	// into the envelope file — WC-2026-08-09: the disk envelope is the authority).
	// An upload writes through that save path, so a stored container left on an item
	// would re-write the envelope the ingest just re-pointed at the new raster (a
	// raster of another size drawn in the old box), and a legacy container the
	// envelope gate refuses would fail the upload after its file landed. Dropped from
	// every item, as the delete reset and the duplicate drop it (review fold
	// ab146cd5f8 S2 #1).
	const items: StoredMediaItem[] = input.existingItems.map((item) => {
		const { svg_file_data: _container, ...kept } = item as StoredMediaItem & {
			svg_file_data?: unknown;
		};
		return kept as StoredMediaItem;
	});
	// Locate the item to update: the lang-matched item (translatable) or the
	// first item (non-translatable). Create it when absent.
	const targetIndex = mediaItemTargetIndex(items, input.lang);

	const uploadDate = input.uploadDate ?? ddDateFromMtime(new Date());
	const names: Record<string, unknown> =
		nameKeys === null
			? {}
			: {
					[`${nameKeys}_file_name`]: input.originalFileName,
					[`${nameKeys}_normalized_name`]: input.originalNormalizedName,
					[`${nameKeys}_upload_date`]: uploadDate,
				};
	const applied = (base: StoredMediaItem): StoredMediaItem => ({
		...base,
		files_info: input.filesInfo,
		...names,
		lib_data: base.lib_data ?? null,
	});

	if (targetIndex >= 0) {
		items[targetIndex] = applied(items[targetIndex] as StoredMediaItem);
	} else {
		// PROVISIONAL: the DB-free answer. The door renumbers an introduced item from
		// the component's item counter (transformStoredMediaItems →
		// mintIntroducedItemIds, RCX-309); this id stands only for pure callers.
		const nextId =
			items.reduce((max, i) => (typeof i.id === 'number' && i.id > max ? i.id : max), 0) + 1;
		const fresh: StoredMediaItem = { id: nextId };
		if (input.lang !== null) fresh.lang = input.lang;
		items.push(applied(fresh));
	}
	return items;
}

export interface UploadedMediaInput extends Omit<UploadedMediaItemsInput, 'existingItems'> {
	sectionTipo: string;
	sectionId: number;
	componentTipo: string;
	/**
	 * REQUIRED (owner ruling 2026-12-06): the upload's write-back is audited — a
	 * Time Machine row, attributed to the run when it runs inside one.
	 */
	audit: MediaWriteAudit;
}

/**
 * Persist a fresh UPLOAD onto the record's stored media item (PHP
 * process_uploaded_file → component->save()): sets files_info + the name keys,
 * CREATING the item when the component had none. Without this the record
 * kept its old files_info after an upload, so the client rendered the stale
 * image (or the placeholder) instead of the newly uploaded one.
 *
 * Non-translatable media (lang null) → the single item id:1. Translatable →
 * the item for that lang, created if absent. The write is AUDITED (owner ruling
 * 2026-12-06): it records what a person uploaded — the name keys and the item it
 * may create — so it writes the save path's Time Machine history (`input.audit`),
 * the run's undo-log pair inside a run: a run's revert undoes it, and the record
 * the run bore is no longer held by an unattributed media value. The metadata
 * refreshes (persistScannedFilesInfo, the reconcile) stay unaudited caches.
 *
 * The existing items are RE-READ here under the row lock, never taken from the
 * caller: an ingest's snapshot predates its own derivative generation, and a
 * second upload (or an AV job's write-back) can commit on the same key while
 * the first is still building files — and this write replaces the whole key.
 *
 * `nameKeys: null` writes files_info alone — the file did not land in a tier
 * whose provenance the component records (see MediaNameKeys).
 *
 * THROWS when the write touched no row — no matrix table, or the record was
 * deleted mid-flight. The file is already on disk at that point, so answering
 * the operator "uploaded" would leave exactly the silent-loss state the
 * sync_files repair exists to clean up. The tool handlers turn the throw into
 * their `fail(...)` response (S2-02 fail-loud).
 */
/**
 * The language an upload writes: its own, or — a TRANSLATABLE key's upload that
 * names none — the request's data language, for the item's tag AND its history
 * lane alike (beginMediaHistory), so the row of lane L always holds L's item
 * (WC-2026-12-06-translatable-media-lanes). A non-translatable key keeps null.
 */
async function uploadLang(input: UploadedMediaInput): Promise<string | null> {
	if (input.lang != null) return input.lang;
	return (await getTranslatableByTipo(input.componentTipo)) ? currentDataLang() : null;
}

export async function persistUploadedMedia(raw: UploadedMediaInput): Promise<void> {
	const input = { ...raw, lang: await uploadLang(raw) };
	const outcome = await transformStoredMediaItems(
		input,
		(stored) => ({ write: buildUploadedMediaItems({ ...input, existingItems: stored }) }),
		{ lockWait: 'request', audit: input.audit },
	);
	if (outcome.action === 'locked') {
		throw new DedaloError('db.lock_timeout', {
			message: `media upload: the row of ${input.sectionTipo}/${input.sectionId} stayed locked past the lock timeout — the file is on disk but nothing was recorded`,
			coordinates: { section_tipo: input.sectionTipo, section_id: input.sectionId },
		});
	}
	// `noop` — the upload's items are already exactly what is stored (a re-run
	// of the same persist): recorded, nothing to write.
	const affected = outcome.action === 'written' || outcome.action === 'noop' ? 1 : 0;
	if (affected === 0) {
		throw new DedaloError('resource.not_found', {
			message: `media upload: record ${input.sectionTipo}/${input.sectionId} no longer exists — the file is on disk but nothing was recorded`,
			publicMessage:
				'media upload: the record no longer exists — the file is on disk but nothing was recorded',
			coordinates: { section_tipo: input.sectionTipo, section_id: input.sectionId },
		});
	}
}
