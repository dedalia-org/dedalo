/**
 * MEDIA FILES THROUGH AN ADDRESS MOVE — the file half (RDA-020). A media file is named
 * and foldered by its record's address, so an update transform that re-addresses records
 * (update/transform/media_carry.ts plans the renames) must rename their files too.
 *
 * CRASH-SAFE, RESUMABLE. The planned renames are written as Pending tasks (dd1604, kind
 * `media_address_move`) in the TRANSFORM'S OWN TRANSACTION: a rolled-back file leaves
 * none and touches nothing on disk. They run after its COMMIT, and the next boot runs
 * what a dead process left (server.ts). Each rename is idempotent: a source that is gone
 * with its target in place is done. A name is never taken over an existing file (a hard
 * LINK claims it; where the filesystem has none, a check then a rename), so no byte is
 * ever replaced. A task that keeps failing stays replayable — it is never abandoned: its
 * files are still under the old name and only this record knows the new one.
 *
 * Async file IO only: reached from the serving process.
 */

import type { Stats } from 'node:fs';
import { link, lstat, readFile, rename, unlink } from 'node:fs/promises';
import { dirname } from 'node:path';
import { DedaloError } from '../errors/dedalo_error.ts';
import { reportDegraded } from '../errors/swallow.ts';
import { isNoHardLinkError } from '../files/durable.ts';
import {
	mkdirDurablyAsync,
	syncPathAsync,
	writeTextFileDurablyAsync,
} from '../files/durable_async.ts';
import { MEDIA_DIR_MODE } from '../install/media_tree.ts';
import {
	claimPendingTask,
	countPendingTasksOfKind,
	failureSentence,
	insertPendingTasks,
	type KindTask,
	listPendingTasksOfKind,
	PENDING_TASK_MAX_ATTEMPTS,
	settlePendingTask,
} from '../section_record/pending_task_store.ts';
import { assertMediaMounted } from './mounted_tree.ts';
import { absoluteFromRelative } from './path.ts';
import { repointEnvelopeHref } from './svg_overlay.ts';

/** The dd1604 kind of a planned batch of renames. */
const MEDIA_ADDRESS_MOVE_KIND = 'media_address_move';

/** Renames per task: what one crash can leave to redo, and what shares one flush per folder. */
const RENAMES_PER_TASK = 200;

/** Tasks per INSERT: a media tree of a million files is 5,000 tasks. */
const TASKS_PER_INSERT = 100;

/** One file to rename: media-root-relative paths, leading slash. */
export interface MediaRename {
	from: string;
	to: string;
	/** An image's svg envelope: the raster URL its first `<image>` must name afterwards. */
	raster?: string;
}

interface MediaMovePayload {
	v: 1;
	renames: MediaRename[];
}

/** Are there renames of an earlier transform still waiting? How many tasks. */
export async function pendingMediaMoves(): Promise<number> {
	return await countPendingTasksOfKind(MEDIA_ADDRESS_MOVE_KIND);
}

/** Record the renames as Pending tasks, in the ambient transaction. */
export async function recordMediaMoves(
	renames: readonly MediaRename[],
	target: { sectionTipo: string; sectionId: number },
	actor: number,
): Promise<void> {
	const now = new Date();
	let tasks = [];
	for (let at = 0; at < renames.length; at += RENAMES_PER_TASK) {
		const payload: MediaMovePayload = { v: 1, renames: renames.slice(at, at + RENAMES_PER_TASK) };
		tasks.push({ kind: MEDIA_ADDRESS_MOVE_KIND, target, payload, actor, now });
		if (tasks.length < TASKS_PER_INSERT) continue;
		await insertPendingTasks(tasks);
		tasks = [];
	}
	await insertPendingTasks(tasks);
}

/** What a drain did. */
interface MediaMoveOutcome {
	renamed: number;
	/** One line per task that could not finish; it stays waiting. */
	failures: string[];
}

/**
 * Run every waiting batch this process may claim (another live process's are its own).
 * Never throws for one batch: its failure is recorded on its task and returned.
 */
export async function drainMediaMoves(
	stopping: () => boolean = () => false,
): Promise<MediaMoveOutcome> {
	const outcome: MediaMoveOutcome = { renamed: 0, failures: [] };
	let afterId = 0;
	while (!stopping()) {
		// one payload in memory at a time, and never a task twice
		const [task] = await listPendingTasksOfKind(MEDIA_ADDRESS_MOVE_KIND, { afterId, limit: 1 });
		if (task === undefined) break;
		afterId = task.sectionId;
		if ((await claimPendingTask(task.sectionId, task.attempts, new Date())) === 'lost') continue;
		await drainTask(task, outcome);
	}
	return outcome;
}

