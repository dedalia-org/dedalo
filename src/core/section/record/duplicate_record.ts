/**
 * Section record duplication (PHP dd_core_api::duplicate →
 * section_record::duplicate).
 *
 * A duplicate is a NEW record (fresh counter-allocated section_id, fresh audit
 * metadata) carrying a copy of the source's component data. Empirically
 * verified against live PHP (test2 fixtures):
 * - `data` column: fresh metadata, NOT copied (build_metadata);
 * - copied columns: every jsonb column except data/meta/relation_search, with
 *   the audit component tipos (dd197/dd199/dd200/dd201) dropped — they get
 *   fresh stamps instead — and covered-observer mirror slots dropped too
 *   (derived state: an inverse mirror is empty by construction on a fresh
 *   record, a copy-law slot is recomputed from the copied data after the
 *   insert — see copyColumnKeys and isCoveredObserverTipo); a component whose
 *   stored value is not a list of items is left out too, and logged;
 * - audit stamps: created dd200/dd199 AND modified dd197/dd201 all point at the
 *   duplicating user "now" (the per-component re-save loop stamps modification
 *   data on top of the creation stamps);
 * - `meta`: [{count: maxItemId}] per COPIED component tipo (the re-save loop's
 *   counter shape — array-wrapped, PHP canonical);
 * - Time Machine: one audit row per copied component tipo with the DATA-LANG
 *   slice of the copied value (nolan slice for non-translatable components);
 * - post-write obligations: declared ONCE, LAST, through the write chokepoint's
 *   own hook (afterRecordWrite — save event, security reaction, RAG index
 *   event; this writer bypasses record_write.ts, so it declares the same
 *   obligations for itself rather than remembering them one by one — a
 *   duplicated dd1324 row clones a tool's name + active flag into the registry,
 *   and a duplicate is born carrying the FULL content of its source, so it must
 *   reach the vector store like any other record, P1-8 / DATA-18) — and the
 *   observer cascade: the hook declares the clone's BIRTH to the obligation
 *   ledger (section_record/obligation_ledger.ts), so every target the copied
 *   relation locators point at recomputes its mirror (the clone is a new
 *   referencer of each); then ONE
 *   'NEW' activity row (P1-8 / DATA-19 — the closed WHAT vocabulary has no
 *   DUPLICATE code; PHP logged per-component SAVE rows from the re-save loop,
 *   this engine logs the record's birth with `source_section_id` —
 *   engineering/wire_contract/WC-2026-09-03-duplicate-record-new-activity-row.md
 *   records the divergence from the oracle's per-component shape). Gated by
 *   test/unit/tools_cache_invalidation.test.ts +
 *   test/unit/write_obligations_{tripwire,native}.test.ts.
 *
 * Media-file duplication (engineering/MEDIA_SPEC.md Phase B; CLOSURE_PLAN Step 2
 * CORE-5, WC-2026-09-30-media-key-locked-transform): the clone NEVER stores the
 * source's index. Its media items are inserted with `files_info: []`, no
 * `svg_file_data` and an emptied `lib_data` raster href (the vector editor's
 * layer-0 `<image>`; an external item keeps its URL entries), so neither the
 * committed row nor its history can name the SOURCE record's files, even if the
 * process dies right after the insert. The files are then copied through the
 * record-scoped walk (media/file_ops.ts duplicateSectionMediaFiles — the
 * `additional_path` bucket of THIS record honoured); a component_image's SVG
 * envelope is rebuilt for the clone, layers kept and its raster href repointed
 * (media/svg_overlay.ts duplicateSvgEnvelope — T1-22 / OX3,
 * WC-2026-11-12-duplicate-image-svg-envelope), its `lib_data` raster href
 * likewise (withRasterHref), and the clone's index is re-scanned AT THE CLONE'S
 * IDENTITY through the one locked media-key writer (files_info_persist.ts
 * transformStoredMediaItems), always, even after a failed copy; the written
 * items feed the history rows. A copy that is not complete — a refused bucket,
 * a failed copy, fewer files copied than the source's index claimed — is a
 * VERDICT, never a throw (the row is already committed): logged as
 * `media.operation_failed`, counted (`duplicate_media_incomplete`), and returned
 * by duplicateSectionRecordWithVerdict. LEDGERED: media derivative
 * REGENERATION (we copy existing derivatives, not rebuild them).
 *
 * Dataframe frame targets are RE-MINTED, never shared
 * (WC-2026-08-27-duplicate-reminted-dataframe-targets, closing DATA-05): a
 * dd490 pairing locator OWNS the record it addresses — the frame's fields
 * live there — so copying it verbatim (what PHP does, and what this file did)
 * left ONE frame target pointed at by two main items on two records, and a
 * curator correcting the copy's frame silently rewrote the original's. See
 * remintDataframeTargets: every frame target is deep-copied through this same
 * writer and the copied locator re-pointed, or the duplicate is REFUSED. There
 * is no third option: a duplicate that shares some frames is corruption that
 * nothing detects. NARROWED to frames that name a Dedalo record address: an
 * external remote id or an absent one owns nothing, so it is copied verbatim
 * exactly as before (frameTargetAddress).
 *
 * Re-minting MINTS RECORDS IN A SECTION THE CALLER NEVER NAMED, so this writer
 * re-asks the write grant (level 2) on every frame target's section for the
 * duplicating user — the doors above gate the HOST section alone, and nothing
 * in a duplicate request mentions the target section at all. See
 * assertFrameTargetDuplicable.
 *
 * NOT ATOMIC, AND SAID OUT LOUD (2026-08-28, CLI-01 / P0-10). This writer opens
 * NO transaction around the whole. The clone COMMITS at step 4 (the insert and
 * the clone's parent-link cycle check, ONT-5, in one short transaction of their
 * own — nothing else is in it), and steps 3b, 4b, 5 and 6 — frame-target
 * re-minting, media file copies (never a throw: a verdict), the two Time Machine
 * rows per component, and afterRecordWrite with the observer cascade it carries —
 * run outside any transaction, before and after that commit. Consequences a
 * caller must know:
 *
 *   - A THROW HERE DOES NOT MEAN NOTHING HAPPENED. A failure at step 5 leaves a
 *     committed duplicate with no history; a failure at step 6 leaves one whose
 *     targets' observer mirrors do not know about it. This is precisely why the
 *     idempotency gate (api/dispatch.ts, Gate 4) refuses to re-execute after a
 *     thrown handler and answers `idempotency.outcome_unknown` instead: freeing
 *     the key would let the transport's automatic resend mint a SECOND clone of
 *     a heritage record.
 *
 * WHY IT IS NOT SIMPLY WRAPPED IN withTransaction, verified rather than assumed
 * — a naive wrap would introduce a WORSE defect than the one it closes:
 *
 *   1. THE COUNTER ROLLS BACK, THE FILES DO NOT. The id comes from a ROW in
 *      `matrix_counter` (matrix_write.ts: `ON CONFLICT (tipo) DO UPDATE SET
 *      value = value + 1`), not from a sequence — so a ROLLBACK returns the
 *      counter to its previous value and the NEXT duplicate is handed the SAME
 *      section_id. Media file names embed that id
 *      (media/path.ts: `{component_tipo}_{section_tipo}_{section_id}`), and a
 *      filesystem copy is not transactional, so the rolled-back attempt's files
 *      would be ADOPTED by the next record to receive that id: a photograph
 *      silently attached to the wrong object, which nothing detects.
 *   2. THE MEDIA WRITE-BACK IS A LOCKED TRANSFORM of its own (one short
 *      transaction per component — files_info_persist.ts refuses to run inside a
 *      caller's), and the observer cascade drains after COMMIT through the
 *      obligation ledger either way — neither can simply ride one outer
 *      transaction.
 *
 * The structurally correct form is therefore not "add withTransaction" but a
 * SPLIT: a transaction covering step 3b's re-mints + the insert + the Time
 * Machine rows, with the media copies and afterRecordWrite moved strictly AFTER
 * the commit (so a rollback can never leave a file addressed by a reusable id). That is a restructure of the engine's most
 * delicate write path and belongs with its own gate, in its own change — it must
 * not ride along inside an idempotency fix, and it does not remove the need for
 * the ambiguous-outcome rule, which stands as long as ANY committed work can be
 * followed by a throw.
 */

import { config } from '../../../config/config.ts';
import { incrementCounter } from '../../api/counter_store.ts';
import { isJsonObject } from '../../concepts/guards.ts';
import { isMediaModel, type MediaTypeSpec, mediaTypeOf } from '../../concepts/media.ts';
import { isConsultationOnlySection, TM_NOTES_SECTION_TIPO } from '../../concepts/section.ts';
import { isConvertibleSectionIdString, isSectionId } from '../../concepts/section_id.ts';
import { isDataframeEntry } from '../../concepts/subdatum.ts';
import { MATRIX_JSONB_COLUMNS, type MatrixJsonbColumn, readMatrixRecord } from '../../db/matrix.ts';
import { insertMatrixRecordWithCounter, type MatrixWriteValues } from '../../db/matrix_write.ts';
import { withTransaction } from '../../db/postgres.ts';
import { DedaloError } from '../../errors/dedalo_error.ts';
import { logError } from '../../errors/log.ts';
import { type AvRecordHold, holdRecordAvComponents } from '../../media/av_component_claim.ts';
import { type ComponentMediaCopy, duplicateSectionMediaFiles } from '../../media/file_ops.ts';
import { resolveMediaPathOptions } from '../../media/ontology_path.ts';
import type { MediaPathOptions } from '../../media/path.ts';
import { type ClearedStem, stripImageIdSiblings } from '../../media/stem_rules.ts';
import { defaultRasterUrl, duplicateSvgEnvelope, svgFileDataOf } from '../../media/svg_overlay.ts';
import type { StoredMediaItem } from '../../media/tools/files_info_persist.ts';
import { getMatrixTableFromTipo, getModelByTipo } from '../../ontology/resolver.ts';
import {
	historyStamp,
	type LaneIdentity,
	mainIdentity,
	mainStorage,
	recordMainBackfill,
	recordMainHistory,
	slotsFromBag,
} from '../../relations/dataframe_slots.ts';
import { NOLAN } from '../../relations/main_lanes.ts';
import { assertParentLinkKeysAcyclic, type ParentKeyWrite } from '../../relations/parent.ts';
import { assertBornRelationKeysAllowed } from '../../relations/restored_relation_rule.ts';
import { currentDataLang } from '../../resolve/request_lang.ts';
import {
	afterRecordWrite,
	assertBirthLocatorTargetsLive,
	dropCoveredObserverUnits,
	ownDataCoveredSlots,
	prepareBirthColumns,
} from '../../section_record/record_write.ts';
import type { Principal } from '../../security/permissions.ts';
import { currentRequestContext } from '../../security/request_context.ts';
import { assertSectionInWriteScope } from '../../security/write_section_scope.ts';
import {
	auditDateItem,
	auditUserLocator,
	buildRecordMetadata,
	CREATED_BY_USER,
	CREATED_DATE,
	MODIFIED_BY_USER,
	MODIFIED_DATE,
} from './create_record.ts';

