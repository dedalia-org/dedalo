/**
 * THE IMAGE_ID STEM RULES (T1-10 OD-1 / OD-3, owner rulings 2026-11-13;
 * WC-2026-11-12-image-id-media-file-stem, addendum 2026-11-13).
 *
 * A `component_image` declaring `properties.image_id` names its FILES by a
 * sibling component's value on the record (ontology_path.ts
 * resolveFileIdOverride, PHP component_image::get_id). PHP wrote that value
 * verbatim and let two records share a stem — and then an upload to one
 * overwrote the other's master, a delete of one moved the other's files away,
 * and every duplicate of a stem-named record copied a file onto itself. Two
 * rules close that, both on the SIBLING's write (every door reaches the record-
 * write chokepoint, record_write.ts §3i) and the first one again at the upload
 * door (ingest/process_uploaded_file.ts), before anything is written:
 *
 *   C20 (c) UNIQUE — a stem another record of the same section stores on that
 *       sibling is refused (`media.stem_in_use`, naming the record). ONE folded
 *       probe (db/matrix.ts readOtherSectionIdsHoldingValue).
 *       And (RCD-37) a stem another record of ANY section names a file with at
 *       the same media ADDRESS — the path carries no section, so a virtual of
 *       the same real section, or an unrelated section whose images share the
 *       folder, would overwrite it — is refused too (stem_address.ts).
 *       The ADDRESS includes the record's named bucket (`additional_path`), so a
 *       write of an image_id image's BUCKET sibling is ruled too (RCD-37 review):
 *       the record's stem (stored, or the one the same write stores) is claimed
 *       at the address the new bucket names; a same-write stem + bucket change is
 *       judged at the NEW bucket.
 *   C22 (c) LOCKED — a NON-EMPTY sibling is not CHANGED while any managed file
 *       (file_ops.ts managedFileSlots — the delete/restore/duplicate census)
 *       exists under its current stem (`media.stem_locked`, naming the files and
 *       the remedy: delete the media first). PHP orphaned them.
 *
 * Both run INSIDE the write's transaction, the stored value read under the
 * owner's row lock (readMatrixKeyForUpdate), so the verdict judges the row the
 * UPDATE replaces and a refusal rolls everything back. The duplicate does not
 * reach them: it CLEARS the clone's sibling instead (C20 b, stripImageIdSiblings)
 * so the clone's files land under its own identifier.
 *
 * Which siblings are ruled is an ontology fact (image_id_siblings.ts).
 *
 * The whole-column entries (the Time Machine section restore, the undelete) are
 * ruled at the chokepoint too since 2026-12-13 (RCY-061, record_write.ts
 * columnStemRuledKeys).
 *
 * Gate: test/unit/media_image_id_native.test.ts L12 (unique: save + upload),
 * L13 (locked), L8 (duplicate clears); media_stem_address_native (the address);
 * stem_rules_whole_record_native (the whole-record write and the birth).
 */

import { existsSync } from 'node:fs';
import { relative } from 'node:path';
import { config } from '../../config/config.ts';
import { mediaTypeOf } from '../concepts/media.ts';
import {
	type MatrixRecord,
	readMatrixRecord,
	readOtherSectionIdsHoldingValue,
} from '../db/matrix.ts';
import { type MatrixWriteValues, readMatrixKeyForUpdate } from '../db/matrix_write.ts';
import { acquireValueClaimLock, isInTransaction, withTransaction } from '../db/postgres.ts';
import { DedaloError } from '../errors/dedalo_error.ts';
import { getMatrixTableFromTipo, getModelByTipo } from '../ontology/resolver.ts';
import { managedFileSlots, recordMediaPaths } from './file_ops.ts';
import {
	type ImageIdSibling,
	imageIdSiblingsOf,
	mediaBucketSiblingsOf,
} from './image_id_siblings.ts';
import {
	flatItemsValue,
	isStoredNameRefusal,
	normalizeAdditionalPath,
	resolveAdditionalPathOverride,
	resolveMediaPathOptions,
} from './ontology_path.ts';
import {
	buildMediaLocation,
	buildStoredStemLocation,
	foldStem,
	isStoredStemSegment,
	type MediaIdentity,
	type MediaPathOptions,
	mediaFileStemRefusal,
	mediaItemOfLang,
	stemRecord,
	withCurrentOriginal,
} from './path.ts';
import { acquireStemAddressLocks, findStemAddressHolder } from './stem_address.ts';

export { type ImageIdSibling, imageIdSiblingsOf } from './image_id_siblings.ts';

