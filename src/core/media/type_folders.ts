/**
 * THE MEDIA TYPE FOLDERS of a root — the one answer to "is this an installed media
 * tree, or a bare directory?", read by every door that must agree on it:
 *
 *  - the media-counter reconcile (counter_reconcile.ts): a root holding NONE of
 *    them is unjudgeable (EMPTY), never a clean run;
 *  - the boot pass (install/media_tree.ts provisionMediaTreeAtBoot): a root holding
 *    NONE of them is never populated at boot — that is the installer's job, and
 *    populating it would erase the only sign an unmounted volume leaves;
 *  - every door that WRITES under the root (mounted_tree.ts) and the RAG image source
 *    (ai/rag/image_source.ts): unmountedMediaReason, which also judges the one type
 *    folder the file belongs to, since that folder may be a volume of its own.
 *
 * A FRESH INSTALLATION IS NOT BARE: the installer provisions the whole tree
 * (install/directories.ts), so "none of the type folders" is an unmounted volume or a
 * root no installer ever prepared — never a new archive that merely holds no file yet.
 *
 * Derived from the media types (concepts/media.ts) over every media model, never a
 * folder literal: an install that renames a type folder gets its folder.
 */

import { lstatSync, realpathSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { config } from '../../config/config.ts';
import { trimChars } from '../../config/linear_text.ts';
import { readString } from '../../config/readers.ts';
import {
	AUDIO_TR_QUALITY,
	type MediaModel,
	mediaTypeOf,
	SVG_ENVELOPE_SEGMENT,
	thumbQuality,
} from '../concepts/media.ts';
import { resolveInside } from '../security/path_confinement.ts';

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
		if (spec !== null) folders.add(trimChars(spec.folder, '/'));
	}
	return [...folders].filter((folder) => folder !== '');
}

/**
 * The named media SEGMENTS a type folder holds beside its quality tiers (path.ts
 * buildMediaSegmentLocation): a directory at the quality position, not a tier.
 */
export const MEDIA_SEGMENT_NAMES: readonly string[] = Object.freeze(['posterframe']);

/**
 * The directories ONE model writes at the quality position beside its configured
 * tiers (RCZ-149): the image SVG envelope folder (svg_location.ts) and the av
 * transcription WAV tier (tools/transcription.ts) — the writers' own constants —
 * then the CONFIG-named ones: the av subtitles folder (path.ts subtitlesPath,
 * DEDALO_SUBTITLES_FOLDER) and the rich-text image folder (ingest/upload.ts
 * publishWebImage, DEDALO_IMAGE_WEB_FOLDER). Every directory the media-tree
 * provisioner creates at that position is held to this list by a census
 * (media_protection_tripwire — RCZ-149 census). The config names come LAST: the
 * default render already refused them as public names, in this order.
 */
function modelQualityPositionNames(model: MediaModel): string[] {
	if (model === 'component_image') {
		return [SVG_ENVELOPE_SEGMENT, trimChars(readString('DEDALO_IMAGE_WEB_FOLDER'), '/')];
	}
	if (model === 'component_av') {
		return [AUDIO_TR_QUALITY, trimChars(config.media.avExtras.subtitlesFolder, '/')];
	}
	return [];
}

/**
 * Every directory name the engine writes at the QUALITY position of a type folder
 * (`<folder><initial_media_path>/<HERE><bucket>`, path.ts): every configured
 * quality, every master tier, the thumb, the named segments and the model's own
 * (modelQualityPositionNames: `svg`, `audio_tr`, the subtitles and web folders), of every model that
 * lives in that folder. The generated Rule B may not cross one of these BEFORE the
 * public quality (protection.ts ruleBPathPattern): there, a public quality name met
 * deeper in the path is a bucket under another tier, not the tier itself.
 */
export function qualityPositionNames(folder: string): string[] {
	const names = new Set<string>([thumbQuality(), ...MEDIA_SEGMENT_NAMES]);
	for (const model of MEDIA_MODELS) {
		const spec = mediaTypeOf(model);
		if (spec === null || trimChars(spec.folder, '/') !== folder) continue;
		for (const quality of [
			...spec.qualities,
			...spec.masterQualities,
			...modelQualityPositionNames(model),
		])
			names.add(quality);
	}
	return [...names].filter((name) => name !== '');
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

/** The real path of an existing file or directory, or null. */
function realpathOf(path: string): string | null {
	try {
		return realpathSync(path);
	} catch {
		// swallow:probe a folder that is not there leads nowhere
		return null;
	}
}

/**
 * The quality folders of `root` that lead OUT of their type folder through a symbolic
 * link, with where they lead. The path law (path.ts assertInsideMediaRoot) refuses every
 * file below one; the boot names them, so the cause is not read from one refusal per file
 * (RDA-276). A linked TYPE folder is allowed, and is not one of these.
 */
export function linkedQualityFolders(root: string): { path: string; target: string }[] {
	return mediaTypeFolderNames().flatMap((folder) => {
		const absolute = join(resolve(root), folder);
		return qualityPositionNames(folder).flatMap((name) => {
			const path = join(absolute, name);
			const target = realpathOf(path);
			const leaves = resolveInside(absolute, name, { realpath: true }) === null;
			return target !== null && leaves ? [{ path, target }] : [];
		});
	});
}

/** Whether `path` is a symbolic link whose own owner is not its target's; null = no such link. */
function linkOwnerMismatch(path: string): { linkUid: number; targetUid: number } | null {
	try {
		const link = lstatSync(path);
		if (!link.isSymbolicLink()) return null;
		const targetUid = statSync(path).uid;
		return link.uid === targetUid ? null : { linkUid: link.uid, targetUid };
	} catch {
		// swallow:probe a missing folder or a dangling link is the provisioner's report
		return null;
	}
}

/**
 * The TYPE folders of `root` linked to another place by an account that does not own that
 * place. The engine follows such a link, but the web server's rules follow a link only when
 * it and its target have ONE owner (nginx `disable_symlinks if_not_owner`, Apache
 * `SymLinksIfOwnerMatch`): every file of that type answers 403 while the records look
 * right. The boot names them (RDA-1753).
 */
export function foreignOwnedTypeFolderLinks(
	root: string,
): { path: string; linkUid: number; targetUid: number }[] {
	return mediaTypeFolders(resolve(root)).flatMap((path) => {
		const mismatch = linkOwnerMismatch(path);
		return mismatch === null ? [] : [{ path, ...mismatch }];
	});
}

/**
 * THE JUDGE of "is the media volume there?", for one file's place in the tree, or null
 * when it is. `folder` is the type folder the file belongs to (`image`…), or null for a
 * place outside them (staging, `.publication`, imports). Past the root's own answer
 * ({@link bareMediaRootReason}), a type folder that is missing, or holds none of the
 * directories the provisioner creates in it, is an unmounted volume too: an installation
 * may mount `image` alone, and its sibling folders then keep the root from looking bare.
 *
 * LIMIT: a boot during the outage of a type folder's OWN volume fills that mount point
 * (the root is an installed tree, and boot repairs those); nothing here can see it after.
 * The nightly media backup can: a type folder with no FILE in it is refused there while a
 * kept generation holds one (deploy/dedalo-tree-backup.sh).
 */
export function unmountedMediaReason(root: string, folder: string | null): string | null {
	const bare = bareMediaRootReason(root);
	if (bare !== null || folder === null) return bare;
	const absolute = join(resolve(root), folder);
	if (qualityPositionNames(folder).some((name) => isDirectory(join(absolute, name)))) return null;
	return `the media type folder '${absolute}' is missing or holds none of its quality folders — if it is a volume of its own, it is not mounted`;
}
