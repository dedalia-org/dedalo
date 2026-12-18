/**
 * NOTHING IS WRITTEN ON AN UNMOUNTED MEDIA VOLUME (sibling of RCZ-175).
 *
 * On Linux a mount point survives the unmount as an empty directory. A door that creates
 * its own folders there puts the curator's original on the system disk, where nobody looks
 * for it and where the remount hides it — and the root stops looking empty, so every reader
 * that asks "is it mounted?" (type_folders.ts) is answered yes.
 *
 * So directories under the media root are created by ONE call, {@link ensureMediaDir}, which
 * asks the one judge (type_folders.ts unmountedMediaReason) first; a door whose directory may
 * already stand on the mount point (staging, the CSV import folder, the marker store) asks
 * {@link assertMediaMounted} itself. So does a door that takes "no file there" as "withdrawn",
 * and a long run asks at each write: the volume can go after the run opened. Gates:
 * media_tree_provision_native "media write doors" (the doors driven over an unmounted root) and
 * test_media_root_tripwire RULE 9 (every raw mkdir site under the media root, counted).
 *
 * THE ROOT JUDGED IS THE CONFIGURED ONE, found by the path: a path outside it (the job
 * registry, a session sidecar) is not media and passes. An explicit `mediaRoot` override is
 * a gate's own scratch root — no production caller passes one — and is held by its own law
 * (test_media_root.ts).
 */

import { existsSync, mkdirSync } from 'node:fs';
import { resolve, sep } from 'node:path';
import { config } from '../../config/config.ts';
import { DedaloError } from '../errors/dedalo_error.ts';
import { assertTestMediaRoot } from './test_media_root.ts';
import { mediaTypeFolderNames, unmountedMediaReason } from './type_folders.ts';

/** Whether `path` is `dir` or lies under it. */
function isWithin(path: string, dir: string): boolean {
	return path === dir || path.startsWith(dir + sep);
}

/**
 * Refuse (`media.not_configured`) when `path` lies under the configured media root and that
 * root, or the type folder the path is in, is judged unmounted. Reads only; writes nothing.
 */
export function assertMediaMounted(path: string): void {
	const configured = config.media.rootPath;
	if (configured === null || configured === '') return; // unset: requireMediaRoot's refusal
	const root = resolve(configured);
	const absolute = resolve(path);
	if (!isWithin(absolute, root)) return;
	assertTestMediaRoot(root, 'assertMediaMounted');
	const folder = mediaTypeFolderNames().find((name) => isWithin(absolute, resolve(root, name)));
	const reason = unmountedMediaReason(root, folder ?? null);
	if (reason === null) return;
	throw new DedaloError('media.not_configured', {
		message: `media write REFUSED, nothing was written at ${absolute}: ${reason}. Mount the media volume and try again; on a new media root, run the installer, or create one type folder in it and restart the server (boot completes the tree).`,
	});
}

/**
 * Create directory `dir` (and its missing parents) at `mode` — THE creating call for a
 * directory under the media root. A directory that already stands is left as it is.
 */
export function ensureMediaDir(dir: string, options: { mode: number }): void {
	if (!existsSync(dir)) createMediaDir(dir, options);
}

/**
 * The same for a caller that asks on EVERY write and needs the first level created (or
 * undefined), as mkdirSync answers it, for its own durability step.
 */
export function createMediaDir(dir: string, options: { mode: number }): string | undefined {
	assertMediaMounted(dir);
	return mkdirSync(dir, { recursive: true, mode: options.mode });
}