/** The record a rule judges (RecordWriteTarget's shape, restated to stay a leaf). */
export interface StemRuleOwner {
	table: string;
	sectionTipo: string;
	sectionId: number;
	/**
	 * Media components whose files the caller's own operation retires (a data wipe): their
	 * files hold no name or folder, whatever this write does to it.
	 */
	retiringMedia?: ReadonlySet<string>;
	/** The bucket values this write stores (stem_address.ts StemAddressOwner). */
	pendingBuckets?: ReadonlyMap<string, unknown>;
}

/**
 * A key of a savePath the stem rules judge, with the value it will store: an
 * image_id sibling (`role: 'stem'`) or the `additional_path` sibling of a media
 * component (`role: 'bucket'` — part of the file's address, RCD-37 review, RDA-686).
 */
export interface StemRuledKey {
	sibling: ImageIdSibling;
	value: unknown;
	role: 'stem' | 'bucket';
}

/**
 * Whether `key` is a STEM-RULED key on `sectionTipo` — an image_id sibling, or the
 * bucket sibling of ANY media component (RCZ-124 residual, RDA-686; an image_id image's
 * bucket also claims its stem's new address). The save door's routing question: none takes the
 * atomic append; at the write the save door runs assertMediaBucketValues (the path law)
 * and normalizeStemRuledItems (the stem/address rules, shared with the whole-column doors).
 */
export async function isImageIdSibling(sectionTipo: string, key: string): Promise<boolean> {
	if ((await imageIdSiblingsOf(sectionTipo)).has(key)) return true;
	return (await mediaBucketSiblingsOf(sectionTipo)).has(key);
}

/**
 * THE PATH LAW AT THE SAVE DOOR (RCZ-124 residual): a written `additional_path`
 * sibling of any media component must be a folder the path builder accepts
 * (ontology_path.ts normalizeAdditionalPath — `" < > \ & # ? %`, a control
 * character, a `.`/`..` segment or a NUL are refused). Before, only an image_id
 * image's bucket reached a judge, and a refused folder on an av/3d made every read of
 * the record fail (the emit now falls soft; this stops the value at the write).
 * Throws `media.invalid_identifier` (the component and the refused character in the
 * LOGGED message; the wire carries the registry sentence); the write rolls back. Called
 * by the SAVE door only (record_write.ts stemRuledPath) — never from the shared
 * normaliser: the WHOLE-RECORD doors (TM section restore, undelete, archive restore)
 * put back a value the record held, and the emit reads such a value soft. A TM
 * COMPONENT restore or a bulk-revert undo re-saves one component through the save door
 * and IS judged — a held refused folder is not put back that way.
 */
export async function assertMediaBucketValues(
	sectionTipo: string,
	items: readonly { key: string; value: unknown }[],
): Promise<void> {
	const buckets = await mediaBucketSiblingsOf(sectionTipo);
	if (buckets.size === 0) return;
	for (const item of items) {
		if (!buckets.has(item.key)) continue;
		try {
			normalizeAdditionalPath(flatItemsValue(item.value));
		} catch (error) {
			if (!(error instanceof DedaloError)) throw error;
			throw new DedaloError('media.invalid_identifier', {
				message: `'${item.key}' names a media folder (properties.additional_path): ${error.message}`,
				coordinates: { section_tipo: sectionTipo, tipo: item.key, reason: 'additional_path' },
			});
		}
	}
}

/** The items of a savePath (or bag) that write an image_id sibling, with the value as it will be stored. */
export async function stemRuledKeys(
	sectionTipo: string,
	items: readonly { key: string; value: unknown }[],
): Promise<StemRuledKey[]> {
	if (items.length === 0) return [];
	const siblings = await imageIdSiblingsOf(sectionTipo);
	if (siblings.size === 0) return [];
	const buckets = await mediaBucketSiblingsOf(sectionTipo);
	return items.flatMap((item) => ruledEntriesOf(item.key, item.value, siblings, buckets));
}

/** The ruled entries one written key makes: a stem entry, a bucket entry, both, or none. */
function ruledEntriesOf(
	key: string,
	value: unknown,
	siblings: ReadonlyMap<string, ImageIdSibling>,
	buckets: ReadonlyMap<string, ImageIdSibling>,
): StemRuledKey[] {
	const entries: StemRuledKey[] = [];
	const sibling = siblings.get(key);
	if (sibling !== undefined) entries.push({ sibling, value, role: 'stem' });
	const bucket = buckets.get(key);
	if (bucket !== undefined) entries.push({ sibling: bucket, value, role: 'bucket' });
	return entries;
}

