/**
 * tool_image_rotation core (PHP tool_image_rotation::apply_rotation).
 *
 * Rotates every NON-original quality tier in place (Original law: the original
 * is never mutated) and optionally crops, with the crop box scaled per tier from
 * the default-quality reference dimensions. Uses the ImageMagick adapter over
 * the spawn discipline; each derivative is rewritten via temp+rename.
 *
 * THE RETOUCHED MASTER IS ROTATED TOO, DELIBERATELY (checked 2026-08-07 against
 * the two-masters change). Only `spec.originalQuality` is skipped, and that is
 * v6's rule verbatim — frozen tool_image_rotation :190 / :229 skip the literal
 * 'original' and nothing else — but it is also the RIGHT rule under the two-
 * masters model, which is why it was left alone rather than widened to
 * `spec.masterQualities`:
 *
 *  - the retouched tier IS the human's working master ("a better look of the
 *    image"), and rotating/cropping is a human retouching act; it belongs in it;
 *  - it is the only way rotation SURVIVES. The derived tiers are re-encoded from
 *    the best master on every master change (processing.ts regenerateImage), so
 *    a rotation that lived only in them is reverted the next time anything
 *    touches the masters. Rotating the retouch keeps the whole ladder rotated.
 *
 * The archival ORIGINAL is never touched here — that invariant is the one this
 * file must hold, and it is gated (test/unit/media_two_masters.test.ts).
 *
 * KNOWN, NOT NARROWED: for a record with NO retouch, a rotation still lives only
 * in the derived tiers and a later master change reverts it (pre-existing — the
 * default tier and thumb have always been rebuilt unconditionally). The durable
 * fix is storing the rotation/crop as record state and re-applying it after a
 * rebuild; v6 did not do that either.
 */

import { existsSync } from 'node:fs';
import { basename } from 'node:path';
import type { MediaTypeSpec } from '../../concepts/media.ts';
import { writeAtomically } from '../atomic.ts';
import {
	backgroundForTarget,
	type CropBox,
	cropImage,
	getDimensions,
	rotateImage,
} from '../engine/imagemagick.ts';
import { renameOldFiles, restoreBackedUp } from '../file_ops.ts';
import {
	buildMediaLocation,
	type MediaIdentity,
	type MediaPathOptions,
	relativeFromAbsolute,
} from '../path.ts';
import { wireLine } from '../wire_line.ts';

/** A stored files_info entry (quality + extension) the rotation walks. */
export interface RotationTargetEntry {
	quality: string;
	extension: string;
	file_exist?: boolean;
}

export interface ApplyRotationOptions {
	/** Degrees to rotate (0 skips the rotate pass). */
	degrees: number;
	/** 'expanded' grows the canvas; 'default' keeps it (PHP rotation_mode). */
	mode?: 'expanded' | 'default';
	/**
	 * Background for the corners a rotation EXPOSES. UNSET (the normal case) means
	 * PER FILE — `backgroundForTarget(path)`, exactly as every build recipe decides
	 * it. An explicit value (including null = transparent) overrides for every file.
	 *
	 * WHY IT IS NOT A SINGLE '#ffffff' ANY MORE (2026-08-07, D10): rotateVersionCore
	 * rotates EVERY on-disk extension of a tier, and since the engine authors alpha
	 * TWINS (processing.ts buildAlternateVersions) that set now includes `.avif` /
	 * `.png` files whose whole reason to exist is the transparency a background
	 * removal produced. Their exposed corners belong transparent, not white.
	 *
	 * WHAT IT DOES *NOT* DO, MEASURED — the plan's claim was wrong and is corrected
	 * here rather than repeated. Rotating the real medal twin (`opaque=False`,
	 * `mean.a 0.531173`) with `-background '#ffffff'` gives `opaque=False`,
	 * `mean.a 0.5339`, corner `srgba(255,254,255,1)`: the cut-out SURVIVES and only
	 * the newly exposed corners turn white. `buildRotateArgv` carries no `-flatten`,
	 * so `-background` only paints the virtual-pixel area. So this is a correctness
	 * fix about the corners a rotation creates, NOT a rescue from data loss — and
	 * the difference matters, because a comment that overstates its damage is the
	 * kind nobody trusts the second time.
	 */
	background?: string | null;
	/**
	 * Crop box in PIXELS of the default-quality reference file — the tier the
	 * client previews and measures the selection against
	 * (render_tool_image_crop.update_crop_area scales display px → natural px of
	 * that file). It is turned into a proportion here and re-scaled per tier
	 * (MEDIA_SPEC: "proportional crop computed from the default-quality
	 * reference dimensions"). Null skips the crop pass.
	 */
	cropArea?: { x: number; y: number; width: number; height: number } | null;
	/**
	 * Who asked, for the Activity row a rewritten MASTER tier gets ('NEW VERSION',
	 * RCX-098). The tool handlers pass it; null/absent writes no row (a script).
	 */
	audit?: { userId: number; host: string } | null;
}

