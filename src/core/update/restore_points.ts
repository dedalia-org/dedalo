/**
 * RESTORE-POINT LIFECYCLE — retention, deletability, and the verified removal.
 *
 * WHY THIS EXISTS. Every update renames the live tree aside into a restore
 * point and keeps it WITH its `node_modules` (deliberately: a bare `mv` must
 * boot with no network). Nothing ever removed one. Measured on the docker
 * museum 2026-08-28: eleven points, one multi-GB tree each, on a disk the
 * update itself measures and refuses on. The panel reported the free space, the
 * engine produced the consumption, and no affordance closed the loop — an
 * operator with no shell (a museum behind a container) was simply stuck, and
 * one with a shell was deleting multi-GB trees by hand, in the dark, next to
 * the live one.
 *
 * TWO HALVES, and the order matters:
 *   1. RETENTION runs itself. `DEDALO_CODE_RESTORE_POINTS_KEEP` prunes after a
 *      swap the booted tree has CONFIRMED, so the disk stays bounded without an
 *      operator ever making a destructive decision. This is the answer.
 *   2. DELETION is the escape hatch, for what retention cannot reach: a corrupt
 *      point, a husk, an install that needs the space now.
 *
 * THE ONE HARD RULE. The newest BOOTABLE point is the rollback for the code
 * running right now — the thing that makes a bad update survivable. It is
 * refused, not confirmed away: a dialog is not a sufficient guard for deleting
 * disaster recovery, and `deletabilityOf` is the same predicate the panel
 * disables the button with, so the two can never disagree (the shape
 * `restorabilityOf` already established).
 *
 * A REMOVAL IS VERIFIED, NEVER ASSUMED. `rm -rf` reports success per entry;
 * what matters is whether the directory is gone afterwards. Measured the same
 * day: three points on a Docker Desktop bind mount could not be removed by the
 * host user, by root inside the container, with the containers stopped, or from
 * a fresh container — an inner `client/` that every layer refused, because the
 * mount travels with the swap's rename. An unverified delete would have left
 * the panel listing a "restore point" that is not there. So the removal is
 * re-checked and a survivor is reported as a partial failure, by name.
 *
 * EVERY REMOVAL HOLDS THE CODE-UPDATE RUN LOCK (RCX-304): the panel's delete
 * (code_restore.ts deleteUnderRunLock) and retention's prune alike, the lock a
 * restore holds from its listing to its swap — so no point is deleted (or half
 * deleted) under a restore about to rename it live. The lock's path is defined
 * HERE (codeRunLockPath, with the staging dir it is a sibling of), so this
 * module stays a leaf and code_update.ts re-exports it.
 *
 * Leaf module: node + the error registry + the file-lock primitive only.
 * `status.ts`, `code_update.ts` and `code_restore.ts` import it; it imports none.
 */