/**
 * THE STORED FORM of an image_id sibling (C20 c, 2026-11-14): its string items
 * are stored TRIMMED. The stem is the trimmed value (stemOf — the resolver's
 * rule), and the uniqueness probe compares the STORED value, folded for letter
 * case and Unicode form but not for spaces: a padded value stored verbatim (' photo_2') would resolve to the same
 * stem as another record's 'photo_2' and never be matched by either record's
 * probe — the shared-files state the rule exists to refuse, created by the
 * engine itself. Storing the stem makes the stored value WHAT THE PROBE READS.
 * Returns the items with every ruled key's string item values trimmed (other
 * items and non-string values untouched), and the ruled keys as they will be
 * stored. A section with no sibling returns the items as given. A BUCKET sibling
 * is ruled as given (the path resolver normalises it itself).
 */
export async function normalizeStemRuledItems<T extends { key: string; value: unknown }>(
	sectionTipo: string,
	items: readonly T[],
): Promise<{ items: T[]; ruled: StemRuledKey[] }> {
	if (items.length === 0) return { items: [...items], ruled: [] };
	const siblings = await imageIdSiblingsOf(sectionTipo);
	const buckets = await mediaBucketSiblingsOf(sectionTipo);
	if (siblings.size + buckets.size === 0) return { items: [...items], ruled: [] };
	const normalized = items.map((item) =>
		siblings.has(item.key) ? { ...item, value: trimmedStringItems(item.value) } : item,
	);
	const ruled = normalized.flatMap((item) =>
		ruledEntriesOf(item.key, item.value, siblings, buckets),
	);
	return { items: normalized, ruled };
}

/** The items array with every string `value` trimmed; anything that is not an item array is returned as is. */
function trimmedStringItems(value: unknown): unknown {
	if (!Array.isArray(value)) return value;
	return value.map((item) => {
		if (item === null || typeof item !== 'object' || Array.isArray(item)) return item;
		const entry = item as { value?: unknown };
		return typeof entry.value === 'string' ? { ...entry, value: entry.value.trim() } : item;
	});
}

/** The stem a stored (or to-be-stored) sibling value names: the resolver's flat rule, trimmed. */
function stemOf(value: unknown): string {
	return flatItemsValue(value).trim();
}

/**
 * §3i — THE STEM RULES over one write's ruled keys, inside the write's
 * transaction (the row lock is the writer's; a refusal rolls the write back):
 * C22 (the name the image's files are addressed by is not changed while files
 * exist under it — a stored stem, or the record's IDENTIFIER when the sibling
 * was empty at upload time: setting the first stem re-addresses those files as
 * surely as a rename does, and PHP orphaned them the same way), then C20 (the
 * new stem is held by no other record of the section — judged under the claim
 * lock of that value, so two concurrent claims serialise instead of both
 * committing).
 */
export async function assertImageIdStemRules(
	owner: StemRuleOwner,
	ruled: readonly StemRuledKey[],
	door: string,
): Promise<void> {
	const moved = await movedBuckets(owner, ruled);
	const claimant = { ...owner, pendingBuckets: pendingBucketsOf(moved) };
	const claimed = new Set<string>();
	for (const { sibling, value } of ruled.filter(isStemKey)) {
		if (await judgeStemChange(claimant, sibling, value, door)) claimed.add(sibling.tipo);
	}
	await claimMovedStems(claimant, ruled, moved, claimed, door);
	await assertNoFilesInMovedFolders(claimant, moved, door);
}

/** Whether a ruled key is a stem (not a bucket) key. */
function isStemKey(key: StemRuledKey): boolean {
	return key.role === 'stem';
}

/** bucket tipo → the value the write stores, for every moved bucket. */
function pendingBucketsOf(moved: readonly StemRuledKey[]): Map<string, unknown> {
	return new Map(moved.map(({ sibling, value }) => [sibling.tipo, value]));
}

/**
 * One stem key of the write: unchanged → false; changed → C22 on the CURRENT
 * address (the stored stem, or the identifier), then the claim of a non-empty
 * new stem at the address the write LEAVES (its own bucket change included).
 */
async function judgeStemChange(
	claimant: StemRuleOwner,
	sibling: ImageIdSibling,
	value: unknown,
	door: string,
): Promise<boolean> {
	const after = stemOf(value);
	const before = stemOf(await readStoredKey(claimant, sibling));
	if (before === after) return false;
	await assertNoFilesUnderStem(claimant, sibling, before === '' ? null : before, door);
	if (after !== '') await claimStem(claimant, sibling, after, door);
	return true;
}

