/**
 * Native SQL delete propagation (DIFFUSION_SPEC §4.2 "deletes stay
 * in-process"; old engine lib/delete_handler.ts semantics).
 *
 * Replaces the socket hop to the external engine's delete_record action:
 * per-target transactional DELETE (chunked, one transaction — RCD-14) with the oracle's tolerances — a missing
 * table (errno 1146) or an unknown database (1049) is an idempotent no-op
 * success (the record was never published there), and one target's failure
 * never aborts the rest (per-target isolation). A DENIED database (1044) is
 * NOT: under per-database grants it also answers an existing database whose
 * grant was revoked, so it proves nothing — the target stays pending
 * (RCX-062, ruling D7: an unpublish that cannot prove removal never settles).
 *
 * Registered into core's diffusion_delete hook at boot (see
 * registerNativeDiffusionSqlDelete) — core never imports this module
 * statically (D1 boundary rule).
 *
 * Media publication markers: NATIVE since the S2-31 media_index port — each
 * target whose rows are gone (deleted or errno-tolerated no-op) also drops its
 * .publication/ markers via applyTableState (old engine delete_handler.ts:129-141).
 * The marker withdrawal is PART of the unpublish
 * (WC-2026-10-21-unpublish-markers-durable): a target is confirmed only once its
 * markers are gone AND durable (applyTableState flushes its directory barrier before it returns). A
 * marker that could not be withdrawn leaves the media publicly readable, so that
 * target is NOT confirmed — its dd1758 row stays pending and the retry queue
 * re-runs the (idempotent) DELETE and the withdrawal. The old engine logged and
 * confirmed, which reported 'unpublished' over media still served.
 */

import type { StillOwed } from '../../../core/diffusion_bridge/diffusion_delete.ts';
import {
	boundSqlTargetStatement,
	sqlTargetLockKey,
	withDeleteDoorLock,
} from '../../../core/diffusion_bridge/target_lock.ts';
import {
	isTargetUnanswered,
	noteUnansweredTarget,
	withUnansweredTargets,
} from '../../../core/diffusion_bridge/unanswered_targets.ts';
import { escapeSqlIdentifier } from '../../plan/identifier.ts';
import { reportFailureText } from '../../report_line.ts';
import { applyTableState } from '../mediastore/media_index.ts';
import {
	getTargetPool,
	isMissingDatabaseError,
	isMissingTableError,
	isTargetUnansweredError,
} from './db.ts';

export interface SqlDeleteTarget {
	database_name: string;
	table_name: string;
	section_ids: (number | string)[];
	section_tipo?: string;
}

export interface SqlDeleteResult {
	/** `${database_name}|${table_name}` keys confirmed deleted (or no-op'd). */
	deleted: string[];
	errors: string[];
}

/**
 * Execute delete propagation against the MariaDB targets directly — each
 * DATABASE under the publication-target lock as a DELETE-ONLY door
 * (core/diffusion_bridge/target_lock.ts withDeleteDoorLock: the same lock a
 * publication run's batch holds, taken SHARED — concurrent deletes on one
 * database never exclude each other), databases in sorted order. A database an
 * EXCLUSIVE writer holds is NOT touched: its targets go to `errors`, so the
 * dd1758 row stays pending and the next retry occasion (a run start, the
 * widget, the API — all patient drains) unpublishes it (residual R3). On the
 * request path a held database is given up at once; inside
 * withPatientDeleteWait held databases are waited for until the scope's one
 * budget is spent.
 */
export function executeSqlDeleteTargets(
	targets: SqlDeleteTarget[],
	/** Re-asked under each database's lock before its DELETE (W7 review #13). */
	stillOwed?: StillOwed,
): Promise<SqlDeleteResult> {
	// one database's tables share the scope; a drain's own scope is joined (RDA-794)
	return withUnansweredTargets(() => deleteByDatabase(targets, stillOwed));
}

/** The targets grouped by database, each group under that database's delete-door lock. */
async function deleteByDatabase(
	targets: SqlDeleteTarget[],
	stillOwed: StillOwed | undefined,
): Promise<SqlDeleteResult> {
	const result: SqlDeleteResult = { deleted: [], errors: [] };
	const byDatabase = new Map<string, SqlDeleteTarget[]>();
	for (const target of targets) {
		const group = byDatabase.get(target.database_name) ?? [];
		group.push(target);
		byDatabase.set(target.database_name, group);
	}
	for (const database of [...byDatabase.keys()].sort()) {
		const group = byDatabase.get(database) as SqlDeleteTarget[];
		// SHARED: another unpublisher on this database is no reason to leave this
		// row pending — only an exclusive writer (a runner's unit, the lang sweep,
		// the media rebuild) is.
		const fenced = await withDeleteDoorLock(sqlTargetLockKey(database), async () => {
			if (stillOwed !== undefined && !(await stillOwed())) {
				for (const target of group) result.errors.push(notOwedLine(target));
				return;
			}
			for (const target of group) await deleteUnlessUnanswered(target, result);
		});
		if (!fenced.acquired) {
			for (const target of group) {
				result.errors.push(
					`${target.database_name}|${target.table_name}: publication target busy (another writer holds it) — the unpublish stays pending for the retry queue`,
				);
			}
		}
	}
	return result;
}

