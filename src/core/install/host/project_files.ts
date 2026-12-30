/**
 * AN EXISTING PROJECT'S FILES ON A HOST ROUTE — its backup and its settings are
 * the OPERATOR's: the engine child (the service user, or a container) may not
 * read their folders.
 *
 *  - The BACKUP is streamed into the child's own private folder, by an account
 *    that owns it, with this process only opening the file (operator_file.ts): `<name>.part`, then
 *    its name, so a copy cut short is never taken for the backup. The child is
 *    told that path. The copy goes when the engine steps are complete, or undone.
 *  - The SETTINGS travel as text inside the child's request on stdin
 *    (execute.ts), never as a file, an argument or a line of the Review.
 *
 * Gate: test/unit/install_host_project_native.test.ts.
 */

import { closeSync, statfsSync } from 'node:fs';
import { dirname } from 'node:path';
import { existingProject, projectInPlace } from '../existing_project.ts';
import type { InstallAnswers } from '../install_plan.ts';
import { headOf, type OpenedFile, openOperatorFile } from '../operator_file.ts';
import type { ExecCommand, HostCtx } from './contract.ts';
import { failedSentence, requestOf, succeeded } from './execute.ts';
import { hostRefuse } from './refuse.ts';

/** The copy's name in the engine's private folder. */
export const STAGED_BACKUP = 'install_project.backup';

/** The longest the engine steps of an existing project may take: its size decides, not the installer. */
export const PROJECT_ENGINE_TIMEOUT_MS = 48 * 3600 * 1000;

/** Is a backup file to be handed to the engine child? */
export function backupHandedOver(a: Partial<InstallAnswers>): boolean {
	return existingProject(a) && !projectInPlace(a) && (a.project_backup ?? '') !== '';
}

/** What `pg_dump -F c` starts every archive with. */
const ARCHIVE_MAGIC = 'PGDMP';

/** The backup, open and seen to be one; a sentence when it is not. The caller closes it. */
function openBackup(path: string): OpenedFile | string {
	const file = openOperatorFile(path);
	if ('problem' in file) return `the project's backup ${path} cannot be read (${file.problem})`;
	if (headOf(file.fd, ARCHIVE_MAGIC.length).toString('latin1') === ARCHIVE_MAGIC) return file;
	closeSync(file.fd);
	return `${path} is not a PostgreSQL backup in custom format (pg_dump -F c)`;
}

/** Free bytes where `path` will be, from its nearest existing folder (null: not measurable). */
export function freeBytesAt(path: string): number | null {
	for (let dir = path; ; dir = dirname(dir)) {
		try {
			const { bavail, bsize } = statfsSync(dir);
			return bavail * bsize;
		} catch {
			// swallow:probe not there yet: its parent decides
			if (dirname(dir) === dir) return null;
		}
	}
}

const gib = (bytes: number): string => `${(bytes / 1024 ** 3).toFixed(1)} GiB`;

/**
 * Why the backup cannot be handed over, before anything is changed: unreadable, no
 * archive, or no room for its copy (`free`; null: not known). Its content is read
 * in full by the engine's own step.
 */
export function backupFileProblems(a: InstallAnswers, free: number | null): string[] {
	if (!backupHandedOver(a)) return [];
	const file = openBackup(a.project_backup);
	if (typeof file === 'string') return [file];
	closeSync(file.fd);
	return free !== null && free < file.size
		? [
				`no room for a working copy of the backup: ${gib(file.size)} are needed and ${gib(free)} are free — the restored database needs more on top`,
			]
		: [];
}

/** What a run needs to bring the backup in and take the copy out again. */
interface BackupCopy {
	/** In order; the first reads the file. */
	readonly stage: readonly ExecCommand[];
	readonly drop: ExecCommand;
}

/**
 * Copy the backup in, unless the engine's record says it has restored it already
 * (`status`) — then an earlier run's copy goes. The file is opened once, and what was
 * judged is what is copied. On a resume it may be gone: the engine goes on with its own
 * record, and says so itself if it still needs it.
 */
export async function stageBackup(
	ctx: HostCtx,
	copy: BackupCopy,
	status: { readonly exists: boolean; readonly restored?: boolean } | null,
): Promise<void> {
	if (!backupHandedOver(ctx.answers)) return;
	if (status?.restored === true) return dropStagedBackup(ctx, copy.drop);
	const resumed = status?.exists === true;
	const file = openBackup(ctx.answers.project_backup);
	if (typeof file === 'string') return resumed ? undefined : refuseBackup(file);
	// An earlier attempt's copy first: two never fit where one was measured.
	if (resumed) await dropStagedBackup(ctx, copy.drop);
	await copyIn(ctx, copy.stage, file);
}

const refuseBackup = (why: string): never => hostRefuse('install.state_conflict', why);

/** Run the copying commands over the open file, and close it. */
async function copyIn(
	ctx: HostCtx,
	stage: readonly ExecCommand[],
	file: OpenedFile,
): Promise<void> {
	try {
		ctx.say(`    copying ${ctx.answers.project_backup} for the engine steps`);
		for (const command of stage) await runStage(ctx, command, file.fd);
	} finally {
		closeSync(file.fd);
	}
}

async function runStage(ctx: HostCtx, command: ExecCommand, file: number): Promise<void> {
	const result = await ctx.runner.run(requestOf(command, ctx, file));
	if (!succeeded(command, result)) {
		hostRefuse('install.step_failed', failedSentence(command, result));
	}
}

/** Remove the copy (best effort: what is left is in the engine's own private folder, and said). */
export async function dropStagedBackup(ctx: HostCtx, command: ExecCommand): Promise<void> {
	if (!backupHandedOver(ctx.answers)) return;
	const result = await ctx.runner.run(requestOf(command, ctx));
	if (!succeeded(command, result)) {
		ctx.warn(
			`    the working copy of the backup was not removed: ${failedSentence(command, result)}`,
		);
	}
}