/** The owner's stored value of a ruled key, under the row lock. */
function readStoredKey(owner: StemRuleOwner, sibling: ImageIdSibling): Promise<unknown> {
	return readMatrixKeyForUpdate(
		owner.table,
		owner.sectionTipo,
		owner.sectionId,
		sibling.column,
		sibling.tipo,
	);
}

/** A bucket value as the path reads it ('' = none), or null when the path law refuses it. */
function bucketOf(value: unknown): string | null {
	try {
		return normalizeAdditionalPath(flatItemsValue(value));
	} catch {
		return null;
	}
}

/** The write's bucket keys whose folder differs from the stored one (RCD-37 review). */
async function movedBuckets(
	owner: StemRuleOwner,
	ruled: readonly StemRuledKey[],
): Promise<StemRuledKey[]> {
	const moved: StemRuledKey[] = [];
	for (const key of ruled) {
		if (key.role !== 'bucket') continue;
		const before = bucketOf(await readStoredKey(owner, key.sibling));
		if (before === null || before !== bucketOf(key.value)) moved.push(key);
	}
	return moved;
}

/** The stem `sibling` names after the write: the one it stores, else the stored one. */
async function stemAfterWrite(
	owner: StemRuleOwner,
	sibling: ImageIdSibling,
	ruled: readonly StemRuledKey[],
): Promise<string> {
	const written = ruled.find((key) => isStemKey(key) && key.sibling.tipo === sibling.tipo);
	return stemOf(written !== undefined ? written.value : await readStoredKey(owner, sibling));
}

/**
 * RCD-37 review — a moved BUCKET re-addresses the record's stem: every image_id
 * sibling naming a moved image, not already claimed by this write's stem change,
 * has its stem (the one this write stores, else the stored one) claimed at the
 * address the new bucket names. The section rule is not re-run (it is
 * bucket-agnostic and already held for that stem); only the images whose bucket
 * moved are judged (an unchanged address is not this write's change). An empty
 * stem names the record's identifier, section in it: nothing can collide.
 */
async function claimMovedStems(
	claimant: StemRuleOwner,
	ruled: readonly StemRuledKey[],
	moved: readonly StemRuledKey[],
	claimed: ReadonlySet<string>,
	door: string,
): Promise<void> {
	if (moved.length === 0) return;
	const movedImages = new Set(moved.flatMap(({ sibling }) => sibling.imageTipos));
	for (const sibling of (await imageIdSiblingsOf(claimant.sectionTipo)).values()) {
		if (claimed.has(sibling.tipo)) continue;
		const imageTipos = sibling.imageTipos.filter((tipo) => movedImages.has(tipo));
		if (imageTipos.length > 0) {
			await judgeMovedSibling(claimant, { ...sibling, imageTipos }, ruled, door);
		}
	}
}

/**
 * One image_id sibling whose images' bucket moved: C22 at the address the files have
 * NOW, then the claim of its stem at the address the new bucket names.
 */
async function judgeMovedSibling(
	claimant: StemRuleOwner,
	narrowed: ImageIdSibling,
	ruled: readonly StemRuledKey[],
	door: string,
): Promise<void> {
	// C22, THE BUCKET HALF (RCY-211): the bucket is part of the address the files have
	// NOW (folder + initial_media_path + bucket + stem), so moving it over existing
	// files orphans the master and every derivative exactly as a rename does. Judged at
	// the CURRENT address: the stored stem, or the identifier.
	const storedStem = stemOf(await readStoredKey(claimant, narrowed));
	await assertNoFilesUnderStem(claimant, narrowed, storedStem === '' ? null : storedStem, door);
	const stem = await stemAfterWrite(claimant, narrowed, ruled);
	if (stem === '') return;
	await acquireStemAddressLocks(claimant, narrowed, stem);
	await assertStemAddressFree(claimant, narrowed, stem, door);
}

/**
 * C22, THE BUCKET HALF, for every media component that does not name its files by an
 * `image_id` (RDA-686; those that do are judged with their stem, judgeMovedSibling): a
 * folder that changes over existing files leaves them where no record addresses them —
 * the field shows empty, and a later delete of the record never moves them.
 */
