/**
 * MEDIA FILE OPS — the No-hard-delete law + duplication + the deleted/ scan, and
 * the RECORD-level pair that law exists for: delete a record's media and put it
 * back (PHP section_record::remove_section_media_files /
 * restore_deleted_section_media_files, engineering/MEDIA_SPEC.md §5.6 + §8).
 *
 * Ports PHP move_deleted_file (:1929) / rename_old_files (:1193) /
 * duplicate_component_media_files (:1999) / the get_deleted_image natsort scan.
 * Every filesystem touch is confined via assertInsideMediaRoot (the path
 * chokepoint). Files are never hard-deleted — they move to '<dir>/deleted/'.
 *
 * DELETE AND RESTORE ARE ONE PAIR AND LIVE IN ONE FILE. They were not: the
 * remove half sat in `section/record/delete_record.ts` resolving the media root
 * from a bare env key that is normally UNSET (the root is a DERIVED default), so
 * on an ordinary install it moved nothing at all; the restore half — which
 * `MEDIA_SPEC.md` §8 names as the tool_time_machine section-restore touchpoint —
 * did not exist, so an undeleted record reported success with its audio, image or
 * scanned consent form still in `deleted/` and a files_info claiming
 * `file_exist:true`. A half-pair is how that happens; the halves are written
 * against each other here, and the round trip is gated as a round trip
 * (test/unit/media_lifecycle_native.test.ts).
 *
 * NEITHER HALF READS files_info. It is a filesystem-derived CACHE, and a delete
 * is precisely the moment it may be stale (a file added since the last scan would
 * be left behind, live, under a deleted record's name). Both halves enumerate the
 * type's own census — every quality × managed extension, plus the AV POSTERFRAME,
 * which is not a quality and which neither PHP-side caller could reach through
 * files_info either.
 *
 * Datestamp note: this engine WRITES one stamp, `Y-m-d_Hi` (`deletedStampHi`), with a
 * `-1`, `-2`… ladder for a second move in one minute. PHP's pre-overwrite backup
 * (`rename_old_files` :1226) wrote `Y-m-d_Gis`, so the `deleted/` readers read BOTH.
 */

import { existsSync, linkSync, readdirSync, renameSync, statSync, unlinkSync } from 'node:fs';
import { copyFile, readdir, rename, rm } from 'node:fs/promises';
import { basename, dirname } from 'node:path';
import { config } from '../../config/config.ts';
import {
	AUDIO_TR_QUALITY,
	isMediaModel,
	type MediaTypeSpec,
	mediaTypeOf,
} from '../concepts/media.ts';
import { untouchedPathOf } from '../concepts/untouched_path.ts';
import { DedaloError } from '../errors/dedalo_error.ts';
import { isNoHardLinkError } from '../files/durable.ts';
import { getModelByTipo } from '../ontology/resolver.ts';
import { tempSibling } from './atomic.ts';
import { AvRecordHold } from './av_component_claim.ts';
import { assertJobHold } from './job_scope.ts';
import { ensureMediaDir } from './mounted_tree.ts';
import { recordFromColumns, resolveMediaPathOptions } from './ontology_path.ts';
import {
	assertInsideMediaRoot,
	buildMediaIdentifier,
	buildMediaLocation,
	isMediaExtension,
	isMediaLang,
	type MediaIdentity,
	type MediaLocation,
	type MediaPathOptions,
	mediaItemOfLang,
	posterframeLocation,
	subtitlesDir,
	subtitlesPath,
	withCurrentOriginal,
} from './path.ts';
import { MEDIA_SCRIPT_DENY_PATTERN } from './protection.ts';
import { svgOverlayLocation } from './svg_location.ts';
import { MEDIA_ACTIVE_DOCUMENT_EXTENSIONS } from './svg_safety.ts';
import { wireLine } from './wire_line.ts';

/**
 * PHP `date('Y-m-d_Hi')` — the `move_deleted_file` stamp, i.e. every soft-delete:
 * a tier, a twin, a whole record.
 *
 * It is NOT PHP's `rename_old_files` stamp, which is `Y-m-d_Gis`
 * (class.component_media_common.php:1226). `renameOldFiles` below stamps `Hi`
 * for both of its callers; on `processing.ts` (the derivative-replacement pass,
 * which has no PHP counterpart at all) that is simply this engine's own choice,
 * but on `ingest/add_file.ts` — the pre-overwrite upload backup, which IS
 * PHP's rename_old_files — it is a KNOWN, ledgered divergence in the on-disk
 * name. The minute granularity no longer costs recoverability: a second move of
 * one file within a minute takes `<stamp>-1`, `-2`, … and never replaces the
 * first backup (moveToDeleted's ladder, RCX-089), and the deleted/ scan orders by
 * the TIME the stamp names, Hi and Gis alike (deletedVersionOrder, RCX-249).
 */
export function deletedStampHi(now: Date): string {
	const pad = (v: number): string => String(v).padStart(2, '0');
	return (
		`${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}` +
		`_${pad(now.getHours())}${pad(now.getMinutes())}`
	);
}

/** Split an absolute file path into { dir, stem, extension }. */
function splitPath(absolutePath: string): { dir: string; stem: string; extension: string } {
	const slash = absolutePath.lastIndexOf('/');
	const dir = absolutePath.slice(0, slash);
	const fileName = absolutePath.slice(slash + 1);
	const dot = fileName.lastIndexOf('.');
	return {
		dir,
		stem: dot > 0 ? fileName.slice(0, dot) : fileName,
		extension: dot > 0 ? fileName.slice(dot + 1) : '',
	};
}

/**
 * Move a file into '<dir>/deleted[/<bulkProcessId>]/<stem>_deleted_<stamp>[_<k><tipo>_<id>].<ext>'
 * (PHP move_deleted_file :1929). Bulk mode drops the stamp (plain '<stem>.<ext>').
 * `owner` — REQUIRED, the record (section_tipo + section_id) whose file this was
 * (RCZ-015): an `image_id` stem is free text two records — of one section or of two
 * sections sharing a type folder — can hold over time, so only the name can say whose
 * bytes a deleted version holds. Every retirement names its record; `null` is for an
 * overwrite BACKUP (renameOldFiles) only. `<k>` says WHICH retirement: `r` — the
 * record's own deletion (`ofRecordDeletion`, removeSectionMediaFiles), the one state an
 * undelete puts back; `f` — a file-level retirement (a deleted quality or version, a
 * retired stale twin, thumb, overlay, posterframe), deliberately gone while the record
 * lived, so an undelete never brings it back.
 * Returns the target path, or null when the source is absent (idempotent).
 * Inside a held job or claim whose hold is gone it THROWS before moving.
 */
export function moveToDeleted(
	absolutePath: string,
	opts: {
		bulkProcessId?: string;
		now?: Date;
		mediaRoot?: string;
		owner: MediaOwner | null;
		ofRecordDeletion?: true;
	},
): string | null {
	const source = assertInsideMediaRoot(absolutePath, opts.mediaRoot);
	if (!existsSync(source)) return null;
	// A held job / claim that LOST its component moves nothing more (job_scope.ts;
	// a no-op outside one): every delete-to-deleted/ of a quality, a version, an
	// orphan twin or an overlay goes through this door (PRODUCTION §8.1).
	assertJobHold();
	const { dir, stem, extension } = splitPath(source);
	const deletedDir = assertInsideMediaRoot(
		opts.bulkProcessId ? `${dir}/deleted/${opts.bulkProcessId}` : `${dir}/deleted`,
		opts.mediaRoot,
	);
	ensureMediaDir(deletedDir, { mode: 0o775 });
	const extSuffix = extension !== '' ? `.${extension}` : '';
	if (opts.bulkProcessId) {
		// SEC7-138: route bulk delete through moveExclusive to avoid overwriting an existing archive file.
		return moveExclusive(source, (n) =>
			assertInsideMediaRoot(
				`${deletedDir}/${stem}${n === 0 ? '' : `-${n}`}${extSuffix}`,
				opts.mediaRoot,
			),
		);
	}
	const stamp = deletedStampHi(opts.now ?? new Date());
	const base = `${deletedDir}/${stem}_deleted_${stamp}${ownerTag(opts.owner, opts.ofRecordDeletion === true)}`;
	// ONE `-n` ladder per stem × stamp, across every tag (ownerless, `_f`, `_r`): the
	// stamp has minute resolution, so `-n` is what orders a minute's retirements — and an
	// undelete decides by that order (ownVersion). Per-tag ladders would each start at 0.
	const first = nextStampSuffix(dir, stem, extension, stamp);
	return moveExclusive(source, (n) => {
		const suffix = first + n;
		return assertInsideMediaRoot(
			`${base}${suffix === 0 ? '' : `-${suffix}`}${extSuffix}`,
			opts.mediaRoot,
		);
	});
}