import { existsSync, lstatSync, readdirSync, rmSync, statSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import { DedaloError } from '../errors/index.ts';
import { holdFileLock } from '../files/atomic_json.ts';

/** The prefix every restore point's directory name carries (the swap mints it). */
export const RESTORE_POINT_PREFIX = 'dedalo_';

/**
 * Why a restore point may not be deleted — a MACHINE id (the wire never carries
 * sentences), same contract as RestoreBlockReason.
 */
export type DeleteBlockReason = 'live_rollback';

/** What deletability is decided from. `bootable` is the point's own fact. */
export interface DeletableFacts {
	name: string;
	stamp: number;
	bootable: boolean;
}

/** The swap stamp backupDirName mints (`toISOString().slice(0,19)` with `:` → `-`), at the name's end. */
const SWAP_STAMP = /_(\d{4})-(\d{2})-(\d{2})T(\d{2})-(\d{2})-(\d{2})$/;

/**
 * WHEN A POINT BECAME A RESTORE POINT (RCX-151): the swap stamp in its name, as
 * ms epoch — or null for a name the swap did not mint. NEVER the directory's
 * mtime: a directory's mtime moves only when an entry inside it changes, and a
 * rename across parents (the swap) does not touch it, so on a release-archive
 * install (no `.git` carried) each point kept the time its QUARANTINE was built,
 * and after a restore-then-update history the protection landed on the tree the
 * operator had rolled back FROM.
 */
export function swapStampOf(name: string): number | null {
	const match = SWAP_STAMP.exec(name);
	if (match === null) return null;
	const [, year, month, day, hour, minute, second] = match;
	const ms = Date.UTC(
		Number(year),
		Number(month) - 1,
		Number(day),
		Number(hour),
		Number(minute),
		Number(second),
	);
	return Number.isNaN(ms) ? null : ms;
}

/**
 * The name of the point that is the CURRENT ROLLBACK: newest by stamp among the
 * bootable ones. Null when nothing on disk could be booted back into — and then
 * nothing is protected, because there is nothing to protect.
 *
 * Bootability, not recency, is the criterion: an unbootable newer husk is not a
 * rollback, and treating it as one would pin the protection on a directory that
 * cannot save anybody while leaving the real fallback deletable.
 */
export function liveRollbackName(points: readonly DeletableFacts[]): string | null {
	let best: DeletableFacts | null = null;
	for (const point of points) {
		if (!point.bootable) continue;
		if (best === null || point.stamp > best.stamp) best = point;
	}
	return best === null ? null : best.name;
}

/**
 * THE deletability predicate — the panel's button state and the pipeline's
 * refusal are the same two lines, by construction.
 *
 * Everything else is deletable, including an unbootable husk (that is precisely
 * what an operator needs to clear) and an older bootable point (the rollback
 * chain beyond one step back is convenience, not recovery).
 */
export function deletabilityOf(
	point: DeletableFacts,
	points: readonly DeletableFacts[],
	/**
	 * RCX-151: the sentinel's own backupDir name — the tree the LAST swap (update
	 * or restore) replaced, so the rollback of the code running now whatever any
	 * stamp says. null = no sentinel.
	 */
	sentinelBackupName: string | null = null,
): { deletable: boolean; reason: DeleteBlockReason | null } {
	if (point.name === sentinelBackupName || point.name === liveRollbackName(points)) {
		return { deletable: false, reason: 'live_rollback' };
	}
	return { deletable: true, reason: null };
}

/**
 * Resolve a CLIENT-SUPPLIED name to a path inside `backupRoot`, or refuse.
 *
 * A delete-by-name door is a traversal surface, so the name is not trusted for
 * anything: it must carry no separator, it must start with the swap's own
 * prefix, and — after `resolve` — the result must still sit directly under the
 * backup root. A symlink is refused outright rather than followed: removing
 * through one would delete whatever it points at, which is the one mistake this
 * function exists to make impossible.
 */
/**
 * The refusals, IN ORDER — and the order is part of the contract, not a
 * detail: a name is judged before it is joined to anything, and existence is
 * proved before a stat can follow a dangling entry. A table rather than a
 * ladder of ifs, so the door reads as the list of what it refuses.
 */
/** The ONE staging path (`<backupRoot>/.code_staging`) — never re-joined by hand. */
export function codeStagingDir(backupRoot: string): string {
	return join(backupRoot, '.code_staging');
}

/**
 * `<backupRoot>/.code_staging.lock` — THE code-update run lock (an flock,
 * code_update.ts acquireRunLockOrRefuse), sibling of the staging dir it guards.
 */
export function codeRunLockPath(backupRoot: string): string {
	return `${codeStagingDir(backupRoot)}.lock`;
}

const NAME_REFUSALS: readonly (readonly [string, (name: string) => boolean])[] = [
	[
		'name does not carry the restore-point prefix',
		(name) => name === '' || !name.startsWith(RESTORE_POINT_PREFIX),
	],
	[
		'name carries a path separator',
		(name) => name.includes('/') || name.includes('\\') || name.includes('\0'),
	],
];

const PATH_REFUSALS: readonly (readonly [string, (target: string, root: string) => boolean])[] = [
	// startsWith on the root alone would accept a sibling whose name merely
	// begins with it (`/backups/code_evil`); the separator is what makes it
	// containment. And the target must be a CHILD, never the root itself.
	[
		'resolved outside the backup root',
		(target, root) => !target.startsWith(root + sep) || target === root,
	],
	['no such restore point', (target) => !existsSync(target)],
	['restore point is a symbolic link', (target) => lstatSync(target).isSymbolicLink()],
	['restore point is not a directory', (target) => !statSync(target).isDirectory()],
];

export function resolveRestorePointOrRefuse(backupRoot: string, name: unknown): string {
	const requested = typeof name === 'string' ? name : '';
	const refuse = (detail: string): never => {
		const sentence = 'Error. That is not a restore point of this installation.';
		throw new DedaloError('update.refused', {
			message: `${sentence} (${detail}: ${JSON.stringify(requested)})`,
			publicMessage: sentence,
		});
	};
	for (const [detail, rejected] of NAME_REFUSALS) {
		if (rejected(requested)) refuse(detail);
	}
	const root = resolve(backupRoot);
	const target = resolve(join(root, requested));
	for (const [detail, rejected] of PATH_REFUSALS) {
		if (rejected(target, root)) refuse(detail);
	}
	return target;
}

/**
 * Remove one restore-point directory and PROVE it is gone.
 *
 * Returns the removed name. Throws `update.failed` when the directory survives
 * — naming what is left, because "delete reported success and the row is still
 * there" is the failure this whole module was written after.
 */
export function removeRestorePointDir(dir: string, name: string): string {
	try {
		rmSync(dir, { recursive: true, force: true });
	} catch (error) {
		// fall through to the existence check: a partial removal that threw is
		// still worth reporting by what SURVIVED rather than by its errno.
		if (!existsSync(dir)) return name;
		const survivors = surviving(dir);
		throw new DedaloError('update.failed', {
			message: `rm of ${dir} failed`,
			publicMessage: partialSentence(name, survivors),
			cause: error instanceof Error ? error : undefined,
		});
	}
	if (existsSync(dir)) {
		throw new DedaloError('update.failed', {
			message: `rm of ${dir} reported success but the directory is still present`,
			publicMessage: partialSentence(name, surviving(dir)),
		});
	}
	return name;
}

/** What is still inside a directory that would not go away (first few entries). */
function surviving(dir: string): string[] {
	try {
		return readdirSync(dir).slice(0, 5);
	} catch {
		return [];
	}
}

/** The operator sentence for a removal that did not complete. */
function partialSentence(name: string, survivors: string[]): string {
	const left = survivors.length > 0 ? ` — ${survivors.join(', ')} could not be removed` : '';
	return `Error. The restore point ${name} was NOT fully deleted${left}. On a bind-mounted tree this is usually a mount the host still holds; free it and retry.`;
}

/**
 * May retention remove this point? Two reasons it may not: it is the sentinel's
 * own backupDir (`protectedName` — the evidence of the swap that just
 * happened), or it is the live rollback the deletability rules already guard.
 *
 * `protectedName` is normalised to null by the caller, and a point's name is
 * always a string, so the sentinel needs no separate undefined/null check.
 */
function prunable(
	point: DeletableFacts,
	all: readonly DeletableFacts[],
	protectedName: string | null,
): boolean {
	return deletabilityOf(point, all, protectedName).deletable === true;
}

/**
 * RETENTION. Keep the `keep` newest points, delete the rest — but never the
 * live rollback, and never `protect` (the sentinel's own backupDir, which is
 * the evidence of the swap that just happened).
 *
 * Best-effort BY DESIGN: it runs on the boot path, after a confirmed update,
 * and a disk that will not give a directory back is not a reason to fail a boot
 * that is otherwise healthy. Every outcome is logged; nothing is silent.
 *
 * `keep < 1` is treated as 1: a retention policy that deletes the last rollback
 * is not a policy anybody meant to write, and the live-rollback rule would
 * refuse it anyway — this makes the intent explicit rather than emergent.
 */
export function pruneRestorePoints(options: {
	points: readonly DeletableFacts[];
	backupRoot: string;
	keep: number;
	protect?: string | null;
}): { deleted: string[]; kept: number; failed: string[] } {
	// RCX-304 class: EVERY removal of a restore point runs under the code-update
	// run lock — the one a restore holds from its listing to its swap (and the
	// panel's delete, code_restore.ts deleteUnderRunLock). A held lock means a
	// restore may be about to rename one of these live: retention waits for the
	// next confirmed boot rather than delete (or half delete) it.
	const held = holdFileLock(codeRunLockPath(options.backupRoot));
	if (held === null) {
		console.warn(
			'[code update] retention skipped: a code update, restore or restore-point deletion holds the run lock — the next confirmed update prunes',
		);
		return { deleted: [], kept: options.points.length, failed: [] };
	}
	try {
		return pruneUnderRunLock(options);
	} finally {
		held.release();
	}
}

/** {@link pruneRestorePoints} once the run lock is held. */
function pruneUnderRunLock(options: {
	points: readonly DeletableFacts[];
	backupRoot: string;
	keep: number;
	protect?: string | null;
}): { deleted: string[]; kept: number; failed: string[] } {
	const keep = Math.max(1, Math.floor(options.keep));
	const newestFirst = [...options.points].sort((a, b) => b.stamp - a.stamp);
	const protectedName = options.protect ?? null;
	const deleted: string[] = [];
	const failed: string[] = [];
	for (const point of newestFirst.slice(keep)) {
		if (!prunable(point, options.points, protectedName)) continue;
		try {
			removeRestorePointDir(join(options.backupRoot, point.name), point.name);
			deleted.push(point.name);
		} catch (error) {
			failed.push(point.name);
			console.error(
				`[code update] retention could not remove the restore point ${point.name}:`,
				error instanceof Error ? error.message : error,
			);
		}
	}
	// `kept` is COUNTED, not assumed from the policy. It used to be
	// min(keep, total), which is what the policy ASKED for — but the loop skips
	// the protected point, skips the live rollback and routes a failure to
	// `failed`, so with five points and keep=3 the log could announce "kept the
	// 3 newest" while four were still on disk. boot_confirm renders this
	// verbatim; a readout that earns trust it cannot keep is worse than none
	// (review 2026-08-28).
	return { deleted, kept: newestFirst.length - deleted.length, failed };
}