/** Audit tipos never copied from the source (they get fresh stamps). */
const AUDIT_TIPOS: ReadonlySet<string> = new Set([
	CREATED_BY_USER,
	CREATED_DATE,
	MODIFIED_BY_USER,
	MODIFIED_DATE,
]);

/** The clone's relation bag as one key write per key (the cycle check reads the parent keys). */
function relationKeyWrites(relation: unknown): ParentKeyWrite[] {
	if (relation === null || typeof relation !== 'object' || Array.isArray(relation)) return [];
	return Object.entries(relation as Record<string, unknown>).map(([key, value]) => ({
		column: 'relation',
		key,
		value,
	}));
}

/** The users section (DEDALO_SECTION_USERS_TIPO). */
const USERS_SECTION_TIPO = 'dd128';

/**
 * The components that ARE one account's login identity: dd132 username, dd133
 * password hash, dd134 recovery email. Each names ONE person — login resolves
 * the username to exactly one record, password recovery the username or email
 * to exactly one — so a clone carrying them would make the name ambiguous (and
 * a deactivated source's name answerable by its active clone). The clone is a
 * template: an administrator gives it its own identity.
 */
const ACCOUNT_IDENTITY_TIPOS: readonly string[] = ['dd132', 'dd133', 'dd134'];

/** Step 1d's set: a USER's login identity components (dd128 only). */
function accountIdentityTipos(sectionTipo: string): ReadonlySet<string> {
	return new Set(sectionTipo === USERS_SECTION_TIPO ? ACCOUNT_IDENTITY_TIPOS : []);
}

/**
 * Step 1e. THE CLONE WRITES ONLY WHAT ITS AUTHOR MAY WRITE (RCX-154,
 * WC-2026-11-30-duplicate-writable-only). A duplicate is a write of every
 * component it copies, so each copied component needs what a save of it needs:
 * level 2 on the (section, component) pair for the duplicating user. The door
 * asked only the section level — a user manager with read on dd244/dd1725 cloned
 * a global admin and got an admin account with the admin's profile. A
 * component the user cannot write is NOT copied (with the frames that pair to
 * it, its media claim and its counter); the clone is a template the user
 * completes within their own grants. Logged, never silent.
 */
async function unwritableCopiedTipos(
	sectionTipo: string,
	userId: number,
	copied: readonly CopiedComponent[],
): Promise<Set<string>> {
	const { getPermissions, isFixedDataframeSlot, resolvePrincipal } = await import(
		'../../security/permissions.ts'
	);
	const principal = await resolvePrincipal(userId);
	const withheld = new Set<string>();
	const judged = new Set<string>();
	const judge = async (tipo: string): Promise<void> => {
		if (judged.has(tipo)) return;
		judged.add(tipo);
		if ((await getPermissions(principal, sectionTipo, tipo)) < 2) withheld.add(tipo);
	};
	for (const component of copied) {
		// A FIXED dataframe slot (dd560) is shared, never a child of the section:
		// no profile names (section, dd560), so its own level is 0 for everyone but
		// root. It is judged by its MAINS (T0-4) — EVERY main its frames name, copied
		// or not (W5 review 3 #3: an orphan frame whose main has no copied value was
		// never judged, so a clone carried frames of a main its author may not
		// write). A withheld main's frames go (dropOrphanedFrames); a written
		// main's are kept.
		if (isFixedDataframeSlot(component.tipo)) {
			for (const item of component.items) {
				if (hasNamedMain(item)) await judge(item.main_component_tipo);
			}
			continue;
		}
		await judge(component.tipo);
	}
	return withheld;
}

/**
 * Step 1e, the frames no main can vouch for (W5 review 4 #7). A FIXED-slot
 * (dd560) frame is judged by the main it names (unwritableCopiedTipos); one with
 * no string `main_component_tipo` names none, so nothing can grant it — it is
 * NOT copied (fail closed), and logged.
 */
async function dropUnpairedFixedFrames(
	label: string,
	values: Partial<Record<MatrixJsonbColumn, unknown>>,
	copied: CopiedComponent[],
): Promise<void> {
	// no relation column: no frame, and no copied relation component to follow
	const relation = (values.relation ?? {}) as Record<string, unknown>;
	const { isFixedDataframeSlot } = await import('../../security/permissions.ts');
	for (const [tipo, items] of Object.entries(relation)) {
		if (isFixedDataframeSlot(tipo)) thinUnpairedFrames(relation, tipo, items, label);
	}
	followRelationDrop(copied, relation);
}

/** One fixed slot: keep its frames that name a main; an emptied slot goes. */
function thinUnpairedFrames(
	relation: Record<string, unknown>,
	tipo: string,
	items: unknown,
	label: string,
): void {
	if (!Array.isArray(items)) return;
	const kept = items.filter(hasNamedMain);
	if (kept.length === items.length) return;
	console.info(
		`[duplicate_record] the clone of ${label} does not carry ${items.length - kept.length} '${tipo}' frame(s) naming no main component: no grant can vouch for them`,
	);
	if (kept.length === 0) delete relation[tipo];
	else relation[tipo] = kept;
}

/** Does a frame name its main by a non-empty string tipo? */
function hasNamedMain(item: unknown): item is { main_component_tipo: string } {
	const main = (item as { main_component_tipo?: unknown } | null)?.main_component_tipo;
	return typeof main === 'string' && main !== '';
}

/**
 * Drop `tipos` from every copied column, every frame that pairs to one of them
 * (`main_component_tipo`), the copied list and the media claims (no history
 * row, no touched key). Their inherited meta counters go in step 3a
 * ({@link dropComponentMeta}).
 */
function dropCopiedComponents(
	tipos: ReadonlySet<string>,
	values: Partial<Record<MatrixJsonbColumn, unknown>>,
	copied: CopiedComponent[],
	claimed: Map<string, number>,
): void {
	if (tipos.size === 0) return;
	dropKeysFromColumns(tipos, values);
	for (const tipo of tipos) claimed.delete(tipo);
	const kept = copied.filter((component) => !tipos.has(component.tipo));
	copied.splice(0, copied.length, ...kept);
	const relation = values.relation as Record<string, unknown> | null | undefined;
	if (relation === undefined || relation === null) return;
	dropOrphanedFrames(relation, tipos);
	followRelationDrop(copied, relation);
}

/**
 * A clone whose PROJECT FILTER was withheld (step 1e: its author may not write
 * component_filter) is born with the projects a new record of that author gets
 * (record_defaults.ts resolveDefaultFilterData; RDA-041). Left empty, the clone
 * was outside every non-admin's scope: its own author could not open or delete
 * it. The engine's birth default, never the source's projects and never a value
 * the author chose, so it needs no level on the component, as in a create.
 */
async function seedWithheldProjectFilter(
	sectionTipo: string,
	userId: number,
	withheld: ReadonlySet<string>,
	values: Partial<Record<MatrixJsonbColumn, unknown>>,
): Promise<void> {
	const { getSectionDefaultsSpec, resolveDefaultFilterData } = await import('./record_defaults.ts');
	const { filterTipo, filterColumn } = await getSectionDefaultsSpec(sectionTipo);
	if (filterTipo === null || !withheld.has(filterTipo)) return;
	const projects = await resolveDefaultFilterData(userId, filterTipo);
	const put = (column: MatrixJsonbColumn, value: unknown): void => {
		values[column] = { ...(values[column] as Record<string, unknown> | null), [filterTipo]: value };
	};
	put(filterColumn, projects);
	put('meta', [{ count: projects.length }]);
}

/** Delete `tipos` from every jsonb column object of `values`. */
function dropKeysFromColumns(
	tipos: ReadonlySet<string>,
	values: Partial<Record<MatrixJsonbColumn, unknown>>,
): void {
	for (const columnData of Object.values(values)) {
		if (columnData === null || typeof columnData !== 'object') continue;
		for (const tipo of tipos) delete (columnData as Record<string, unknown>)[tipo];
	}
}

/** Remove the frames whose main is a dropped component; an emptied slot goes. */
function dropOrphanedFrames(relation: Record<string, unknown>, mains: ReadonlySet<string>): void {
	for (const [tipo, items] of Object.entries(relation)) {
		if (!Array.isArray(items)) continue;
		const kept = items.filter(
			(item) =>
				!mains.has(String((item as { main_component_tipo?: unknown } | null)?.main_component_tipo)),
		);
		if (kept.length === items.length) continue;
		if (kept.length === 0) delete relation[tipo];
		else relation[tipo] = kept;
	}
}

/**
 * Step 3a. The meta half of steps 1d/1e: copyMetaAndIndexBase starts the
 * clone's meta from the SOURCE's whole meta column, so a dropped component's
 * item counter would survive on a clone holding none of its values. Run after
 * step 3 (meta is built there); `values.meta` is that fresh object.
 */
function dropComponentMeta(
	tipos: ReadonlySet<string>,
	values: Partial<Record<MatrixJsonbColumn, unknown>>,
): void {
	const meta = values.meta as Record<string, unknown> | undefined;
	if (meta === undefined || meta === null || tipos.size === 0) return;
	for (const tipo of tipos) delete meta[tipo];
	if (Object.keys(meta).length === 0) Reflect.deleteProperty(values, 'meta');
}

/** Columns whose content is NOT copied wholesale (rebuilt or system-managed). */
const SKIP_COPY_COLUMNS: ReadonlySet<string> = new Set(['data', 'meta', 'relation_search']);

/** One copied component slice: its column, tipo, and item array. */
export interface CopiedComponent {
	column: MatrixJsonbColumn;
	tipo: string;
	items: { id?: number; lang?: string }[];
}

/**
 * ONE media component's duplicate VERDICT (CORE-5): what the source's index
 * claimed, what was copied, and — when the clone's media is not a complete
 * copy — where it stopped. Never a throw: the clone is already committed.
 */
export interface MediaCopyVerdict {
	/**
	 * The CLONE record holding the component. A duplicate re-mints its dataframe
	 * frame targets through this same door, and their verdicts ride the one list
	 * the caller reads — a tipo alone cannot say which record it belongs to.
	 */
	sectionTipo: string;
	sectionId: number;
	tipo: string;
	/** Existing (non-external) files the SOURCE's stored index claimed. */
	sourceFiles: number;
	/** Files copied to the clone. */
	copiedFiles: number;
	/** The clone's media is not a complete copy (see `stage`). */
	incomplete: boolean;
	/**
	 * Where it stopped: `no_media_root` (no media root to copy under), `copy`
	 * (the walk or a file copy failed), `rescan` (the clone's index could not be
	 * re-scanned), `missing` / `locked` (the clone's row, at the write-back),
	 * `envelope` (a component_image's SVG envelope could not be rebuilt for the
	 * clone — e.g. the source's drawing was refused by the envelope write door),
	 * `count` (fewer files copied than the source claimed or held). Precedence:
	 * copy > rescan|missing|locked > envelope > count.
	 */
	stage?: 'no_media_root' | 'copy' | 'rescan' | 'missing' | 'locked' | 'envelope' | 'count';
	/**
	 * The `properties.image_id` sibling the duplicate CLEARED on the clone so this
	 * image's files are named by the clone's identifier, not the source's stem
	 * (T1-10 OD-1 ruled b; stem_rules.ts stripImageIdSiblings). Absent when the
	 * image declares no sibling or the source's was empty.
	 */
	clearedStemSibling?: string;
}