export interface RotationResult {
	/** Media-root-RELATIVE paths (RCY-215: the payload never names the server's tree). */
	rotated: string[];
	cropped: string[];
	/** `<tier>: <wire sentence>` lines (wireLine); the raw reason is logged. */
	errors: string[];
}

/**
 * Rewrite one tier file atomically. The No-hard-delete law on a MASTER tier
 * (RCX-098): rotating or cropping the retouched master (`modified` — the original
 * is never rewritten, see the passes) rewrote the curator's file in place, the
 * previous one unrecoverable. For a master the backup runs as writeAtomically's
 * last step before the rename — the new bytes are produced, so a failed rotation
 * backs up nothing — and moves the current master to deleted/ (renameOldFiles);
 * a rename that then fails puts it BACK (never a master tier left empty), and the
 * rewrite is recorded (`rewritten`, the Activity row) only once it landed.
 * Derived tiers are rebuildable from the master and are rewritten as before.
 * `write` is the call site's own `writeAtomically(path, runner…, beforeRename)`:
 * the runner stays lexically inside its atomic producer (media_writer_discipline).
 */
async function rewriteTier(
	spec: MediaTypeSpec,
	quality: string,
	path: string,
	pathOpts: MediaPathOptions,
	rewritten: Set<string>,
	write: (beforeRename?: () => void) => Promise<string>,
): Promise<void> {
	if (!spec.masterQualities.includes(quality)) {
		await write();
		return;
	}
	const moved: { backup: string | null } = { backup: null };
	try {
		await write(() => {
			moved.backup = renameOldFiles(path, new Date(), pathOpts.mediaRoot);
		});
	} catch (error) {
		if (moved.backup !== null) restoreBackedUp(moved.backup, path, 'rotation');
		throw error;
	}
	rewritten.add(quality);
}

/**
 * The on-disk file one entry names, or null when the passes skip it: the original
 * tier is never mutated, and a tier with no file has nothing to rotate or crop.
 */
function targetPathOf(
	spec: MediaTypeSpec,
	identity: MediaIdentity,
	pathOpts: MediaPathOptions,
	entry: RotationTargetEntry,
): string | null {
	if (entry.quality === spec.originalQuality || entry.file_exist === false) return null;
	const path = buildMediaLocation(spec, identity, entry.quality, entry.extension, pathOpts);
	return existsSync(path.absolutePath) ? path.absolutePath : null;
}

/**
 * One 'NEW VERSION' Activity row per master tier this call rewrote (RCX-098) —
 * the audit trail of a curator's file replaced by an operation, beside the
 * backup in deleted/. logActivity swallows its own failures (an audit write never
 * fails the user action).
 */
async function logMasterRewrites(
	identity: MediaIdentity,
	rewritten: ReadonlySet<string>,
	operation: string,
	audit: ApplyRotationOptions['audit'],
): Promise<void> {
	if (audit === null || audit === undefined || rewritten.size === 0) return;
	const { logActivity } = await import('../../api/handlers/activity_log.ts');
	for (const quality of rewritten) {
		await logActivity({
			what: 'NEW VERSION',
			tipo: identity.componentTipo,
			userId: audit.userId,
			host: audit.host,
			data: {
				msg: `Master tier rewritten by ${operation}; the previous file is in deleted/`,
				tipo: identity.componentTipo,
				section_tipo: identity.sectionTipo,
				section_id: identity.sectionId,
				quality,
				operation,
			},
		});
	}
}

/**
 * Apply rotation + optional crop across every non-original tier present in
 * `entries`. Returns the touched paths and any per-tier errors (PHP collects
 * rotate errors rather than aborting).
 */
/*
 * COVERAGE-EXEMPT (coverage plan §5.2; reason registered in
 * engineering/crap_coverage_exempt.json): requires the ffmpeg / ImageMagick
 * BINARIES and MUTATES THE REAL MEDIA TREE, so no scratch surface can contain a
 * run. The gateable content is the pure argv/profile builders in these files,
 * gated in test/unit/tier1_media_argv_native.test.ts.
 */
