/**
 * ADD_FILE — move a staged upload into the original quality dir (PHP
 * component_media_common::add_file :901, SEC-063).
 *
 * The source path is REBUILT server-side from the staging-root allowlist + the
 * user id + a sanitized key_dir/tmp_name — never taken from a client-supplied
 * path. It is realpath-confined to the staging root, its extension is
 * re-validated against the type allowlist, every file it replaces is backed up
 * (rename_old_files — the target, and the viewable a raw master takes over), and it is renamed into the target quality dir — the
 * ORIGINAL tier unless the caller asked for another one (PHP set_quality()).
 * The original tier keeps the raw upload; the browser-viewable
 * `<id>.<defaultExtension>` copy beside it is built by buildMasterNormalizedCopy
 * (processing.ts) from the ingest (processUploadedFile) and from repair in
 * missing-only mode — Original law, engineering/MEDIA_SPEC.md §2. It is a
 * DISPLAY companion: derived tiers are built from the raw, never from it.
 */

import { existsSync, renameSync, statSync } from 'node:fs';
import { resolve, sep } from 'node:path';
import { config } from '../../../config/config.ts';
import {
	assertAllowedExtension,
	assertValidQuality,
	DERIVATIVE_SOURCE_BY_MODEL,
	type MediaTypeSpec,
	mediaTypeOf,
	THUMB_SOURCE_BY_MODEL,
} from '../../concepts/media.ts';
import { DedaloError } from '../../errors/dedalo_error.ts';
import { isValidName } from '../../security/name_grammar.ts';
import { tempSibling } from '../atomic.ts';
import { managedFileSlots, moveToDeleted, renameOldFiles, restoreBackedUp } from '../file_ops.ts';
import { ensureMediaDir } from '../mounted_tree.ts';
import {
	buildMediaLocation,
	type MediaIdentity,
	type MediaPathOptions,
	requireMediaRoot,
} from '../path.ts';

/**
 * Sanitize a single path segment (key_dir / tmp_name). STRICTER than PHP's
 * basename-strip: any NUL, slash, or traversal is rejected outright (fail-closed)
 * rather than silently reduced to a basename — a segment must be exactly one
 * safe name.
 */
export function sanitizeSegment(value: string): string {
	if (
		value === '' ||
		value === '.' ||
		value === '..' ||
		value.includes('\0') ||
		value.includes('/') ||
		!isValidName('fsSegment', value)
	) {
		// Disclosure `operator`: the rejected segment is raw client input and stays
		// in the log-only `message`.
		throw new DedaloError('media.invalid_path', { message: `Unsafe path segment '${value}'` });
	}
	return value;
}

/**
 * THE staging base, `<media root>/<DEDALO_UPLOAD_TMP_SUBDIR>`, CONFINED (RCY-213):
 * strictly below the media root — the final move of an upload is a rename on the
 * media volume, and a value that resolves outside it (`../../other`, an absolute
 * path on another device) made every re-upload back the LIVE master up into
 * deleted/ and then fail the cross-device move — and never inside a media type's
 * folder (`image/tmp`), which the web server serves. Refused loudly, as a
 * configuration fault, by every door that resolves it (stagingDir, the sweeper,
 * the quota).
 */
export function stagingBaseOf(
	mediaRoot?: string,
	subdir: string = config.media.upload.tmpSubdir,
): string {
	const root = requireMediaRoot(mediaRoot);
	const base = resolve(root, subdir);
	const first = base.startsWith(root + sep) ? base.slice(root.length + 1).split(sep)[0] : null;
	if (first === null || first === undefined || SERVED_TYPE_FOLDERS().has(first)) {
		throw new DedaloError('media.not_configured', {
			message: `DEDALO_UPLOAD_TMP_SUBDIR '${subdir}' resolves to ${base}: it must be a subdirectory of the media root (${root}) outside every media type folder`,
		});
	}
	return base;
}