/** Why a component stopped — for the LOG line only, never a verdict field (SEC-18). */
interface IncompleteDetail {
	/** The copy walk's per-component report (media/file_ops.ts). */
	copyReport?: string;
	/** The failure the rescan threw. */
	cause?: unknown;
}

/** Options of the verdict-bearing door (duplicateSectionRecordWithVerdict). */
export interface DuplicateMediaOptions {
	/**
	 * The media root to copy under: a path (a marked scratch root) instead of the
	 * configured one; `null` = NO media root (nothing can be copied — every
	 * component whose source claimed files is a `no_media_root` verdict); absent
	 * = the configured root (config.media.rootPath, itself null when unset).
	 */
	mediaRoot?: string | null;
	/** Out-parameter: every media component's verdict is appended here. */
	verdicts?: MediaCopyVerdict[];
	/**
	 * INTERNAL, like `remintChain`: the media holds of the duplication under way, by record
	 * (every source of the re-mint tree, every clone). The outermost call owns and releases them.
	 */
	holds?: MediaHolds;
}

/** The records whose media one duplication holds, keyed by {@link recordKey}. */
type MediaHolds = Map<string, AvRecordHold>;

/**
 * HOLD one record's media components for the duplication, or refuse it with
 * `media.build_running` (409, "wait until it finishes and try again" — the answer the delete
 * door gives) — asked for every source before anything is inserted, and for the clone inside
 * its birth transaction, so a busy file means no clone rather than a clone without its files
 * (owner decision 2026-12-23). Nobody can address the clone before its birth commits, so only a
 * leftover lock refuses it, and that takes the row back. Held until the duplicate ends: no upload or build can start on
 * them between this answer and the copy. A record this duplication already holds is not asked
 * twice. The code's `retryable` flag stays false on purpose: the client resends a retryable
 * answer by itself under the same idempotency key, and the ledger would answer that resend
 * `idempotency.outcome_unknown` in place of the reason.
 */
async function holdMedia(
	holds: MediaHolds,
	sectionTipo: string,
	sectionId: number,
	mediaColumn: unknown,
): Promise<void> {
	const key = recordKey(sectionTipo, sectionId);
	if (holds.has(key)) return;
	holds.set(key, await holdRecordAvComponents(sectionTipo, sectionId, mediaColumn));
}

/**
 * The holds of the duplication under way, or new ones, which the calling function then owns:
 * `using` releases them whatever way it ends.
 */
function mediaHoldsOf(options: DuplicateMediaOptions): { holds: MediaHolds } & Disposable {
	const holds: MediaHolds = options.holds ?? new Map();
	const owned = options.holds === undefined;
	return {
		holds,
		[Symbol.dispose]: () => {
			if (owned) for (const hold of holds.values()) hold.release();
		},
	};
}

/** {@link holdMedia} for a record about to be copied: the read the copy makes comes after it. */
async function holdSourceMedia(
	holds: MediaHolds,
	sectionTipo: string,
	sectionId: number,
): Promise<void> {
	const { source } = await readDuplicableSource(sectionTipo, sectionId);
	await holdMedia(holds, sectionTipo, sectionId, source.columns.media);
}

/**
 * Duplicate one section record. Returns the new section_id. `now` is
 * injectable for deterministic tests.
 *
 * `remintChain` is INTERNAL: the ancestry of records this duplication is
 * already copying, so the frame-target re-mint (which re-enters this same
 * function) refuses a cycle instead of recursing forever. NO caller outside
 * this file passes it (census 2026-08-27: dd_core_api, the MCP field writer
 * and every gate hand over three arguments). Deleting the guard is not a
 * refactor but an unbounded recursion — gated by the CYCLE test in
 * test/unit/duplicate_record_dataframe_native.test.ts, which does not
 * terminate without it.
 */
export async function duplicateSectionRecord(
	sectionTipo: string,
	sourceSectionId: number,
	userId: number,
	now: Date = new Date(),
	remintChain: ReadonlySet<string> = new Set(),
	mediaOptions: DuplicateMediaOptions = {},
): Promise<number> {
	// 0. The source's media, held before the row the copy starts from is read (mediaHoldsOf).
	using held = mediaHoldsOf(mediaOptions);
	await holdSourceMedia(held.holds, sectionTipo, sourceSectionId);
	const { table, source, values, copied, claimed, clearedStems } = await prepareDuplicate(
		sectionTipo,
		sourceSectionId,
		userId,
		now,
	);

	// 3b. Dataframe frame targets: RE-MINT or REFUSE, before the duplicate
	//     exists. Runs AFTER relation_search is attached so the census covers
	//     every copied column, and BEFORE the insert so no row can ever be
	//     stored sharing a frame target — not even for the width of a
	//     transaction we do not hold (see remintDataframeTargets).
	await remintDataframeTargets(values, sectionTipo, sourceSectionId, userId, now, remintChain, {
		...mediaOptions,
		holds: held.holds,
	});

	// 4. Insert the new record (counter-allocated id), its columns first put
	//    through the chokepoint's BIRTH step (record_write.ts prepareBirthColumns
	//    — the one law every record birth stores by): no covered observer slot,
	//    the `_hi` index derived from the relation as copied and re-minted.
	//    The insert and the clone's PARENT-LINK CYCLE CHECK share ONE short
	//    transaction (ONT-5, WC-2026-10-11-parent-link-cycle-every-door): the
	//    clone copies the source's component_relation_parent key, and a STALE
	//    link naming the id the counter mints here closes a loop through the
	//    clone — knowable only once the id exists. A refusal (`tree.cycle`)
	//    rolls back the row AND the counter; nothing addressed by that id
	//    exists yet (media and history follow the commit), so a reused id
	//    adopts nothing. Step 3b's re-minted frame targets are already
	//    committed and stay, unreferenced — as after any failure at this step.
	//    The clone's COPY-LAW slots (stripped in step 1) are recomputed from its
	//    copied data after the insert — by declaration, not only the slots the
	//    source stored (a source whose mirror was never computed stores none):
	//    the birth's selfRecompute, never declared as edges.
	const pinned = [
		...new Set([
			...(await prepareBirthColumns(values)),
			...(await ownDataCoveredSlots(sectionTipo)),
		]),
	];
	//    THE LOCATOR-TARGET LAW on the birth (record_write.ts §3h,
	//    assertBirthLocatorTargetsLive — owner ruling 2026-11-13 C28 a): every
	//    locator the clone copied is an ADDED link, its target locked FOR KEY
	//    SHARE to COMMIT inside this same transaction; a target DELETED meanwhile
	//    (or a legacy locator to a deleted record on the source) REFUSES the
	//    duplicate — `relation.target_deleted`, the row and the counter rolled
	//    back, nothing addressed by the id exists.
	const newSectionId = await withTransaction(async () => {
		const id = await insertMatrixRecordWithCounter(table, sectionTipo, values);
		await assertBirthLocatorTargetsLive(
			{ table, sectionTipo, sectionId: id },
			values,
			'duplicateSectionRecord',
		);
		await assertParentLinkKeysAcyclic(
			{ table, sectionTipo, sectionId: id },
			relationKeyWrites(values.relation),
			'birth',
		);
		await holdMedia(held.holds, sectionTipo, id, values.media);
		return id;
	});

	// 4b. Media files: copy every quality/ext file to the new id (PHP
	//     duplicate_component_media_files), then re-index the clone AT ITS OWN
	//     IDENTITY through the locked media-key writer — the written items replace
	//     the copied ones in `values`/`copied`, so the history rows below record the
	//     CLONE's paths. Every incompleteness is a verdict (see the header).
	const verdicts = await duplicateRecordMedia({
		sectionTipo,
		sourceSectionId,
		newSectionId,
		sourceColumns: source.columns as Record<string, unknown>,
		values,
		copied,
		claimed,
		mediaRoot: mediaOptions.mediaRoot,
		clearedStems,
		holds: held.holds,
	});
	mediaOptions.verdicts?.push(...verdicts);

	// 5. Time Machine: TWO rows per copied MAIN component (recordDuplicateHistory).
	await recordDuplicateHistory(
		{ table, sectionTipo, sectionId: newSectionId },
		copied,
		values.relation,
		{ userId, now },
	);

	// 6. The post-write obligations: this writer inserts through matrix_write
	//    DIRECTLY, so it never passes the record_write.ts chokepoint that fires
	//    for every other write — it declares the chokepoint's obligations for
	//    itself through the chokepoint's OWN hook (PHP duplicate() closes with
	//    $new_section_record->save(), which calls save_event AND enqueues the
	//    record for indexing). ONE fire, LAST: the caches must be dropped after
	//    the copy and the media refresh have landed, or a concurrent read
	//    repopulates them with a half-built duplicate. The hook also declares the
	//    clone's BIRTH to the observer ledger (the 2026-07-24 cascade, since
	//    Step 2 the chokepoint's): the clone is a NEW referencer of every target
	//    its copied relation locators point at, so those targets' mirrors (the
	//    hierarchy93 family) recompute — inline here (no transaction), or after
	//    a wrapping caller's COMMIT. The copy's OWN mirror slots were never
	//    copied (step 1): an inverse mirror is empty by construction, a
	//    copy-law slot recomputes from the copied data as the birth's
	//    selfRecompute (`pinned`, step 4).
	//    Load-bearing for dd1324/dd996/dd234, where the duplicate clones a
	//    tool's name AND active flag into the registry: without this the tool
	//    is wrong in every user's menu until restart (no TTL since the
	//    cutover). The touched keys are every copied component tipo — a
	//    duplicated dd128 record carries its source's dd131 (never its
	//    dd132/dd133/dd134 — step 1d), and the
	//    security reaction judges them exactly as it would a save. Not
	//    tx-wrapped here, and every obligation self-defers if a caller wraps us
	//    in one.
	await afterRecordWrite(
		{ table, sectionTipo, sectionId: newSectionId },
		{
			door: 'duplicateSectionRecord',
			touchedKeys: copied.map((component) => component.tipo),
			rag: 'index',
			observed: { kind: 'birth', columns: values, selfRecompute: pinned, actor: userId, now },
		},
	);

	// 7. Activity audit — ONE 'NEW' row for the record's birth (see header).
	//    Host from the request scope when there is one, PHP's 'unknown' for
	//    CLI/scripts; never fails the duplicate (logActivity swallows).
	{
		const { logActivity, hostFromClientIp } = await import('../../api/handlers/activity_log.ts');
		await logActivity(
			{
				what: 'NEW',
				tipo: sectionTipo,
				userId,
				host: hostFromClientIp(currentRequestContext()?.clientIp),
				data: {
					msg: 'Duplicated section record',
					section_id: newSectionId,
					source_section_id: sourceSectionId,
					section_tipo: sectionTipo,
					tipo: sectionTipo,
					table,
				},
			},
			now,
		);
	}

	return newSectionId;
}

/** What {@link prepareDuplicate} hands the writes: the clone's columns as judged. */
interface PreparedDuplicate {
	table: string;
	source: DuplicateSource;
	values: ComponentCopy['values'];
	copied: CopiedComponent[];
	claimed: ComponentCopy['claimed'];
	clearedStems: Awaited<ReturnType<typeof stripImageIdSiblings>>;
}