export async function applyRotationCore(
	spec: MediaTypeSpec,
	identity: MediaIdentity,
	pathOpts: MediaPathOptions,
	entries: RotationTargetEntry[],
	options: ApplyRotationOptions,
): Promise<RotationResult> {
	const result: RotationResult = { rotated: [], cropped: [], errors: [] };
	// The master tiers rewritten (RCX-098): logged on EVERY exit, early ones included.
	const rewritten = new Set<string>();
	try {
		const mode = options.mode ?? 'expanded';
		// PER FILE, never one value for the tier — see ApplyRotationOptions.background.
		const backgroundFor = (path: string): string | null =>
			options.background === undefined ? backgroundForTarget(path) : options.background;

		// Rotate pass (skip original; skip zero rotation).
		if (options.degrees !== 0 && !Number.isNaN(options.degrees)) {
			for (const entry of entries) {
				const path = targetPathOf(spec, identity, pathOpts, entry);
				if (path === null) continue;
				try {
					// writeAtomically, NOT an ad-hoc temp built from the tier path plus a
					// rotation suffix and the pid. That name APPENDED to the full filename,
					// so it dropped the extension and ImageMagick fell back to the SOURCE
					// format and could write e.g. TIFF bytes into a `.jpg` tier (the exact trap
					// tempSibling documents), and it was not unique per call, so two
					// concurrent rotations of the same tier collided. The per-entry
					// try/catch stays: PHP collects rotate errors rather than aborting.
					await rewriteTier(spec, entry.quality, path, pathOpts, rewritten, (beforeRename) =>
						writeAtomically(
							path,
							// The TEMP decides the background, and it is a sibling of `path` with
							// the same extension (tempSibling), so an alpha twin keeps its alpha
							// and a jpg is still composited onto white.
							(temp) => rotateImage(path, temp, options.degrees, mode, backgroundFor(temp)),
							beforeRename,
						),
					);
					result.rotated.push(relativeFromAbsolute(path, pathOpts.mediaRoot));
				} catch (error) {
					result.errors.push(wireLine(entry.quality, error));
				}
			}
		}

		// Crop pass: the client box is measured in default-quality PIXELS, so it is
		// normalized against that reference tier's dimensions and re-scaled per tier.
		if (options.cropArea && options.cropArea.width > 0 && options.cropArea.height > 0) {
			const refPath = buildMediaLocation(
				spec,
				identity,
				spec.defaultQuality,
				spec.defaultExtension,
				pathOpts,
			).absolutePath;
			if (existsSync(refPath)) {
				const refDims = await getDimensions(refPath);
				if (!(refDims.width > 0 && refDims.height > 0)) {
					result.errors.push(
						`crop: unreadable ${spec.defaultQuality} reference dimensions (${basename(refPath)})`,
					);
					return result;
				}
				const fraction = {
					x: options.cropArea.x / refDims.width,
					y: options.cropArea.y / refDims.height,
					width: options.cropArea.width / refDims.width,
					height: options.cropArea.height / refDims.height,
				};
				// A box the client could not have drawn (outside the reference image)
				// would be silently clamped by ImageMagick to a no-op full-frame crop.
				if (
					fraction.x < 0 ||
					fraction.y < 0 ||
					fraction.x + fraction.width > 1.001 ||
					fraction.y + fraction.height > 1.001
				) {
					result.errors.push(
						`crop: box ${options.cropArea.width}x${options.cropArea.height}+${options.cropArea.x}+${options.cropArea.y} falls outside the ${spec.defaultQuality} reference (${refDims.width}x${refDims.height})`,
					);
					return result;
				}
				for (const entry of entries) {
					const path = targetPathOf(spec, identity, pathOpts, entry);
					if (path === null) continue;
					try {
						const dims = await getDimensions(path);
						const box: CropBox = {
							x: Math.round(fraction.x * dims.width),
							y: Math.round(fraction.y * dims.height),
							width: Math.round(fraction.width * dims.width),
							height: Math.round(fraction.height * dims.height),
						};
						// Rounding can push the far edge 1px past the tier bounds —
						// ImageMagick would warn ("geometry does not contain image") and
						// the tier would be lost. Clamp instead.
						box.width = Math.min(box.width, dims.width - box.x);
						box.height = Math.min(box.height, dims.height - box.y);
						if (box.width < 1 || box.height < 1) continue;
						// Same writer as the rotate pass above, same reasons (extension-
						// preserving temp, unique per call, debris swept on failure).
						await rewriteTier(spec, entry.quality, path, pathOpts, rewritten, (beforeRename) =>
							writeAtomically(path, (temp) => cropImage(path, temp, box), beforeRename),
						);
						result.cropped.push(relativeFromAbsolute(path, pathOpts.mediaRoot));
					} catch (error) {
						result.errors.push(wireLine(`crop ${entry.quality}`, error));
					}
				}
			}
		}

		return result;
	} finally {
		await logMasterRewrites(
			identity,
			rewritten,
			options.cropArea ? 'rotate/crop' : 'rotate',
			options.audit,
		);
	}
}