/** The record a deleted version belongs to (RCZ-015) — a MediaIdentity is one. */
export interface MediaOwner {
	readonly sectionTipo: string;
	readonly sectionId: number;
}

/**
 * The `_r<section_tipo>_<section_id>` (record deletion) / `_f…` (file-level) owner tag
 * of a deleted/ name (RCZ-015); '' = ownerless.
 */
function ownerTag(owner: MediaOwner | null, ofRecordDeletion: boolean): string {
	if (owner === null) return '';
	const { sectionTipo, sectionId } = owner;
	if (!OWNER_TIPO.test(sectionTipo) || !Number.isSafeInteger(sectionId) || sectionId < 0) {
		throw new DedaloError('media.invalid_identifier', {
			message: `moveToDeleted: owner ${String(sectionTipo)}/${String(sectionId)} is not a record`,
		});
	}
	return `_${ofRecordDeletion ? 'r' : 'f'}${sectionTipo}_${String(sectionId)}`;
}

/**
 * The section_tipo grammar an owner tag carries — ONE source for the writer (OWNER_TIPO)
 * and the reader (DELETED_VERSION_STAMP): config/tipo_code.ts TIPO_PATTERN, bounded.
 */
const OWNER_TIPO_SOURCE = '[a-z]{1,32}[0-9]{1,16}';
const OWNER_TIPO = new RegExp(`^${OWNER_TIPO_SOURCE}$`);

/** How many `-n` suffixes a stamped deleted/ name tries before it refuses. */
const DELETED_NAME_LADDER = 1000;

/**
 * Move `source` to the first FREE name of the ladder `nameAt(0)`, `nameAt(1)`, …
 * — never over an existing file (RCX-089). The stamp is minute-granular (PHP
 * move_deleted_file's `Y-m-d_Hi`), so two overwrites of one master within a
 * minute named the same deleted/ file, and `rename` silently replaced the first
 * backup: the archival original was gone. The claim of a name is a hard LINK
 * (exclusive: EEXIST when taken, even by a concurrent mover), then the source is
 * unlinked. Where the filesystem has no hard links (EPERM/ENOTSUP/EXDEV on some
 * network shares) the name is checked, then renamed — exact for sequential
 * movers, which a held component makes every mover of one master.
 */
function moveExclusive(source: string, nameAt: (n: number) => string): string {
	for (let n = 0; n < DELETED_NAME_LADDER; n += 1) {
		const target = nameAt(n);
		const claimed = claimName(source, target);
		if (claimed === 'taken') continue;
		if (claimed === 'linked') unlinkSync(source);
		else renameSync(source, target);
		return target;
	}
	throw new DedaloError('media.operation_failed', {
		message: `moveToDeleted: ${String(DELETED_NAME_LADDER)} deleted/ names of ${source} are taken`,
	});
}

/** The first `-n` after every deleted version of `stem` that carries `stamp` (any tag). */
function nextStampSuffix(dir: string, stem: string, extension: string, stamp: string): number {
	const { date, seconds } = parseDeletedVersion('', stamp, 0);
	let next = 0;
	for (const version of deletedVersionsIn(dir, stem, extension)) {
		if (version.date === date && version.seconds === seconds) {
			next = Math.max(next, version.suffix + 1);
		}
	}
	return next;
}

/** Link `source` at `target`: linked, taken (EEXIST), or no-links (rename after a check). */
function claimName(source: string, target: string): 'linked' | 'taken' | 'no-links' {
	try {
		linkSync(source, target);
		return 'linked';
	} catch (error) {
		// swallow:probe the errno names the outcome: taken, or no hard links here
		const code = (error as NodeJS.ErrnoException).code;
		if (code === 'EEXIST') return 'taken';
		if (!isNoHardLinkError(error)) throw error;
		return existsSync(target) ? 'taken' : 'no-links';
	}
}

/**
 * Back up any existing file at `absolutePath` into deleted/ BEFORE it is
 * overwritten (PHP rename_old_files :1193). No-op (null) when nothing is there.
 */
export function renameOldFiles(
	absolutePath: string,
	now: Date = new Date(),
	mediaRoot?: string,
): string | null {
	// An overwrite backup is no state of a record an undelete puts back: ownerless.
	return existsSync(assertInsideMediaRoot(absolutePath, mediaRoot))
		? moveToDeleted(absolutePath, { now, mediaRoot, owner: null })
		: null;
}

/**
 * Put a file renameOldFiles moved into deleted/ BACK at `target`, after the step
 * that was to replace it failed: a failed replace must leave the tier as it was,
 * never with no file at its path. Best-effort and never throws — the caller is
 * already propagating the replace's own error; a failed restore is LOGGED with
 * the backup's path (where the file still is). `who` names the door in the log.
 */
export function restoreBackedUp(backup: string, target: string, who: string): void {
	try {
		renameSync(backup, target);
	} catch (error) {
		console.error(
			`[media] ${who}: the previous file could not be restored from ${backup}: ${(error as Error).message}`,
		);
	}
}

/**
 * Copy every existing quality × extension file of a source identity to a target
 * identity (PHP duplicate_component_media_files :1999). Returns the created
 * absolute paths. The caller then refreshStoredFilesInfo + save on the target so
 * files_info carries the target's paths, not the source's.
 *
 * ASYNCHRONOUS because the copies are WHOLE MEDIA FILES and this runs on the
 * request path (duplicate_record): one record can hold several components, each
 * with every quality × managed extension on disk, so a synchronous copy here
 * blocks the single event loop for the sum of them and every other request on
 * the install waits. Only the byte copy is async — the existsSync/mkdirSync
 * around it are O(1) metadata syscalls (gate:
 * test/unit/sync_io_on_request_path_tripwire.test.ts).
 */
export async function duplicateMediaFiles(
	spec: MediaTypeSpec,
	source: MediaIdentity,
	target: MediaIdentity,
	pathOpts: { source: MediaPathOptions; target: MediaPathOptions },
): Promise<string[]> {
	const at = (identity: MediaIdentity, opts: MediaPathOptions): string[] =>
		managedFileSlots(spec, pathOpts.source).map(
			([quality, extension]) =>
				buildMediaLocation(spec, identity, quality, extension, opts).absolutePath,
		);
	return copyPresentFiles(source, target, at(source, pathOpts.source), at(target, pathOpts.target));
}

/**
 * Copy what a media component keeps beside its quality files: the posterframe (av, 3d)
 * and the subtitles (av). Neither is a quality, so no slot walk reaches them, and the
 * duplicate lost a still a curator had chosen without a word (RDA-171); a 3d one is
 * captured in the browser and nothing here can rebuild it. The image SVG envelope is not
 * copied: it names the record's own image, so the duplicate writes the clone its own.
 */
async function duplicateSideFiles(
	spec: MediaTypeSpec,
	source: MediaIdentity,
	target: MediaIdentity,
	pathOpts: { source: MediaPathOptions; target: MediaPathOptions },
): Promise<void> {
	const langs = await subtitleLangs(spec, source, pathOpts.source);
	const at = (identity: MediaIdentity, opts: MediaPathOptions): string[] => [
		...[posterframeLocation(spec, identity, opts)?.absolutePath ?? []].flat(),
		...langs.map((lang) => subtitlesPath(identity, lang, opts.mediaRoot)),
	];
	await copyPresentFiles(source, target, at(source, pathOpts.source), at(target, pathOpts.target));
}

