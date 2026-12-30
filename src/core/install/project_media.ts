/**
 * AN EXISTING PROJECT'S MEDIA — its records name files that must be there, so the
 * folder is judged BEFORE the database is touched: in place, holding Dédalo's
 * media folders, readable and writable by the account that serves them.
 *
 * READ ONLY. The files are the project's: the installer copies none, and never
 * changes their owner or mode — it refuses with the command that does.
 *
 * Gate: test/unit/install_project_config_native.test.ts.
 */

import { accessSync, constants, type Dirent, readdirSync, statSync } from 'node:fs';
import { userInfo } from 'node:os';
import { dirname, join } from 'node:path';
import { shellQuote } from './screen_model.ts';

/** The type folders of a media tree; one is enough (a project may use a single kind). */
const MEDIA_FOLDERS = ['image', 'av', 'pdf', 'svg', '3d'] as const;

/** Directories looked at: the type folders, their qualities, and the split below them. */
const MAX_DEPTH = 3;
const MAX_DIRECTORIES = 20_000;
/** Paths a refusal names. */
const NAMED = 3;

const { R_OK, W_OK, X_OK } = constants;

/** `true`, or null when this account may not (or the path is not there). */
function allowed(path: string, mode: number): true | null {
	try {
		accessSync(path, mode);
		return true;
	} catch {
		// swallow:probe not accessible IS the answer
		return null;
	}
}

/** Does the folder's group pass and read (the web server is in the account's group)? */
function groupReads(path: string, mode: number): boolean {
	const stat = statSync(path);
	const bits = stat.gid === accountGroup() ? stat.mode >> 3 : stat.mode;
	return (bits & mode) === mode;
}

const accountGroup = (): number => process.getgid?.() ?? userInfo().gid;

/** What is refused in one folder: itself, or the first file of it. */
function refusedIn(path: string, entries: readonly Dirent[], served: boolean): string[] {
	const name = entries.find((entry) => entry.isFile() && !entry.name.startsWith('.'))?.name;
	if (name === undefined) return [];
	const file = join(path, name);
	return allowed(file, R_OK) && (!served || groupReads(file, R_OK)) ? [] : [file];
}

const passable = (path: string, served: boolean): boolean =>
	allowed(path, R_OK | W_OK | X_OK) === true && (!served || groupReads(path, R_OK | X_OK));

/** What cannot be used under `root`: each directory, and the first file of each. */
function unusable(root: string, served: boolean): string[] {
	const refused: string[] = [];
	const pending: { path: string; depth: number }[] = [{ path: root, depth: 0 }];
	for (let seen = 0; pending.length > 0 && seen < MAX_DIRECTORIES; seen++) {
		const { path, depth } = pending.pop() as { path: string; depth: number };
		if (!passable(path, served)) {
			refused.push(path);
			continue;
		}
		const entries = readdirSync(path, { withFileTypes: true });
		refused.push(...refusedIn(path, entries, served));
		const below = depth === MAX_DEPTH ? [] : entries.filter((entry) => entry.isDirectory());
		pending.push(...below.map(({ name }) => ({ path: join(path, name), depth: depth + 1 })));
	}
	return refused;
}

/** A `folder`; one this account is not let through to (`closed`); null: there is none. */
function presence(path: string): 'folder' | 'closed' | null {
	try {
		return statSync(path).isDirectory() ? 'folder' : null;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'EACCES') return 'closed';
		// swallow:probe nothing at that path: no folder there
		return null;
	}
}

/** The folder above `path` that does not let this account through. */
function closedAbove(path: string): string {
	let folder = dirname(path);
	while (presence(folder) === 'closed') folder = dirname(folder);
	return folder;
}

const NO_MEDIA = 'if the project has no media, say so with --project-no-media';

/** Is there a Dédalo media tree at `root`? A sentence when not. */
export function mediaMissing(
	root: string | null,
	folders: readonly string[] = MEDIA_FOLDERS,
): string | null {
	if (root === null) {
		return `no media folder is configured: name the project's with --media-path (${NO_MEDIA})`;
	}
	const found = presence(root);
	if (found === 'closed') {
		return `this account (uid ${userInfo().uid}) cannot reach the project's media folder '${root}': '${closedAbove(root)}' does not let it through. Allow it to pass there, or put the media in another folder`;
	}
	if (found === null) {
		return `the project's media folder '${root}' is not there: name the folder that holds it with --media-path (${NO_MEDIA})`;
	}
	// One this account cannot look into counts: whose it is, is judged next, with the cure.
	return folders.some((folder) => presence(join(root, folder)) !== null)
		? null
		: `'${root}' holds none of Dédalo's media folders (${folders.join(', ')}): put the project's media there, or name where it is with --media-path (${NO_MEDIA})`;
}

/** The command that brings a project's media into the Docker stack's volume, as its account. */
const MEDIA_INTO_VOLUME =
	"docker run --rm -v dedalo_media:/media -v <the project's media folder>:/from:ro alpine sh -c 'cp -a /from/. /media/ && chown -R 1000:1000 /media && chmod -R u+rwX,g+rX /media'";

/** The same check in the Docker stack: its media is a volume, so the cure is to copy it in. */
function volumeMediaProblem(root: string | null, folders?: readonly string[]): string | null {
	return projectMediaProblem(root, folders) === null
		? null
		: `the stack's media volume does not hold the project's media, or not for the engine's account: copy it in on the host, then --resume: ${MEDIA_INTO_VOLUME} (${NO_MEDIA})`;
}

/**
 * Where the media is: a `folder` this account alone uses, one `served` by a web server that
 * is in the account's group (production), or the Docker stack's `volume`.
 */
export type ProjectMediaPlace = 'folder' | 'served' | 'volume';

/** The check of the place it is in. */
export function projectMediaAt(
	where: ProjectMediaPlace,
	root: string | null,
	folders?: readonly string[],
): string | null {
	return where === 'volume'
		? volumeMediaProblem(root, folders)
		: projectMediaProblem(root, folders, where === 'served');
}

/** Why the project's media at `root` cannot be served, or null. */
export function projectMediaProblem(
	root: string | null,
	folders: readonly string[] = MEDIA_FOLDERS,
	served = false,
): string | null {
	const missing = mediaMissing(root, folders);
	if (missing !== null || root === null) return missing;
	const refused = unusable(root, served);
	if (refused.length === 0) return null;
	const { uid } = userInfo();
	const gid = accountGroup();
	const reader = served ? `, or the web server through its group (gid ${gid}) cannot read it` : '';
	const more = refused.length > NAMED ? ` and ${refused.length - NAMED} more` : '';
	return `this account (uid ${uid}) cannot read and write the project's media${reader}: ${refused.slice(0, NAMED).join(', ')}${more}. Give it to the account, then --resume: sudo chown -R ${uid}:${gid} ${shellQuote(root)} && sudo chmod -R u+rwX,g+rX ${shellQuote(root)}`;
}
