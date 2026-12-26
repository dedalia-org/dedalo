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
import { DedaloError } from '../../errors/dedalo_error.ts';
import { emit } from '../../log/emit.ts';
import { writeAtomically } from '../atomic.ts';
import {
	backgroundForTarget,
	type CropBox,
	cropImage,
	getDimensions,
	rotateImage,
} from '../engine/imagemagick.ts';
import { probeImageSource } from '../engine/probe.ts';
import { renameOldFiles, restoreBackedUp } from '../file_ops.ts';
import {
	buildMediaLocation,
	type MediaIdentity,
	type MediaPathOptions,
	relativeFromAbsolute,
} from '../path.ts';
import { createDefaultSvgFile } from '../svg_overlay.ts';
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

/** A master file a pass replaced, and where its previous bytes went. */
interface MasterRewrite {
	quality: string;
	path: string;
	backup: string;
}

/** What one pass (rotate, or crop) works on. */
interface TierPass {
	spec: MediaTypeSpec;
	pathOpts: MediaPathOptions;
	files: { quality: string; path: string }[];
	/** Prefix of an error line's tier label ('' or 'crop '). */
	label: string;
	/**
	 * Produce the new file: the call site's own `writeAtomically(path, runner…,
	 * beforeRename)`, so the runner stays lexically inside its atomic producer
	 * (media_writer_discipline). False = this file has nothing to do.
	 */
	write: (path: string, beforeRename?: () => void) => Promise<boolean>;
}

/**
 * Rewrite one MASTER file atomically, keeping the previous one. The No-hard-delete law
 * (RCX-098): rotating or cropping the retouched master (`modified` — the original is
 * never rewritten) used to replace the curator's file in place, unrecoverable. The
 * backup runs as writeAtomically's last step before the rename — the new bytes are
 * produced, so a failed rotation backs up nothing — and moves the current master to
 * deleted/ (renameOldFiles); a rename that then fails puts it BACK (never a master
 * tier left empty). Null: the pass had nothing to do on it.
 */
async function rewriteMaster(
	pass: TierPass,
	file: { quality: string; path: string },
): Promise<MasterRewrite | null> {
	const moved: { backup: string | null } = { backup: null };
	try {
		const written = await pass.write(file.path, () => {
			moved.backup = renameOldFiles(file.path, new Date(), pass.pathOpts.mediaRoot);
		});
		return written && moved.backup !== null ? { ...file, backup: moved.backup } : null;
	} catch (error) {
		if (moved.backup !== null) restoreBackedUp(moved.backup, file.path, 'rotation');
		throw error;
	}
}

/**
 * The master files of a pass, ALL OR NONE. A master the operation cannot rewrite (a
 * layered PSD, a multi-page TIFF, a format this server only reads) stops the pass before
 * any derived tier, and the masters already rewritten go back: with one of them left as
 * it was, the next rebuild from it undid the rotation the curator saw (RDA-264).
 */
async function rewriteMasters(pass: TierPass): Promise<MasterRewrite[]> {
	const done: MasterRewrite[] = [];
	for (const file of pass.files) {
		if (!pass.spec.masterQualities.includes(file.quality)) continue;
		try {
			const rewrite = await rewriteMaster(pass, file);
			if (rewrite !== null) done.push(rewrite);
		} catch (error) {
			for (const { backup, path } of done.reverse()) restoreBackedUp(backup, path, 'rotation');
			throw await masterRefusal(file, error);
		}
	}
	return done;
}

/** Why a master could not be rewritten, said so the curator can act; the raw error is logged. */
async function masterRefusal(
	file: { quality: string; path: string },
	error: unknown,
): Promise<unknown> {
	const scenes = await probeImageSource(file.path).then(
		(probe) => probe.sceneCount,
		() => null, // swallow:probe an unreadable master keeps the operation's own error
	);
	if (scenes === null || scenes <= 1) return error;
	emit({
		severity: 'error',
		subsystem: 'media',
		event: 'rotation_refused',
		fields: { path: file.path, scenes },
		error,
	});
	const message = `nothing was changed: '${basename(file.path)}' holds ${scenes} layers or pages and cannot be rotated or cropped here. Edit it in an image editor and upload it again.`;
	return new DedaloError('media.operation_failed', { message, publicMessage: message });
}

