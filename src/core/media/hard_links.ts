/**
 * HARD LINKS ARE A REQUIREMENT OF THE MEDIA FOLDERS (owner ruling 2026-12-25): exFAT, FAT
 * and some network shares have none. One check, asked by the boot (a loud line, never a
 * refusal to start), the System info panel of Maintenance and the installer's folder check.
 *
 * WHO NEEDS `link()`:
 *  - the COMPONENT LOCK (component_lock.ts) needs it and has no other way: it publishes and
 *    takes back every lock with it. Its folder is `component_locks` in the processes
 *    folder, by default in the private directory, NOT under the media root;
 *  - under the media root every caller renames, copies or reserves the name instead when the
 *    file system has no links (file_ops.ts claimName and restoreNewest, address_moves.ts
 *    takeName, ingest/upload.ts claimStagedName, rich_text_image_reconcile.ts linkOrCopy, the
 *    marker store of diffusion/targets/mediastore/media_index.ts). Most of those check the
 *    name first and then write it: without links two operations at one instant can meet there.
 *
 * Neutral on purpose: it takes the locks folder from its caller (jobs.ts
 * componentLocksDir), because component_lock.ts, under jobs.ts, imports the refusal below.
 */

import { statSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { config } from '../../config/config.ts';
import { DedaloError } from '../errors/dedalo_error.ts';
import { type HardLinkVerdict, probeHardLinks } from '../install/dir_probe.ts';
import { emit } from '../log/emit.ts';
import { assertTestMediaRoot } from './test_media_root.ts';
import { bareMediaRootReason, mediaTypeFolders } from './type_folders.ts';

/** What the operator does about a folder without hard links. */
const REMEDY =
	'put this folder on a file system that has hard links (ext4, XFS, Btrfs, ZFS, APFS or NFS; not exFAT or FAT, and not every SMB share)';

/** Which work depends on the folder. */
type FolderRole = 'locks' | 'media';

const EFFECT: Readonly<Record<FolderRole, string>> = {
	locks:
		'work on media files is REFUSED (uploads, new versions, deleting and restoring records with media)',
	media: 'two operations at the same instant can take the same file name',
};

/** One folder whose hard links were judged; `reason` and `todo` are null when it has them. */
export interface HardLinkFolder {
	readonly role: FolderRole;
	readonly dir: string;
	readonly state: HardLinkVerdict['state'] | 'not_mounted';
	readonly reason: string | null;
	readonly todo: string | null;
}

/** The sentence and the remedy of a verdict, by state. */
const PROBLEM: Readonly<
	Record<Exclude<HardLinkVerdict['state'], 'ok'>, { reason: string; todo: string }>
> = {
	no_hard_links: {
		reason: 'its file system has no hard links, which Dédalo requires',
		todo: REMEDY,
	},
	missing: {
		reason: 'the folder does not exist, so its hard links were not checked',
		todo: 'if the folder is on a volume of its own, mount the volume; otherwise create the folder',
	},
	not_writable: {
		reason: 'this process cannot write in the folder, so its hard links were not checked',
		todo: 'give the account of the service read and write access to the folder, on a volume mounted for writing',
	},
	failed: {
		reason: 'a test file or its link failed with an error that says nothing about hard links',
		todo: 'check the volume: its free space, its health and its mount',
	},
};

/** Judge the hard links of one folder. */
export function checkHardLinksOf(
	role: FolderRole,
	dir: string,
	link?: (from: string, to: string) => void,
): HardLinkFolder {
	const verdict = probeHardLinks(dir, link);
	if (verdict.state === 'ok') return { role, dir, state: 'ok', reason: null, todo: null };
	const { reason, todo } = PROBLEM[verdict.state];
	return { role, dir, state: verdict.state, reason: `${reason} (${verdict.code})`, todo };
}

/** The device of an existing path, or null. */
function deviceOf(path: string): number | null {
	try {
		return Number(statSync(path).dev);
	} catch {
		// swallow:probe a folder that is not there has no volume of its own
		return null;
	}
}

/**
 * The media root and each type folder on a volume of its OWN (`av` mounted apart). A root
 * with no type folder is a volume that is not mounted (type_folders.ts): nothing is written
 * on its bare mount point, not even the probe.
 */
function checkMediaRoot(configured: string): HardLinkFolder[] {
	const root = assertTestMediaRoot(resolve(configured), 'checkMediaHardLinks');
	const bare = bareMediaRootReason(root);
	if (bare !== null) {
		const todo = 'mount the media volume and restart; on a new media root, run the installer';
		return [{ role: 'media', dir: root, state: 'not_mounted', reason: bare, todo }];
	}
	const device = deviceOf(root);
	const apart = mediaTypeFolders(root).filter((folder) => {
		const own = deviceOf(folder);
		return own !== null && own !== device;
	});
	return [root, ...apart].map((dir) => checkHardLinksOf('media', dir));
}

/**
 * The folder locks are created in: `locksDir`, or — before its first lock — the processes
 * folder it will be created in, on the same volume.
 */
function existingLocksDir(locksDir: string): string {
	return deviceOf(locksDir) === null ? dirname(locksDir) : locksDir;
}

/** Every media folder of this installation whose hard links Dédalo requires, judged now. */
export function checkMediaHardLinks(
	locksDir: string,
	mediaRoot: string | null = config.media.rootPath,
): HardLinkFolder[] {
	const locks = checkHardLinksOf('locks', existingLocksDir(locksDir));
	return mediaRoot === null ? [locks] : [locks, ...checkMediaRoot(mediaRoot)];
}

/**
 * BOOT: one loud line per folder that has no hard links, or could not be asked. Never a
 * refusal to start: the archive goes on serving its records.
 */
export function reportHardLinks(folders: readonly HardLinkFolder[]): void {
	for (const { role, dir, state, reason, todo } of folders) {
		if (reason === null || todo === null) continue;
		const without = state === 'no_hard_links';
		emit({
			severity: 'error',
			subsystem: 'media',
			event: without ? 'folder_without_hard_links' : 'hard_links_not_checked',
			fields: { path: dir, reason, ...(without ? { effect: EFFECT[role] } : {}), do: todo },
		});
	}
}

/** The one sentence a person reads for a folder: its path when all is well, else why not and what to do. */
export function hardLinksSentence(folder: HardLinkFolder): string {
	if (folder.reason === null) return folder.dir;
	return `${folder.dir}: ${folder.reason}. To correct it: ${folder.todo}`;
}

/**
 * The refusal of a lock whose folder gives no hard link: the same reason the boot reports.
 * The wire sentence names no server path; the folder is in the log.
 */
export function lockFolderWithoutLinks(dir: string, cause: unknown): DedaloError {
	const code = String((cause as NodeJS.ErrnoException | null)?.code);
	return new DedaloError('media.operation_failed', {
		message: `the media locks folder ${dir}: ${PROBLEM.no_hard_links.reason} (${code}). To correct it: ${REMEDY}`,
		publicMessage:
			'The folder of the media locks is on a file system without hard links, which Dédalo requires. The administrator must move it to another file system',
		coordinates: { dir },
		cause,
	});
}