async function assertNoFilesInMovedFolders(
	owner: StemRuleOwner,
	moved: readonly StemRuledKey[],
	door: string,
): Promise<void> {
	if (moved.length === 0) return;
	const stemNamed = new Set(
		[...(await imageIdSiblingsOf(owner.sectionTipo)).values()].flatMap((one) => one.imageTipos),
	);
	const row = await readMatrixRecord(owner.table, owner.sectionTipo, owner.sectionId);
	for (const { sibling } of moved) {
		const named = sibling.imageTipos.filter((tipo) => !stemNamed.has(tipo));
		for (const [componentTipo, folder] of await heldFolders(owner, named, row)) {
			const files = await identifierFiles(owner, componentTipo, folder, row);
			if (files.length > 0) throw folderLocked(owner, sibling, files.join(', '), door);
		}
	}
}

function folderLocked(
	owner: StemRuleOwner,
	sibling: ImageIdSibling,
	files: string,
	door: string,
): DedaloError {
	const sentence =
		`The folder name cannot be changed while media files exist in the current folder ` +
		`(${files}): delete the media first, then change the folder and upload again`;
	return new DedaloError('media.stem_locked', {
		message: `${door}: ${owner.sectionTipo}/${owner.sectionId} ${sibling.tipo} → ${sentence}`,
		publicMessage: sentence,
		details: { files },
		coordinates: {
			section_tipo: owner.sectionTipo,
			section_id: owner.sectionId,
			tipo: sibling.tipo,
			door,
		},
	});
}

/**
 * The files (media-root-relative) a component has under the record's identifier at the
 * address the stored row gives, in every language it stores.
 */
async function identifierFiles(
	owner: StemRuleOwner,
	componentTipo: string,
	additionalPathOverride: string | null,
	row: MatrixRecord | null,
): Promise<string[]> {
	const root = config.media.rootPath;
	const spec = mediaTypeOf((await getModelByTipo(componentTipo)) ?? '');
	if (root === null || spec === null) return [];
	const { sectionTipo, sectionId } = owner;
	const pathOpts: MediaPathOptions = {
		...(await resolveMediaPathOptions(componentTipo, sectionTipo)),
		additionalPathOverride,
	};
	return storedLangs(row, componentTipo).flatMap((lang) =>
		recordMediaPaths(
			spec,
			{ componentTipo, sectionTipo, sectionId, lang },
			withCurrentOriginal(pathOpts, mediaItemOfLang(storedItems(row, componentTipo), lang)),
		)
			.filter((path) => existsSync(path))
			.map((path) => `/${relative(root, path)}`),
	);
}

/** The languages a media component stores an item in — one null for a component with none. */
function storedLangs(row: MatrixRecord | null, componentTipo: string): (string | null)[] {
	const langs = storedItems(row, componentTipo).map((item) => item?.lang ?? null);
	return [...new Set([null, ...langs])];
}

/** A media component's stored items. */
function storedItems(row: MatrixRecord | null, componentTipo: string): { lang?: string }[] {
	const items = (row?.columns.media as Record<string, { lang?: string }[]> | null)?.[componentTipo];
	return Array.isArray(items) ? items : [];
}

/**
 * The folder the stored record names for each of these components. Left out: one whose
 * files the caller's operation retires, and one whose stored folder the path law refuses
 * (it addresses no file, and a curator must be able to correct it).
 */
async function heldFolders(
	owner: StemRuleOwner,
	componentTipos: readonly string[],
	row?: MatrixRecord | null,
): Promise<Map<string, string | null>> {
	const folders = new Map<string, string | null>();
	for (const tipo of componentTipos) {
		if (owner.retiringMedia?.has(tipo) === true) continue;
		try {
			folders.set(
				tipo,
				await resolveAdditionalPathOverride(tipo, owner.sectionTipo, owner.sectionId, row),
			);
		} catch (error) {
			// swallow:probe a stored name no rule can address owns no folder to add
			if (!isStoredNameRefusal(error)) throw error;
		}
	}
	return folders;
}

/**
 * C22 — every managed file of every image the sibling names, under the address
 * the files have NOW (`storedStem`, or null: the record's identifier, the name
 * an upload lands under while the sibling is empty), must be gone before that
 * address changes. The remedy is in the sentence.
 */
async function assertNoFilesUnderStem(
	owner: StemRuleOwner,
	sibling: ImageIdSibling,
	storedStem: string | null,
	door: string,
): Promise<void> {
	const found = await filesUnderStem(owner, sibling, storedStem);
	if (found.length === 0) return;
	const files = found.join(', ');
	const sentence = stemLockedSentence(owner, sibling, storedStem, files);
	throw new DedaloError('media.stem_locked', {
		message: `${door}: ${owner.sectionTipo}/${owner.sectionId} ${sibling.tipo} → ${sentence}`,
		publicMessage: sentence,
		details: { files },
		coordinates: {
			section_tipo: owner.sectionTipo,
			section_id: owner.sectionId,
			tipo: sibling.tipo,
			stem: storedStem ?? '',
			door,
		},
	});
}

