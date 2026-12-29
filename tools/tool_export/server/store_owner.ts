/**
 * WHO OWNS THE EXPORT STORE — the maintenance face of the owner marker
 * (artifact_store.ts exportStoreInstallFingerprint).
 *
 * The marker names an installation by its DATABASE NAME, so a renamed database, or a
 * private directory copied from another instance, leaves a store that names somebody
 * else: every export is refused, and the hourly sweep with it. The engine cannot tell
 * that from two live installations sharing one directory, so it never decides alone:
 * the `tool_stores` maintenance widget shows the state (`inspectExportStore`) and the
 * superuser, who knows, sets the old content aside (`setExportStoreAside`).
 *
 * SET ASIDE, NEVER DELETED, INSIDE THE ROOT: the other installation's user directories
 * move to `<root>/.set_aside-<time>-<id>/` with a copy of their marker. Inside, not beside:
 * the root may be a mount point or a symlink, or its parent another user's, and the
 * backups exclude the store by its path, so exports moved beside it would be copied into
 * every backup. The sweep and every reader look only at `<userId>` directories, so
 * nothing serves or expires what is there.
 *
 * ORDER. A store written to in the last hour is refused. Then, under the root's lock (one run
 * at a time, across processes): the marker must
 * still name the owner the operator was shown; it is replaced by one naming NOBODY, so
 * neither installation can write while the directories move; they move; the marker names
 * this installation. A failure moves back what it can and restores the marker. A process
 * killed in the middle leaves the store refused (`other_install`), and a second run
 * finishes it.
 */

import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import {
	access,
	mkdir,
	readdir,
	readFile,
	rename,
	rm,
	rmdir,
	stat,
	writeFile,
} from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { DedaloError } from '../../../src/core/errors/index.ts';
import { reportDegraded } from '../../../src/core/errors/swallow.ts';
import type { ToolArtifactStore, ToolStoreStatus } from '../../../src/core/tools/module.ts';
import {
	assertExportArtifactsPlacement,
	assertExportArtifactsRoot,
	atomicWriteText,
	DEAD_WRITER_SILENCE_MS,
	defaultExportArtifactsRoot,
	EXPORT_ARTIFACTS_DIR_MODE,
	EXPORT_ARTIFACTS_OWNER_MARKER,
	EXPORT_ARTIFACTS_TEST_MARKER,
	exportArtifactsPlacementConflict,
	exportStoreInstallFingerprint,
	markerInstall,
	ownerMarkerText,
	pathExists,
	SPOOL_FILES,
	USER_DIR_PATTERN,
	withManifestLock,
} from './artifact_store.ts';

/** The directories set aside, inside the root. A dot name: no user directory can match it. */
const SET_ASIDE_PREFIX = '.set_aside-';

function refuse(publicMessage: string, root: string): never {
	throw new DedaloError('maintenance.action_refused', { publicMessage, coordinates: { root } });
}

/** The user directories of `root`, in a fixed order. */
async function userDirs(root: string): Promise<string[]> {
	return (await readdir(root)).filter((name) => USER_DIR_PATTERN.test(name)).sort();
}

interface StoreActivity {
	entries: number;
	/** The newest write of any job, in ms; 0 when the store holds none. */
	last: number;
	inUse: boolean;
}

/** The two facts a job's manifest says about its activity. */
interface JobClock {
	updatedAt: number;
	builds: string[];
}

/** `path`'s modification time in ms; null when it is gone. */
async function modifiedAt(path: string): Promise<number | null> {
	try {
		return (await stat(path)).mtimeMs;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; // swallow:probe gone since it was listed
		throw error;
	}
}

/** The manifest's fields; null when it is missing, unreadable or torn. */
async function manifestFields(dir: string): Promise<Record<string, unknown> | null> {
	try {
		const manifest: unknown = JSON.parse(await readFile(join(dir, SPOOL_FILES.manifest), 'utf8'));
		return manifest as Record<string, unknown> | null;
	} catch {
		// swallow:probe no readable manifest: the caller reads the directory's age instead
		return null;
	}
}