/** The error line of a target the locked re-check left untouched (stays unconfirmed). */
function notOwedLine(target: SqlDeleteTarget): string {
	return `${target.database_name}|${target.table_name}: record is not owed an unpublish any more (re-checked under the delete-door lock) — nothing removed`;
}

/**
 * Max section_ids per DELETE statement (RCD-14): MariaDB refuses a prepared
 * statement past 65,535 placeholders (errno 1390), and the reconcile apply hands
 * every ghost of a (table, section) to one call — the writer's own batch size.
 */
export const DELETE_CHUNK_IDS = 500;

/**
 * The target's rows, removed in chunks of DELETE_CHUNK_IDS inside ONE
 * transaction: a chunk that fails rolls every earlier chunk back, so a target is
 * either wholly unpublished (then confirmed) or untouched (pending, the retry
 * re-runs the same idempotent DELETE) — never half-removed.
 */
async function deleteRowsInChunks(target: SqlDeleteTarget): Promise<void> {
	const statementOf = (count: number): string =>
		// Lock-wait bounded: a row another session holds must not keep this
		// door's (shared) target lock — nor the record-delete request — waiting.
		boundSqlTargetStatement(
			`DELETE FROM ${escapeSqlIdentifier(target.table_name)} WHERE section_id IN (${Array(count).fill('?').join(', ')})`,
		);
	await getTargetPool(target.database_name).begin(async (transaction) => {
		for (let offset = 0; offset < target.section_ids.length; offset += DELETE_CHUNK_IDS) {
			const chunk = target.section_ids.slice(offset, offset + DELETE_CHUNK_IDS);
			// Oracle posture: section ids bind as strings.
			await transaction.unsafe(
				statementOf(chunk.length),
				chunk.map((id) => String(id)),
			);
		}
	});
}

/** The target's delete, unless its database already gave no answer in this scope (RDA-794). */
async function deleteUnlessUnanswered(
	target: SqlDeleteTarget,
	result: SqlDeleteResult,
): Promise<void> {
	if (!isTargetUnanswered(target.database_name)) return deleteOneTarget(target, result);
	result.errors.push(
		`${target.database_name}|${target.table_name}: the publication server did not answer a moment ago, so it was not asked again — the unpublish stays pending for the retry queue`,
	);
}

function noteWhenUnanswered(database: string, error: unknown): void {
	if (isTargetUnansweredError(error)) noteUnansweredTarget(database);
}

/** One target's DELETE + marker drop (per-target isolation: failures land in `result.errors`). */
async function deleteOneTarget(target: SqlDeleteTarget, result: SqlDeleteResult): Promise<void> {
	const key = `${target.database_name}|${target.table_name}`;
	let confirmed = false;
	try {
		await deleteRowsInChunks(target);
		confirmed = true;
	} catch (error) {
		if (isMissingTableError(error) || isMissingDatabaseError(error)) {
			// Idempotent success (errno 1146/1049 — PROVEN absent; a 1044 is not
			// in this class and falls to the pending branch, RCX-062).
			// Since DIFF-A put the delete target names through the SAME identifier
			// chokepoint as publish, a missing table can no longer be a
			// case/sanitize MISMATCH masquerading as "unpublished" (the bug that
			// left records live while dd1758 logged success and retry never fired).
			// It is now genuinely never-created — but LOG it (was silent), so an
			// unexpected drop still surfaces instead of reading as a clean unpublish.
			console.warn(
				`[diffusion delete] ${key}: target absent (errno 1146/1049) — treating unpublish as idempotent success`,
			);
			confirmed = true;
		} else {
			noteWhenUnanswered(target.database_name, error);
			// The driver's text goes to the log; the line carries the registered sentence
			// (P2-23 — these lines reach the reconcile report and the delete outcome).
			const failure = reportFailureText(error, {
				subsystem: 'diffusion',
				coordinates: { target: key, stage: 'delete_rows' },
			});
			result.errors.push(
				`${key}: rows not removed — ${failure} — the unpublish stays pending for the retry queue`,
			);
		}
	}
	if (!confirmed) return;

	// S2-31: withdraw the publication markers of the unpublished ids — durable
	// when applyTableState returns. Only then is the target confirmed.
	if (target.section_tipo !== undefined && target.section_tipo !== '') {
		try {
			await applyTableState(
				target.database_name,
				target.table_name,
				target.section_tipo,
				[],
				target.section_ids,
			);
		} catch (error) {
			// Rows deleted, markers not: the fs text (paths) goes to the log, once
			// (reportFailureText); the line carries the registered sentence (P2-23).
			const failure = reportFailureText(error, {
				subsystem: 'media_index',
				code: 'media.action_failed',
				coordinates: { target: key, stage: 'marker_withdrawal' },
			});
			result.errors.push(
				`${key}: media markers not withdrawn — ${failure} — the unpublish stays pending for the retry queue`,
			);
			return;
		}
	}
	result.deleted.push(key);
}
