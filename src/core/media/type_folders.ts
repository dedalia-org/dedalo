/**
 * THE MEDIA TYPE FOLDERS of a root — the one answer to "is this an installed media
 * tree, or a bare directory?", read by the two doors that must agree on it:
 *
 *  - the media-counter reconcile (counter_reconcile.ts): a root holding NONE of
 *    them is unjudgeable (EMPTY), never a clean run;
 *  - the boot pass (install/media_tree.ts provisionMediaTreeAtBoot): a root holding
 *    NONE of them is never populated at boot — that is the installer's job, and
 *    populating it would erase the only sign an unmounted volume leaves.
 *
 * Derived from the media types (concepts/media.ts) over every media model, never a
 * folder literal: an install that renames a type folder gets its folder.
 */

import { statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { type MediaModel, mediaTypeOf } from '../concepts/media.ts';

const MEDIA_MODELS: readonly MediaModel[] = [
	'component_3d',
	'component_av',
	'component_image',
	'component_pdf',
	'component_svg',
];

/**
 * The type folder NAMES relative to the media root (`image`, `av`…), de-duplicated —
 * also the allowlist the generated web-server gates serve under (protection.ts,
 * RCX-251): nothing outside a media type folder is ever a media URL.
 */
export function mediaTypeFolderNames(): string[] {
	const folders = new Set<string>();
	for (const model of MEDIA_MODELS) {
		const spec = mediaTypeOf(model);
		if (spec !== null) folders.add(spec.folder.replace(/^\/+/, '').replace(/\/+$/, ''));
	}
	return [...folders].filter((folder) => folder !== '');
}

/** The absolute type folders (`<root>/image`, `<root>/av`…), de-duplicated. */
export function mediaTypeFolders(root: string): string[] {
	return mediaTypeFolderNames().map((folder) => join(root, folder));
}

/** True when the path exists and is a directory (never throws). */
function isDirectory(path: string): boolean {
	try {
		return statSync(path).isDirectory();
	} catch {
		return false;
	}
}

/**
 * Why `root` is NOT an installed media tree, or null when it is (at least one type
 * folder is a directory). A missing root and a root holding none of the type folders
 * both answer — the second is what an unmounted volume's bare mount point looks like.
 *
 * The DEVICE HINT strengthens the message, never decides it: a root on the same
 * device as its parent is either a single-disk install (legitimate) or a separate
 * media volume that is not mounted; only a root on its OWN device is certainly a
 * mounted volume (then merely empty). `stat().dev` is what the kernel resolved, so
 * it holds on every platform (mountinfo, processes_mount.ts, lists only what IS
 * mounted, so it cannot name a volume that is missing).
 */
export function bareMediaRootReason(root: string): string | null {
	const absolute = resolve(root);
	if (mediaTypeFolders(absolute).some(isDirectory)) return null;
	let rootDev: number | null = null;
	let parentDev: number | null = null;
	try {
		rootDev = Number(statSync(absolute).dev);
		parentDev = Number(statSync(dirname(absolute)).dev);
	} catch {
		return `the media root '${absolute}' does not exist — if the media lives on its own volume, it is not mounted`;
	}
	const device =
		rootDev === parentDev
			? 'it is on the SAME device as its parent directory: if the media lives on its own volume, that volume is NOT mounted (on a single-disk install, the tree was never installed)'
			: 'it is on its own device (a mounted volume) that holds no media tree';
	return `the media root '${absolute}' holds none of the media type folders (${mediaTypeFolders(
		absolute,
	)
		.map((f) => f.slice(absolute.length + 1))
		.join(', ')}); ${device}`;
}