/**
 * Steps 1–3a' of a duplication: the clone's columns built and JUDGED, nothing
 * written (every step here transforms `values` or reads). The duplicate runs it
 * once before its writes; the frame-target pre-flight runs the SAME function for
 * every record of the re-mint tree before the first mint
 * (preflightFrameTargetTree), so a refusal anywhere in the tree — the
 * added-relation-locators rule included — leaves no stray copy behind.
 */
async function prepareDuplicate(
	sectionTipo: string,
	sourceSectionId: number,
	userId: number,
	now: Date,
): Promise<PreparedDuplicate> {
	const { table, source } = await readDuplicableSource(sectionTipo, sourceSectionId);

	// 1. Copy component columns (audit tipos dropped — fresh stamps below;
	//    covered-observer mirror slots dropped too — see copyComponentColumns;
	//    media items copied WITHOUT their index — see the header). 1b: the FRAMES
	//    of every covered mirror left out go with it (followRelationDrop).
	const { values, copied, claimed, coveredMains, unreadable } = await copyComponentColumns(source);
	if (unreadable.length > 0) {
		console.info(
			`[duplicate_record] the clone of ${sectionTipo}/${sourceSectionId} does not carry ${unreadable.join(',')}: their stored value is not a list of items`,
		);
	}
	if (coveredMains.length > 0) {
		await dropCoveredObserverUnits(values as MatrixWriteValues, coveredMains);
		followRelationDrop(copied, (values.relation ?? {}) as Record<string, unknown>);
	}
	// 1c. The clone's `properties.image_id` SIBLING(S) are CLEARED (T1-10 OD-1,
	//     owner ruling 2026-11-13 b): a component_image names its files by that
	//     sibling's value, so a clone carrying the source's stem would address the
	//     SOURCE's files — step 4b then copied a file onto itself (PHP) and a
	//     later delete of either record took the other's media away. Cleared, the
	//     clone's files land under its own identifier and the stem rules
	//     (media/stem_rules.ts) never see a shared stem. Reported on the image
	//     component's verdict (`clearedStemSibling`) and logged.
	const clearedStems = await stripImageIdSiblings(sectionTipo, values as MatrixWriteValues);
	if (clearedStems.length > 0) {
		const clearedTipos = new Set(clearedStems.map((entry) => entry.siblingTipo));
		copied.splice(
			0,
			copied.length,
			...copied.filter((component) => !clearedTipos.has(component.tipo)),
		);
		for (const entry of clearedStems) {
			console.info(
				`[duplicate_record] the clone of ${sectionTipo}/${sourceSectionId} does not carry the image_id sibling '${entry.siblingTipo}' (stem '${entry.stem}', images ${entry.imageTipos.join(',')}): its files are named by its own identifier`,
			);
		}
	}

	// 1d. A USER's login identity is never cloned (RCD-19,
	//     WC-2026-11-28-user-duplicate-identity): see ACCOUNT_IDENTITY_TIPOS.
	// 1e. Nor any component its author may not write (RCX-154): see
	//     unwritableCopiedTipos — and no fixed-slot frame without a main to judge
	//     it by (dropUnpairedFixedFrames).
	await dropUnpairedFixedFrames(`${sectionTipo}/${sourceSectionId}`, values, copied);
	const withheld = await unwritableCopiedTipos(sectionTipo, userId, copied);
	if (withheld.size > 0) {
		console.info(
			`[duplicate_record] the clone of ${sectionTipo}/${sourceSectionId} does not carry ${[...withheld].join(',')}: user ${userId} may not write them`,
		);
	}
	const dropped = new Set([...accountIdentityTipos(sectionTipo), ...withheld]);
	dropCopiedComponents(dropped, values, copied, claimed);

	// 2. Fresh audit metadata: created AND modified stamps (stampDuplicateAudit).
	await stampDuplicateAudit(values, sectionTipo, userId, now);
	// 3. meta counters + the source's relation_search as the BASE (copyMetaAndIndexBase).
	copyMetaAndIndexBase(values, source, copied);
	// 3a. ...minus the dropped components' counters (steps 1d/1e, meta half).
	dropComponentMeta(dropped, values);

	// 3a'. THE RELATION RULES OF A BIRTH (relations/restored_relation_rule.ts
	//     assertBornRelationKeysAllowed — the undelete's twin): the clone ADDS
	//     every locator it copies. The PARENT-LINK RULE (RCD-21): each parent
	//     link passes the grant (level 2 on the parent's section, as the
	//     duplicating user) and the render check. The ADDED-RELATION-LOCATORS
	//     RULE (owner ruling 2026-12-13, "same rule" as the TM restore): a
	//     project on the copied filter is one the duplicating user is a member
	//     of; a preset owner names them. Before 3b, so a refusal writes nothing
	//     at all (no re-minted frame target either).
	await assertBornRelationKeysAllowed(
		{ principal: undefined, userId },
		{ table, sectionTipo, sectionId: sourceSectionId },
		values as Record<string, unknown>,
		'duplicate',
	);
	// 3a''. A project filter 1e withheld is seeded as at any birth.
	await seedWithheldProjectFilter(sectionTipo, userId, withheld, values);

	return { table, source, values, copied, claimed, clearedStems };
}

/** The matrix record a duplication reads (never null past {@link readDuplicableSource}). */
type DuplicateSource = NonNullable<Awaited<ReturnType<typeof readMatrixRecord>>>;

/**
 * The engine backstops a duplication passes BEFORE anything is copied, then the
 * source row. Consultation-only sections are read-only for every caller (the
 * API handler denies earlier with a clean 403 — see concepts/section.ts); a
 * non-positive record is refused even for root (PHP API duplicate →
 * assert_record_in_user_scope → user_can_access_record false for
 * section_id<1), mirroring the delete_record.ts guards.
 */
async function readDuplicableSource(
	sectionTipo: string,
	sourceSectionId: number,
): Promise<{ table: string; source: DuplicateSource }> {
	if (isConsultationOnlySection(sectionTipo)) {
		throw new DedaloError('perm.denied', {
			message: `duplicateSectionRecord: section '${sectionTipo}' is consultation-only (read-only)`,
			coordinates: {
				section_tipo: sectionTipo,
				section_id: sourceSectionId,
				operation: 'duplicate',
			},
		});
	}
	// A TM NOTE is never duplicated (T0-4, owner Q-b): the copy would carry the
	// Code (the TM row it annotates) under a new creator — a second note bound to
	// someone else's change, not created through create_tm_note. Here, at the
	// ENGINE, so every door that duplicates refuses it whatever its own
	// predicate says (root included). Gate: subdatum_own_level_ported_native.
	if (sectionTipo === TM_NOTES_SECTION_TIPO) {
		throw new DedaloError('perm.denied', {
			message: `duplicateSectionRecord: a Time Machine note (${sectionTipo}) is created only bound to its TM row, through create_tm_note — never duplicated`,
			coordinates: {
				section_tipo: sectionTipo,
				section_id: sourceSectionId,
				operation: 'duplicate',
			},
		});
	}
	if (sourceSectionId < 1) {
		throw new DedaloError('section_id.not_an_address', {
			message: `duplicateSectionRecord: refusing to duplicate non-positive section_id ${sourceSectionId}`,
			coordinates: {
				section_tipo: sectionTipo,
				section_id: sourceSectionId,
				operation: 'duplicate',
			},
		});
	}
	const table = await getMatrixTableFromTipo(sectionTipo);
	if (table === null) {
		throw new DedaloError('section.no_matrix_table', {
			message: `duplicateSectionRecord: no matrix table for section '${sectionTipo}'`,
			coordinates: { section_tipo: sectionTipo },
		});
	}
	const source = await readMatrixRecord(table, sectionTipo, sourceSectionId);
	if (source === null) {
		throw new DedaloError('resource.not_found', {
			message: `duplicateSectionRecord: source record ${sectionTipo}/${sourceSectionId} not found`,
			coordinates: { section_tipo: sectionTipo, section_id: sourceSectionId },
		});
	}
	return { table, source };
}

/** Step 1's product: the clone's columns and what it copied. */
interface ComponentCopy {
	values: Partial<Record<MatrixJsonbColumn, unknown>>;
	copied: CopiedComponent[];
	/** Existing files each media component's SOURCE index claims (the verdict's floor). */
	claimed: Map<string, number>;
	/** The covered mirror mains step 1 left out (their frames go too — step 1b). */
	coveredMains: string[];
	/** Components whose stored value is no item list, left out ({@link copyColumnKeys}). */
	unreadable: string[];
}

/** Step 1: copy every copyable column of the source (see {@link copyColumnKeys}). */
async function copyComponentColumns(source: DuplicateSource): Promise<ComponentCopy> {
	const copy: ComponentCopy = {
		values: {},
		copied: [],
		claimed: new Map(),
		coveredMains: [],
		unreadable: [],
	};
	const { isCoveredObserverTipo } = await import('./observers.ts');
	for (const column of MATRIX_JSONB_COLUMNS) {
		if (SKIP_COPY_COLUMNS.has(column)) continue;
		const columnData = source.columns[column] as Record<string, unknown> | null | undefined;
		if (columnData == null || typeof columnData !== 'object') continue;
		const columnCopy = await copyColumnKeys(column, columnData, copy, isCoveredObserverTipo);
		if (Object.keys(columnCopy).length > 0) copy.values[column] = columnCopy;
	}
	return copy;
}

/** Copy ONE column's keys (audit tipos and covered mirror slots left out). */
async function copyColumnKeys(
	column: MatrixJsonbColumn,
	columnData: Record<string, unknown>,
	copy: ComponentCopy,
	isCoveredObserverTipo: (tipo: string) => Promise<boolean>,
): Promise<Record<string, unknown>> {
	const columnCopy: Record<string, unknown> = {};
	for (const [tipo, items] of Object.entries(columnData)) {
		if (AUDIT_TIPOS.has(tipo)) continue;
		// COVERED observer slots are NEVER copied: a stored mirror is DERIVED
		// state, and the source's is the SOURCE's truth, never the clone's.
		//   - an `inverse_search` mirror lists the SOURCE's referencers, and
		//     nothing can reference a record that does not exist yet — the
		//     clone's bag is EMPTY BY CONSTRUCTION (absent slot);
		//   - a copy law (`source_overwrite`, `observed_data` — external_laws/)
		//     reads the record's OWN data, which IS copied (the pointer, the
		//     text): its slot is recomputed from that copy after the insert
		//     (step 4, record_write.ts ownDataCoveredSlots → selfRecompute),
		//     never inherited — the source's stored copy may be stale.
		// Stripping also keeps the matrix_relation_index sync trigger from
		// indexing the source's locators on the clone.
		if (column === 'relation' && (await isCoveredObserverTipo(tipo))) {
			copy.coveredMains.push(tipo);
			continue;
		}
		const stored = await copiedKeyValue(column, tipo, items, copy.claimed);
		// SEC7-105: a value that is no item list (PHP-era, archive-restored or
		// corrupt) is not copied: the author's write grant, the touched keys and the
		// Time Machine row are all judged per item. Left out AND named (RDA-196).
		if (!Array.isArray(stored)) {
			if (stored !== null) copy.unreadable.push(tipo);
			continue;
		}
		columnCopy[tipo] = stored;
		copy.copied.push({ column, tipo, items: stored as CopiedComponent['items'] });
	}
	return columnCopy;
}