/**
 * The remedy sentence of a C22 refusal. A stored stem the stem law refuses (one
 * written before the law narrowed, RCD-17 — or naming another record's files)
 * cannot be reached by the record's media doors, so "delete the media first" is
 * no remedy there: its files are renamed on the media server to the new name.
 * The named record's OWN files never reach this sentence (filesUnderStem drops
 * them, namedRecordFiles): only files no other record addresses are named.
 */
function stemLockedSentence(
	owner: StemRuleOwner,
	sibling: ImageIdSibling,
	storedStem: string | null,
	files: string,
): string {
	if (storedStem === null) {
		return (
			`The file name cannot be set while media files exist under the record's identifier ` +
			`(${files}): delete the media first, then set the file name and upload again`
		);
	}
	const identity = {
		componentTipo: sibling.imageTipos[0] ?? sibling.tipo,
		sectionTipo: owner.sectionTipo,
		sectionId: owner.sectionId,
		lang: null,
	};
	if (mediaFileStemRefusal(storedStem, identity) !== null) {
		return (
			`The file name '${storedStem}' is no longer a valid file name and media files exist under it ` +
			`(${files}): rename those files to the new file name on the media server, then set it`
		);
	}
	return (
		`The file name '${storedStem}' cannot be changed while media files exist under it ` +
		`(${files}): delete the media first, then rename`
	);
}

/**
 * The managed files (media-root-relative) that exist under `stem` for every
 * component_image naming the sibling, on the configured media root. The stored
 * stem is NOT put through the stem law (RCD-17 residual): a value written before
 * the law narrowed (`R&D_1`, `inv#3`) or naming another record's files still has
 * its masters on disk under that name, and a rename would orphan them — except
 * the files the NAMED record addresses itself (namedRecordFiles: they are its
 * own, not the owner's) — only a
 * value that is no single path segment names no file (and stays replaceable).
 * The locations are spelled by buildStoredStemLocation. The options are
 * the SECTION-scoped ones completed with the record's own bucket and the stored
 * stem itself — the record-scoped resolver would re-assert the very value being
 * replaced (SECTION_SCOPED_PATH_OPTION_CALLERS names this site).
 */
async function filesUnderStem(
	owner: StemRuleOwner,
	sibling: ImageIdSibling,
	stem: string | null,
): Promise<string[]> {
	const spec = mediaTypeOf('component_image');
	if (config.media.rootPath === null || spec === null) return [];
	if (stem !== null && !isStoredStemSegment(stem)) return [];
	const found: string[] = [];
	const row = await readMatrixRecord(owner.table, owner.sectionTipo, owner.sectionId);
	const folders = await heldFolders(owner, sibling.imageTipos, row);
	for (const [imageTipo, additionalPathOverride] of folders) {
		const sectionOpts = {
			...(await resolveMediaPathOptions(imageTipo, owner.sectionTipo)),
			additionalPathOverride,
			fileIdOverride: stem,
		};
		const item = mediaItemOfLang(storedItems(row, imageTipo), null);
		const pathOpts = withCurrentOriginal(sectionOpts, item);
		// A stem has NO lang suffix (PHP get_id): one identity per image.
		const identity: MediaIdentity = {
			componentTipo: imageTipo,
			sectionTipo: owner.sectionTipo,
			sectionId: owner.sectionId,
			lang: null,
		};
		const files = existingSlotFiles(spec, identity, pathOpts, stem);
		const claimed = await namedRecordFiles(spec, identity, stem);
		found.push(...files.filter((file) => !claimed.includes(file)));
	}
	return found;
}

/**
 * The managed files (media-root-relative) the record a stored `stem` NAMES
 * through the media-protection grammar addresses for the same image through its
 * OWN record form — empty when there is no stem, it names no record, names the owner, or
 * that record is gone or cannot resolve its form. Such a file is that record's
 * (every other door reads it so, the web server publishes it with that record's
 * marker): it is no file of the owner, so it neither locks the owner's rename
 * nor may the owner's remedy ("rename those files") touch it. A file the named
 * record does NOT address (it names its files by a stem of its own, or another
 * bucket) is the owner's legacy master and still locks.
 */