/** Copy each file of `from` that is on disk to the path at its place in `to`. */
async function copyPresentFiles(
	source: MediaIdentity,
	target: MediaIdentity,
	from: readonly string[],
	to: readonly string[],
): Promise<string[]> {
	const created: string[] = [];
	for (const [index, path] of from.entries()) {
		if (existsSync(path))
			created.push(await copyToClone(source, target, path, to[index] as string));
	}
	return created;
}

async function copyToClone(
	source: MediaIdentity,
	target: MediaIdentity,
	from: string,
	to: string,
): Promise<string> {
	if (to === from) {
		// NEVER COPY A FILE ONTO ITSELF — an INVARIANT since T1-10 OD-1 was ruled
		// (2026-11-13): the duplicate CLEARS the clone's `properties.image_id`
		// sibling before the insert (duplicate_record.ts, stem_rules.ts
		// stripImageIdSiblings), so the clone's files land under its identifier,
		// and the stem rules refuse a stem two records would share. Two identities
		// resolving to ONE path means one of those doors was bypassed: stop loudly,
		// write nothing (the duplicate reports the component as incomplete, 'copy').
		throw new DedaloError('internal.invariant', {
			message: `duplicateMediaFiles: the copy of '${target.componentTipo}' resolves to the source's own file (${basename(from)}) — the clone's image_id sibling was not cleared, or two records share a stem the stem rules refuse; nothing was copied`,
			coordinates: {
				section_tipo: target.sectionTipo,
				component_tipo: target.componentTipo,
				source_id: source.sectionId,
				target_id: target.sectionId,
			},
		});
	}
	ensureMediaDir(dirname(to), { mode: 0o775 });
	// SEC7-138: copy via temp sibling + atomic rename so live target paths never hold partial bytes.
	const tmp = tempSibling(to);
	try {
		await copyFile(from, tmp);
		await rename(tmp, to);
	} catch (error) {
		await rm(tmp, { force: true }).catch(() => {
			// swallow:cleanup best-effort temp file removal after failed duplicate
		});
		throw error;
	}
	return to;
}

/**
 * EVERY `[quality, extension]` slot a media type may hold on disk — the ONE
 * census behind duplicate, record-delete and record-restore, so those three can
 * never disagree about what "this record's files" means.
 *
 * It is the MANAGED extension list, never the BUILT one. A walk that enumerates
 * only what the engine builds silently drops the pdf COVER (built whether or not
 * the config lists it) and every configured-but-refused legacy file — which on a
 * copy left the duplicate without the only visual a pdf has in a list view, and
 * on a delete would leave a live file behind under a deleted record's name. See
 * MediaTypeSpec.managedExtensions for the measurement.
 *
 * A MASTER WHOSE TYPE LEFT THE ACCEPTED UPLOADS IS STILL THE RECORD'S (RDA-1742). The
 * managed list is today's config, and an administrator may narrow it: the original is
 * then named only by the record (`original_normalized_name`, `modified_normalized_name`,
 * which `files_info` reads). `masters` brings those extensions (path.ts
 * withCurrentOriginal), so no mover leaves behind a file the record still lists.
 *
 * The thumb tier is the one exception: `files_info` scans it with
 * `config.media.thumb.extension` alone, so any other file there could never be
 * indexed and is not this record's.
 */
export function managedFileSlots(
	spec: MediaTypeSpec,
	masters: Pick<MediaPathOptions, 'currentOriginalExtension' | 'currentModifiedExtension'>,
): [string, string][] {
	const thumbQuality = config.media.thumb.quality;
	const qualities = [...spec.qualities];
	if (spec.hasThumb && !qualities.includes(thumbQuality)) qualities.push(thumbQuality);
	const slots: [string, string][] = [];
	for (const quality of qualities) {
		const extensions =
			quality === thumbQuality ? [config.media.thumb.extension] : spec.managedExtensions;
		for (const extension of extensions) slots.push([quality, extension]);
	}
	slots.push(...unlistedMasterSlots(spec, spec.originalQuality, masters.currentOriginalExtension));
	const retouched = config.media.imageQualityRetouched;
	slots.push(...unlistedMasterSlots(spec, retouched, masters.currentModifiedExtension));
	return slots;
}

/** Names no media type ever had: a script the web server denies, or a page a browser runs. */
const SCRIPT_EXTENSION = new RegExp(`^(?:${MEDIA_SCRIPT_DENY_PATTERN})$`, 'i');
const ACTIVE_EXTENSIONS: ReadonlySet<string> = new Set([
	...MEDIA_ACTIVE_DOCUMENT_EXTENSIONS,
	'js',
	'mjs',
]);

function isActiveExtension(extension: string): boolean {
	return SCRIPT_EXTENSION.test(extension) || ACTIVE_EXTENSIONS.has(extension.toLowerCase());
}

/**
 * The slot of a master the record names in a type the managed list no longer holds: one, or
 * none. The name is DATA, and an archive's is untrusted input (archive/restore.ts
 * refuseUnderivedMediaPaths): it never makes a script or a page a file of the record.
 */
function unlistedMasterSlots(
	spec: MediaTypeSpec,
	quality: string,
	extension: string | null | undefined,
): [string, string][] {
	if (extension == null || !isMediaExtension(extension) || isActiveExtension(extension)) return [];
	if (!spec.qualities.includes(quality) || spec.managedExtensions.includes(extension)) return [];
	return [[quality, extension]];
}

/**
 * List the deleted versions of ONE quality × extension (PHP get_deleted_image /
 * restore_component_media_files, both `glob("<id>_*.<ext>")` + natsort):
 * '<quality dir>/deleted/<stem>_deleted_<stamp>.<ext>' (exactly — see
 * deletedVersionName), natural-sorted, newest last. Absolute
 * paths. Used by time-machine reads to recover a soft-deleted file.
 *
 * THE EXTENSION IS PART OF THE MATCH, as it is in PHP's glob. Keying on the STEM
 * alone was harmless while a tier held exactly one file and is not any more — the
 * engine BUILDS alternate-extension twins since 2026-08-07, so a stem-only scan
 * of the default tier answers with the '.avif' twin's soft-deleted bytes as
 * readily as the '.jpg' it was asked for, and a restore would then write those
 * bytes to the '.jpg' path. Every browser would refuse the result.
 */
export function listDeletedVersions(
	spec: MediaTypeSpec,
	identity: MediaIdentity,
	quality: string,
	extension: string,
	pathOpts: MediaPathOptions,
): string[] {
	const location = buildMediaLocation(spec, identity, quality, extension, pathOpts);
	const { dir, stem, extension: cleanExtension } = splitPath(location.absolutePath);
	return listDeletedIn(dir, stem, cleanExtension);
}

/**
 * EXACTLY one stem's soft-deleted name: `<stem>_deleted_<stamp>.<ext>`, the
 * `moveToDeleted` shape. The stamp is `Y-m-d_Hi` (this engine, PHP
 * move_deleted_file) or `Y-m-d_Gis` (PHP rename_old_files, 1–2 hour digits), so
 * the time part is 3–6 digits.
 *
 * NOT a `<stem>_` prefix (PHP's `glob("<id>_*")`). That was safe only while every
 * stem was an identifier ending in a section_id; an `image_id` stem is free text
 * (T1-10), and the prefix of 'coin' matches 'coin_reverse_deleted_…' — another
 * record's soft-deleted bytes, which a restore would then move into this record's
 * live file (T1-10 review).
 */
function deletedVersionName(stem: string, extension: string): { test(name: string): boolean } {
	const prefix = `${stem}_deleted_`;
	const suffix = extension === '' ? '' : `.${extension}`;
	return { test: (name) => isFramedBy(name, prefix, suffix, DELETED_VERSION_STAMP) };
}

/**
 * The date + time stamp between a deleted version's stem and its extension, the
 * owner tag `_<r|f><section_tipo>_<section_id>` every retirement adds (RCZ-015), and the
 * uniqueness suffix `-<n>` moveToDeleted adds when a minute already holds one (RCX-089).
 * Groups: date, time, kind, owner tipo, owner id, suffix.
 */