/**
 * The value a copied key is stored with. A MEDIA component's index is the
 * SOURCE's files (source-id paths): the clone is inserted with none (external
 * URL entries kept) and re-indexed at its own identity after the copy (step
 * 4b). What the source claimed is remembered — a copy that lands fewer files is
 * a verdict. Every other key is copied as is.
 */
async function copiedKeyValue(
	column: MatrixJsonbColumn,
	tipo: string,
	items: unknown,
	claimed: Map<string, number>,
): Promise<unknown> {
	return column === 'media' && Array.isArray(items) && (await isMediaComponent(tipo))
		? stripSourceIndex(items, tipo, claimed)
		: items;
}

/**
 * Step 1b. The FRAMES of every covered mirror left out go with it (the covered
 * UNIT, record_write.ts dropCoveredObserverUnits): they pair with the SOURCE's
 * referencer ids, and the clone's first recompute mints 1..N — a source
 * referencer's frame would land on the clone's. Dropped before the frame-target
 * re-mint (3b), which would otherwise deep-copy targets for frames the clone
 * never stores; `copied` follows the drop: its relation components are re-read
 * from the post-drop relation (gone ⇒ removed), in place.
 */
function followRelationDrop(copied: CopiedComponent[], relation: Record<string, unknown>): void {
	for (let index = copied.length - 1; index >= 0; index--) {
		const component = copied[index];
		if (component === undefined || component.column !== 'relation') continue;
		const stored = relation[component.tipo];
		if (Array.isArray(stored)) component.items = stored as CopiedComponent['items'];
		else copied.splice(index, 1);
	}
}

/**
 * Step 2. Fresh audit metadata: created AND modified stamps (the PHP re-save
 * loop layers 'update_record' modification data over the creation stamps).
 */
async function stampDuplicateAudit(
	values: Partial<Record<MatrixJsonbColumn, unknown>>,
	sectionTipo: string,
	userId: number,
	now: Date,
): Promise<void> {
	values.data = await buildRecordMetadata(sectionTipo, userId, now);
	values.relation = {
		...((values.relation as Record<string, unknown>) ?? {}),
		[MODIFIED_BY_USER]: [auditUserLocator(userId, MODIFIED_BY_USER)],
		[CREATED_BY_USER]: [auditUserLocator(userId, CREATED_BY_USER)],
	};
	values.date = {
		...((values.date as Record<string, unknown>) ?? {}),
		[CREATED_DATE]: [auditDateItem(now)],
		[MODIFIED_DATE]: [auditDateItem(now)],
	};
}

/**
 * Step 3. meta: the re-save loop's per-component counter for every copied tipo
 * ([{count: maxItemId}], PHP canonical array shape). relation_search: the
 * source's index is the BASE only — every `_hi` key is re-derived from the
 * relation the clone will actually carry, by the chokepoint's birth step right
 * before the insert (step 4). Copied verbatim it kept the index of the covered
 * mirror slot step 1 dropped: an index for a value the clone does not hold,
 * matched by every broader-term search.
 */
function copyMetaAndIndexBase(
	values: Partial<Record<MatrixJsonbColumn, unknown>>,
	source: DuplicateSource,
	copied: readonly CopiedComponent[],
): void {
	const sourceMeta = (source.columns.meta as Record<string, unknown>) ?? {};
	const meta: Record<string, unknown> = { ...sourceMeta, ...cloneItemCounters(sourceMeta, copied) };
	if (Object.keys(meta).length > 0) values.meta = meta;
	if (source.columns.relation_search != null)
		values.relation_search = source.columns.relation_search;
}

/**
 * THE CLONE NEVER COUNTS BELOW ITS SOURCE (RCX-309, item_id_law.ts). Per copied
 * component, the clone's item counter is the highest of: the source's own
 * counter (it may stand far above the surviving ids after removes), the largest
 * copied id, and the largest id_key a copied frame pairs to that component.
 * max(copied id) alone handed a retired id to the clone's next item, and an
 * orphaned frame copied with it re-paired to that new item.
 */
export function cloneItemCounters(
	sourceMeta: Readonly<Record<string, unknown>>,
	copied: readonly CopiedComponent[],
): Record<string, [{ count: number }]> {
	const counters: Record<string, [{ count: number }]> = {};
	for (const component of copied) {
		const count = Math.max(
			counterOf(sourceMeta[component.tipo]),
			largestItemId(component.items),
			largestPairedIdKey(copied, component.tipo),
		);
		if (count > 0) counters[component.tipo] = [{ count }];
	}
	return counters;
}

/** A stored `meta.<tipo>` counter (`[{count: N}]`), 0 when absent or malformed. */
function counterOf(entry: unknown): number {
	const count = Array.isArray(entry) ? Number((entry[0] as { count?: unknown } | null)?.count) : 0;
	return Number.isSafeInteger(count) && count > 0 ? count : 0;
}

function largestItemId(items: readonly { id?: unknown }[]): number {
	return items.reduce<number>((max, item) => {
		const id = Number(item?.id);
		return Number.isSafeInteger(id) && id > max ? id : max;
	}, 0);
}

/** The largest `id_key` any copied frame (dd490) pairs to the main `mainTipo`. */
function largestPairedIdKey(copied: readonly CopiedComponent[], mainTipo: string): number {
	let max = 0;
	for (const component of copied) {
		for (const item of component.items as Record<string, unknown>[]) {
			if (item?.main_component_tipo !== mainTipo) continue;
			const idKey = Number(item.id_key);
			if (Number.isSafeInteger(idKey) && idKey > max) max = idKey;
		}
	}
	return max;
}

/**
 * THE VERDICT-BEARING DOOR: duplicate a record and answer, beside the new id,
 * one media VERDICT per copied media component (CORE-5 — see the header and
 * MediaCopyVerdict). `mediaRoot` copies under a marked scratch root instead of
 * the configured one. duplicateSectionRecord is this door without the verdicts
 * — the id, for the callers that need nothing else (every incomplete copy is
 * logged and counted either way).
 */
export async function duplicateSectionRecordWithVerdict(
	sectionTipo: string,
	sourceSectionId: number,
	userId: number,
	now: Date = new Date(),
	remintChain: ReadonlySet<string> = new Set(),
	options: { mediaRoot?: string | null } = {},
): Promise<{ sectionId: number; media: MediaCopyVerdict[] }> {
	const media: MediaCopyVerdict[] = [];
	const sectionId = await duplicateSectionRecord(
		sectionTipo,
		sourceSectionId,
		userId,
		now,
		remintChain,
		{
			mediaRoot: options.mediaRoot,
			verdicts: media,
		},
	);
	return { sectionId, media };
}

/** Whether a copied media-column key is a MEDIA component (its model's type spec). */
async function isMediaComponent(tipo: string): Promise<boolean> {
	const model = await getModelByTipo(tipo);
	return model !== null && isMediaModel(model) && mediaTypeOf(model) !== null;
}

/** An item that points at an EXTERNAL source (its files_info names URLs, never files). */
function isExternalItem(item: unknown): boolean {
	const source = (item as { external_source?: unknown } | null)?.external_source;
	return typeof source === 'string' && source !== '';
}

/**
 * The copied media items WITHOUT the source's index: each non-external item's
 * `files_info` emptied (an external item keeps its URL entries — they name no
 * file of either record), its `svg_file_data` dropped (the rendered drawing
 * embeds the SOURCE raster's URL; step 4b writes the clone's own back) and its
 * `lib_data` raster href emptied (withRasterHref — step 4b points it at the
 * clone). What the source index claimed — its existing, non-external entries —
 * is recorded in `claimed`.
 */
function stripSourceIndex(
	items: readonly unknown[],
	tipo: string,
	claimed: Map<string, number>,
): unknown[] {
	let count = 0;
	const stripped = items.map((item) => {
		if (item === null || typeof item !== 'object' || isExternalItem(item)) return item;
		count += claimedFileCount((item as { files_info?: unknown }).files_info);
		const { svg_file_data: _sourceDrawing, ...kept } = item as Record<string, unknown>;
		return withRasterHref({ ...kept, files_info: [] }, '');
	});
	claimed.set(tipo, count);
	return stripped;
}

/** The vector editor's raster layer: layer 0 (vector_editor.js load_data reads its `<image>` href). */
function isRasterLayer(layer: unknown): layer is Record<string, unknown> {
	return (
		layer !== null &&
		typeof layer === 'object' &&
		(layer as { layer_id?: unknown }).layer_id === 0 &&
		Array.isArray((layer as { layer_data?: unknown }).layer_data)
	);
}

/** A plain JSON object (not null, not an array). */
/** One layer-0 element with its `href`/`xlink:href` (whichever it carries) set to `url`. */
function withElementHref(element: unknown, url: string): unknown {
	if (!isJsonObject(element) || element.element !== 'image' || !isJsonObject(element.attr)) {
		return element;
	}
	const repointed: Record<string, unknown> = { ...element.attr };
	for (const key of ['href', 'xlink:href']) if (key in repointed) repointed[key] = url;
	return { ...element, attr: repointed };
}

/**
 * A media item whose `lib_data` raster `<image>` (layer 0 — the vector editor's
 * raster, from which its edit view loads the picture) names `url` instead of
 * whatever it named. A duplicate's copy of the SOURCE's layers names the source
 * raster there: emptied at insert (stripSourceIndex), set to the clone's own
 * default raster in step 4b (withCloneDrawings) — the same href-only repoint the
 * envelope gets (duplicateSvgEnvelope). Drawing layers are kept verbatim; a
 * non-array `lib_data` (component_pdf's `{offset}`) or none is left as is. A new
 * object: the source's items are never mutated.
 */
function withRasterHref(item: Record<string, unknown>, url: string): Record<string, unknown> {
	const layers = item.lib_data;
	if (!Array.isArray(layers) || !layers.some(isRasterLayer)) return item;
	return {
		...item,
		lib_data: layers.map((layer) =>
			isRasterLayer(layer)
				? {
						...layer,
						layer_data: (layer.layer_data as unknown[]).map((element) =>
							withElementHref(element, url),
						),
					}
				: layer,
		),
	};
}

/** The existing, non-external entries of one item's `files_info` (what its index claims). */
function claimedFileCount(filesInfo: unknown): number {
	let count = 0;
	for (const entry of Array.isArray(filesInfo) ? filesInfo : []) {
		const e = entry as { file_exist?: unknown; external?: unknown } | null;
		if (e?.file_exist === true && e.external !== true) count++;
	}
	return count;
}

/**
 * ONE dd490 pairing locator inside the copied bag, addressed by the array it
 * lives in plus its index — the pair the re-mint needs to REPLACE the entry in
 * place. That array is the SAME object the stored column and the
 * CopiedComponent slice hold, so one in-place replacement keeps the row and
 * its Time Machine rows saying the same thing.
 */
interface FrameEntryRef {
	items: Record<string, unknown>[];
	index: number;
}

/** A frame target record, validated as an address a copy can be minted from. */
interface FrameTarget {
	/** `<section_tipo>/<section_id>` — the dedup key AND the cycle key. */
	key: string;
	sectionTipo: string;
	sectionId: number;
	/** The dataframe slot the pairing is stored under (named in every refusal). */
	frameTipo: string;
}