async function namedRecordFiles(
	spec: NonNullable<ReturnType<typeof mediaTypeOf>>,
	owner: MediaIdentity,
	stem: string | null,
): Promise<string[]> {
	if (stem === null) return [];
	const named = await namedOtherLiveRecord(stem, owner);
	if (named === null) return [];
	const identity: MediaIdentity = { ...owner, ...named };
	const pathOpts = await namedRecordPathOptions(owner.componentTipo, named);
	return pathOpts === null ? [] : existingSlotFiles(spec, identity, pathOpts, null);
}

/**
 * The record `stem` names through the media-protection grammar when it is
 * ANOTHER record than the owner and that record still exists — else null.
 */
async function namedOtherLiveRecord(
	stem: string,
	owner: MediaIdentity,
): Promise<{ sectionTipo: string; sectionId: number } | null> {
	const named = stemRecord(stem);
	if (named === null) return null;
	if (named.sectionTipo === owner.sectionTipo && named.sectionId === owner.sectionId) return null;
	const table = await getMatrixTableFromTipo(named.sectionTipo);
	if (table === null) return null;
	const row = await readMatrixRecord(table, named.sectionTipo, named.sectionId);
	return row === null ? null : named;
}

/**
 * The RECORD form of the named record (its own stem + bucket) — null when its
 * own stored stem is refused by the law: its form addresses nothing, so no
 * file is its and the owner's lock holds.
 */
async function namedRecordPathOptions(
	componentTipo: string,
	named: { sectionTipo: string; sectionId: number },
): Promise<MediaPathOptions | null> {
	try {
		return await resolveMediaPathOptions(componentTipo, named.sectionTipo, named.sectionId);
	} catch (error) {
		if (error instanceof DedaloError && error.code === 'media.invalid_identifier') return null;
		throw error;
	}
}

/**
 * The managed slots of one identity that exist on disk, media-root-relative,
 * named by the stored `stem` — or, null, by the identifier (pathOpts' null stem).
 */
function existingSlotFiles(
	spec: NonNullable<ReturnType<typeof mediaTypeOf>>,
	identity: MediaIdentity,
	pathOpts: MediaPathOptions,
	stem: string | null,
): string[] {
	const existing: string[] = [];
	for (const [quality, extension] of managedFileSlots(spec, pathOpts)) {
		const location =
			stem === null
				? buildMediaLocation(spec, identity, quality, extension, pathOpts)
				: buildStoredStemLocation(spec, identity, stem, quality, extension, pathOpts);
		if (existsSync(location.absolutePath)) existing.push(location.relativePath);
	}
	return existing;
}

/**
 * C20 (c) — THE CLAIM of `stem` by the owner's sibling: under the value's claim
 * lock of the section AND of every media address the stem would name (RCD-37 —
 * a claimant in another section whose files land in the same folder serialises
 * on the address lock), the stem is held by no other record of the section, and
 * no other record's image names a file at one of those addresses. Locks first
 * (section, then addresses in sorted order — one order, so no claimant waits in
 * a cycle), then the probes, so the second claimant sees the first's COMMIT.
 */
async function claimStem(
	owner: StemRuleOwner,
	sibling: ImageIdSibling,
	stem: string,
	door: string,
): Promise<void> {
	await acquireValueClaimLock(owner.sectionTipo, sibling.tipo, foldStem(stem));
	await acquireStemAddressLocks(owner, sibling, stem);
	await assertStemNotHeldElsewhere(owner, sibling, stem, door);
	await assertStemAddressFree(owner, sibling, stem, door);
}

/**
 * RCD-37 — the stem names no file another record's image already names: the
 * section rule cannot see a record of ANOTHER section (a virtual of the same
 * real section, or an unrelated section whose images share the folder), and the
 * media path carries no section. The holder is named with its section.
 */
async function assertStemAddressFree(
	owner: StemRuleOwner,
	sibling: ImageIdSibling,
	stem: string,
	door: string,
): Promise<void> {
	const holder = await findStemAddressHolder(owner, sibling, stem);
	if (holder === null) return;
	const sentence =
		`The file name '${stem}' is already used by record ${holder.sectionTipo}/${holder.sectionId}, ` +
		'whose media files share this folder: choose another one';
	throw new DedaloError('media.stem_in_use', {
		message: `${door}: ${owner.sectionTipo}/${owner.sectionId} ${sibling.tipo} → ${sentence} (${holder.directory})`,
		publicMessage: sentence,
		details: { section_tipo: holder.sectionTipo, section_id: holder.sectionId },
		coordinates: {
			section_tipo: owner.sectionTipo,
			section_id: owner.sectionId,
			tipo: sibling.tipo,
			stem,
			holder: `${holder.sectionTipo}/${holder.sectionId}`,
			door,
		},
	});
}