const DELETED_VERSION_STAMP = new RegExp(
	`^([0-9]{4}-[0-9]{2}-[0-9]{2})_([0-9]{3,6})(?:_([rf])(${OWNER_TIPO_SOURCE})_([0-9]{1,16}))?(?:-([0-9]{1,4}))?$`,
);

/**
 * The record a file of a deleted/ folder was retired from, read from its owner tag; null
 * for an ownerless name and for any name that is not a deleted version. The same reading an
 * undelete trusts (ownVersion).
 */
export function deletedVersionOwner(fileName: string): MediaOwner | null {
	const at = fileName.lastIndexOf(DELETED_MARK);
	if (at < 0) return null;
	const tail = fileName.slice(at + DELETED_MARK.length);
	const dot = tail.lastIndexOf('.');
	return parseDeletedVersion('', dot < 0 ? tail : tail.slice(0, dot), 0).owner;
}

/** Between a retired file's stem and its stamp. */
const DELETED_MARK = '_deleted_';

/**
 * The ORDER of deleted versions (RCX-249): by the TIME the stamp names, never by
 * the name. A PHP-era `Gis` stamp (5–6 digits, h:mm:ss) and this engine's `Hi`
 * (3–4 digits, h:mm) of one day compared as numbers ranked any Gis above any Hi
 * — 9:05:00 ('90500') after 21:00 ('2100'), so an undelete restored the wrong
 * version. Key: date, seconds of the day, the `-n` suffix, then the file's mtime
 * (two Hi stamps of one minute, written before the suffix existed).
 */
function deletedVersionOrder(a: DeletedVersion, b: DeletedVersion): number {
	return (
		a.date.localeCompare(b.date) ||
		a.seconds - b.seconds ||
		a.suffix - b.suffix ||
		a.mtimeMs - b.mtimeMs
	);
}

interface DeletedVersion {
	path: string;
	date: string;
	seconds: number;
	suffix: number;
	mtimeMs: number;
	/** The record whose file this was (RCZ-015); null = ownerless (an older name, a backup). */
	owner: MediaOwner | null;
	/** True for the record's own deletion (`_r`), false for a file-level retirement (`_f`). */
	ofRecordDeletion: boolean;
}

/** Parse a deleted version's stamp (already validated by DELETED_VERSION_STAMP). */
function parseDeletedVersion(path: string, stamp: string, mtimeMs: number): DeletedVersion {
	const [, date = '', time = '', kind, ownerTipo, ownerId, suffix = '0'] =
		DELETED_VERSION_STAMP.exec(stamp) ?? [];
	const seconds =
		time.length <= 4
			? Number(time.slice(0, -2)) * 3600 + Number(time.slice(-2)) * 60
			: Number(time.slice(0, -4)) * 3600 + Number(time.slice(-4, -2)) * 60 + Number(time.slice(-2));
	return {
		path,
		date,
		seconds,
		suffix: Number(suffix),
		mtimeMs,
		owner:
			ownerTipo === undefined || ownerId === undefined
				? null
				: { sectionTipo: ownerTipo, sectionId: Number(ownerId) },
		ofRecordDeletion: kind === 'r',
	};
}

/**
 * `name` is `prefix` + a `middle`-shaped run + `suffix` — the retired
 * `new RegExp('^' + escaped(prefix) + middle + escaped(suffix) + '$')` without
 * a runtime pattern the ReDoS lint cannot see (W3, G2 class). Exact: the frame
 * is literal and the middle's length is forced by the name's.
 */
export function isFramedBy(name: string, prefix: string, suffix: string, middle: RegExp): boolean {
	if (name.length < prefix.length + suffix.length) return false;
	if (!name.startsWith(prefix) || !name.endsWith(suffix)) return false;
	return middle.test(name.slice(prefix.length, name.length - suffix.length));
}

/**
 * The deleted/ scan itself, on a plain directory + stem + extension — shared by
 * `listDeletedVersions` (quality files) and the POSTERFRAME restore, which is not
 * a quality and so has no `buildMediaLocation` to go through.
 */
function listDeletedIn(dir: string, stem: string, extension: string): string[] {
	return deletedVersionsIn(dir, stem, extension).map((version) => version.path);
}

/** The deleted versions of one stem × extension, oldest first (listDeletedIn's records). */
function deletedVersionsIn(dir: string, stem: string, extension: string): DeletedVersion[] {
	const deletedDir = `${dir}/deleted`;
	if (!existsSync(deletedDir)) return [];
	const versionName = deletedVersionName(stem, extension);
	const prefixLength = `${stem}_deleted_`.length;
	const suffixLength = extension === '' ? 0 : extension.length + 1;
	const versions: DeletedVersion[] = [];
	for (const name of readdirSync(deletedDir)) {
		if (!versionName.test(name)) continue;
		const path = `${deletedDir}/${name}`;
		const stat = regularFileStat(path);
		if (stat === null) continue;
		const stamp = name.slice(prefixLength, name.length - suffixLength);
		versions.push(parseDeletedVersion(path, stamp, stat.mtimeMs));
	}
	// Oldest first, by the time the stamp names (RCX-249) — see deletedVersionOrder.
	return versions.sort(deletedVersionOrder);
}

/** A regular file's stat, or null (absent, unreadable or not a file). */
function regularFileStat(path: string): { mtimeMs: number } | null {
	try {
		const stat = statSync(path);
		return stat.isFile() ? { mtimeMs: stat.mtimeMs } : null;
	} catch {
		return null;
	}
}

// ---------------------------------------------------------------------------
// The record-level pair: delete a record's media, and put it back
// ---------------------------------------------------------------------------

/** One media component this pass handled (PHP returns `{tipo, model}` objects). */
export interface SectionMediaComponent {
	tipo: string;
	model: string;
}

/** What a record-level media pass did. `errors` is never thrown away. */
export interface SectionMediaFilesOutcome {
	/** The media components actually walked, in column order. */
	components: SectionMediaComponent[];
	/** Absolute paths of the files this pass moved (targets). */
	files: string[];
	/**
	 * Per-component failures. PHP logs and continues here, and so do we: one
	 * unreadable component may not abort the other five, and a delete whose media
	 * pass half-ran must SAY so rather than report a clean sweep. The caller
	 * surfaces them; nothing is silently narrowed.
	 */
	errors: string[];
}

/** Options shared by both directions. `mediaRoot` is the scratch-root seam. */
export interface SectionMediaFilesOptions {
	now?: Date;
	mediaRoot?: string;
	/** Bulk-import batch id — drops the datestamp (PHP move_deleted_file). */
	bulkProcessId?: string;
	/**
	 * `properties.additional_path` values the CALLER already knows, keyed by
	 * component tipo — authoritative, and resolved from here otherwise.
	 *
	 * It exists because `additional_path` is a NAMED bucket folder taken from
	 * ANOTHER COMPONENT'S VALUE IN THIS RECORD (rsc165's Certificate of Cession and
	 * Questionnaire files live in one), so resolving it needs the record to be
	 * readable — and the section delete runs POST-COMMIT, when the row is already
	 * gone. Left to resolve itself there, the walk falls back to the numeric bucket
	 * and sweeps a folder the ingest never wrote to, i.e. leaves the files live
	 * under a deleted record's name.
	 *
	 * Both delete doors hand over the pre-delete record instead — see `snapshot`
	 * below, which resolves this per component from it. This field stays for the
	 * caller that knows the bucket outright (and for the gates); a caller whose
	 * row IS readable can omit both, and the resolution below is exact.
	 */
	additionalPathOverrides?: Record<string, string | null>;
	/**
	 * The record's FULL jsonb columns (the Time Machine snapshot shape:
	 * `{media:{…}, string:{…}, …}`) — the readable form of the same problem
	 * `additionalPathOverrides` solves, for the caller that HAS the snapshot and
	 * should not have to re-implement PHP's `get_additional_path` to use it.
	 *
	 * Given it, the bucket of a component declaring `properties.additional_path`
	 * is read from the SNAPSHOT's sibling value instead of from the (already
	 * deleted, or about-to-be-emptied) row. An explicit `additionalPathOverrides`
	 * entry still wins; a component that declares no `additional_path` is
	 * untouched by either.
	 */
	snapshot?: Record<string, unknown>;
	/**
	 * The caller's RECORD-WIDE av hold (A1-01 review M3: av_component_claim.ts
	 * holdRecordAvComponents), taken BEFORE it wrote anything so a busy component
	 * refused the whole delete / restore. The two movers move an av identity's
	 * files only under a hold of its whole component: this one (a component it
	 * does not cover yet is taken here), or — without it — the mover's own for
	 * the pass. Ignored by the read-only walks.
	 */
	avHold?: AvRecordHold;
}

