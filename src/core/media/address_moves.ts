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
import {
	claimPendingTask,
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

/** Renames per task: what one crash can leave to redo. */
const RENAMES_PER_TASK = 200;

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
	return (await listPendingTasksOfKind(MEDIA_ADDRESS_MOVE_KIND)).length;
}

/** Record the renames as Pending tasks, in the ambient transaction. */
export async function recordMediaMoves(
	renames: readonly MediaRename[],
	target: { sectionTipo: string; sectionId: number },
	actor: number,
): Promise<void> {
	const now = new Date();
	const tasks = [];
	for (let at = 0; at < renames.length; at += RENAMES_PER_TASK) {
		const payload: MediaMovePayload = { v: 1, renames: renames.slice(at, at + RENAMES_PER_TASK) };
		tasks.push({ kind: MEDIA_ADDRESS_MOVE_KIND, target, payload, actor, now });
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
	for (const task of await listPendingTasksOfKind(MEDIA_ADDRESS_MOVE_KIND)) {
		if (stopping()) break;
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
		for (const move of (task.payload as MediaMovePayload).renames) {
			await renameMediaFile(move);
			outcome.renamed += 1;
		}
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

/** Rename ONE file, exclusively and durably; done already → only the svg raster is looked at. */
async function renameMediaFile(move: MediaRename): Promise<void> {
	const from = absoluteFromRelative(move.from);
	const to = absoluteFromRelative(move.to);
	assertMediaMounted(from);
	assertMediaMounted(to);
	const [source, target] = [await statOf(from), await statOf(to)];
	if (source !== null) await claimAndRelease(from, to, source, target);
	else if (target === null) {
		// a file removed between the plan and here (a version a user deleted): nothing to carry
		reportDegraded('media', 'address_move_source_gone', new Error(`${move.from} → ${move.to}`));
		return;
	}
	if (move.raster !== undefined) await repointRaster(to, move.raster);
}

/** Take the new name, then give the old one up. */
async function claimAndRelease(
	from: string,
	to: string,
	source: Stats,
	target: Stats | null,
): Promise<void> {
	if (target === null) await takeName(from, to);
	else if (target.ino !== source.ino || target.dev !== source.dev) throw nameTaken(from, to);
	// takeName may already have renamed it (no hard links)
	if ((await statOf(from)) !== null) await unlink(from);
	await syncPathAsync(dirname(from), true);
}

/** Give `from` the free name `to` as well (a hard link), or rename it where links do not exist. */
async function takeName(from: string, to: string): Promise<void> {
	await mkdirDurablyAsync(dirname(to), { mode: 0o775 });
	try {
		await link(from, to);
	} catch (error) {
		const code = String((error as NodeJS.ErrnoException).code);
		if (code === 'EEXIST') throw nameTaken(from, to);
		if (!isNoHardLinkError(error)) throw error;
		// swallow:probe a filesystem without hard links: checked, then renamed
		if ((await statOf(to)) !== null) throw nameTaken(from, to);
		await rename(from, to);
	}
	await syncPathAsync(dirname(to), true);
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