/** The chain/cycle key of one record. */
function recordKey(sectionTipo: string, sectionId: number): string {
	return `${sectionTipo}/${sectionId}`;
}

/**
 * THE REFUSAL (DATA-05). The two alternative shapes — sharing the target, or
 * dropping the frame from the copy — are silent corruption and silent loss, and
 * this system ranks either far above the inconvenience of a refused duplicate.
 * The dataframe slot is NAMED so the curator knows WHERE to repair. Not WITH
 * WHAT: `dataframe_control` scans these same dd490 locators but asks a
 * different question — "does this frame's MAIN ITEM still exist in the row?" —
 * so a frame whose TARGET record was deleted is invisible to it and its `fix`
 * would not strip one. Sending the curator there for an orphan target is
 * advice that does nothing, which is why the sentences below name the repair
 * instead of a tool.
 *
 * `record.dataframe_unduplicable` is a CONFLICT (409), public disclosure: the
 * curator asked for something the current state of their own record cannot
 * give, and every branch below is repairable BY THEM — re-point the pairing,
 * delete the stale frame, break the cycle. The first cut of this fix reused
 * `engine.uncovered_scope` (503, operator disclosure), which told the client
 * "the server is unavailable, retry" about a refusal no retry can change and
 * hid the slot name the repair needs behind the disclosure ladder.
 */
function refuseFrameCopy(
	reason: string,
	frameTipo: string,
	sectionTipo: string,
	sectionId: number,
): DedaloError {
	const sentence =
		`refusing to duplicate ${sectionTipo}/${sectionId} — its component_dataframe slot ` +
		`'${frameTipo}' ${reason}. A frame target record is OWNED by the item that frames it; ` +
		"the copy may never share the original's.";
	return new DedaloError('record.dataframe_unduplicable', {
		message: `duplicateSectionRecord: ${sentence}`,
		// PUBLIC on purpose: the actor holds write on the host record, so the
		// slot and the address it frames are already theirs to read.
		publicMessage: sentence,
		details: { component_tipo: frameTipo, reason },
		coordinates: {
			section_tipo: sectionTipo,
			section_id: sectionId,
			component_tipo: frameTipo,
			operation: 'duplicate',
		},
	});
}

/**
 * Census over EVERY copied column, never the `relation` column alone. Frames
 * live there today, but `relation_search` is copied verbatim too and a pairing
 * locator owns a record wherever it is stored — a column-scoped census would
 * report green over precisely what it cannot see.
 */
function collectDataframeEntries(
	values: Partial<Record<MatrixJsonbColumn, unknown>>,
): FrameEntryRef[] {
	const found: FrameEntryRef[] = [];
	for (const columnData of Object.values(values)) {
		if (columnData === null || typeof columnData !== 'object') continue;
		for (const items of Object.values(columnData as Record<string, unknown>)) {
			if (!Array.isArray(items)) continue;
			const bag = items as Record<string, unknown>[];
			bag.forEach((entry, index) => {
				if (isDataframeEntry(entry)) found.push({ items: bag, index });
			});
		}
	}
	return found;
}

/**
 * True when a stored `section_id` NAMES A DEDALO RECORD ADDRESS — a safe
 * integer, or the legacy string form of one ('509'), which
 * WC-2026-08-10-section-id-int-canonical converts.
 *
 * Everything else is a DIFFERENT CONCEPT wearing the field name
 * (concepts/section_id.ts): an external remote id ('001338683', 'Q42'), a
 * synthetic wire token, or no address at all (null / undefined / ''). The
 * dataframe write path already treats those as a real shape —
 * `normalizeDataframeEntry` passes a non-address section_id through verbatim,
 * and `area_maintenance/widgets/dataframe_control.ts` renders `section_id ??
 * unknown` — so a target-less frame is a shape this engine STORES, not
 * corruption to refuse over.
 */
function namesRecordAddress(value: unknown): boolean {
	return isSectionId(value) || (typeof value === 'string' && isConvertibleSectionIdString(value));
}

/**
 * The frame's target address WHEN THE FRAME NAMES ONE — `null` when it does
 * not, which is a COPY-VERBATIM answer and never a refusal.
 *
 * THE NARROWING (adversarial round 3, 2026-08-27). Refusing every frame whose
 * `section_id` is not a positive safe integer made a record carrying a
 * target-less or external-remote-id frame PERMANENTLY UNDUPLICABLE — and for
 * no integrity gain: such a frame OWNS no record, so the verbatim copy shares
 * nothing. That is the pre-existing behaviour and it is harmless; only an
 * ownership edge has to be re-minted. (Census of this machine's suite
 * database: 162 dd490 entries, 0 of them target-less — the shape is plausible
 * for installs carrying PHP-era or external-target frames, not present here.)
 *
 * What REMAINS a refusal: an address-shaped id the copy cannot be minted from
 * — a non-positive one (`-1` is the root record, `-666` the activity
 * sentinel), or one whose `section_tipo` is missing or empty, which names a
 * record without saying where. Those DO own something, and sharing it is the
 * corruption this whole file exists to prevent.
 */
function frameTargetAddress(
	frame: FrameEntryRef,
	sectionTipo: string,
	sectionId: number,
): FrameTarget | null {
	const entry = frame.items[frame.index] as Record<string, unknown>;
	const frameTipo =
		typeof entry.from_component_tipo === 'string' ? entry.from_component_tipo : 'unknown';
	// Not a record address → nothing is owned, nothing is shared: copy verbatim.
	if (!namesRecordAddress(entry.section_id)) return null;
	const targetTipo = entry.section_tipo;
	const targetId = Number(entry.section_id);
	if (typeof targetTipo !== 'string' || targetTipo === '' || targetId < 1) {
		throw refuseFrameCopy(
			'points at an address no record copy can be minted from',
			frameTipo,
			sectionTipo,
			sectionId,
		);
	}
	return {
		key: recordKey(targetTipo, targetId),
		sectionTipo: targetTipo,
		sectionId: targetId,
		frameTipo,
	};
}

/**
 * Everything that has to hold before a frame target can be deep-copied. Each
 * failure is a REFUSAL, never a fallback to sharing: an orphan pairing (the
 * target was deleted under it) blocks the duplicate loudly instead of copying a
 * dangling pointer, and a cycle — a frame whose target frames its way back into
 * a record already being copied — stops the recursion here rather than in a
 * stack overflow halfway through writing rows.
 *
 * AND the actor's WRITE GRANT on the target section, which is an authorization
 * gate this function is the ONLY holder of: see the block comment on it below.
 */
async function assertFrameTargetDuplicable(
	target: FrameTarget,
	sectionTipo: string,
	sectionId: number,
	chain: ReadonlySet<string>,
	actor: Principal,
): Promise<void> {
	// THE CYCLE GUARD. Gated by the CYCLE test in
	// duplicate_record_dataframe_native.test.ts (a mutual dd490 pair): without
	// this line the duplicate never returns.
	if (chain.has(target.key)) {
		throw refuseFrameCopy(
			`frames ${target.key}, a record this duplication is already copying (cycle)`,
			target.frameTipo,
			sectionTipo,
			sectionId,
		);
	}
	// BEFORE the grant, because it is the more actionable sentence and it is not
	// an authorization answer at all: consultation-only is a static property of
	// the ontology, identical for every principal, and getSectionPermissions
	// caps such a section at read (1) for everyone — asking the grant first would
	// answer "you lack permission" to a curator who lacks nothing.
	if (isConsultationOnlySection(target.sectionTipo)) {
		throw refuseFrameCopy(
			`frames ${target.key}, whose section is consultation-only (read-only)`,
			target.frameTipo,
			sectionTipo,
			sectionId,
		);
	}
	// THE WRITE-SECTION SCOPE (RCD-30 review, WC-2026-11-28-write-scope-duplicate-frames):
	// the re-mint BIRTHS a record in the frame target's section, a section no
	// duplicate request names, so an agent/MCP write allowlist [host] would
	// otherwise mint rows outside it. Pre-flight like the grant below (every
	// target before the first mint); outside a scope it is a no-op.
	assertSectionInWriteScope(target.sectionTipo, 'duplicateSectionRecord.remint');
	// THE WRITE GRANT ON THE TARGET SECTION. The duplicate doors ask
	// `getSectionPermissions(principal, sectionTipo) >= 2` on the HOST section
	// and nothing else (api/handlers/dd_core_api/duplicate.ts, ai/mcp/tools/fields_write.ts)
	// — no request naming a duplicate ever mentions the frame target's section,
	// so the re-mint would otherwise MINT ROWS THERE for a curator holding level
	// 1 (read-only) on it, or 0. Same shape the relation write path uses before
	// linking into another section (relations/save.ts): ask the level on the
	// target, refuse rather than downgrade or skip. Least privilege: a refused
	// duplicate is recoverable, rows minted in a section the curator cannot
	// write are not — and they would carry that curator's audit stamps.
	//
	// Asked BEFORE the record is read, so a principal with no write grant does
	// not learn from the refusal whether the target still exists. THE ORDER OF
	// THESE TWO BLOCKS IS THE INVARIANT, and it is gated: the DISCLOSURE ORDER
	// test in duplicate_record_dataframe_native.test.ts duplicates a host whose
	// frame target was DELETED as a principal without the grant, and requires
	// perm.denied — swapping them turns this 403 into an existence oracle.
	const { getSectionPermissions } = await import('../../security/permissions.ts');
	if ((await getSectionPermissions(actor, target.sectionTipo)) < 2) {
		throw new DedaloError('perm.denied', {
			message:
				`duplicateSectionRecord: refusing to duplicate ${sectionTipo}/${sectionId} — its ` +
				`component_dataframe slot '${target.frameTipo}' frames ${target.key}, and user ` +
				`${actor.userId} holds no write grant (level 2) on section '${target.sectionTipo}'`,
			coordinates: {
				section_tipo: sectionTipo,
				section_id: sectionId,
				component_tipo: target.frameTipo,
				target_section_tipo: target.sectionTipo,
				required: 2,
				operation: 'duplicate',
			},
		});
	}
	const table = await getMatrixTableFromTipo(target.sectionTipo);
	if (table === null) {
		throw refuseFrameCopy(
			`frames ${target.key}, whose section resolves to no matrix table`,
			target.frameTipo,
			sectionTipo,
			sectionId,
		);
	}
	if ((await readMatrixRecord(table, target.sectionTipo, target.sectionId)) === null) {
		throw refuseFrameCopy(
			`frames ${target.key}, which does not exist — a stale pairing left behind when that ` +
				'record was deleted (remove the frame from this record, then duplicate again)',
			target.frameTipo,
			sectionTipo,
			sectionId,
		);
	}
}

/**
 * Every target of one record (and, recursively, every target of theirs) passes
 * {@link assertFrameTargetDuplicable} and {@link prepareDuplicate} — the checks
 * and the judgement its own duplication will meet — before the first mint, and its
 * media is held from here on ({@link holdMedia}: a busy file refuses the whole tree). The
 * chain grows per level, so the cycle guard stops the walk where it stops the
 * mint. Reads only.
 */