/**
 * Run a MOVER pass under a record av hold — the caller's, or the pass's own
 * (released after). See `SectionMediaFilesOptions.avHold`.
 */
async function withMoverAvHold<T>(
	sectionTipo: string,
	sectionId: number,
	options: SectionMediaFilesOptions,
	work: (hold: AvRecordHold) => Promise<T>,
): Promise<T> {
	if (options.avHold !== undefined) return await work(options.avHold);
	const own = new AvRecordHold(sectionTipo, sectionId);
	try {
		return await work(own);
	} finally {
		own.release();
	}
}

/**
 * The movers' hold rule: a media identity's files move only while the hold has
 * its WHOLE component (every lang), re-checked on disk per identity (A1-01
 * review F3). Every media model (RCZ-122 — the av-only rule let a delete or a
 * restore move an image/svg/3d/pdf ingest's files mid-write). A component
 * another holder has (a build, an upload, a rebuild door), or a hold reclaimed
 * meanwhile, THROWS `media.build_running` — the walk reports it as that
 * component's error and its files stay where they are (recoverable: re-run the
 * sweep), never moved under a writer.
 */
function requireMoverSlot(hold: AvRecordHold, identity: MediaIdentity): void {
	hold.require(identity.componentTipo);
}

/**
 * The image SVG envelope of an identity (component_image only), or null. Not a
 * quality slot — no quality walk reaches it — so the movers retire and restore
 * it beside the posterframe (RCZ-156: a delete or a wipe left it live, and a
 * re-upload to the freed address repointed the deleted record's drawing).
 */
function envelopePathOf(
	spec: MediaTypeSpec,
	identity: MediaIdentity,
	pathOpts: MediaPathOptions,
): string | null {
	return spec.model === 'component_image'
		? svgOverlayLocation(spec, identity, pathOpts).absolutePath
		: null;
}

/**
 * Walk a record's `media` column and hand each media component's identity to
 * `handle`. The two directions differ ONLY in what `handle` does, so the
 * ontology resolution, the model gate, the per-lang identity fan-out and the
 * error contract are written once.
 *
 * The per-item `lang` fan-out mirrors `duplicate_record.ts`: a translatable media
 * component stores one item per lang and each has its own identifier on disk, so
 * a pass that assumed `lang:null` would leave every translated file behind. With
 * no stored items at all we still walk once with `lang:null` — the column key
 * exists, so the record HAD this component, and its files must not survive it.
 */
async function walkSectionMedia(
	sectionTipo: string,
	sectionId: number,
	mediaColumn: Record<string, unknown[]> | null | undefined,
	options: SectionMediaFilesOptions,
	handle: (
		spec: MediaTypeSpec,
		identity: MediaIdentity,
		pathOpts: MediaPathOptions,
	) => string[] | Promise<string[]>,
): Promise<SectionMediaFilesOutcome> {
	const mediaRoot = options.mediaRoot;
	const outcome: SectionMediaFilesOutcome = { components: [], files: [], errors: [] };
	if (mediaColumn === null || mediaColumn === undefined) return outcome;

	for (const [componentTipo, rawItems] of Object.entries(mediaColumn)) {
		const model = await getModelByTipo(componentTipo);
		const spec = model === null || !isMediaModel(model) ? null : mediaTypeOf(model);
		if (model === null || spec === null) {
			// PHP logs an ERROR ("Inconsistent data in media column") and skips. It is
			// reported rather than swallowed: a non-media tipo in the media column is a
			// data fault someone has to see, and on the delete side it is also a file
			// that may still be live.
			outcome.errors.push(
				`media column of ${sectionTipo}/${String(sectionId)} holds '${componentTipo}', whose model is ` +
					`${model === null ? 'unknown' : `'${model}'`} — not a media component; its files were NOT touched`,
			);
			continue;
		}
		try {
			// THE RECORD-SCOPED RESOLUTION (three arguments), so `additional_path`'s
			// NAMED bucket is honoured: the ingest wrote there, and a delete that swept
			// the numeric bucket instead would leave those files live. A caller-supplied
			// value wins — see SectionMediaFilesOptions.additionalPathOverrides for the
			// post-commit case where the record can no longer be read at all.
			// A SNAPSHOT is read as the record itself — the same sibling rule, so
			// `additional_path`'s bucket AND `image_id`'s file stem (T1-10) are the
			// pre-delete row's, never a fallback to the identifier / numeric bucket.
			const resolved = await resolveMediaPathOptions(
				componentTipo,
				sectionTipo,
				sectionId,
				options.snapshot === undefined
					? {}
					: { record: recordFromColumns(sectionTipo, sectionId, options.snapshot) },
			);
			const explicit = options.additionalPathOverrides?.[componentTipo];
			const pathOpts: MediaPathOptions = {
				...resolved,
				...(explicit === undefined ? {} : { additionalPathOverride: explicit }),
				mediaRoot,
			};
			const items = Array.isArray(rawItems) ? (rawItems as { lang?: string | null }[]) : [];
			const langs = new Set<string | null>();
			for (const item of items) {
				langs.add((item as { lang?: string } | null)?.lang ?? null);
			}
			if (langs.size === 0) langs.add(null);
			for (const lang of langs) {
				const identity: MediaIdentity = { componentTipo, sectionTipo, sectionId, lang };
				const ofItem = withCurrentOriginal(pathOpts, mediaItemOfLang(items, lang));
				outcome.files.push(...(await handle(spec, identity, ofItem)));
			}
			outcome.components.push({ tipo: componentTipo, model });
		} catch (error) {
			// The wire sentence (RCZ-272 class): the errors reach callers that answer
			// a curator (the TM restore); the raw text (an fs path) goes to the log.
			outcome.errors.push(wireLine(`${componentTipo} (${model})`, error));
		}
	}
	return outcome;
}

/**
 * Move EVERY file of a deleted record's media into its own `deleted/` folder
 * (PHP section_record::remove_section_media_files → component_media_common::
 * remove_component_media_files → move_deleted_file, plus component_av's override
 * for the posterframe).
 *
 * Recoverable by construction: this is a move, and `restoreDeletedSectionMediaFiles`
 * below is the exact inverse. Files that are already absent are silent no-ops
 * (`moveToDeleted` returns null), so the pass is idempotent — which matters
 * because it runs POST-COMMIT, after the row is already gone.
 */
export async function removeSectionMediaFiles(
	sectionTipo: string,
	sectionId: number,
	mediaColumn: Record<string, unknown[]> | null | undefined,
	options: SectionMediaFilesOptions = {},
): Promise<SectionMediaFilesOutcome> {
	const now = options.now ?? new Date();
	return withMoverAvHold(sectionTipo, sectionId, options, (hold) =>
		walkSectionMedia(
			sectionTipo,
			sectionId,
			mediaColumn,
			options,
			async (spec, identity, pathOpts) => {
				requireMoverSlot(hold, identity);
				const moved: string[] = [];
				const owned = [
					...recordMediaPaths(spec, identity, pathOpts),
					...(await subtitlePaths(spec, identity, pathOpts)),
				];
				for (const path of owned) {
					const target = moveToDeleted(path, {
						now,
						mediaRoot: pathOpts.mediaRoot,
						bulkProcessId: options.bulkProcessId,
						owner: identity,
						ofRecordDeletion: true,
					});
					if (target !== null) moved.push(target);
				}
				dropTranscribableAudio(spec, identity, pathOpts);
				await dropFragments(spec, identity, pathOpts);
				return moved;
			},
		),
	);
}