/**
 * C20 (c) — the stem is held by NO other record of the section on this sibling.
 * One indexed probe; the first holder is named (the curator fixes one record at a time —
 * the others are listed in the log coordinates).
 */
async function assertStemNotHeldElsewhere(
	owner: StemRuleOwner,
	sibling: ImageIdSibling,
	stem: string,
	door: string,
): Promise<void> {
	const holders = await readOtherSectionIdsHoldingValue(
		owner.table,
		owner.sectionTipo,
		sibling.column,
		sibling.tipo,
		stem,
		owner.sectionId,
		5,
		null,
		true, // RCZ-039: under the media volume's equality (foldStem)
	);
	const holder = holders[0];
	if (holder === undefined) return;
	const sentence =
		`The file name '${stem}' is already used by record ${owner.sectionTipo}/${holder} ` +
		'of this section: choose another one';
	throw new DedaloError('media.stem_in_use', {
		message: `${door}: ${owner.sectionTipo}/${owner.sectionId} ${sibling.tipo} → ${sentence}`,
		publicMessage: sentence,
		details: { section_tipo: owner.sectionTipo, section_id: holder },
		coordinates: {
			section_tipo: owner.sectionTipo,
			section_id: owner.sectionId,
			tipo: sibling.tipo,
			stem,
			holders: holders.join(','),
			door,
		},
	});
}

/**
 * THE UPLOAD DOOR's half of C20 (c): the stem the ingest is about to write under
 * (the record-scoped `fileIdOverride`) is held by no other record of the
 * section. Asserted BEFORE the staged file is moved, so a refused upload leaves
 * the staging dir and the media tree as they were. A PHP-era pair that already
 * shares a stem is refused HERE — the save rule never saw it stored.
 */
export async function assertUploadStemFree(identity: MediaIdentity, stem: string): Promise<void> {
	const siblings = await imageIdSiblingsOf(identity.sectionTipo);
	const sibling = [...siblings.values()].find((entry) =>
		entry.imageTipos.includes(identity.componentTipo),
	);
	// No declared sibling: the stem cannot have come from a record value.
	if (sibling === undefined) return;
	const table = await getMatrixTableFromTipo(identity.sectionTipo);
	if (table === null) return;
	const owner = { table, sectionTipo: identity.sectionTipo, sectionId: identity.sectionId };
	// Under the value's claim lock (a save claiming this stem on another record
	// at the same moment waits, or is waited for — never both admitted).
	const judge = async (): Promise<void> => {
		await claimStem(owner, sibling, stem, 'processUploadedFile');
	};
	if (isInTransaction()) await judge();
	else await withTransaction(judge);
}

/** What the duplicate cleared on its clone (C20 b): one entry per stripped sibling. */
export interface ClearedStem {
	/** The sibling tipo whose value the clone does NOT carry. */
	siblingTipo: string;
	/** The source's stem (trimmed flat value) — what the clone's files are NOT named by. */
	stem: string;
	/** The component_image(s) whose files the clone names by its identifier instead. */
	imageTipos: string[];
}

/**
 * C20 (b) — the DUPLICATE strips the clone's image_id sibling(s) from the copied
 * columns, in place, so `duplicateMediaFiles` lands the clone's files under its
 * own identifier (never onto the source's). Returns what was cleared (the
 * duplicate reports it); an empty sibling is not reported. A sibling whose
 * column the copy did not carry is nothing to clear.
 */
export async function stripImageIdSiblings(
	sectionTipo: string,
	values: MatrixWriteValues,
): Promise<ClearedStem[]> {
	const cleared: ClearedStem[] = [];
	for (const sibling of (await imageIdSiblingsOf(sectionTipo)).values()) {
		const bag = keyedBagOf(values[sibling.column]);
		if (bag === null || !(sibling.tipo in bag)) continue;
		const stem = stemOf(bag[sibling.tipo]);
		const { [sibling.tipo]: _dropped, ...kept } = bag;
		if (Object.keys(kept).length === 0) delete values[sibling.column];
		else values[sibling.column] = kept;
		if (stem !== '') {
			cleared.push({ siblingTipo: sibling.tipo, stem, imageTipos: [...sibling.imageTipos] });
		}
	}
	return cleared;
}

/** A copied column as a keyed bag (tipo → items), or null when it is none (absent, null, pre-encoded text). */
function keyedBagOf(column: unknown): Record<string, unknown> | null {
	if (column === null || column === undefined) return null;
	if (typeof column !== 'object' || Array.isArray(column)) return null;
	return column as Record<string, unknown>;
}
