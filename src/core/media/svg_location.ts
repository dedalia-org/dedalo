/**
 * THE IMAGE SVG ENVELOPE'S LOCATION — a leaf (path.ts only), so both the envelope
 * writer (svg_overlay.ts) and the record movers (file_ops.ts, which svg_overlay
 * imports) address the same file without an import cycle (RCZ-156).
 *
 *   MEDIA_PATH + /image + initial_media_path + /svg + additional_path + /<id>.svg
 *
 * `SVG_ENVELOPE_SEGMENT` is that literal `svg` folder: it sits at the QUALITY
 * position of the image tree, so the web-server rules must never read it as a
 * public quality (type_folders.ts qualityPositionNames, RCZ-149).
 */

import { type MediaTypeSpec, SVG_ENVELOPE_SEGMENT } from '../concepts/media.ts';
import {
	additionalPath,
	assertInsideMediaRoot,
	type MediaIdentity,
	type MediaPathOptions,
	mediaFileId,
	requireMediaRoot,
} from './path.ts';

/** The literal folder the envelope lives in (concepts/media.ts — the rules read it too). */
export { SVG_ENVELOPE_SEGMENT };

/** A resolved SVG-envelope location (relative URL/path + absolute FS path). */
export interface SvgLocation {
	/** Media-root-relative path, leading slash (e.g. /image/svg/0/rsc29_rsc170_1.svg). */
	relativePath: string;
	/** Absolute filesystem path, confined inside the media root. */
	absolutePath: string;
}

/** Compute the SVG-envelope location for an image identity (PHP get_svg_file_path). */
export function svgOverlayLocation(
	spec: MediaTypeSpec,
	identity: MediaIdentity,
	pathOpts: MediaPathOptions,
): SvgLocation {
	// The FILE STEM (path.ts mediaFileId): an image's `properties.image_id` value
	// names the envelope exactly as it names the rasters (PHP get_svg_file_path →
	// get_id), so a PHP-era `<stem>.svg` is the one this finds.
	const identifier = mediaFileId(identity, pathOpts);
	const bucket =
		pathOpts.additionalPathOverride != null && pathOpts.additionalPathOverride !== ''
			? pathOpts.additionalPathOverride
			: additionalPath(identity.sectionId, pathOpts.maxItemsFolder);
	// folder + initial_media_path + '/svg' + additional_path  (literal 'svg' segment)
	const relativeDir = `${spec.folder}${pathOpts.initialMediaPath}/${SVG_ENVELOPE_SEGMENT}${bucket}`;
	const relativePath = `${relativeDir}/${identifier}.svg`;
	const root = requireMediaRoot(pathOpts.mediaRoot);
	const absolutePath = assertInsideMediaRoot(`${root}${relativePath}`, root);
	return { relativePath, absolutePath };
}