/**
 * Unlink the `audio_tr` WAV of a recording — the speech-recognition extract, the one av
 * file that is a THROWAWAY (rebuilt on demand, never listed, never archived), so it is
 * dropped and not moved to deleted/. Returns whether there was one. Every door that ends
 * the recording it was extracted from calls this: the transcription tool's own delete, a
 * replaced original, a deleted record (RDA-082: it outlived all but the first).
 */
export function dropTranscribableAudio(
	spec: MediaTypeSpec,
	identity: MediaIdentity,
	pathOpts: MediaPathOptions,
): boolean {
	if (spec.model !== 'component_av') return false;
	const { absolutePath } = transcribableAudioLocation(spec, identity, pathOpts);
	if (!existsSync(absolutePath)) return false;
	assertJobHold();
	unlinkSync(absolutePath);
	return true;
}

/** The names in a folder, [] when it is not there. Async: subtitles/ holds a file per recording. */
async function namesIn(dir: string): Promise<string[]> {
	return existsSync(dir) ? readdir(dir) : [];
}

/**
 * The rest of a clip's name after `fragment_<identifier>_` (tools/fragment.ts
 * fragmentFileName): the tag, then the span and the watermark mark. Exact, so the clips of
 * another language of the component (`…_lg-xxx_<tag>`) are never taken for this one's.
 */
const FRAGMENT_TAIL = /^[0-9]{1,18}(?:_[0-9]+-[0-9]+(?:_wm)?)?\.[A-Za-z0-9]+$/;

/**
 * Unlink the clips cut from a recording — of the `qualities` given, or of every tier. A
 * clip is a throwaway like the WAV above (re-cut on its next download), and `fragments/`
 * is SERVED: a deleted interview's excerpts stayed playable at their address (RDA-281),
 * and a replaced one's showed the previous recording. Every door that ends the file they
 * were cut from calls this: a deleted record, a wiped one, a deleted or rebuilt tier, a
 * replaced original. Returns how many went.
 */
async function dropFragments(
	spec: MediaTypeSpec,
	identity: MediaIdentity,
	pathOpts: MediaPathOptions,
	qualities: readonly string[] = spec.qualities,
): Promise<number> {
	if (spec.model !== 'component_av') return 0;
	const prefix = `fragment_${buildMediaIdentifier(identity)}_`;
	const isOwn = (name: string): boolean =>
		name.startsWith(prefix) && FRAGMENT_TAIL.test(name.slice(prefix.length));
	let dropped = 0;
	for (const quality of qualities) {
		const tier = buildMediaLocation(spec, identity, quality, spec.defaultExtension, pathOpts);
		const dir = `${dirname(tier.absolutePath)}/fragments`;
		for (const name of (await namesIn(dir)).filter(isOwn)) {
			assertJobHold();
			await rm(`${dir}/${name}`, { force: true });
			dropped += 1;
		}
	}
	return dropped;
}

/** The pre-conform copies (concepts/untouched_path.ts) the tiers of a recording may keep. */
function untouchedPaths(
	spec: MediaTypeSpec,
	identity: MediaIdentity,
	pathOpts: MediaPathOptions,
	qualities: readonly string[] = spec.qualities,
): string[] {
	if (spec.model !== 'component_av') return [];
	return managedFileSlots(spec, pathOpts)
		.filter(([quality]) => qualities.includes(quality))
		.map(([quality, extension]) =>
			untouchedPathOf(
				buildMediaLocation(spec, identity, quality, extension, pathOpts).absolutePath,
			),
		);
}

/**
 * What a tier's file leaves behind when it is deleted, rebuilt or replaced: the clips cut
 * from it are dropped (dropFragments), and the pre-conform copy goes to deleted/ — it is
 * the previous recording, whole (RDA-688).
 */
export async function retireTierCompanions(
	spec: MediaTypeSpec,
	identity: MediaIdentity,
	pathOpts: MediaPathOptions,
	qualities: readonly string[],
): Promise<void> {
	for (const path of untouchedPaths(spec, identity, pathOpts, qualities)) {
		moveToDeleted(path, { mediaRoot: pathOpts.mediaRoot, owner: identity });
	}
	await dropFragments(spec, identity, pathOpts, qualities);
}

/**
 * The LIVE path of every subtitles file an av component has — on disk now, or moved to
 * deleted/ (for the undelete). One file per language, and which languages exist only the
 * folder knows: a project language may have been switched off since. RDA-322: no mover
 * knew them, so a deleted interview left its complete timed transcript at a live address.
 * Not in recordMediaPaths: the archive's lists leave subtitles out by its own scope rule
 * (they are written from the transcription, which it holds).
 */
async function subtitlePaths(
	spec: MediaTypeSpec,
	identity: MediaIdentity,
	pathOpts: MediaPathOptions,
): Promise<string[]> {
	const langs = await subtitleLangs(spec, identity, pathOpts);
	return langs.map((lang) => subtitlesPath(identity, lang, pathOpts.mediaRoot));
}

/** The languages an av component has a subtitles file in, live or in deleted/. */
async function subtitleLangs(
	spec: MediaTypeSpec,
	identity: MediaIdentity,
	pathOpts: MediaPathOptions,
): Promise<string[]> {
	if (spec.model !== 'component_av') return [];
	const dir = subtitlesDir(pathOpts.mediaRoot);
	const prefix = `${buildMediaIdentifier(identity)}_`;
	const suffix = `.${config.media.avExtras.subtitlesExtension}`;
	const langs = new Set<string>();
	for (const folder of [dir, `${dir}/deleted`]) {
		for (const name of await namesIn(folder)) {
			if (!name.startsWith(prefix) || !name.endsWith(suffix)) continue;
			const lang = name.slice(prefix.length, -suffix.length).split('_deleted_')[0] ?? '';
			if (isMediaLang(lang)) langs.add(lang);
		}
	}
	return [...langs];
}

/** The on-disk + relative location of the audio_tr WAV for a component instance. */
export function transcribableAudioLocation(
	spec: MediaTypeSpec,
	identity: MediaIdentity,
	pathOpts: MediaPathOptions,
): MediaLocation {
	return buildMediaLocation(spec, identity, AUDIO_TR_QUALITY, 'wav', pathOpts);
}

/**
 * Every live path a record's media component owns: each managed quality × extension,
 * the pre-conform copy a tier may keep beside it (RDA-688: a deleted interview's stayed
 * playable), then the posterframe and the SVG envelope when the model has them. THE POSTERFRAME IS
 * NOT A QUALITY, and no quality walk can reach it: PHP overrides the whole method on
 * component_av for exactly this file; the TS delete path once moved it in neither shape,
 * so a deleted interview left its still frame in a live folder — the one image of the
 * record every list view shows. Delete, undelete and the archive's two walks (list and
 * derive) read this ONE list: the archive kept its own copy, without the envelope, so a
 * restored image lost the drawing a curator had made over it (RDA-068).
 */
export function recordMediaPaths(
	spec: MediaTypeSpec,
	identity: MediaIdentity,
	pathOpts: MediaPathOptions,
): string[] {
	const paths = managedFileSlots(spec, pathOpts).map(
		([quality, extension]) =>
			buildMediaLocation(spec, identity, quality, extension, pathOpts).absolutePath,
	);
	paths.push(...untouchedPaths(spec, identity, pathOpts));
	const posterframe = posterframeLocation(spec, identity, pathOpts)?.absolutePath ?? null;
	for (const extra of [posterframe, envelopePathOf(spec, identity, pathOpts)]) {
		if (extra !== null) paths.push(extra);
	}
	return paths;
}

/**
 * Put a record's soft-deleted media back (PHP section_record::
 * restore_deleted_section_media_files → restore_component_media_files + the
 * component_av posterframe override) — the tool_time_machine section-restore
 * touchpoint `engineering/MEDIA_SPEC.md` §8 names.
 *
 * Per quality × extension (and for the posterframe): take the NEWEST version in
 * `deleted/` and move it back to the live path. Older versions STAY — a restore
 * consumes one deletion, not the record's whole deletion history, and PHP's
 * `end(natsort(glob()))` says the same.
 *
 * A quality with nothing in `deleted/` is skipped, exactly as PHP skips it: the
 * file may simply never have existed, and the alternative — failing the restore —
 * would deny the record every file that IS recoverable.
 *
 * It does NOT overwrite a live file. PHP's `rename()` would; but a restore runs
 * AFTER the record's data is already back, and by then an operator may have
 * re-uploaded. Silently replacing the newer file with the pre-delete one is the
 * one outcome nothing can undo, so the live file wins and the deleted version
 * stays where it is, still recoverable by hand.
 */