async function preflightFrameTargets(
	targets: ReadonlyMap<string, FrameTarget>,
	sectionTipo: string,
	sourceSectionId: number,
	chain: ReadonlySet<string>,
	actor: Principal,
	userId: number,
	now: Date,
	holds: MediaHolds,
): Promise<void> {
	for (const target of targets.values()) {
		await assertFrameTargetDuplicable(target, sectionTipo, sourceSectionId, chain, actor);
	}
	for (const target of targets.values()) {
		await holdSourceMedia(holds, target.sectionTipo, target.sectionId);
		const { values } = await prepareDuplicate(target.sectionTipo, target.sectionId, userId, now);
		const nested = distinctFrameTargets(values, target.sectionTipo, target.sectionId);
		if (nested.size === 0) continue;
		const deeper = new Set([...chain, recordKey(target.sectionTipo, target.sectionId)]);
		await preflightFrameTargets(
			nested,
			target.sectionTipo,
			target.sectionId,
			deeper,
			actor,
			userId,
			now,
			holds,
		);
	}
}

/** The distinct record-address frame targets of `values`, keyed by target. */
function distinctFrameTargets(
	values: Partial<Record<MatrixJsonbColumn, unknown>>,
	sectionTipo: string,
	sourceSectionId: number,
): Map<string, FrameTarget> {
	const distinct = new Map<string, FrameTarget>();
	for (const frame of collectDataframeEntries(values)) {
		const target = frameTargetAddress(frame, sectionTipo, sourceSectionId);
		if (target !== null) distinct.set(target.key, target);
	}
	return distinct;
}

/**
 * RE-MINT every dataframe frame target of the copy, or refuse the duplicate
 * (DATA-05 / WC-2026-08-27-duplicate-reminted-dataframe-targets).
 *
 * A dd490 pairing locator is an OWNERSHIP edge, not a reference: the frame's
 * fields live in the record it addresses, and the contract is one target per
 * data item. Portal/thesaurus locators in the same bag are references and stay
 * shared — copying them is correct; copying a pairing is not.
 *
 * Each distinct target is deep-copied through this very writer (recursively, so
 * a frame target carrying frames of its own is re-minted the same way, and its
 * own reference locators stay shared), then the copied locator is re-pointed.
 * `id`, `id_key` and `main_component_tipo` are untouched: the duplicate copies
 * the main component's items verbatim, ids included, so the pairing that made
 * the frame findable is exactly as valid on the copy.
 *
 * NOT transactional, deliberately: this writer is not tx-wrapped (the observer
 * cascade refuses to run inside a transaction), so a failure between two mints
 * can leave a stray unreferenced target copy. That is a leak, and a leak is
 * recoverable; a shared frame target is not.
 */
async function remintDataframeTargets(
	values: Partial<Record<MatrixJsonbColumn, unknown>>,
	sectionTipo: string,
	sourceSectionId: number,
	userId: number,
	now: Date,
	remintChain: ReadonlySet<string>,
	mediaOptions: DuplicateMediaOptions & { holds: MediaHolds },
): Promise<void> {
	const frames = collectDataframeEntries(values);
	if (frames.length === 0) return;
	// `null` = a frame that names no record address (external remote id, absent):
	// it owns nothing, so it is copied verbatim. A frame that DOES name one and
	// cannot be minted from throws out of here, before anything is copied.
	const addresses = frames.map((frame) => frameTargetAddress(frame, sectionTipo, sourceSectionId));
	// Keyed by TARGET: two main items framing the same record share one frame
	// record in the source and must share exactly one copy in the duplicate —
	// minting per locator would silently split that topology in two.
	const distinct = new Map<string, FrameTarget>();
	for (const target of addresses) if (target !== null) distinct.set(target.key, target);
	if (distinct.size === 0) return;
	const chain = new Set([...remintChain, recordKey(sectionTipo, sourceSectionId)]);
	// THE ACTOR, resolved once for the whole re-mint (cached per user_id). The
	// `userId` parameter IS the identity this duplication is performed as — every
	// audit stamp above is written with it — so it is the identity whose grants
	// decide where rows may be minted.
	const { resolvePrincipal } = await import('../../security/permissions.ts');
	const actor = await resolvePrincipal(userId);
	// Pre-flight the WHOLE re-mint tree before minting any: a refusal must not
	// leave some frames copied and the rest about to be shared. Each target is
	// asked the target checks, then built and judged exactly as its own
	// duplication will (prepareDuplicate — the relation rules of a birth
	// included, owner ruling 2026-12-13), and its own targets the same, down
	// the tree. Before this, nested targets were pre-flighted only when the
	// recursion reached them, after this level's earlier mints (stray copies).
	await preflightFrameTargets(
		distinct,
		sectionTipo,
		sourceSectionId,
		chain,
		actor,
		userId,
		now,
		mediaOptions.holds,
	);
	const minted = new Map<string, number>();
	for (const [key, target] of distinct) {
		minted.set(
			key,
			await duplicateSectionRecord(
				target.sectionTipo,
				target.sectionId,
				userId,
				now,
				chain,
				mediaOptions,
			),
		);
	}
	for (const [index, frame] of frames.entries()) {
		const target = addresses[index] ?? null;
		if (target === null) continue; // copied verbatim: it addresses no record
		const entry = frame.items[frame.index] as Record<string, unknown>;
		frame.items[frame.index] = { ...entry, section_id: minted.get(target.key) as number };
	}
}

/** The inputs of step 4b (duplicateRecordMedia). */
interface RecordMediaCopy {
	sectionTipo: string;
	sourceSectionId: number;
	newSectionId: number;
	/** The SOURCE record's columns — the walk resolves its buckets from them. */
	sourceColumns: Record<string, unknown>;
	/** The clone's inserted values: `media[tipo]` is replaced by what the write-back wrote. */
	values: Partial<Record<MatrixJsonbColumn, unknown>>;
	/** The copied slices: a media component's `items` is replaced likewise (the history reads them). */
	copied: CopiedComponent[];
	/** Existing files each media component's source index claimed (stripSourceIndex). */
	claimed: ReadonlyMap<string, number>;
	/** See DuplicateMediaOptions.mediaRoot (null = none, undefined = the configured one). */
	mediaRoot: string | null | undefined;
	/** The image_id siblings step 1c cleared on the clone (stem_rules.ts stripImageIdSiblings). */
	clearedStems: readonly ClearedStem[];
	/** The holds on the source's and the clone's media (step 0, step 4). */
	holds: MediaHolds;
}

/**
 * The source columns with `media` narrowed to the components the clone CARRIES
 * (RCZ-093 / RCY-169): the file walk iterates the media column it is given, so
 * handing it the source's whole column copied the files of a component step 1e
 * withheld (the duplicator may not write it) onto the clone's identity —
 * unindexed, in no verdict, never swept. Every other column is the source's
 * (path resolution reads them, e.g. an `additional_path` value).
 */
function carriedMediaColumns(
	sourceColumns: Record<string, unknown>,
	carried: readonly CopiedComponent[],
): Record<string, unknown> {
	const media = (sourceColumns.media ?? {}) as Record<string, unknown>;
	const kept: Record<string, unknown> = {};
	for (const component of carried) {
		if (Object.hasOwn(media, component.tipo)) kept[component.tipo] = media[component.tipo];
	}
	return { ...sourceColumns, media: kept };
}

/**
 * STEP 4b — the clone's media (CORE-5): copy the files, then re-index the clone
 * at its own identity, and answer one VERDICT per media component.
 *
 * The write-back ALWAYS runs, a failed copy included — the clone is committed
 * with an empty index (step 1), and whatever DID land is indexed truthfully at
 * the clone's own identity; it can never name the source's files. Every way the
 * clone's media ends up short of the source's is logged (`media.operation_failed`,
 * with the coordinates and the stage) and counted (`duplicate_media_incomplete`)
 * — and returned. Never thrown: the row is already committed, and a duplicate
 * whose media is incomplete is still a duplicate the curator can repair (the
 * files_info sweep rewrites any index; the copy can be re-run by hand).
 */
async function duplicateRecordMedia(input: RecordMediaCopy): Promise<MediaCopyVerdict[]> {
	const components = input.copied.filter(
		(component) => component.column === 'media' && input.claimed.has(component.tipo),
	);
	if (components.length === 0) return [];
	const verdicts: MediaCopyVerdict[] = [];
	const clone = { sectionTipo: input.sectionTipo, sectionId: input.newSectionId };
	const mediaRoot = input.mediaRoot === undefined ? config.media.rootPath : input.mediaRoot;
	if (mediaRoot === null) {
		// No media root: nothing can be copied. The clone's index is already empty
		// (step 1); a component whose source claimed files is short of them.
		for (const component of components) {
			const sourceFiles = input.claimed.get(component.tipo) ?? 0;
			if (sourceFiles === 0) continue;
			verdicts.push(
				reportIncomplete(input, {
					...clone,
					tipo: component.tipo,
					sourceFiles,
					copiedFiles: 0,
					incomplete: true,
					stage: 'no_media_root',
				}),
			);
		}
		return verdicts;
	}
	const { perComponent } = await duplicateSectionMediaFiles(
		input.sectionTipo,
		input.sourceSectionId,
		input.newSectionId,
		carriedMediaColumns(input.sourceColumns, components),
		// undefined = the configured root, resolved by the walk's own chokepoint
		{
			mediaRoot: input.mediaRoot ?? undefined,
			sourceHold: input.holds.get(recordKey(input.sectionTipo, input.sourceSectionId)),
			targetHold: input.holds.get(recordKey(input.sectionTipo, input.newSectionId)),
		},
	);
	const copies = new Map<string, ComponentMediaCopy>(perComponent.map((copy) => [copy.tipo, copy]));
	for (const component of components) {
		const copy = copies.get(component.tipo);
		const verdict: MediaCopyVerdict = {
			...clone,
			tipo: component.tipo,
			sourceFiles: input.claimed.get(component.tipo) ?? 0,
			copiedFiles: copy?.copiedFiles ?? 0,
			incomplete: false,
			...clearedStemSiblingOf(input.clearedStems, component.tipo),
		};
		const detail: IncompleteDetail = {};
		if (copy?.error !== undefined) {
			verdict.stage = 'copy';
			detail.copyReport = copy.error;
		}
		const indexed = await reindexCloneMedia(input, component);
		if (indexed.stage !== undefined && verdict.stage === undefined) {
			verdict.stage = indexed.stage;
			detail.cause = indexed.cause;
		}
		if (
			verdict.stage === undefined &&
			(verdict.copiedFiles < verdict.sourceFiles || verdict.copiedFiles < (copy?.sourceFiles ?? 0))
		) {
			verdict.stage = 'count';
		}
		verdict.incomplete = verdict.stage !== undefined;
		verdicts.push(verdict.incomplete ? reportIncomplete(input, verdict, detail) : verdict);
	}
	return verdicts;
}

/** The verdict field naming the sibling step 1c cleared for this image (nothing when none was). */
function clearedStemSiblingOf(
	clearedStems: readonly ClearedStem[],
	imageTipo: string,
): Pick<MediaCopyVerdict, 'clearedStemSibling'> {
	const cleared = clearedStems.find((entry) => entry.imageTipos.includes(imageTipo));
	return cleared === undefined ? {} : { clearedStemSibling: cleared.siblingTipo };
}