/** Null when the manifest names no time: the job is judged by its directory. */
async function jobClock(dir: string): Promise<JobClock | null> {
	const manifest = await manifestFields(dir);
	const updatedAt = Date.parse(String(manifest?.updated_at));
	if (Number.isNaN(updatedAt)) return null;
	return { updatedAt, builds: Object.keys(Object(manifest?.builds)) };
}

/**
 * When was this job last written? A file build writes its temp, not the manifest, so the
 * temps count too. Null when the job is gone.
 */
async function jobLastWrite(dir: string): Promise<number | null> {
	const clock = await jobClock(dir);
	if (clock === null) return modifiedAt(dir);
	const temps = await Promise.all(
		clock.builds.map((temp) => modifiedAt(join(dir, basename(temp)))),
	);
	return Math.max(clock.updatedAt, ...temps.map((time) => time ?? 0));
}

/** The jobs of one user directory; a plain file with a numeric name holds none (RDA-292). */
async function jobDirs(path: string): Promise<string[]> {
	try {
		const entries = await readdir(path, { withFileTypes: true });
		return entries.filter((entry) => entry.isDirectory()).map((entry) => join(path, entry.name));
	} catch (error) {
		const { code } = error as NodeJS.ErrnoException;
		if (code !== 'ENOTDIR' && code !== 'ENOENT') throw error;
		return []; // swallow:probe a plain file, or gone since it was listed: no jobs
	}
}

/**
 * In use = ANY job was written in the last hour, ended or not: a finished export is as good
 * a sign of a live installation as a running one. The writer's pid says nothing here, it may
 * be on another host or in another container.
 */
async function storeActivity(root: string, now: number = Date.now()): Promise<StoreActivity> {
	const activity: StoreActivity = { entries: 0, last: 0, inUse: false };
	for (const user of await userDirs(root)) {
		for (const dir of await jobDirs(join(root, user))) {
			const last = await jobLastWrite(dir);
			if (last === null) continue;
			activity.entries++;
			activity.last = Math.max(activity.last, last);
			activity.inUse ||= now - last <= DEAD_WRITER_SILENCE_MS;
		}
	}
	return activity;
}

/** The status of a store that exists, is well placed and can be read. */
async function readableStatus(root: string, empty: ToolStoreStatus): Promise<ToolStoreStatus> {
	const names = (await readdir(root)).sort();
	const status = {
		...empty,
		set_aside: names.filter((name) => name.startsWith(SET_ASIDE_PREFIX)).map((n) => join(root, n)),
	};
	const owner = await markerInstall(root);
	if (owner === undefined) {
		const markers = [EXPORT_ARTIFACTS_OWNER_MARKER, EXPORT_ARTIFACTS_TEST_MARKER];
		const foreign = names.some((name) => !markers.includes(name));
		return { ...status, state: foreign ? 'not_owned' : 'ready' };
	}
	if (owner === null || owner === exportStoreInstallFingerprint()) {
		return { ...status, state: 'ready' };
	}
	const activity = await storeActivity(root);
	return {
		...status,
		state: 'other_install',
		owner,
		entries: activity.entries,
		last_activity: activity.last === 0 ? null : new Date(activity.last).toISOString(),
		in_use: activity.inUse,
	};
}

/** Throws unless the first use could create `root`: its nearest existing ancestor is writable. */
async function assertCreatable(root: string): Promise<void> {
	let ancestor = dirname(root);
	while (!(await pathExists(ancestor))) ancestor = dirname(ancestor);
	// '/.': a plain file is refused (ENOTDIR), whatever its mode
	await access(`${ancestor}/.`, constants.W_OK | constants.X_OK);
}

/** Null when the engine's user cannot read, write or create the store: the log says why. */
async function usableStatus(root: string, empty: ToolStoreStatus): Promise<ToolStoreStatus | null> {
	try {
		if (!(await pathExists(root))) {
			await assertCreatable(root);
			return empty;
		}
		await access(root, constants.R_OK | constants.W_OK | constants.X_OK);
		return await readableStatus(root, empty);
	} catch (error) {
		reportDegraded('export_artifacts', 'inspect_failed', error, { root });
		return null;
	}
}