export async function restoreDeletedSectionMediaFiles(
	sectionTipo: string,
	sectionId: number,
	mediaColumn: Record<string, unknown[]> | null | undefined,
	options: SectionMediaFilesOptions = {},
): Promise<SectionMediaFilesOutcome> {
	const unattributed = new Set<string>();
	const outcome = await withMoverAvHold(sectionTipo, sectionId, options, (hold) =>
		walkSectionMedia(
			sectionTipo,
			sectionId,
			mediaColumn,
			options,
			async (spec, identity, pathOpts) => {
				requireMoverSlot(hold, identity);
				const restored: string[] = [];
				for (const { live, extension, path, unattributed: unclear } of await restorePicks(
					spec,
					identity,
					pathOpts,
				)) {
					if (unclear) unattributed.add(unattributedLine(identity, extension));
					const target = path === null ? null : restoreNewest(path, live, pathOpts.mediaRoot);
					if (target !== null) restored.push(target);
				}
				return restored;
			},
		),
	);
	outcome.errors.push(...unattributed);
	return outcome;
}

/** The deleted version a restore of this component takes for each of its live paths. */
async function restorePicks(
	spec: MediaTypeSpec,
	identity: MediaIdentity,
	pathOpts: MediaPathOptions,
): Promise<{ live: string; extension: string; path: string | null; unattributed: boolean }[]> {
	// An identifier stem names ONE record, so its ownerless versions are its own;
	// an `image_id` stem (T1-10) is free text another record may have held.
	const legacyIsOwn = typeof pathOpts.fileIdOverride !== 'string';
	const slots = [
		...recordMediaPaths(spec, identity, pathOpts),
		...(await subtitlePaths(spec, identity, pathOpts)),
	].map((live) => {
		const { dir, stem, extension } = splitPath(live);
		return { live, extension, versions: deletedVersionsIn(dir, stem, extension) };
	});
	const deletion = lastDeletionOf(
		slots.flatMap(({ versions }) => versions),
		identity,
	);
	return slots.map(({ live, extension, versions }) => ({
		live,
		extension,
		...ownVersion(versions, identity, legacyIsOwn, deletion),
	}));
}

/** One file as `files_info` names it. */
interface TierFile {
	quality: string;
	extension: string;
	file_size: number;
}

/**
 * The tier files `mediaColumn` would have AFTER {@link restoreDeletedSectionMediaFiles} —
 * the live one where there is one, else the version it would take — for a caller that must
 * know, before it writes, whose files they are (RDA-1607). Moves nothing.
 */
export async function tierFilesAfterRestore(
	sectionTipo: string,
	sectionId: number,
	mediaColumn: Record<string, unknown[]>,
	options: SectionMediaFilesOptions = {},
): Promise<TierFile[]> {
	const files: TierFile[] = [];
	await walkSectionMedia(
		sectionTipo,
		sectionId,
		mediaColumn,
		options,
		async (spec, identity, pathOpts) => {
			const picks = new Map(
				(await restorePicks(spec, identity, pathOpts)).map(({ live, path }) => [live, path]),
			);
			for (const [quality, extension] of managedFileSlots(spec, pathOpts)) {
				const live = buildMediaLocation(spec, identity, quality, extension, pathOpts).absolutePath;
				const size = fileSizeOf(live) ?? fileSizeOf(picks.get(live) ?? null);
				if (size !== null) files.push({ quality, extension, file_size: size });
			}
			return [];
		},
	);
	return files;
}

function fileSizeOf(path: string | null): number | null {
	return path === null ? null : (statSync(path, { throwIfNoEntry: false })?.size ?? null);
}

/** Whether a deleted version names `owner` as its record (RCZ-015). */
function isOwnedBy(version: DeletedVersion, owner: MediaOwner): boolean {
	return (
		version.owner !== null &&
		version.owner.sectionTipo === owner.sectionTipo &&
		version.owner.sectionId === owner.sectionId
	);
}

/** Whether two versions carry the stamp of one pass (a deletion stamps every file alike). */
function sameStamp(a: DeletedVersion, b: DeletedVersion): boolean {
	return a.date === b.date && a.seconds === b.seconds;
}

/**
 * A version of the component's LAST deletion, whatever its file: the newest `_r` over all
 * its files; null when none names one (deleted before the tag existed). A data wipe lays
 * `_r` too — a bulk revert puts its files back through this same door.
 */
function lastDeletionOf(
	versions: readonly DeletedVersion[],
	owner: MediaOwner,
): DeletedVersion | null {
	return (
		versions
			.filter((version) => version.ofRecordDeletion && isOwnedBy(version, owner))
			.sort(deletedVersionOrder)
			.at(-1) ?? null
	);
}

/**
 * The version an undelete of record `owner` may take (RCZ-015), decided by the NEWEST
 * entry of the record's own history (`versions` is oldest-first, deletedVersionOrder):
 * its own versions — section_tipo AND section_id, either kind — plus the ownerless ones
 * when the stem is the record's identifier (which names that record alone). Newest is
 * `_r` (the record's own deletion) or ownerless → take it. Newest is `_f` → nothing: the
 * record outlived that file (a deleted quality, a retired stale twin), and an older
 * backup or an earlier deletion behind it must not come back either. Another record's
 * version is never taken.
 * AND ONLY FROM ONE DELETION (`deletion`, lastDeletionOf): each file used to be decided by
 * itself, so a .tif wiped BEFORE a .png replaced it came back beside the .png (RDA-323), and
 * a version whose rebuild had failed came back from its backup, showing the previous master
 * (RDA-344). Two passes of one minute share a stamp and are not told apart across files.
 * `unattributed` — nothing was taken while an ownerless version of a shared (`image_id`)
 * stem is NEWER than anything of the record's own: the record's bytes may be among them,
 * a human must say which.
 */
function ownVersion(
	versions: DeletedVersion[],
	owner: MediaOwner,
	legacyIsOwn: boolean,
	deletion: DeletedVersion | null,
): { path: string | null; unattributed: boolean } {
	const isOwn = (version: DeletedVersion): boolean => isOwnedBy(version, owner);
	const history = versions.filter(
		(version) => isOwn(version) || (legacyIsOwn && version.owner === null),
	);
	const newest = history.at(-1);
	const belongs = (version: DeletedVersion): boolean =>
		deletion === null
			? version.owner === null
			: version.ofRecordDeletion && sameStamp(version, deletion);
	const path = newest !== undefined && belongs(newest) ? newest.path : null;
	const lastIndexOf = (match: (version: DeletedVersion) => boolean): number => {
		for (let at = versions.length - 1; at >= 0; at--) {
			const version = versions[at];
			if (version !== undefined && match(version)) return at;
		}
		return -1;
	};
	const unattributed =
		!legacyIsOwn &&
		path === null &&
		lastIndexOf((version) => version.owner === null) > lastIndexOf(isOwn);
	return { path, unattributed };
}

/** The wire line of an unattributed restore — no filesystem path (RCZ-272 class). */
function unattributedLine(identity: MediaIdentity, extension: string): string {
	return (
		`${identity.componentTipo}: a deleted .${extension} file was not restored — its name ` +
		'(image_id) names no record (an older deletion or an overwrite backup) and may be another record’s; restore it by hand from deleted/'
	);
}

/**
 * Move `newest` back to `live`, or null when a live file is already there (see the
 * no-overwrite rule above). Both paths pass the media-root chokepoint.
 */