/**
 * The clone's index, AT THE CLONE'S IDENTITY, through the one locked media-key
 * writer: the items read under the row lock are re-scanned (record-scoped path
 * options, so a named bucket is the clone's own; no shrink hold — this is a
 * fresh copy, not a partial-media box's valid index), and the written items
 * replace the copied ones in `values` and `copied` (the history reads them).
 *
 * BEFORE the transform, a component_image's envelope is rebuilt for the clone
 * (cloneImageEnvelopes); the transform then gives each item whose source carried
 * `svg_file_data` the clone's own envelope content, so the row and its history
 * name the clone's raster. A failed envelope is the `envelope` stage — below
 * any rescan failure, which it never masks.
 */
async function reindexCloneMedia(
	input: RecordMediaCopy,
	component: CopiedComponent,
): Promise<{ stage?: MediaCopyVerdict['stage']; cause?: unknown }> {
	try {
		const model = await getModelByTipo(component.tipo);
		const spec = model === null ? null : mediaTypeOf(model);
		if (spec === null) return { stage: 'rescan' };
		const identityBase = {
			componentTipo: component.tipo,
			sectionTipo: input.sectionTipo,
			sectionId: input.newSectionId,
		};
		const resolved = await resolveMediaPathOptions(
			component.tipo,
			input.sectionTipo,
			input.newSectionId,
		);
		const pathOpts = { ...resolved, mediaRoot: input.mediaRoot ?? undefined };
		const envelopes = await cloneImageEnvelopes(input, component.tipo, spec, pathOpts);
		const { rescanMediaItems } = await import('../../media/repair.ts');
		const { transformStoredMediaItems } = await import('../../media/tools/files_info_persist.ts');
		const outcome = await transformStoredMediaItems(
			identityBase,
			(locked) => ({
				write: withCloneDrawings(
					rescanMediaItems(locked, { spec, identityBase, pathOpts, holdShrink: false }).items,
					envelopes.drawings,
					spec.model === 'component_image'
						? (lang) => defaultRasterUrl(spec, { ...identityBase, lang }, pathOpts)
						: null,
				) as StoredMediaItem[],
			}),
			// The duplicate's own clone, which the interactive caller waits for.
			{ lockWait: 'request' },
		);
		if (outcome.action === 'missing' || outcome.action === 'locked') {
			return { stage: outcome.action };
		}
		if (outcome.action === 'written' && outcome.items !== undefined) {
			const media = (input.values.media ?? {}) as Record<string, unknown>;
			media[component.tipo] = outcome.items;
			input.values.media = media;
			component.items = outcome.items as CopiedComponent['items'];
		}
		return envelopes.failure === undefined ? {} : { stage: 'envelope', cause: envelopes.failure };
	} catch (error) {
		return { stage: 'rescan', cause: error };
	}
}

/** What cloneImageEnvelopes did: the clone's drawing per item lang, and the first failure. */
interface CloneEnvelopes {
	/** lang (null = untranslatable) → the clone's envelope content, for items whose source carried `svg_file_data`. */
	drawings: Map<string | null, string>;
	failure?: unknown;
}

/** A media item that can carry a drawing: an object, and not an external one. */
function isDrawableItem(item: unknown): item is Record<string, unknown> {
	return item !== null && typeof item === 'object' && !isExternalItem(item);
}

/** The drawable media items the SOURCE record stores under `tipo` (none when absent). */
function sourceDrawableItems(input: RecordMediaCopy, tipo: string): Record<string, unknown>[] {
	const items = (input.sourceColumns.media as Record<string, unknown> | null | undefined)?.[tipo];
	return Array.isArray(items) ? items.filter(isDrawableItem) : [];
}

/** The component and both records' path options of one envelope rebuild. */
interface EnvelopeRebuild {
	tipo: string;
	spec: MediaTypeSpec;
	sourcePathOpts: MediaPathOptions;
	targetPathOpts: MediaPathOptions;
}

/**
 * Step 4b, component_image only: rebuild the SVG envelope of each drawable
 * item lang for the clone (media/svg_overlay.ts duplicateSvgEnvelope — the
 * source's file, else its `svg_file_data`, else the default; href repointed at
 * the clone). Never a throw: the first failure is answered (the `envelope`
 * verdict) and the other langs still get theirs.
 */
async function cloneImageEnvelopes(
	input: RecordMediaCopy,
	tipo: string,
	spec: MediaTypeSpec,
	targetPathOpts: MediaPathOptions,
): Promise<CloneEnvelopes> {
	const result: CloneEnvelopes = { drawings: new Map() };
	const items = spec.model === 'component_image' ? sourceDrawableItems(input, tipo) : [];
	if (items.length === 0) return result;
	try {
		// The SOURCE's own record-scoped options: its bucket is its own.
		const resolved = await resolveMediaPathOptions(tipo, input.sectionTipo, input.sourceSectionId);
		const rebuild: EnvelopeRebuild = {
			tipo,
			spec,
			sourcePathOpts: { ...resolved, mediaRoot: targetPathOpts.mediaRoot },
			targetPathOpts,
		};
		for (const item of items) await cloneItemEnvelope(input, rebuild, item, result);
	} catch (error) {
		result.failure = error;
	}
	return result;
}

/** One item lang's envelope (cloneImageEnvelopes); its failure is recorded, never thrown. */
async function cloneItemEnvelope(
	input: RecordMediaCopy,
	rebuild: EnvelopeRebuild,
	item: Record<string, unknown>,
	result: CloneEnvelopes,
): Promise<void> {
	// One identifier on disk per lang — the same fan-out as prepareSvgEnvelopesForKeys.
	const lang = (item.lang as string | null | undefined) ?? null;
	const base = { componentTipo: rebuild.tipo, sectionTipo: input.sectionTipo, lang };
	const svgFileData = svgFileDataOf(item);
	try {
		const written = await duplicateSvgEnvelope(
			rebuild.spec,
			{
				source: {
					identity: { ...base, sectionId: input.sourceSectionId },
					pathOpts: rebuild.sourcePathOpts,
				},
				target: {
					identity: { ...base, sectionId: input.newSectionId },
					pathOpts: rebuild.targetPathOpts,
				},
			},
			svgFileData,
		);
		if (svgFileData !== null && written.content !== null) {
			result.drawings.set(lang, written.content);
		}
	} catch (error) {
		result.failure ??= error;
	}
}

/**
 * The rescanned clone items, each non-external one given the clone's drawing for
 * its lang (when there is one) and, for a component_image, its `lib_data` raster
 * href pointed at the clone's default raster for that lang (withRasterHref).
 */
function withCloneDrawings(
	items: unknown[],
	drawings: ReadonlyMap<string | null, string>,
	rasterUrl: ((lang: string | null) => string) | null,
): unknown[] {
	return items.map((item) => {
		if (!isDrawableItem(item)) return item;
		const lang = (item.lang as string | null | undefined) ?? null;
		const drawing = drawings.get(lang);
		const drawn = drawing === undefined ? item : { ...item, svg_file_data: drawing };
		return rasterUrl === null ? drawn : withRasterHref(drawn, rasterUrl(lang));
	});
}

/**
 * Log + count one incomplete component, and answer its verdict. The failure's
 * text rides the LOG line (and the error's `cause`), never the verdict.
 */
function reportIncomplete(
	input: RecordMediaCopy,
	verdict: MediaCopyVerdict,
	detail: IncompleteDetail = {},
): MediaCopyVerdict {
	const report = detail.copyReport === undefined ? '' : ` — copy report: ${detail.copyReport}`;
	logError(
		new DedaloError('media.operation_failed', {
			message: `duplicateSectionRecord: the media of ${input.sectionTipo}/${input.newSectionId} (a duplicate of ${input.sourceSectionId}) is not a complete copy — component '${verdict.tipo}' stopped at '${verdict.stage}'${report}`,
			cause: detail.cause,
			coordinates: {
				section_tipo: input.sectionTipo,
				source_id: input.sourceSectionId,
				target_id: input.newSectionId,
				component_tipo: verdict.tipo,
				stage: verdict.stage ?? 'unknown',
				source_files: verdict.sourceFiles,
				copied_files: verdict.copiedFiles,
			},
		}),
		{ subsystem: 'duplicate_record' },
	);
	incrementCounter('duplicate_media_incomplete');
	return verdict;
}

/**
 * The history identity of a copied key. A key whose tipo the ontology no longer
 * stores (no model — a node removed from the ontology — or a model with no
 * matrix column) is recorded the way the wipe and revert doors record it: one
 * unsliced, non-translatable lane, lg-nolan (bulk_revert_records.ts
 * wipedMainIdentity). Otherwise the door lane of the working data lang —
 * currentDataLang(), NOT config.menu.dataLang (P0-7/DATA-01): the lane this
 * picks is the one the duplicate's save row is stamped with, so the install
 * default silently audited the copy under a language the operator was not
 * working in.
 */
async function copiedKeyIdentity(tipo: string, storable: boolean): Promise<LaneIdentity> {
	if (!storable) return { tipo, sliced: false, translatable: false, lang: NOLAN };
	// A SPEAKING door (WC-2026-09-27 addendum 2026-09-30): the lane its save
	// writes — effectiveSaveLang(currentDataLang()) via mainIdentity — never a
	// local override (a transliterable/iri copy files where its save does).
	return mainIdentity(tipo, currentDataLang());
}

/**
 * Step 5 of a duplicate — the Time Machine, per copied MAIN component, in its
 * two lanes (relations/dataframe_slots.ts, WC-2026-09-27-bulk-revert-undo-log
 * "two lanes"):
 *   (a) the BACKFILL (PHP tm_record::create previous_data path: history is
 *       empty on a fresh record, so the FULL copied value is stored first,
 *       stamped one minute EARLIER to order before the save) — one row per
 *       language lane holding a value, and the lg-nolan row (the lg-nolan value
 *       + the copy's re-minted frames) when it holds anything;
 *   (b) the SAVE row of the re-save loop's instance lang
 *       (= effectiveSaveLang(currentDataLang()): the data lang for a
 *       translatable, transliterable or iri component, lg-nolan otherwise):
 *       that lane's value — for lg-nolan, the value + the frames.
 * A dataframe SLOT gets no row of its own (its frames ride in the main's
 * lg-nolan lane, and apply_value refuses a slot row).
 */
async function recordDuplicateHistory(
	target: { table: string; sectionTipo: string; sectionId: number },
	copied: readonly CopiedComponent[],
	relationBag: unknown,
	audit: { userId: number; now: Date },
): Promise<void> {
	const saveStamp = historyStamp(audit.userId, null, audit.now);
	const backfillStamp = { userId: audit.userId, timestamp: saveStamp.backfillTimestamp };
	for (const component of copied) {
		const storage = await mainStorage(component.tipo);
		if (storage?.model === 'component_dataframe') continue;
		const identity = await copiedKeyIdentity(component.tipo, storage !== null);
		const state = {
			value: component.items,
			slots: await slotsFromBag(component.tipo, relationBag),
		};
		await recordMainBackfill(target, identity, state, backfillStamp);
		await recordMainHistory(target, identity, { before: state, after: state }, saveStamp);
	}
}