/** One claimed batch: every rename, then the task settled (deleted, or its failure recorded). */
async function drainTask(task: KindTask, outcome: MediaMoveOutcome): Promise<void> {
	// below the bound: a media move is never given up on (header)
	const attempts = Math.min(task.attempts + 1, PENDING_TASK_MAX_ATTEMPTS - 1);
	try {
		await renameBatch((task.payload as MediaMovePayload).renames, outcome);
		await settlePendingTask(task.sectionId, task.payload, attempts, { kind: 'done' });
	} catch (error) {
		reportDegraded('media', 'address_move_failed', error, { task: task.sectionId });
		const lastError = failureSentence('renaming the media files of a moved record', error);
		outcome.failures.push(
			`${lastError}; pending task ${task.sectionId} (dd1604) keeps the renames and runs them again at the next start`,
		);
		await settlePendingTask(task.sectionId, task.payload, attempts, {
			kind: 'failed',
			lastError,
			now: new Date(),
		}).catch((settleError: unknown) => {
			// the task stays claimed by this boot: the next one runs it again
			reportDegraded('media', 'address_move_unsettled', settleError, { task: task.sectionId });
		});
	}
}

/** The file's stat, or null when it is absent (any other error is the caller's). */
async function statOf(path: string): Promise<Stats | null> {
	try {
		return await lstat(path);
	} catch (error) {
		// swallow:probe an absent file is an answer; any other error is thrown
		if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
		throw error;
	}
}

/** A rename under its absolute names. */
interface AbsoluteMove {
	from: string;
	to: string;
	move: MediaRename;
}

/**
 * Rename one batch, exclusively and durably, in two steps with one flush per FOLDER each:
 * every new name is taken, then every old one given up. A crash between them leaves files
 * under both names, which the next run finishes. A file that cannot be renamed does not
 * hold the others back: the first such failure is thrown once they are done.
 */
async function renameBatch(
	renames: readonly MediaRename[],
	outcome: MediaMoveOutcome,
): Promise<void> {
	const { taken, failures } = await claimNames(renames);
	await syncFoldersOf(taken.map(({ to }) => to));
	await giveUpOldNames(taken);
	await syncFoldersOf(taken.map(({ from }) => from));
	await repointRasters(taken);
	outcome.renamed += taken.length;
	if (failures.length > 0) throw failures[0];
}

/** Take every new name; a file that cannot be renamed is a failure of its own. */
async function claimNames(
	renames: readonly MediaRename[],
): Promise<{ taken: AbsoluteMove[]; failures: unknown[] }> {
	const failures: unknown[] = [];
	const taken: AbsoluteMove[] = [];
	for (const move of renames) {
		const one = { from: absoluteFromRelative(move.from), to: absoluteFromRelative(move.to), move };
		try {
			if (await claimName(one)) taken.push(one);
		} catch (error) {
			failures.push(error);
		}
	}
	return { taken, failures };
}

/** Remove the old names (a rename where hard links do not exist has given its own up already). */
async function giveUpOldNames(taken: readonly AbsoluteMove[]): Promise<void> {
	for (const { from } of taken) if ((await statOf(from)) !== null) await unlink(from);
}

/** Point every renamed svg envelope at its renamed raster. */
async function repointRasters(taken: readonly AbsoluteMove[]): Promise<void> {
	for (const { to, move } of taken)
		if (move.raster !== undefined) await repointRaster(to, move.raster);
}

/** Flush each folder of `paths` once (one that is gone has nothing to flush). */
async function syncFoldersOf(paths: readonly string[]): Promise<void> {
	for (const folder of new Set(paths.map((path) => dirname(path))))
		if ((await statOf(folder)) !== null) await syncPathAsync(folder, true);
}

/** Take ONE file's new name; false: the file is gone, there is nothing to carry. */
async function claimName({ from, to, move }: AbsoluteMove): Promise<boolean> {
	assertMediaMounted(from);
	assertMediaMounted(to);
	const [source, target] = [await statOf(from), await statOf(to)];
	if (source === null) {
		if (target !== null) return true;
		// a file removed between the plan and here (a version a user deleted)
		reportDegraded('media', 'address_move_source_gone', new Error(`${move.from} → ${move.to}`));
		return false;
	}
	if (target === null) await takeName(from, to, source);
	else if (target.ino !== source.ino || target.dev !== source.dev) throw nameTaken(from, to);
	return true;
}

/**
 * Give `from` the free name `to` as well (a hard link), or rename it where links do not
 * exist. A symbolic link is renamed too: linking it would follow it on some systems.
 */
async function takeName(from: string, to: string, source: Stats): Promise<void> {
	await mkdirDurablyAsync(dirname(to), { mode: MEDIA_DIR_MODE });
	if (source.isSymbolicLink()) return await renameToFree(from, to);
	try {
		await link(from, to);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw nameTaken(from, to);
		if (!isNoHardLinkError(error)) throw error;
		// swallow:probe a filesystem without hard links: the file is renamed instead
		await renameToFree(from, to);
	}
}

/** The rename of a filesystem without hard links: checked, then done. */
async function renameToFree(from: string, to: string): Promise<void> {
	if ((await statOf(to)) !== null) throw nameTaken(from, to);
	await rename(from, to);
}

function nameTaken(from: string, to: string): DedaloError {
	return new DedaloError('media.operation_failed', {
		message: `cannot rename ${from}: another file already has the name ${to}`,
		coordinates: { rule: 'media_move_name_taken' },
	});
}

/** Point an svg envelope at its renamed raster (its every other byte kept). */
async function repointRaster(path: string, raster: string): Promise<void> {
	const content = await readFile(path, 'utf8');
	const next = repointEnvelopeHref(content, raster);
	if (next !== content) await writeTextFileDurablyAsync(path, next);
}