/** The media type folders (image, av, pdf, svg, 3d) — the tree the web server serves. */
function SERVED_TYPE_FOLDERS(): Set<string> {
	return new Set(
		Object.keys(THUMB_SOURCE_BY_MODEL)
			.map((model) => mediaTypeOf(model)?.folder.replace(/^\//, ''))
			.filter((folder): folder is string => folder !== undefined && folder !== ''),
	);
}

/** The staging root for a user + key_dir (PHP DEDALO_UPLOAD_TMP_DIR/<user>/<key_dir>). */
export function stagingDir(userId: number, keyDir: string, mediaRoot?: string): string {
	const stagingBase = stagingBaseOf(mediaRoot);
	const safeKey = sanitizeSegment(keyDir);
	// The user id becomes a path segment. Reject only non-integers and 0 — the
	// ROOT user is -1 (PHP logged_user_id()), a legitimate authenticated caller;
	// String(-1)='-1' is a safe segment (the confinement check below still holds).
	if (!Number.isInteger(userId) || userId === 0) throw new Error('Invalid user id for staging dir');
	const dir = resolve(stagingBase, String(userId), safeKey);
	// Confine to the staging subtree under the media root.
	if (dir !== stagingBase && !dir.startsWith(stagingBase + sep)) {
		throw new DedaloError('media.invalid_path', {
			message: 'Staging dir escapes the upload root',
			coordinates: { dir },
		});
	}
	return dir;
}

export interface AddFileInput {
	spec: MediaTypeSpec;
	identity: MediaIdentity;
	pathOpts: MediaPathOptions;
	userId: number;
	keyDir: string;
	/** The staged temp file name (as returned by the upload receiver). */
	tmpName: string;
	/** The declared/ sniffed extension (re-validated against the allowlist). */
	extension: string;
	/**
	 * Target quality tier (PHP set_quality() before add_file — tool_import_files'
	 * custom_target_quality, tool_upload's quality). Defaults to the ORIGINAL
	 * tier. CLIENT-SUPPLIED and it becomes a path segment, so it is validated
	 * against this type's ladder + charset (assertValidQuality) before use.
	 */
	quality?: string;
	/**
	 * The HUMAN file name as uploaded ('María Piñón.mp4') — PHP add_file's `$name`,
	 * which becomes `ready.original_file_name` and, from there, the record's
	 * provenance keys and the `target_filename` companion field.
	 *
	 * NOT `tmpName`. The staged name is sanitized so it is safe as a FILESYSTEM
	 * segment, and that transform is neither reversible nor injective; using it as
	 * the recorded name is how an accented, spaced, human title became
	 * 'Mar_a_Pi_n.mp4' in the archive.
	 *
	 * OPTIONAL, and no ingest door depends on it: the receiver persists the name
	 * beside the staged file, so the ingest recovers it from the SERVER
	 * ({@link recordedFileName}) rather than from a caller that may or may not
	 * relay it. This key is for a caller that knows a better name than the one the
	 * bytes arrived under — `tool_import_files`' per-entry operator name.
	 */
	originalFileName?: string;
	/**
	 * The name the SERVER recorded for this staged file when it received it
	 * (`staged_name_record.ts`, read by `processUploadedFile` — the ONE caller of
	 * this function). null when the staging area holds no record: a file dropped
	 * in out of band, or one staged by a server older than 2026-08-09.
	 *
	 * Ranked BELOW `originalFileName` because an explicit caller name is a
	 * statement, and ABOVE `tmpName` because it is the real name of these exact
	 * bytes rather than the filesystem segment they were parked under.
	 */
	recordedFileName?: string | null;
	now?: Date;
}

export interface AddFileResult {
	/** Absolute path of the file now in the original quality dir. */
	originalFilePath: string;
	/** The validated, normalized extension of the stored original. */
	extension: string;
	/** File name (stem.ext) of the stored original. */
	fileName: string;
	/**
	 * The HUMAN name this upload is recorded under (PHP `ready.original_file_name`).
	 * Decided HERE so the whole ingest has ONE answer to "what was this file
	 * called"; see {@link humanFileNameOf} for why it is not `fileName`.
	 */
	humanFileName: string;
}

/**
 * The human file name to record for an upload, in THREE ranks:
 *
 *   1. `originalFileName` — an explicit statement by the caller (only
 *      `tool_import_files` makes one, from the operator's own queue entry);
 *   2. `recordedFileName` — what the SERVER wrote down when it received these
 *      bytes (`staged_name_record.ts`). This is the rank that carries every
 *      ordinary upload, and it is why the restoration does not depend on any
 *      caller cooperating: as of 2026-08-09 none of the three ingest callers
 *      passes rank 1, and wiring the name only through the transport left the
 *      defect fully live in production;
 *   3. the staged name — the OLD, lossy behaviour, and the honest answer for a
 *      file the server has no record of receiving: one dropped into the staging
 *      area out of band, or staged by a server older than the record.
 *
 * Rank 3 is a real fallback and not a contract fiction, so it is not tripwired
 * away; what IS gated is that ranks 1 and 2 both reach here from every door
 * (test/unit/media_ingest_properties_native.test.ts).
 */
export function humanFileNameOf(input: {
	originalFileName?: string;
	recordedFileName?: string | null;
	tmpName: string;
}): string {
	const supplied = input.originalFileName?.trim() ?? '';
	if (supplied !== '') return supplied;
	const recorded = input.recordedFileName?.trim() ?? '';
	return recorded !== '' ? recorded : input.tmpName;
}

/**
 * THE extension a staged file is bound under (RCX-252): the suffix of the name
 * the SERVER allocated when it received the bytes — the one the receiver sniffed
 * and verified them against (upload.ts receiveUpload) — never a second
 * client-declared field. The receiver verified the bytes against exactly this
 * suffix (stagedTmpName keeps it), so binding under it keeps that verification
 * true of the archived master. A declared extension is still accepted as a CHECK (every
 * ingest caller relays the receiver's own `file_data.extension`), but one that
 * contradicts the staged name is refused, never trusted: before this, file_data
 * `{tmp_name:'x.fbx', extension:'jpg'}` archived unverified bytes as `<id>.jpg`.
 * The result is then held to the model's upload allowlist.
 */
export function stagedFileExtension(
	spec: MediaTypeSpec,
	tmpName: string,
	declaredExtension: string,
): string {
	const name = sanitizeSegment(tmpName);
	const dot = name.lastIndexOf('.');
	const staged = dot > 0 ? name.slice(dot + 1).toLowerCase() : '';
	const declared = declaredExtension.toLowerCase().replace(/^\./, '');
	if (declared !== '' && declared !== staged) {
		throw new DedaloError('media.invalid_extension', {
			message: `declared extension '${declared}' contradicts the staged file '${name}' (.${staged}) for ${spec.model}`,
			coordinates: { model: spec.model },
		});
	}
	return assertAllowedExtension(spec, staged);
}

/**
 * Move a staged file into `<target quality dir>/<id>.<ext>` (the ORIGINAL tier
 * unless `quality` says otherwise) after confinement and extension validation,
 * backing up any existing file first — prepare + commit in one step, for a
 * caller with nothing to do between them.
 */
export function addFile(input: AddFileInput): AddFileResult {
	return commitAddFile(prepareAddFile(input));
}

/**
 * An ingest that has passed EVERY refusal and whose staged bytes already sit beside
 * their target (`incoming`) — nothing live has moved yet. {@link commitAddFile}
 * publishes it; {@link abortAddFile} puts the bytes back where they were staged.
 */
export interface PreparedAddFile {
	readonly source: string;
	readonly incoming: string;
	readonly target: string;
	/** The live files this upload replaces, each backed up by the commit (target first). */
	readonly replaces: readonly string[];
	/** The live files of the SUPERSEDED master, retired by the commit ({@link supersededMasters}). */
	readonly supersedes: readonly string[];
	readonly identity: MediaIdentity;
	readonly result: AddFileResult;
	readonly now: Date;
	readonly mediaRoot: string | undefined;
}

/**
 * The viewable `<id>.<defaultExtension>` a RAW image master takes over, or null.
 *
 * An image master tier holds the raw upload AND a jpg of it (buildMasterNormalizedCopy),
 * at the path a `.jpg` MASTER occupies. So uploading a `.tif` over a record whose master
 * was a `.jpg` rebuilt that file from the tif and the curator's only copy was gone, with
 * nothing in deleted/. Whether the file there is a master or a copy the engine made is not
 * knowable for certain (a `.tif` left over from an earlier master proves nothing, and the
 * stored name is stale after a failed persist), so it is backed up either way. The commit does
 * it, not the copy's build: a build that fails must neither lose the file nor leave it
 * standing as the picture of a master it does not depict.
 *
 * Only component_image has such a copy: a pdf or 3d original coexists with a non-default one
 * by rule (DERIVATIVE_SOURCE_BY_MODEL), and nothing is written over it.
 */
function viewableTakenOver(input: AddFileInput, quality: string, extension: string): string | null {
	const { spec, identity, pathOpts } = input;
	if (spec.model !== 'component_image' || !spec.masterQualities.includes(quality)) return null;
	if (extension === spec.defaultExtension) return null; // the target itself
	return buildMediaLocation(spec, identity, quality, spec.defaultExtension, pathOpts).absolutePath;
}

/**
 * The live files of the master this upload supersedes: every other extension of the same
 * stem in the same master tier (RDA-081).
 *
 * One record holds ONE original. Backing up only the file at the new one's own path left
 * the previous `.mp4` standing beside the new `.mov`, and every door that looked for "the
 * original" could still build from it. PHP's add_file moved every `<id>.*` away too.
 *
 * The one the record names in a type no longer accepted counts too (managedFileSlots, RDA-1742):
 * after this upload the record names the new file, and nothing would find the old one again.
 *
 * Not for a type whose non-default original coexists with its rendition by rule (pdf, 3d:
 * DERIVATIVE_SOURCE_BY_MODEL), and not for a derivative tier, whose files are companions.
 */
function supersededMasters(
	input: AddFileInput,
	quality: string,
	replaces: readonly string[],
): string[] {
	const { spec, identity, pathOpts } = input;
	if (DERIVATIVE_SOURCE_BY_MODEL[spec.model] !== 'any_upload') return [];
	if (!spec.masterQualities.includes(quality)) return [];
	return managedFileSlots(spec, pathOpts)
		.filter(([tier]) => tier === quality)
		.map(([, extension]) => buildMediaLocation(spec, identity, quality, extension, pathOpts))
		.map((location) => location.absolutePath)
		.filter((path) => !replaces.includes(path) && existsSync(path));
}

/**
 * Phase 1 of the ingest move: every refusal, then the staged file renamed to a temp
 * name IN THE TARGET'S DIRECTORY (RCY-213). The order is the point:
 *  - every refusal (extension, quality, confinement, a missing staged file) runs
 *    before anything else — so the caller can do what must only follow an accepted
 *    upload (supersede the record's live OCR, RCY-216) between this and the commit;
 *  - the cross-volume move happens HERE, on the staged file: a staging area on
 *    another device fails with EXDEV while the live master is still untouched. It
 *    used to back the master up into deleted/ FIRST and then fail the move, leaving
 *    the record with no master at all.
 */
export function prepareAddFile(input: AddFileInput): PreparedAddFile {
	const extension = stagedFileExtension(input.spec, input.tmpName, input.extension);
	const quality =
		input.quality === undefined
			? input.spec.originalQuality
			: assertValidQuality(input.spec, input.quality);
	const source = stagedSource(input);
	// Target = the requested quality tier (original by default), raw extension.
	const target = buildMediaLocation(
		input.spec,
		input.identity,
		quality,
		extension,
		input.pathOpts,
	).absolutePath;
	ensureMediaDir(target.slice(0, target.lastIndexOf('/')), { mode: 0o775 });
	const viewable = viewableTakenOver(input, quality, extension);
	const replaces = viewable === null ? [target] : [target, viewable];
	const supersedes = supersededMasters(input, quality, replaces);
	const incoming = tempSibling(target);
	renameSync(source, incoming);
	return {
		source,
		incoming,
		target,
		replaces,
		supersedes,
		identity: input.identity,
		now: input.now ?? new Date(),
		mediaRoot: input.pathOpts.mediaRoot,
		result: {
			originalFilePath: target,
			extension,
			fileName: target.slice(target.lastIndexOf('/') + 1),
			humanFileName: humanFileNameOf(input),
		},
	};
}

/** The staged file of an ingest, rebuilt from the staging allowlist (SEC-063), confined, present. */
function stagedSource(input: AddFileInput): string {
	const dir = stagingDir(input.userId, input.keyDir, input.pathOpts.mediaRoot);
	const source = resolve(dir, sanitizeSegment(input.tmpName));
	if (!source.startsWith(dir + sep)) {
		throw new DedaloError('media.invalid_path', {
			message: 'Staged source escapes the staging dir',
			coordinates: { source },
		});
	}
	if (!existsSync(source) || !statSync(source).isFile()) {
		throw new DedaloError('media.file_not_found', {
			message: 'Staged upload not found',
			publicMessage: 'Staged upload not found',
			coordinates: { source },
		});
	}
	return source;
}

/**
 * Phase 2: `beforeCommit` (what must follow an ACCEPTED upload and precede the move —
 * the OCR supersede, RCY-216), then back up every file the upload replaces (rename_old_files) and
 * rename the incoming bytes into place — renames on one volume. Whatever fails, the files already
 * moved go back first (a failed ingest leaves the record as it was; a restore that fails too is
 * LOGGED with the backup's path and never replaces the ingest's own error), then the bytes return
 * to the staging area (the upload can be retried) and the error is rethrown.
 */
export function commitAddFile(
	prepared: PreparedAddFile,
	beforeCommit: () => void = () => undefined,
): AddFileResult {
	const moved: { backup: string; path: string }[] = [];
	try {
		beforeCommit();
		for (const path of prepared.replaces) {
			const backup = renameOldFiles(path, prepared.now, prepared.mediaRoot);
			if (backup !== null) moved.push({ backup, path });
		}
		// A file-level retirement (owner tag `_f`): an undelete of the record must not
		// bring the superseded master back beside the current one.
		for (const path of prepared.supersedes) {
			const { now, mediaRoot, identity } = prepared;
			const backup = moveToDeleted(path, { now, mediaRoot, owner: identity });
			if (backup !== null) moved.push({ backup, path });
		}
		renameSync(prepared.incoming, prepared.target);
	} catch (error) {
		for (const { backup, path } of moved) restoreBackedUp(backup, path, 'add_file');
		abortAddFile(prepared);
		throw error;
	}
	return prepared.result;
}

/** Return a prepared ingest's bytes to their staged name; best-effort, never throws. */
export function abortAddFile(prepared: PreparedAddFile): void {
	try {
		if (existsSync(prepared.incoming)) renameSync(prepared.incoming, prepared.source);
	} catch (error) {
		console.error(
			`[add_file] staged bytes left at ${prepared.incoming} (could not return them to staging): ${(error as Error).message}`,
		);
	}
}