function restoreNewest(newest: string, live: string, mediaRoot?: string): string | null {
	const src = assertInsideMediaRoot(newest, mediaRoot);
	const target = assertInsideMediaRoot(live, mediaRoot);
	ensureMediaDir(dirname(target), { mode: 0o775 });
	// SEC7-138: atomic exclusive create via linkSync + unlinkSync so concurrent uploads are never overwritten.
	try {
		linkSync(src, target);
		try {
			unlinkSync(src);
		} catch {
			// swallow:cleanup best-effort removal of deleted hardlink after restore
		}
		return target;
	} catch (error) {
		// swallow:probe linkSync errno maps EEXIST/EXDEV to fallback or null
		const code = (error as NodeJS.ErrnoException).code;
		if (code === 'EEXIST') return null;
		if (isNoHardLinkError(error)) {
			if (existsSync(target)) return null;
			renameSync(src, target);
			return target;
		}
		throw error;
	}
}

/** What the duplicate's copy did for ONE media component (duplicateSectionMediaFiles). */
export interface ComponentMediaCopy {
	tipo: string;
	/** The source's managed files found on disk (every quality × managed extension). */
	sourceFiles: number;
	/**
	 * Those copied to the target identity. The posterframe and the subtitles are in NEITHER
	 * count: the verdict compares this one with what files_info claims, which never lists
	 * them, and a copied posterframe would stand in for a missing quality file. One that
	 * cannot be copied stops the component (`error`).
	 */
	copiedFiles: number;
	/** Why the component's copy stopped (a refused bucket, a failed copy) — absent when it ran. */
	error?: string;
}

/** Options of {@link duplicateSectionMediaFiles}. */
export interface DuplicateMediaFilesOptions {
	mediaRoot?: string;
	/**
	 * The holds the caller already has on the source record and on the clone (the record
	 * duplicate takes both before the clone exists). Re-checked per component; without one,
	 * the copy takes its own.
	 */
	sourceHold?: AvRecordHold;
	targetHold?: AvRecordHold;
}

/**
 * Run a copy while the source's AND the clone's component are held, whole, taken before a
 * file is listed: an upload or a build on either refuses it (`media.build_running`, nothing
 * copied) and cannot start until it ends. Every media model (RCZ-122). The two holds were
 * created and never took a claim, so a duplicate could mix two originals (RDA-170).
 */
async function underBothHolds<T>(
	source: MediaIdentity,
	target: MediaIdentity,
	options: DuplicateMediaFilesOptions,
	work: () => Promise<T>,
): Promise<T> {
	const held = (
		identity: MediaIdentity,
		avHold: AvRecordHold | undefined,
		inner: () => Promise<T>,
	): Promise<T> =>
		withMoverAvHold(identity.sectionTipo, Number(identity.sectionId), { avHold }, (hold) => {
			requireMoverSlot(hold, identity);
			return inner();
		});
	return held(source, options.sourceHold, () => held(target, options.targetHold, work));
}

/** How many of a component's quality files are on disk. */
function presentSlots(
	spec: MediaTypeSpec,
	identity: MediaIdentity,
	pathOpts: MediaPathOptions,
): number {
	return managedFileSlots(spec, pathOpts).filter(([quality, extension]) =>
		existsSync(buildMediaLocation(spec, identity, quality, extension, pathOpts).absolutePath),
	).length;
}

/**
 * COPY a record's media files to its duplicate (PHP section_record::duplicate →
 * duplicate_component_media_files :1999), per media component, through the SAME
 * record-scoped walk as the delete/restore pair — so `properties.additional_path`'s
 * NAMED bucket is resolved from the SOURCE record's own sibling value (the
 * snapshot `sourceColumns`), the per-lang identity fan-out is the one the other
 * two directions use, and every path passes the media-root chokepoint. The
 * TARGET's options are the CLONE's own, record-scoped (resolveMediaPathOptions
 * on the inserted row): the clone carries the same bucket sibling (same bucket)
 * but NOT the source's `properties.image_id` sibling — the duplicate clears it
 * (stem_rules.ts stripImageIdSiblings, T1-10 OD-1 ruled b) — so the clone's
 * files are named by its identifier, never by the source's stem.
 *
 * NEVER THROWS for a component and never swallows: each component answers what
 * it found and copied, and why it stopped (`error`) — the duplicate turns that
 * into its VERDICT (section/record/duplicate_record.ts, CORE-5). A copy that
 * fails half-way still reports the files it had copied.
 */
export async function duplicateSectionMediaFiles(
	sectionTipo: string,
	sourceSectionId: number,
	targetSectionId: number,
	sourceColumns: Record<string, unknown>,
	options: DuplicateMediaFilesOptions = {},
): Promise<{ perComponent: ComponentMediaCopy[] }> {
	const mediaColumn = sourceColumns.media as Record<string, unknown[]> | null | undefined;
	const perComponent: ComponentMediaCopy[] = [];
	if (mediaColumn === null || mediaColumn === undefined || typeof mediaColumn !== 'object') {
		return { perComponent };
	}
	for (const [componentTipo, items] of Object.entries(mediaColumn)) {
		const copy: ComponentMediaCopy = { tipo: componentTipo, sourceFiles: 0, copiedFiles: 0 };
		const outcome = await walkSectionMedia(
			sectionTipo,
			sourceSectionId,
			{ [componentTipo]: items },
			{ mediaRoot: options.mediaRoot, snapshot: sourceColumns },
			async (spec, identity, pathOpts) => {
				const target: MediaIdentity = { ...identity, sectionId: targetSectionId };
				const created = await underBothHolds(identity, target, options, async () => {
					copy.sourceFiles += presentSlots(spec, identity, pathOpts);
					// The clone's own record-scoped options (see the header): its row is
					// inserted by now, its image_id sibling cleared.
					const targetOpts = {
						...(await resolveMediaPathOptions(
							identity.componentTipo,
							sectionTipo,
							targetSectionId,
						)),
						mediaRoot: pathOpts.mediaRoot,
					};
					const both = { source: pathOpts, target: targetOpts };
					const files = await duplicateMediaFiles(spec, identity, target, both);
					await duplicateSideFiles(spec, identity, target, both);
					return files;
				});
				copy.copiedFiles += created.length;
				return created;
			},
		);
		if (outcome.errors.length > 0) copy.error = outcome.errors.join('; ');
		perComponent.push(copy);
	}
	return { perComponent };
}

/**
 * DERIVE a record's media paths — every path the engine's own grammar assigns
 * the record's media components ({@link recordMediaPaths}), WHETHER OR NOT a file is there. The same walk and slot census
 * as {@link listSectionMediaFiles} (which keeps only the present ones), so the
 * set it answers is a superset of what an extraction can have listed. For the
 * archive restore's ownership check (RCX-185): a manifest's media path must be
 * one of these for the record it names, or it is not that record's file. Pass
 * the record's columns as `options.snapshot` when the row is not (yet) in the
 * database. Read-only: nothing on disk is consulted or touched.
 */
export async function deriveSectionMediaPaths(
	sectionTipo: string,
	sectionId: number,
	mediaColumn: Record<string, unknown[]> | null | undefined,
	options: SectionMediaFilesOptions = {},
): Promise<SectionMediaFilesOutcome> {
	return walkSectionMedia(sectionTipo, sectionId, mediaColumn, options, recordMediaPaths);
}

/**
 * ENUMERATE a record's media files as they exist on disk RIGHT NOW — the
 * read-only third direction of the walk, for the archive extraction
 * (core/archive/extract.ts). Same census as the two movers ({@link
 * recordMediaPaths}: qualities, posterframe, SVG envelope), `files_info` never consulted (it is
 * a cache, and an archive built from a stale cache would be an archive with
 * holes). Absent files are simply not listed; nothing is touched.
 *
 * NOT listed, and stated so the archive can say the same: the `deleted/`
 * versions (history, not state — the archive's own scope rule) and the AV
 * subtitles (written from the transcription the archive holds; the movers DO move
 * them, see subtitlePaths).
 */
export async function listSectionMediaFiles(
	sectionTipo: string,
	sectionId: number,
	mediaColumn: Record<string, unknown[]> | null | undefined,
	options: SectionMediaFilesOptions = {},
): Promise<SectionMediaFilesOutcome> {
	return walkSectionMedia(
		sectionTipo,
		sectionId,
		mediaColumn,
		options,
		(spec, identity, pathOpts) =>
			recordMediaPaths(spec, identity, pathOpts).filter(
				(path) => existsSync(path) && statSync(path).isFile(),
			),
	);
}