/** The store's state, as every door would judge it. Writes nothing. */
async function inspectExportStore(
	root: string = defaultExportArtifactsRoot(),
): Promise<ToolStoreStatus> {
	const status: ToolStoreStatus = {
		state: 'absent',
		path: root,
		owner: null,
		entries: 0,
		last_activity: null,
		in_use: false,
		set_aside: [],
	};
	if ((await exportArtifactsPlacementConflict(root)) !== null) {
		return { ...status, state: 'misplaced' };
	}
	return (await usableStatus(root, status)) ?? { ...status, state: 'unusable' };
}

/** One step of a rollback; null when it failed: logged, and never hides the original error. */
async function undo(step: () => Promise<unknown>, root: string): Promise<true | null> {
	try {
		await step();
		return true;
	} catch (error) {
		reportDegraded('export_artifacts', 'set_aside_rollback', error, { root });
		return null;
	}
}

/**
 * Put back what was moved and the marker `theirs`. What cannot go back stays set aside, and
 * the store stays `other_install`: a second run finishes it.
 */
async function rollBack(root: string, path: string, moved: string[], theirs: string) {
	let clean = true;
	for (const name of moved.reverse()) {
		const back = await undo(() => rename(join(path, name), join(root, name)), root);
		clean &&= back !== null;
	}
	const marker = join(root, EXPORT_ARTIFACTS_OWNER_MARKER);
	const restored = await undo(() => atomicWriteText(marker, theirs), root);
	if (!clean || restored === null) return;
	// nothing is left in it but the marker's copy; rmdir refuses a directory that holds more
	await undo(async () => {
		await rm(join(path, EXPORT_ARTIFACTS_OWNER_MARKER), { force: true });
		await rmdir(path);
	}, root);
}

function refuseStale(root: string): never {
	return refuse(
		'Error. The store is not in the state you were shown. Nothing was changed. Reload the panel and check it again.',
		root,
	);
}

/** The move itself, under the root's lock. */
async function moveAside(root: string, owner: string): Promise<{ path: string; moved: number }> {
	// read again here: another run may have claimed the store while this one waited
	if ((await markerInstall(root)) !== owner) refuseStale(root);
	const marker = join(root, EXPORT_ARTIFACTS_OWNER_MARKER);
	const theirs = await readFile(marker, 'utf8');
	const id = randomUUID().slice(0, 8);
	const time = new Date().toISOString().replace(/[-:.]/g, '');
	const path = join(root, `${SET_ASIDE_PREFIX}${time}-${id}`);
	const moved: string[] = [];
	await mkdir(path, { mode: EXPORT_ARTIFACTS_DIR_MODE });
	try {
		await writeFile(join(path, EXPORT_ARTIFACTS_OWNER_MARKER), theirs, { mode: 0o600 });
		// names nobody: neither installation writes while the directories move
		await atomicWriteText(marker, ownerMarkerText(`set-aside-${id}`));
		for (const name of await userDirs(root)) {
			await rename(join(root, name), join(path, name));
			moved.push(name);
		}
		await atomicWriteText(marker, ownerMarkerText(exportStoreInstallFingerprint()));
	} catch (error) {
		await rollBack(root, path, moved, theirs);
		throw error;
	}
	return { path, moved: moved.length };
}

/** Set another installation's content aside and claim the store (see the module doc). */
async function setExportStoreAside(
	owner: string,
	root: string = defaultExportArtifactsRoot(),
): Promise<{ path: string; moved: number }> {
	await assertExportArtifactsPlacement(root, 'setExportStoreAside');
	await assertExportArtifactsRoot(root, 'setExportStoreAside');
	// before the lock: reading every job can take longer than the lock stays valid
	const status = await inspectExportStore(root);
	if (status.state !== 'other_install' || status.owner !== owner) refuseStale(root);
	if (status.in_use) {
		refuse(
			'Error. This store was written to in the last hour, so another installation may be using it. Nothing was changed. Give each installation its own DEDALO_EXPORT_ARTIFACTS_DIR, or try again later.',
			root,
		);
	}
	return withManifestLock(root, () => moveAside(root, owner));
}

/** The store as the tool contract hands it to Maintenance (module.ts artifactStore). */
export function exportArtifactStoreDoor(): ToolArtifactStore {
	return {
		inspect: () => inspectExportStore(),
		setAside: (owner) => setExportStoreAside(owner),
	};
}

/** Gate-only: the same two, over a scratch root. */
export const __test = { inspectExportStore, setExportStoreAside };