/** Run one pass over the masters, then over the derived tiers (rebuildable: each on its own). */
async function runTierPass(
	pass: TierPass,
): Promise<{ written: string[]; masters: string[]; errors: string[] }> {
	const relative = (path: string): string => relativeFromAbsolute(path, pass.pathOpts.mediaRoot);
	let masters: MasterRewrite[];
	try {
		masters = await rewriteMasters(pass);
	} catch (error) {
		return { written: [], masters: [], errors: [wireLine(`${pass.label}master`, error)] };
	}
	const written = masters.map(({ path }) => relative(path));
	const errors: string[] = [];
	for (const { quality, path } of pass.files) {
		if (pass.spec.masterQualities.includes(quality)) continue;
		try {
			if (await pass.write(path)) written.push(relative(path));
		} catch (error) {
			errors.push(wireLine(`${pass.label}${quality}`, error));
		}
	}
	return { written, masters: masters.map(({ quality }) => quality), errors };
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
 * The crop box as proportions of the default-quality reference file, or the error line
 * that refuses it. The client box is measured in that file's PIXELS (cropArea).
 */
async function cropFraction(
	refPath: string,
	quality: string,
	area: CropBox,
): Promise<CropBox | string> {
	const ref = await getDimensions(refPath);
	if (!(ref.width > 0 && ref.height > 0)) {
		return `crop: unreadable ${quality} reference dimensions (${basename(refPath)})`;
	}
	const fraction = {
		x: area.x / ref.width,
		y: area.y / ref.height,
		width: area.width / ref.width,
		height: area.height / ref.height,
	};
	// A box the client could not have drawn (outside the reference image)
	// would be silently clamped by ImageMagick to a no-op full-frame crop.
	const inside =
		Math.min(fraction.x, fraction.y) >= 0 &&
		Math.max(fraction.x + fraction.width, fraction.y + fraction.height) <= 1.001;
	return inside
		? fraction
		: `crop: box ${area.width}x${area.height}+${area.x}+${area.y} falls outside the ${quality} reference (${ref.width}x${ref.height})`;
}

/** The proportional box in one file's own pixels, or null when it rounds to nothing. */
async function cropBoxFor(path: string, fraction: CropBox): Promise<CropBox | null> {
	const dims = await getDimensions(path);
	const x = Math.round(fraction.x * dims.width);
	const y = Math.round(fraction.y * dims.height);
	// Rounding can push the far edge 1px past the tier bounds — ImageMagick would warn
	// ("geometry does not contain image") and the tier would be lost. Clamp instead.
	const width = Math.min(Math.round(fraction.width * dims.width), dims.width - x);
	const height = Math.min(Math.round(fraction.height * dims.height), dims.height - y);
	return width < 1 || height < 1 ? null : { x, y, width, height };
}

/**
 * The SVG envelope states the picture's size (root, viewBox and raster), so a rotation or
 * crop that rewrote the default-quality file gives it the new one; its layers stay
 * (RDA-709). Without it the edit view letterboxed the turned picture in the old frame.
 */
async function refitEnvelope(
	spec: MediaTypeSpec,
	identity: MediaIdentity,
	pathOpts: MediaPathOptions,
	result: RotationResult,
): Promise<void> {
	const raster = buildMediaLocation(
		spec,
		identity,
		spec.defaultQuality,
		spec.defaultExtension,
		pathOpts,
	).absolutePath;
	const written = relativeFromAbsolute(raster, pathOpts.mediaRoot);
	if (![...result.rotated, ...result.cropped].includes(written)) return;
	try {
		await createDefaultSvgFile(spec, identity, pathOpts);
	} catch (error) {
		result.errors.push(wireLine('svg envelope', error));
	}
}

/** The rotate pass; the original is never in `files`. */
function rotatePass(
	options: ApplyRotationOptions,
	backgroundFor: (path: string) => string | null,
): TierPass['write'] {
	const mode = options.mode ?? 'expanded';
	return async (path, beforeRename) => {
		// writeAtomically, NOT an ad-hoc temp: its sibling keeps the extension (without
		// it ImageMagick writes the SOURCE format into the tier) and is unique per call.
		// The TEMP decides the background: an alpha twin keeps its alpha and a jpg is
		// still composited onto white.
		await writeAtomically(
			path,
			(temp) => rotateImage(path, temp, options.degrees, mode, backgroundFor(temp)),
			beforeRename,
		);
		return true;
	};
}

/** The crop pass: the proportional box, in each file's own pixels. */
function cropPass(fraction: CropBox): TierPass['write'] {
	return async (path, beforeRename) => {
		const box = await cropBoxFor(path, fraction);
		if (box === null) return false;
		await writeAtomically(path, (temp) => cropImage(path, temp, box), beforeRename);
		return true;
	};
}

/**
 * Apply rotation + optional crop across every non-original file present in `entries`.
 * Masters go first and together (rewriteMasters); a derived tier's error is collected.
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
	// PER FILE, never one value for the tier — see ApplyRotationOptions.background.
	const backgroundFor = (path: string): string | null =>
		options.background === undefined ? backgroundForTarget(path) : options.background;
	const files = entries.flatMap((entry) => {
		const path = targetPathOf(spec, identity, pathOpts, entry);
		return path === null ? [] : [{ quality: entry.quality, path }];
	});
	// The master tiers rewritten (RCX-098): logged on EVERY exit, early ones included.
	const rewritten = new Set<string>();
	const run = async (label: string, write: TierPass['write']): Promise<string[]> => {
		const outcome = await runTierPass({ spec, pathOpts, files, label, write });
		for (const quality of outcome.masters) rewritten.add(quality);
		result.errors.push(...outcome.errors);
		return outcome.written;
	};
	try {
		if (options.degrees !== 0 && !Number.isNaN(options.degrees)) {
			result.rotated = await run('', rotatePass(options, backgroundFor));
			// A rotation the masters refused leaves nothing to crop: the box was drawn
			// for a picture that was to be turned first.
			if (result.rotated.length === 0 && result.errors.length > 0) return result;
		}
		const area = options.cropArea;
		if (!area || !(area.width > 0 && area.height > 0)) return result;
		const { defaultQuality, defaultExtension } = spec;
		const reference = buildMediaLocation(
			spec,
			identity,
			defaultQuality,
			defaultExtension,
			pathOpts,
		);
		if (!existsSync(reference.absolutePath)) return result;
		const fraction = await cropFraction(reference.absolutePath, defaultQuality, area);
		if (typeof fraction === 'string') result.errors.push(fraction);
		else result.cropped = await run('crop ', cropPass(fraction));
		return result;
	} finally {
		await refitEnvelope(spec, identity, pathOpts, result);
		await logMasterRewrites(
			identity,
			rewritten,
			options.cropArea ? 'rotate/crop' : 'rotate',
			options.audit,
		);
	}
}
